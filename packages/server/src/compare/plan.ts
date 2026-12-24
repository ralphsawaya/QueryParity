import type { Json, Operation } from '@queryparity/shared';
import { WRITE_STAGES } from '../extract/config.ts';
import { isPlainObject, someKey, someValue, toNumber, type JsonObject } from '../extract/ejson.ts';

/**
 * Turns a logged operation into the read command that is replayed on both clusters.
 *
 * This module and `executor.ts` are the only places that decide what is sent to a cluster.
 * Writes never are: updates, deletes and findAndModify are replaced by a find on their filter,
 * and pipelines that write ($out, $merge) are refused.
 */

/** The only commands QueryParity ever sends to a cluster under test. */
export const READ_COMMANDS: ReadonlySet<string> = new Set(['find', 'aggregate', 'count', 'distinct']);

export class ReadOnlyViolation extends Error {}

/** Throws unless the command is one of the four read commands and holds no write stage. */
export function assertReadOnly(command: JsonObject): void {
  const name = Object.keys(command)[0];
  if (name === undefined || !READ_COMMANDS.has(name)) {
    throw new ReadOnlyViolation(`Refused to run "${name ?? 'empty command'}": only read commands are executed.`);
  }
  if (someKey(command, (key) => WRITE_STAGES.has(key))) {
    throw new ReadOnlyViolation('Refused to run a pipeline that writes data ($out or $merge).');
  }
}

export interface ReplayPlan {
  db: string;
  /** Read command as an Extended JSON tree. Its first key is the command name. */
  command: JsonObject;
  kind: 'documents' | 'count' | 'values';
  /** True when the query itself defines the order of its results. */
  ordered: boolean;
  /** Fields the results are sorted by, when they can be read back from the documents. */
  sortKeys: string[] | null;
  /** True when a limit applies to the sorted result, so ties at the cut-off are arbitrary. */
  limited: boolean;
  /**
   * Result fields holding an array that the pipeline builds ($lookup, $graphLookup, $facet,
   * $push, $addToSet), with the order the pipeline defines for its elements, if any.
   */
  arrayFields: ArrayField[];
  /** Why two runs of this query may legitimately differ, if they may. */
  nonDeterministic: string | null;
  /** Logged operation, when it differs from the command that is run. */
  rewrittenFrom?: string;
}

export interface ArrayField {
  path: string;
  /** False: the elements come in no defined order and are compared as a set. */
  ordered: boolean;
  /** Fields the elements are sorted by; elements with equal keys may come in any order. */
  sortKeys: string[] | null;
}

export type PlanResult = { ok: true; plan: ReplayPlan } | { ok: false; reason: string };

// ---------------------------------------------------------------------------
// Result order
// ---------------------------------------------------------------------------

interface Order {
  ordered: boolean;
  sortKeys: string[] | null;
}

const UNORDERED: Order = { ordered: false, sortKeys: null };

function orderOfSort(sort: Json | undefined): Order {
  if (!isPlainObject(sort)) return UNORDERED;
  const keys = Object.keys(sort);
  if (keys.length === 0) return UNORDERED;
  // Natural order is the storage order: it is not a property of the data.
  if (keys.includes('$natural')) return UNORDERED;
  // A computed sort key ($meta score) cannot be read back from the documents.
  const readable = keys.every((key) => toNumber(sort[key]) !== null);
  return { ordered: true, sortKeys: readable ? keys : null };
}

/** Stages that keep the order of the documents they receive. */
const ORDER_PRESERVING_STAGES = new Set([
  '$match',
  '$project',
  '$addFields',
  '$set',
  '$unset',
  '$limit',
  '$skip',
  '$replaceRoot',
  '$replaceWith',
  '$redact',
  '$unwind',
  '$lookup',
  '$graphLookup',
]);

function stageName(stage: Json): string | undefined {
  return isPlainObject(stage) ? Object.keys(stage)[0] : undefined;
}

/** Order of a pipeline's output: the last $sort counts, unless a later stage reshuffles. */
function orderOfPipeline(pipeline: Json[]): Order & { limited: boolean } {
  let order = UNORDERED;
  let limited = false;
  for (const stage of pipeline) {
    const name = stageName(stage);
    if (name === undefined || !isPlainObject(stage)) continue;
    if (name === '$sort') {
      order = orderOfSort(stage.$sort);
      limited = false;
    } else if (name === '$sortByCount') {
      order = { ordered: true, sortKeys: ['count'] };
      limited = false;
    } else if (name === '$geoNear') {
      order = { ordered: true, sortKeys: null };
      limited = false;
    } else if (name === '$limit') {
      if (order.ordered) limited = true;
    } else if (!ORDER_PRESERVING_STAGES.has(name)) {
      order = UNORDERED;
      limited = false;
    }
  }
  return { ...order, limited };
}

