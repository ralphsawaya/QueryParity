import { PLACEHOLDER_KEY, type CollectionRelation, type Json, type ParamMeta } from '@queryparity/shared';
import { isEjsonWrapper, isNumeric, isObject, isOperatorObject, isPlainObject, type JsonObject } from './ejson.ts';

/**
 * Turns a normalized command into a query shape plus its parameter values.
 *
 * The shape keeps everything that defines the structure of the query (field names, operators,
 * sort, projection, collation, hint, stage options) and replaces the values an application passes
 * in with numbered placeholders. Two executions belong to the same pattern when their shapes are
 * identical; they differ only by their parameter list.
 *
 * The walk is operator-aware, because "value" means different things in a filter, in an
 * aggregation expression and in a projection. It does not depend on anything the server computes
 * (query hashes differ between versions), only on the query text.
 */

export interface ShapeResult {
  shape: JsonObject;
  params: Json[];
  meta: ParamMeta[];
}

class ShapeBuilder {
  readonly params: Json[] = [];
  readonly meta: ParamMeta[] = [];

  param(value: Json, path: string[], context: ParamMeta['context'], operator?: string): Json {
    const index = this.params.length;
    this.params.push(value);
    const meta: ParamMeta = { label: formatLabel(path), context };
    if (operator) meta.operator = operator;
    this.meta.push(meta);
    return { [PLACEHOLDER_KEY]: index };
  }
}

function formatLabel(path: string[]): string {
  const parts = path[0] === 'filter' && path.length > 1 ? path.slice(1) : [...path];
  if (parts[0]?.startsWith('pipeline[')) parts[0] = parts[0].slice('pipeline'.length);
  return parts.join('.');
}

function mapValues(object: JsonObject, map: (value: Json, key: string) => Json): JsonObject {
  const out: JsonObject = {};
  for (const [key, value] of Object.entries(object)) out[key] = map(value, key);
  return out;
}

// ---------------------------------------------------------------------------
// Match expressions (find filter, $match, count/distinct query, update/delete q)
// ---------------------------------------------------------------------------

const LOGICAL = new Set(['$and', '$or', '$nor']);
/** Operators whose argument is part of the structure, not a value. */
const STRUCTURAL_MATCH_OPERATORS = new Set(['$exists', '$type', '$options', '$jsonSchema']);
const TEXT_OPTIONS = new Set(['$language', '$caseSensitive', '$diacriticSensitive']);

function walkMatch(b: ShapeBuilder, expr: Json, path: string[]): Json {
  if (!isPlainObject(expr)) return b.param(expr, path, 'match');
  const out: JsonObject = {};
  // Key order carries no meaning in a match expression, so it is normalized: `{a, b}` and
  // `{b, a}` are the same pattern.
  for (const key of Object.keys(expr).sort()) {
    const value = expr[key] as Json;
    const here = [...path, key];
    if (key === '$comment') continue;
    if (LOGICAL.has(key)) {
      out[key] = Array.isArray(value)
        ? value.map((item, index) => walkMatch(b, item, [...path, `${key}[${index}]`]))
        : b.param(value, here, 'match', key);
    } else if (key === '$expr') {
      out[key] = walkExpr(b, value, here, false, false);
    } else if (key === '$text' && isPlainObject(value)) {
      out[key] = mapValues(value, (item, option) =>
        TEXT_OPTIONS.has(option) ? item : b.param(item, [...here, option], 'match', option),
      );
    } else if (key === '$jsonSchema' || key === '$sampleRate') {
      out[key] = value;
    } else if (key.startsWith('$')) {
      out[key] = b.param(value, here, 'match', key);
    } else {
      out[key] = isOperatorObject(value) ? walkOperators(b, value, here) : b.param(value, here, 'match', '$eq');
    }
  }
  return out;
}

