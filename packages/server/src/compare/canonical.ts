import { Double, EJSON, Int32 } from 'bson';
import type { Json } from '@queryparity/shared';
import { isEjsonWrapper, isObject, type JsonObject } from '../extract/ejson.ts';

/**
 * Conversions between Extended JSON trees (how queries and results are stored and displayed)
 * and BSON values (what the driver sends and receives). Both directions keep BSON types exact.
 */

const INT32_MAX = 2147483647;
const INT32_MIN = -2147483648;

/**
 * Extended JSON tree -> BSON values for the driver.
 *
 * Only genuine type wrappers are converted. The generic EJSON parser would also turn a
 * `{ $regex, $options }` query operator into a regular expression value and drop its sibling
 * operators, which would change the query.
 */
export function toBson(value: Json): unknown {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number') {
    return Number.isInteger(value) && value <= INT32_MAX && value >= INT32_MIN ? new Int32(value) : new Double(value);
  }
  if (Array.isArray(value)) return value.map(toBson);
  if (isEjsonWrapper(value)) {
    if ('$undefined' in value) return undefined;
    return EJSON.deserialize(value, { relaxed: false });
  }
  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value)) out[key] = toBson(item);
  return out;
}

function canonicalDouble(value: number): string {
  if (Number.isNaN(value)) return 'NaN';
  if (value === Infinity) return 'Infinity';
  if (value === -Infinity) return '-Infinity';
  if (Object.is(value, -0)) return '-0.0';
  return Number.isInteger(value) && Math.abs(value) < 1e21 ? `${value}.0` : String(value);
}

/**
 * BSON values from the driver -> canonical Extended JSON tree.
 *
 * Every value carries its type: int32 5, int64 5 and double 5.0 are three different things, and
 * `undefined` is not `null`. (The stock serializer writes `undefined` as `null`, which would hide
 * exactly the kind of difference this tool looks for.)
 */
export function toCanonical(value: unknown): Json {
  if (value === undefined) return { $undefined: true };
  if (value === null) return null;
  switch (typeof value) {
    case 'string':
    case 'boolean':
      return value;
    case 'number':
      return Number.isInteger(value) && value <= INT32_MAX && value >= INT32_MIN && !Object.is(value, -0)
        ? { $numberInt: String(value) }
        : { $numberDouble: canonicalDouble(value) };
    case 'bigint':
      return { $numberLong: value.toString() };
    case 'object':
      break;
    default:
      return String(value);
  }
  if (Array.isArray(value)) return value.map(toCanonical);
  if (value instanceof Date) {
    const time = value.getTime();
    return { $date: { $numberLong: Number.isNaN(time) ? '0' : String(time) } };
  }
  if (value instanceof RegExp) {
    return { $regularExpression: { pattern: value.source, options: value.flags } };
  }
  if (value instanceof Uint8Array) {
    return { $binary: { base64: Buffer.from(value).toString('base64'), subType: '00' } };
  }
  const bsonType = (value as { _bsontype?: unknown })._bsontype;
  if (typeof bsonType === 'string') {
    if (bsonType === 'Double') return { $numberDouble: canonicalDouble((value as Double).value) };
    if (bsonType === 'DBRef') {
      const ref = value as { collection: string; oid: unknown; db?: string; fields?: Record<string, unknown> };
      const out: JsonObject = { $ref: ref.collection, $id: toCanonical(ref.oid) };
      if (ref.db) out.$db = ref.db;
      for (const [key, item] of Object.entries(ref.fields ?? {})) out[key] = toCanonical(item);
      return out;
    }
    if (bsonType === 'Code') {
      const code = value as { code: string; scope?: Record<string, unknown> | null };
      return code.scope ? { $code: code.code, $scope: toCanonical(code.scope) } : { $code: code.code };
    }
    return EJSON.serialize(value, { relaxed: false }) as Json;
  }
  const out: JsonObject = {};
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) out[key] = toCanonical(item);
  return out;
}

/**
 * Text form used to test two values for equality. Object keys are sorted, so the order of fields
 * in a document does not matter; array order does.
 */
export function stableString(value: Json): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableString).join(',')}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${stableString(value[key] as Json)}`).join(',')}}`;
}

/** Reads a dotted path. Arrays on the way are traversed element by element, as the server does. */
export function getPath(document: Json, path: string): Json | undefined {
  let current: Json | undefined = document;
  for (const part of path.split('.')) {
    if (current === undefined || current === null) return undefined;
    if (Array.isArray(current)) {
      const index = /^\d+$/.test(part) ? Number(part) : -1;
      if (index >= 0) {
        current = current[index];
      } else {
        const values: Json[] = [];
        for (const item of current) {
          const inner = isObject(item) && !isEjsonWrapper(item) ? item[part] : undefined;
          if (inner !== undefined) values.push(inner);
        }
        current = values.length > 0 ? values : undefined;
      }
    } else if (isObject(current) && !isEjsonWrapper(current)) {
      current = current[part];
    } else {
      return undefined;
    }
  }
  return current;
}
