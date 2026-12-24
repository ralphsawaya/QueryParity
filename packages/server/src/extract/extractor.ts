import type { CollectionRelation, Json, Operation, ParamMeta } from '@queryparity/shared';
import {
  INTERNAL_COMMANDS,
  REDACTED_VALUE,
  SUPPORTED_COMMANDS,
  WRITE_WRAPPER_COMMANDS,
  isInternalAppName,
  isInternalCollection,
  isInternalDatabase,
} from './config.ts';
import { isObject, parseLosslessJson, sha, someValue, toNumber, type JsonObject } from './ejson.ts';
import { normalizeCommand } from './normalize.ts';
import { buildShape, collectRelations } from './shape.ts';

/** One business operation read from a log line. */
export interface ExtractedOperation {
  timestamp: string | null;
  db: string;
  collection: string;
  namespace: string;
  operation: Operation;
  /** Normalized command; null when the log line could not be parsed. */
  fields: JsonObject | null;
  /** Null when the operation can be replayed. */
  notReplayable: string | null;
}

export interface ExtractionStats {
  lines: number;
  slowQueryLines: number;
  extracted: number;
  excludedInternal: number;
  excludedUnsupported: number;
  getMoreMerged: number;
  notReplayable: number;
  unparseable: number;
}

export function emptyExtractionStats(): ExtractionStats {
  return {
    lines: 0,
    slowQueryLines: 0,
    extracted: 0,
    excludedInternal: 0,
    excludedUnsupported: 0,
    getMoreMerged: 0,
    notReplayable: 0,
    unparseable: 0,
  };
}

const SLOW_QUERY = 'Slow query';
/** Cursor ids remembered to merge getMore entries; old ones are dropped beyond this. */
const MAX_TRACKED_CURSORS = 500_000;

function cursorKey(value: Json | undefined): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value === 'number') return value === 0 ? null : String(value);
  if (isObject(value) && typeof value.$numberLong === 'string') {
    return value.$numberLong === '0' ? null : value.$numberLong;
  }
  return null;
}

function splitNamespace(ns: string): { db: string; collection: string } | null {
  const dot = ns.indexOf('.');
  if (dot <= 0 || dot === ns.length - 1) return null;
  return { db: ns.slice(0, dot), collection: ns.slice(dot + 1) };
}

/**
 * Reads log lines and keeps business application operations.
 *
 * Only structured "Slow query" entries are considered. Fields are read leniently: a field missing
 * in one server version, or unknown ones added by another, never make a line fail.
 */
export class LogExtractor {
  readonly stats: ExtractionStats = emptyExtractionStats();
  private readonly cursors = new Set<string>();