function walkOperators(b: ShapeBuilder, operators: JsonObject, path: string[]): Json {
  const out: JsonObject = {};
  for (const operator of Object.keys(operators).sort()) {
    const value = operators[operator] as Json;
    const here = [...path, operator];
    if (operator === '$comment') continue;
    if (STRUCTURAL_MATCH_OPERATORS.has(operator)) {
      out[operator] = value;
    } else if (operator === '$not') {
      out[operator] = isOperatorObject(value) ? walkOperators(b, value, here) : b.param(value, here, 'match', operator);
    } else if (operator === '$elemMatch') {
      out[operator] = walkElemMatch(b, value, here);
    } else if (LOGICAL.has(operator) && Array.isArray(value)) {
      out[operator] = value.map((item, index) => walkElemMatch(b, item, [...path, `${operator}[${index}]`]));
    } else {
      out[operator] = b.param(value, here, 'match', operator);
    }
  }
  return out;
}

/** `$elemMatch` takes either operators on the element (`{ $gt: 5 }`) or a match on its fields. */
function walkElemMatch(b: ShapeBuilder, value: Json, path: string[]): Json {
  if (isOperatorObject(value) && !Object.keys(value).some((key) => key === '$expr' || key === '$where')) {
    return walkOperators(b, value, path);
  }
  return walkMatch(b, value, path);
}

// ---------------------------------------------------------------------------
// Aggregation expressions
// ---------------------------------------------------------------------------

const COMPARISON_EXPRESSIONS = new Set(['$eq', '$ne', '$gt', '$gte', '$lt', '$lte', '$cmp', '$in']);

/** Named arguments that configure an operator rather than carry application data. */
const STRUCTURAL_ARGUMENTS = new Set([
  'as',
  'unit',
  'to',
  'field',
  'lang',
  'body',
  'options',
  'sortBy',
  'startOfWeek',
  'format',
  'timezone',
  'method',
  'init',
  'accumulate',
  'merge',
  'finalize',
  'partitionBy',
  'partitionByFields',
  'groupBy',
  'output',
  'granularity',
]);

/** True when a tree holds data only: no field paths, variables or operators. */
function isLiteralTree(value: Json): boolean {
  if (typeof value === 'string') return !value.startsWith('$');
  if (Array.isArray(value)) return value.every(isLiteralTree);
  if (isEjsonWrapper(value)) return true;
  if (isObject(value)) {
    return Object.entries(value).every(([key, item]) => !key.startsWith('$') && isLiteralTree(item));
  }
  return true;
}

/**
 * @param inComparison the value is an operand of a comparison, where even `true` or `null` is data
 * @param direct the value is the sole operand of an operator, as the `1` in `{ $sum: 1 }`
 */
function walkExpr(b: ShapeBuilder, value: Json, path: string[], inComparison: boolean, direct: boolean): Json {
  if (typeof value === 'string') return value.startsWith('$') ? value : b.param(value, path, 'expr');
  if (value === null || typeof value === 'boolean') return inComparison ? b.param(value, path, 'expr') : value;
  if (isNumeric(value)) return direct && !inComparison ? value : b.param(value, path, 'expr');
  if (isEjsonWrapper(value)) return b.param(value, path, 'expr');
  if (Array.isArray(value)) {
    if (value.length > 0 && isLiteralTree(value)) return b.param(value, path, 'expr');
    return value.map((item, index) => walkExpr(b, item, [...path, String(index)], inComparison, false));
  }
  if (!isObject(value)) return value;

  const keys = Object.keys(value);
  if (keys.length === 0) return value;
  if (!keys.some((key) => key.startsWith('$'))) {
    // A map of output fields ($group, $addFields) or a document literal.
    return mapValues(value, (item, key) => walkExpr(b, item, [...path, key], false, false));
  }

  const out: JsonObject = {};
  for (const key of keys) {
    const argument = value[key] as Json;
    const here = [...path, key];
    if (!key.startsWith('$')) {
      out[key] = argument; // e.g. `window` next to an accumulator in $setWindowFields
    } else if (key === '$literal' || key === '$const') {
      out[key] = b.param(argument, here, 'expr');
    } else if (key === '$meta' || key === '$rand' || (key === '$getField' && typeof argument === 'string')) {
      out[key] = argument;
    } else if (Array.isArray(argument)) {
      const comparison = COMPARISON_EXPRESSIONS.has(key);
      out[key] = argument.map((item, index) => walkExpr(b, item, [...here, String(index)], comparison, false));
    } else if (isPlainObject(argument) && !Object.keys(argument).some((name) => name.startsWith('$'))) {
      out[key] = walkNamedArguments(b, argument, here);
    } else {
      out[key] = walkExpr(b, argument, here, COMPARISON_EXPRESSIONS.has(key), true);
    }
  }
  return out;
}