// ---------------------------------------------------------------------------
// Non-determinism
// ---------------------------------------------------------------------------

const ORDER_DEPENDENT_ACCUMULATORS = new Set(['$first', '$last', '$firstN', '$lastN']);

/**
 * Output fields of the top-level pipeline that hold an array built by the pipeline. Servers are
 * free to fill an unsorted one in any order (a hash join and an index join do not agree, for
 * instance), so comparing them position by position would report differences that mean nothing.
 */
function arrayFieldsOf(pipeline: Json[]): ArrayField[] {
  const fields = new Map<string, ArrayField>();
  const add = (path: string, order: Order): void => {
    fields.set(path, { path, ordered: order.ordered, sortKeys: order.sortKeys });
  };
  let ordered = false;
  for (const stage of pipeline) {
    const name = stageName(stage);
    if (name === undefined || !isPlainObject(stage)) continue;
    const spec = stage[name];
    if (name === '$sort' || name === '$sortByCount' || name === '$geoNear') {
      ordered = true;
    } else if (name === '$lookup' && isPlainObject(spec) && typeof spec.as === 'string') {
      add(spec.as, Array.isArray(spec.pipeline) ? orderOfPipeline(spec.pipeline) : UNORDERED);
    } else if (name === '$graphLookup' && isPlainObject(spec) && typeof spec.as === 'string') {
      add(spec.as, UNORDERED);
    } else if (name === '$facet' && isPlainObject(spec)) {
      fields.clear(); // $facet replaces the documents
      for (const [field, nested] of Object.entries(spec)) {
        if (Array.isArray(nested)) add(field, orderOfPipeline(nested));
      }
      ordered = false;
    } else if (name === '$group' && isPlainObject(spec)) {
      fields.clear(); // $group replaces the documents
      for (const [field, accumulator] of Object.entries(spec)) {
        if (!isPlainObject(accumulator)) continue;
        if ('$addToSet' in accumulator || ('$push' in accumulator && !ordered)) add(field, UNORDERED);
      }
      ordered = false;
    } else if (!ORDER_PRESERVING_STAGES.has(name)) {
      ordered = false;
    }
  }
  // An order that cannot be read back from the elements is left to a position-by-position check.
  return [...fields.values()].filter((field) => !field.ordered || field.sortKeys !== null);
}

function nestedPipelines(stage: JsonObject, name: string): Json[][] {
  const spec = stage[name];
  const nested: Json[][] = [];
  if (!isPlainObject(spec)) return nested;
  if ((name === '$lookup' || name === '$unionWith') && Array.isArray(spec.pipeline)) nested.push(spec.pipeline);
  if (name === '$facet') {
    for (const value of Object.values(spec)) if (Array.isArray(value)) nested.push(value);
  }
  return nested;
}

function pipelineNonDeterminism(pipeline: Json[]): string | null {
  let ordered = false;
  for (const stage of pipeline) {
    const name = stageName(stage);
    if (name === undefined || !isPlainObject(stage)) continue;
    if (name === '$sample') return 'the pipeline takes a random sample ($sample)';
    if (name === '$sort') {
      ordered = orderOfSort(stage.$sort).ordered;
    } else if (name === '$sortByCount' || name === '$geoNear') {
      ordered = true;
    } else if (name === '$limit' || name === '$skip') {
      if (!ordered) return `${name} is applied without a preceding $sort, so which documents are kept is arbitrary`;
    } else if (name === '$group' || name === '$bucket' || name === '$bucketAuto') {
      if (!ordered && someKey(stage[name] as Json, (key) => ORDER_DEPENDENT_ACCUMULATORS.has(key))) {
        return `${name} uses an order-dependent accumulator ($first or $last) without a preceding $sort`;
      }
      ordered = false;
    } else if (!ORDER_PRESERVING_STAGES.has(name)) {
      ordered = false;
    }
    for (const nested of nestedPipelines(stage, name)) {
      const reason = pipelineNonDeterminism(nested);
      if (reason) return reason;
    }
  }
  return null;
}