  process(line: string): ExtractedOperation | null {
    this.stats.lines += 1;
    if (!line.includes(SLOW_QUERY)) return null;

    let entry: Json;
    try {
      entry = parseLosslessJson(line);
    } catch {
      return this.salvage(line);
    }
    if (!isObject(entry) || entry.msg !== SLOW_QUERY) return null;
    this.stats.slowQueryLines += 1;

    const attr = entry.attr;
    if (!isObject(attr) || !isObject(attr.command)) return this.unsupported();
    // Application traffic arrives on client connections; internal threads log under their own name.
    if (typeof entry.ctx === 'string' && !entry.ctx.startsWith('conn')) return this.internal();
    // Newer servers say so explicitly; older ones do not have the field.
    if (attr.isFromUserConnection === false) return this.internal();
    if (typeof attr.appName === 'string' && isInternalAppName(attr.appName)) return this.internal();

    const type = typeof attr.type === 'string' ? attr.type.toLowerCase() : '';
    const ns = typeof attr.ns === 'string' ? splitNamespace(attr.ns) : null;
    let command: JsonObject = attr.command;
    let operation: Operation;
    let db: string;
    let collection: string;

    if ((type === 'update' || type === 'remove') && 'q' in command) {
      // Per-statement entry of a write. The wrapping `update`/`delete` command is skipped below,
      // so each statement is counted once.
      if (!ns) return this.unsupported();
      operation = type === 'update' ? 'update' : 'delete';
      ({ db, collection } = ns);
    } else {
      let name = Object.keys(command)[0];
      if (name === undefined) return this.unsupported();

      if (name.toLowerCase() === 'getmore') {
        // A getMore continues an earlier find or aggregate: the query is its originating command,
        // and the cursor is counted once however many batches were logged.
        const originating = attr.originatingCommand;
        if (!isObject(originating)) return this.unsupported();
        const cursor = cursorKey(command.getMore);
        if (cursor !== null && this.seenCursor(cursor)) {
          this.stats.getMoreMerged += 1;
          return null;
        }
        command = originating;
        name = Object.keys(command)[0];
        if (name === undefined) return this.unsupported();
      } else {
        const cursor = cursorKey(attr.cursorid);
        if (cursor !== null) this.seenCursor(cursor);
      }

      const lower = name.toLowerCase();
      if (INTERNAL_COMMANDS.has(lower)) return this.internal();
      if (WRITE_WRAPPER_COMMANDS.has(lower)) return this.unsupported();
      const supported = SUPPORTED_COMMANDS[lower];
      if (!supported) return this.unsupported();
      operation = supported;

      const target = command[name];
      const commandDb = typeof command.$db === 'string' ? command.$db : ns?.db;
      if (!commandDb) return this.unsupported();
      db = commandDb;
      if (typeof target === 'string' && target) collection = target;
      else if (toNumber(target) === 1) collection = '$cmd.aggregate';
      else if (ns) collection = ns.collection;
      else return this.unsupported();
    }

    if (isInternalDatabase(db) || isInternalCollection(collection)) return this.internal();

    const normalized = normalizeCommand(operation, command);
    if (normalized.internal) return this.internal();

    let notReplayable = normalized.notReplayable ?? null;
    if (entry.truncated !== undefined) {
      notReplayable = 'Truncated in the log: the query text is incomplete';
    } else if (someValue(command, (value) => value === REDACTED_VALUE)) {
      notReplayable = 'Redacted in the log: values were replaced by ###';
    }

    const timestamp = isObject(entry.t) && typeof entry.t.$date === 'string' ? entry.t.$date : null;
    this.stats.extracted += 1;
    if (notReplayable) this.stats.notReplayable += 1;
    return {
      timestamp,
      db,
      collection,
      namespace: `${db}.${collection}`,
      operation,
      fields: normalized.fields,
      notReplayable,
    };
  }

  /** Returns true when the cursor was already seen, and remembers it otherwise. */
  private seenCursor(cursor: string): boolean {
    if (this.cursors.has(cursor)) return true;
    if (this.cursors.size >= MAX_TRACKED_CURSORS) {
      const oldest = this.cursors.values().next().value;
      if (oldest !== undefined) this.cursors.delete(oldest);
    }
    this.cursors.add(cursor);
    return false;
  }

  private internal(): null {
    this.stats.excludedInternal += 1;
    return null;
  }

  private unsupported(): null {
    this.stats.excludedUnsupported += 1;
    return null;
  }