function walkNamedArguments(b: ShapeBuilder, args: JsonObject, path: string[]): Json {
  return mapValues(args, (item, name) =>
    STRUCTURAL_ARGUMENTS.has(name) ? item : walkExpr(b, item, [...path, name], false, false),
  );
}

// ---------------------------------------------------------------------------
// Projections
// ---------------------------------------------------------------------------

function walkProjection(b: ShapeBuilder, projection: Json, path: string[]): Json {
  if (!isPlainObject(projection)) return projection;
  return mapValues(projection, (value, field) => {
    const here = [...path, field];
    if (isNumeric(value) || typeof value === 'boolean') return value;
    if (isPlainObject(value)) {
      const keys = Object.keys(value);
      if (keys.length === 1 && keys[0] === '$elemMatch') {
        return { $elemMatch: walkElemMatch(b, value.$elemMatch as Json, [...here, '$elemMatch']) };
      }
      if (keys.length === 1 && keys[0] === '$meta') return value;
      if (keys.length === 1 && keys[0] === '$slice' && isLiteralTree(value.$slice as Json)) return value;
      if (keys.length > 0 && !keys.some((key) => key.startsWith('$'))) return walkProjection(b, value, here);
    }
    return walkExpr(b, value, here, false, false);
  });
}

// ---------------------------------------------------------------------------
// Pipelines
// ---------------------------------------------------------------------------

/** Stages kept verbatim: they hold field names and options, never application values. */
const STRUCTURAL_STAGES = new Set([
  '$sort',
  '$count',
  '$unwind',
  '$unset',
  '$out',
  '$merge',
  '$changeStream',
  '$changeStreamSplitLargeEvent',
  '$collStats',
  '$indexStats',
  '$currentOp',
  '$listSessions',
  '$planCacheStats',
]);

/** Stages whose specification is a set of named options rather than a map of output fields. */
const NAMED_ARGUMENT_STAGES = new Set(['$setWindowFields', '$densify', '$fill', '$bucket', '$bucketAuto']);

const SEARCH_VALUE_KEYS = new Set(['query', 'queryVector', 'value', 'origin', 'gt', 'gte', 'lt', 'lte', 'pivot']);

function walkPipeline(b: ShapeBuilder, pipeline: Json, parent: string[], name = 'pipeline'): Json {
  if (!Array.isArray(pipeline)) return pipeline;
  return pipeline.map((stage, index) => walkStage(b, stage, [...parent, `${name}[${index}]`]));
}