function valueNonDeterminism(command: JsonObject): string | null {
  if (someKey(command, (key) => key === '$rand')) return 'the query uses a random number ($rand)';
  if (someValue(command, (value) => typeof value === 'string' && /^\$\$(NOW|CLUSTER_TIME)\b/.test(value))) {
    return 'the query uses the current time ($$NOW)';
  }
  return null;
}

// ---------------------------------------------------------------------------
// Plan
// ---------------------------------------------------------------------------

function pick(fields: JsonObject, names: string[]): JsonObject {
  const out: JsonObject = {};
  for (const name of names) {
    const value = fields[name];
    if (value !== undefined) out[name] = value;
  }
  return out;
}

export function buildPlan(
  operation: Operation,
  db: string,
  collection: string,
  fields: JsonObject,
  timeoutMs: number,
): PlanResult {
  let command: JsonObject;
  let kind: ReplayPlan['kind'] = 'documents';
  let order: Order = UNORDERED;
  let limited = false;
  let nonDeterministic: string | null = null;
  let rewrittenFrom: string | undefined;
  let arrayFields: ArrayField[] = [];

  switch (operation) {
    case 'find': {
      command = {
        find: collection,
        ...pick(fields, [
          'filter',
          'sort',
          'projection',
          'skip',
          'limit',
          'collation',
          'hint',
          'let',
          'min',
          'max',
          'returnKey',
          'showRecordId',
        ]),
      };
      order = orderOfSort(fields.sort);
      limited = order.ordered && fields.limit !== undefined;
      if (order.ordered) command.allowDiskUse = true;
      if (!order.ordered && (fields.limit !== undefined || fields.skip !== undefined)) {
        nonDeterministic = 'a limit or skip is applied without a sort, so which documents are returned is arbitrary';
      }
      break;
    }
    case 'update':
    case 'delete': {
      // The filter selects the documents the write would have touched; only that is compared.
      command = { find: collection, ...pick(fields, ['filter', 'collation', 'hint', 'let']) };
      rewrittenFrom = operation;
      break;
    }
    case 'findAndModify': {
      command = { find: collection, ...pick(fields, ['filter', 'sort', 'collation', 'hint', 'let']) };
      order = orderOfSort(fields.sort);
      // With a sort, findAndModify acts on the first document only.
      if (order.ordered) {
        command.limit = 1;
        limited = true;
      }
      rewrittenFrom = operation;
      break;
    }
    case 'aggregate': {
      const pipeline = Array.isArray(fields.pipeline) ? fields.pipeline : [];
      command = {
        aggregate: collection === '$cmd.aggregate' ? 1 : collection,
        pipeline,
        cursor: {},
        ...pick(fields, ['collation', 'hint', 'let']),
        allowDiskUse: true,
      };
      const pipelineOrder = orderOfPipeline(pipeline);
      order = pipelineOrder;
      limited = pipelineOrder.limited;
      nonDeterministic = pipelineNonDeterminism(pipeline);
      arrayFields = arrayFieldsOf(pipeline);
      break;
    }
    case 'count': {
      command = { count: collection, ...pick(fields, ['skip', 'limit', 'collation', 'hint']) };
      if (fields.filter !== undefined) command.query = fields.filter;
      kind = 'count';
      break;
    }
    case 'distinct': {
      if (typeof fields.key !== 'string') return { ok: false, reason: 'The distinct key is missing from the log entry.' };
      command = { distinct: collection, key: fields.key, ...pick(fields, ['collation', 'hint']) };
      if (fields.filter !== undefined) command.query = fields.filter;
      kind = 'values';
      break;
    }
    default:
      return { ok: false, reason: 'The operation could not be identified in the log.' };
  }

  nonDeterministic ??= valueNonDeterminism(command);
  command.maxTimeMS = Math.max(1, Math.round(timeoutMs));

  try {
    assertReadOnly(command);
  } catch (error) {
    return { ok: false, reason: error instanceof Error ? error.message : String(error) };
  }

  const plan: ReplayPlan = {
    db,
    command,
    kind,
    ordered: order.ordered,
    sortKeys: order.sortKeys,
    limited,
    arrayFields,
    nonDeterministic,
  };
  if (rewrittenFrom) plan.rewrittenFrom = rewrittenFrom;
  return { ok: true, plan };
}
