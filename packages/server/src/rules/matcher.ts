import { PLACEHOLDER_KEY, type Json, type ParamMeta } from '@queryparity/shared';
import { bsonTypeOf, isEjsonWrapper, isObject, isPlainObject } from '../extract/ejson.ts';

/**
 * Declarative conditions used by version risk rules.
 *
 * A rule never sees a raw query. It is evaluated against a few facts the core extracts from each
 * pattern, so rule files stay small, readable and independent of how queries are parsed:
 *
 *   { "predicate": { "operator": ["$eq", "$in"], "valueType": "null" } }
 *       a filter compares a field with a value of that BSON type, using one of these operators
 *       (`$eq` also covers the implicit form `{ field: value }`; for `$in`, `$nin` and `$all`
 *       the type of each listed value is tested)
 *   { "stage": "$lookup", "has": ["localField"], "lacks": ["pipeline"] }
 *       the pipeline, or a nested one, contains that stage with / without these options
 *   { "usesOperator": ["$where", "$function"] }
 *       one of these operators or stages appears anywhere in the query
 *   { "operation": ["update", "delete"] }
 *       the logged operation is one of these
 *   { "anyOf": [...] }, { "allOf": [...] }, { "not": {...} }
 */
export type Condition =
  | { anyOf: Condition[] }
  | { allOf: Condition[] }
  | { not: Condition }
  | { predicate: { operator?: string[]; valueType?: string[] } }
  | { stage: string; has?: string[]; lacks?: string[] }
  | { usesOperator: string[] }
  | { operation: string[] };

export interface PatternFacts {
  operation: string;
  /** Every stage of the pipeline and of nested pipelines, with the option names it sets. */
  stages: { name: string; options: string[] }[];
  /** Every `$` operator or stage name used anywhere in the query. */
  operators: Set<string>;
  /** Filter predicates whose compared value is a parameter. */
  predicates: { param: number; operator: string }[];
}

const LIST_OPERATORS = new Set(['$in', '$nin', '$all']);

function collectStages(pipeline: Json | undefined, out: PatternFacts['stages']): void {
  if (!Array.isArray(pipeline)) return;
  for (const stage of pipeline) {
    if (!isPlainObject(stage)) continue;
    const name = Object.keys(stage)[0];
    if (name === undefined) continue;
    const spec = stage[name];
    out.push({ name, options: isPlainObject(spec) ? Object.keys(spec) : [] });
    if (!isPlainObject(spec)) continue;
    if (name === '$lookup' || name === '$unionWith') collectStages(spec.pipeline, out);
    if (name === '$facet') for (const nested of Object.values(spec)) collectStages(nested, out);
  }
}

function collectOperators(value: Json | undefined, out: Set<string>): void {
  if (Array.isArray(value)) {
    for (const item of value) collectOperators(item, out);
  } else if (isObject(value) && !isEjsonWrapper(value)) {
    for (const [key, item] of Object.entries(value)) {
      if (key === PLACEHOLDER_KEY) continue;
      if (key.startsWith('$')) out.add(key);
      collectOperators(item, out);
    }
  }
}

/** Facts about a pattern, computed once from its shape. */
export function patternFacts(operation: string, shape: Json, params: ParamMeta[]): PatternFacts {
  const stages: PatternFacts['stages'] = [];
  const operators = new Set<string>();
  if (isObject(shape)) collectStages(shape.pipeline, stages);
  collectOperators(shape, operators);
  const predicates: PatternFacts['predicates'] = [];
  params.forEach((meta, index) => {
    if (meta.context === 'match' && meta.operator) predicates.push({ param: index, operator: meta.operator });
  });
  return { operation, stages, operators, predicates };
}

/** True when the outcome of a condition depends on parameter values, not only on the shape. */
export function dependsOnValues(condition: Condition): boolean {
  if ('anyOf' in condition) return condition.anyOf.some(dependsOnValues);
  if ('allOf' in condition) return condition.allOf.some(dependsOnValues);
  if ('not' in condition) return dependsOnValues(condition.not);
  if ('predicate' in condition) return condition.predicate.valueType !== undefined;
  return false;
}

function typeMatches(value: Json | undefined, operator: string, types: string[]): boolean {
  if (LIST_OPERATORS.has(operator) && Array.isArray(value)) {
    return value.some((item) => types.includes(bsonTypeOf(item)));
  }
  return types.includes(bsonTypeOf(value));
}

/**
 * Evaluates a condition for one value set.
 * With `params` null, value types are assumed to match: the answer is then "could this pattern
 * match for some values", used to skip patterns that can never match.
 */
export function evaluate(condition: Condition, facts: PatternFacts, params: Json[] | null): boolean {
  if ('anyOf' in condition) return condition.anyOf.some((item) => evaluate(item, facts, params));
  if ('allOf' in condition) return condition.allOf.every((item) => evaluate(item, facts, params));
  if ('not' in condition) {
    // "Could match" cannot be negated; without values a negation is assumed possible.
    if (params === null && dependsOnValues(condition.not)) return true;
    return !evaluate(condition.not, facts, params);
  }
  if ('predicate' in condition) {
    const { operator, valueType } = condition.predicate;
    return facts.predicates.some((predicate) => {
      if (operator && !operator.includes(predicate.operator)) return false;
      if (!valueType || params === null) return true;
      return typeMatches(params[predicate.param], predicate.operator, valueType);
    });
  }
  if ('stage' in condition) {
    return facts.stages.some(
      (stage) =>
        stage.name === condition.stage &&
        (condition.has ?? []).every((option) => stage.options.includes(option)) &&
        !(condition.lacks ?? []).some((option) => stage.options.includes(option)),
    );
  }
  if ('usesOperator' in condition) return condition.usesOperator.some((name) => facts.operators.has(name));
  return condition.operation.includes(facts.operation);
}