function walkStage(b: ShapeBuilder, stage: Json, path: string[]): Json {
  if (!isPlainObject(stage)) return stage;
  const name = Object.keys(stage)[0];
  if (name === undefined) return stage;
  const spec = stage[name] as Json;
  const here = [...path, name];
  const wrap = (value: Json): Json => ({ ...stage, [name]: value });

  if (STRUCTURAL_STAGES.has(name)) return stage;

  switch (name) {
    case '$match':
      return wrap(walkMatch(b, spec, here));
    case '$project':
      return wrap(walkProjection(b, spec, here));
    case '$limit':
    case '$skip':
      return wrap(isNumeric(spec) ? b.param(spec, here, 'option') : spec);
    case '$sample':
      return wrap(
        isPlainObject(spec)
          ? mapValues(spec, (value, key) => (key === 'size' ? b.param(value, [...here, key], 'option') : value))
          : spec,
      );
    case '$lookup':
      if (!isPlainObject(spec)) return stage;
      return wrap(
        mapValues(spec, (value, key) => {
          if (key === 'pipeline') return walkPipeline(b, value, here);
          if (key === 'let' && isPlainObject(value)) {
            return mapValues(value, (item, variable) => walkExpr(b, item, [...here, 'let', variable], false, false));
          }
          return value;
        }),
      );
    case '$unionWith':
      if (!isPlainObject(spec)) return stage;
      return wrap(mapValues(spec, (value, key) => (key === 'pipeline' ? walkPipeline(b, value, here) : value)));
    case '$graphLookup':
      if (!isPlainObject(spec)) return stage;
      return wrap(
        mapValues(spec, (value, key) => {
          if (key === 'startWith') return walkExpr(b, value, [...here, key], false, false);
          if (key === 'restrictSearchWithMatch') return walkMatch(b, value, [...here, key]);
          return value;
        }),
      );
    case '$facet':
      if (!isPlainObject(spec)) return stage;
      return wrap(mapValues(spec, (value, facet) => walkPipeline(b, value, here, facet)));
    case '$geoNear':
      if (!isPlainObject(spec)) return stage;
      return wrap(
        mapValues(spec, (value, key) => {
          if (key === 'query') return walkMatch(b, value, [...here, key]);
          if (key === 'near' || key === 'maxDistance' || key === 'minDistance') {
            return b.param(value, [...here, key], 'option');
          }
          return value;
        }),
      );
    case '$search':
    case '$searchMeta':
    case '$vectorSearch':
      return wrap(walkSearch(b, spec, here, false, name === '$vectorSearch'));
    case '$group':
      if (!isPlainObject(spec)) return stage;
      return wrap(
        mapValues(spec, (value, key) => {
          // A constant group key (`_id: null`, `_id: 1`) means "one group": structure, not data.
          if (key === '_id' && (value === null || typeof value === 'boolean' || isNumeric(value))) return value;
          return walkExpr(b, value, [...here, key], false, false);
        }),
      );
    default:
      if (NAMED_ARGUMENT_STAGES.has(name) && isPlainObject(spec)) return wrap(walkNamedArguments(b, spec, here));
      return wrap(walkExpr(b, spec, here, false, false));
  }
}

/** Atlas Search: search terms and vectors are values, the rest (index, path, options) is structure. */
function walkSearch(b: ShapeBuilder, value: Json, path: string[], isValue: boolean, vector: boolean): Json {
  if (isPlainObject(value)) {
    return mapValues(value, (item, key) => {
      const here = [...path, key];
      if (vector && key === 'filter') return walkMatch(b, item, here);
      return walkSearch(b, item, here, SEARCH_VALUE_KEYS.has(key), vector);
    });
  }
  if (isValue) return b.param(value, path, 'option');
  if (Array.isArray(value)) return value.map((item, index) => walkSearch(b, item, [...path, String(index)], false, vector));
  return value;
}

// ---------------------------------------------------------------------------
// Entry points
// ---------------------------------------------------------------------------

/**
 * Builds the shape of a normalized command (see `normalize.ts` for the field names).
 */