  /**
   * A slow query line that is not valid JSON was cut short. The namespace and operation are
   * usually still readable at the start of the line, so the query is listed as not replayable
   * rather than silently lost.
   */
  private salvage(line: string): ExtractedOperation | null {
    if (!line.includes(`"msg":"${SLOW_QUERY}"`)) return null;
    this.stats.slowQueryLines += 1;
    this.stats.unparseable += 1;
    const ctx = /"ctx":"([^"]*)"/.exec(line)?.[1];
    if (ctx !== undefined && !ctx.startsWith('conn')) return this.internal();
    const appName = /"appName":"([^"]*)"/.exec(line)?.[1];
    if (isInternalAppName(appName)) return this.internal();
    const ns = splitNamespace(/"ns":"([^"]+)"/.exec(line)?.[1] ?? '');
    if (!ns) return this.unsupported();
    if (isInternalDatabase(ns.db) || isInternalCollection(ns.collection)) return this.internal();

    const type = /"type":"(\w+)"/.exec(line)?.[1]?.toLowerCase();
    const name = /"command":\{"(\w+)"/.exec(line)?.[1]?.toLowerCase();
    let operation: Operation = 'unknown';
    if (type === 'update') operation = 'update';
    else if (type === 'remove') operation = 'delete';
    else if (name && SUPPORTED_COMMANDS[name]) operation = SUPPORTED_COMMANDS[name];
    else if (name && (INTERNAL_COMMANDS.has(name) || WRITE_WRAPPER_COMMANDS.has(name))) return this.unsupported();

    const timestamp = /"t":\{"\$date":"([^"]+)"\}/.exec(line)?.[1] ?? null;
    this.stats.extracted += 1;
    this.stats.notReplayable += 1;
    return {
      timestamp,
      db: ns.db,
      collection: ns.collection,
      namespace: `${ns.db}.${ns.collection}`,
      operation,
      fields: null,
      notReplayable: 'Unreadable log line: the entry was cut short',
    };
  }
}

// ---------------------------------------------------------------------------
// Patterns
// ---------------------------------------------------------------------------

export interface PatternCollection {
  db: string;
  collection: string;
  role: 'primary' | CollectionRelation['type'];
}

export interface PatternizedOperation {
  /** Identifies the pattern: hash of namespace, operation and shape. */
  patternKey: string;
  /** Identifies the value set within its pattern. */
  valueSetKey: string;
  shapeJson: string;
  paramsJson: string;
  meta: ParamMeta[];
  /** Normalized command, kept so relations are only computed for new patterns. */
  fields: JsonObject | null;
}

/**
 * Computes the pattern and value set of an operation. The grouping is done here, from the query
 * text alone, so it is identical whatever server version wrote the log.
 */
export function patternize(operation: ExtractedOperation): PatternizedOperation {
  const reason = operation.notReplayable ?? '';
  if (!operation.fields) {
    return {
      patternKey: sha(`${operation.operation}\n${operation.namespace}\nunreadable`),
      valueSetKey: sha(`[]\n${reason}`),
      shapeJson: 'null',
      paramsJson: '[]',
      meta: [],
      fields: null,
    };
  }
  const { shape, params, meta } = buildShape(operation.fields);
  const shapeJson = JSON.stringify(shape);
  const paramsJson = JSON.stringify(params);
  return {
    patternKey: sha(`${operation.operation}\n${operation.namespace}\n${shapeJson}`),
    valueSetKey: sha(`${paramsJson}\n${reason}`),
    shapeJson,
    paramsJson,
    meta,
    fields: operation.fields,
  };
}

/** Collections a pattern touches: its own, then every joined one. */
export function patternCollections(
  operation: Pick<ExtractedOperation, 'db' | 'collection'>,
  fields: JsonObject | null,
): { collections: PatternCollection[]; relations: CollectionRelation[] } {
  const collections: PatternCollection[] = [{ db: operation.db, collection: operation.collection, role: 'primary' }];
  const relations = fields?.pipeline ? collectRelations(operation.db, operation.collection, fields.pipeline) : [];
  const seen = new Set<string>();
  for (const relation of relations) {
    const dot = relation.to.indexOf('.');
    const entry: PatternCollection = {
      db: relation.to.slice(0, dot),
      collection: relation.to.slice(dot + 1),
      role: relation.type,
    };
    const key = `${entry.db}\n${entry.collection}\n${entry.role}`;
    if (!seen.has(key)) {
      seen.add(key);
      collections.push(entry);
    }
  }
  return { collections, relations };
}
