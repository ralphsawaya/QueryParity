import type { Json, Operation } from '@queryparity/shared';
import { INTERNAL_STAGES, WRITE_STAGES } from './config.ts';
import { isPlainObject, someKey, toNumber, type JsonObject } from './ejson.ts';

/**
 * Normalized command: the fields that decide which documents a query returns, and nothing else.
 *
 *   filter, sort, projection, skip, limit, collation, hint, let, min, max, returnKey,
 *   showRecordId, key (distinct), pipeline (aggregate)
 *
 * Session ids, cluster time, read preference, driver metadata and every field added by a newer
 * or older server are left out by construction: fields are picked, never copied wholesale. That
 * is what makes logs from different versions produce the same patterns.
 */
export interface NormalizedCommand {
  fields: JsonObject;
  /** Set when the operation can be listed but not replayed. */
  notReplayable?: string;
  /** Set when the operation is not application traffic after all (e.g. `$collStats`). */
  internal?: boolean;
}

function nonEmptyObject(value: Json | undefined): value is JsonObject {
  return isPlainObject(value) && Object.keys(value).length > 0;
}

function positive(value: Json | undefined): boolean {
  const number = toNumber(value);
  return number !== null && number > 0;
}

function copyCommon(source: JsonObject, target: JsonObject, names: string[]): void {
  for (const name of names) {
    const value = source[name];
    if (value === undefined || value === null) continue;
    if (name === 'hint') {
      if (typeof value === 'string' || nonEmptyObject(value)) target.hint = value;
    } else if (nonEmptyObject(value)) {
      target[name] = value;
    }
  }
}

function firstStageName(pipeline: Json[]): string | undefined {
  const first = pipeline[0];
  return isPlainObject(first) ? Object.keys(first)[0] : undefined;
}

export function normalizeCommand(operation: Operation, command: JsonObject): NormalizedCommand {
  const fields: JsonObject = {};
  let notReplayable: string | undefined;

  switch (operation) {
    case 'find': {
      if (nonEmptyObject(command.filter)) fields.filter = command.filter;
      if (nonEmptyObject(command.sort)) fields.sort = command.sort;
      if (nonEmptyObject(command.projection)) fields.projection = command.projection;
      if (positive(command.skip)) fields.skip = command.skip as Json;
      // `singleBatch` with a batch size returns at most one batch, so the batch size acts as a limit.
      let limit = positive(command.limit) ? (command.limit as Json) : undefined;
      if (command.singleBatch === true && positive(command.batchSize)) {
        const batch = toNumber(command.batchSize) as number;
        const current = limit === undefined ? null : toNumber(limit);
        if (current === null || batch < current) limit = command.batchSize as Json;
      }
      if (limit !== undefined) fields.limit = limit;
      copyCommon(command, fields, ['collation', 'hint', 'let', 'min', 'max']);
      if (command.returnKey === true) fields.returnKey = true;
      if (command.showRecordId === true) fields.showRecordId = true;
      if (command.tailable === true) notReplayable = 'Tailable cursor: it waits for new data instead of returning a result';
      break;
    }
    case 'aggregate': {
      const pipeline = Array.isArray(command.pipeline) ? command.pipeline : [];
      const first = firstStageName(pipeline);
      if (first && INTERNAL_STAGES.has(first)) return { fields, internal: true };
      if (command.explain !== undefined) return { fields, internal: true };
      fields.pipeline = pipeline;
      copyCommon(command, fields, ['collation', 'hint', 'let']);
      if (first === '$changeStream') {
        notReplayable = 'Change stream: it waits for new events instead of returning a result';
      } else if (someKey(pipeline, (key) => WRITE_STAGES.has(key))) {
        notReplayable = 'The pipeline writes data ($out or $merge)';
      }
      break;
    }
    case 'count': {
      if (nonEmptyObject(command.query)) fields.filter = command.query;
      if (positive(command.skip)) fields.skip = command.skip as Json;
      if (positive(command.limit)) fields.limit = command.limit as Json;
      copyCommon(command, fields, ['collation', 'hint']);
      break;
    }
    case 'distinct': {
      if (typeof command.key === 'string') fields.key = command.key;
      if (nonEmptyObject(command.query)) fields.filter = command.query;
      copyCommon(command, fields, ['collation', 'hint']);
      break;
    }
    case 'findAndModify': {
      if (nonEmptyObject(command.query)) fields.filter = command.query;
      if (nonEmptyObject(command.sort)) fields.sort = command.sort;
      copyCommon(command, fields, ['collation', 'hint', 'let']);
      break;
    }
    case 'update':
    case 'delete': {
      // Per-statement log entry: { q, u, multi, upsert, collation, hint }. Only the part that
      // selects documents is kept; the modification itself is never replayed.
      if (nonEmptyObject(command.q)) fields.filter = command.q;
      copyCommon(command, fields, ['collation', 'hint', 'let']);
      break;
    }
    default:
      break;
  }

  return notReplayable ? { fields, notReplayable } : { fields };
}