export function buildShape(fields: JsonObject): ShapeResult {
  const b = new ShapeBuilder();
  const shape: JsonObject = {};
  for (const [key, value] of Object.entries(fields)) {
    switch (key) {
      case 'filter':
        shape[key] = walkMatch(b, value, ['filter']);
        break;
      case 'pipeline':
        shape[key] = walkPipeline(b, value, []);
        break;
      case 'projection':
        shape[key] = walkProjection(b, value, ['projection']);
        break;
      case 'skip':
      case 'limit':
        shape[key] = isNumeric(value) ? b.param(value, [key], 'option') : value;
        break;
      case 'let':
        shape[key] = isPlainObject(value)
          ? mapValues(value, (item, variable) => walkExpr(b, item, ['let', variable], true, false))
          : value;
        break;
      case 'min':
      case 'max':
        shape[key] = b.param(value, [key], 'option');
        break;
      default:
        // sort, collation, hint, key, returnKey, showRecordId: structure.
        shape[key] = value;
    }
  }
  return { shape, params: b.params, meta: b.meta };
}

/** Puts parameter values back into a shape, giving the normalized command again. */
export function fillShape(shape: Json, params: Json[]): Json {
  if (Array.isArray(shape)) return shape.map((item) => fillShape(item, params));
  if (!isObject(shape)) return shape;
  const index = shape[PLACEHOLDER_KEY];
  if (typeof index === 'number' && Object.keys(shape).length === 1) {
    const value = params[index];
    if (value === undefined) throw new Error(`Missing value for parameter ${index}`);
    return value;
  }
  const out: JsonObject = {};
  for (const [key, value] of Object.entries(shape)) out[key] = fillShape(value, params);
  return out;
}

/**
 * Lists every collection a pipeline reads besides its own, through $lookup, $unionWith and
 * $graphLookup, including stages nested in sub-pipelines and $facet.
 */
export function collectRelations(db: string, collection: string, pipeline: Json): CollectionRelation[] {
  const relations: CollectionRelation[] = [];
  const seen = new Set<string>();

  const add = (relation: CollectionRelation): void => {
    const key = JSON.stringify(relation);
    if (!seen.has(key)) {
      seen.add(key);
      relations.push(relation);
    }
  };

  const resolve = (from: Json | undefined): string | null => {
    if (typeof from === 'string' && from) return `${db}.${from}`;
    if (isPlainObject(from) && typeof from.coll === 'string') {
      return `${typeof from.db === 'string' ? from.db : db}.${from.coll}`;
    }
    return null;
  };

  const text = (value: Json | undefined): string | undefined => (typeof value === 'string' ? value : undefined);

  const walk = (stages: Json | undefined, current: string): void => {
    if (!Array.isArray(stages)) return;
    for (const stage of stages) {
      if (!isPlainObject(stage)) continue;
      const name = Object.keys(stage)[0];
      const spec = name === undefined ? undefined : stage[name];
      if (name === '$lookup' && isPlainObject(spec)) {
        const to = resolve(spec.from);
        if (to) {
          const relation: CollectionRelation = { type: '$lookup', from: current, to };
          const local = text(spec.localField);
          const foreign = text(spec.foreignField);
          const as = text(spec.as);
          if (local) relation.localField = local;
          if (foreign) relation.foreignField = foreign;
          if (as) relation.as = as;
          add(relation);
        }
        walk(spec.pipeline, to ?? current);
      } else if (name === '$unionWith') {
        const to = typeof spec === 'string' ? resolve(spec) : isPlainObject(spec) ? resolve(spec.coll) : null;
        if (to) add({ type: '$unionWith', from: current, to });
        if (isPlainObject(spec)) walk(spec.pipeline, to ?? current);
      } else if (name === '$graphLookup' && isPlainObject(spec)) {
        const to = resolve(spec.from);
        if (to) {
          const relation: CollectionRelation = { type: '$graphLookup', from: current, to };
          const local = text(spec.connectFromField);
          const foreign = text(spec.connectToField);
          const as = text(spec.as);
          if (local) relation.localField = local;
          if (foreign) relation.foreignField = foreign;
          if (as) relation.as = as;
          add(relation);
        }
      } else if (name === '$facet' && isPlainObject(spec)) {
        for (const sub of Object.values(spec)) walk(sub, current);
      }
    }
  };

  walk(pipeline, `${db}.${collection}`);
  return relations;
}
