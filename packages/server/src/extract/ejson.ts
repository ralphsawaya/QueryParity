import { createHash } from 'node:crypto';
import { isEjsonWrapper, isJsonObject, type Json } from '@queryparity/shared';

export type JsonObject = { [key: string]: Json };

export { isEjsonWrapper };

export function isObject(value: Json | undefined): value is JsonObject {
  return isJsonObject(value);
}

/** A document or operator object, as opposed to a scalar BSON value. */
export function isPlainObject(value: Json | undefined): value is JsonObject {
  return isObject(value) && !isEjsonWrapper(value);
}

/** True when every key starts with `$`, as in `{ $gte: 1, $lt: 5 }`. */
export function isOperatorObject(value: Json | undefined): value is JsonObject {
  if (!isPlainObject(value)) return false;
  const keys = Object.keys(value);
  return keys.length > 0 && keys.every((key) => key.startsWith('$'));
}

export function isNumeric(value: Json | undefined): boolean {
  if (typeof value === 'number') return true;
  if (!isEjsonWrapper(value)) return false;
  const key = Object.keys(value)[0];
  return key === '$numberInt' || key === '$numberLong' || key === '$numberDouble' || key === '$numberDecimal';
}

/** BSON type of an Extended JSON value, using the `$type` aliases of the query language. */
export function bsonTypeOf(value: Json | undefined): string {
  if (value === null || value === undefined) return 'null';
  if (typeof value === 'boolean') return 'bool';
  if (typeof value === 'string') return 'string';
  if (typeof value === 'number') return Number.isInteger(value) ? 'int' : 'double';
  if (Array.isArray(value)) return 'array';
  if (!isEjsonWrapper(value)) return 'object';
  switch (Object.keys(value)[0]) {
    case '$oid':
      return 'objectId';
    case '$date':
      return 'date';
    case '$numberLong':
      return 'long';
    case '$numberInt':
      return 'int';
    case '$numberDouble':
      return 'double';
    case '$numberDecimal':
      return 'decimal';
    case '$binary':
    case '$uuid':
      return 'binData';
    case '$regularExpression':
      return 'regex';
    case '$timestamp':
      return 'timestamp';
    case '$minKey':
      return 'minKey';
    case '$maxKey':
      return 'maxKey';
    case '$undefined':
      return 'undefined';
    case '$symbol':
      return 'symbol';
    case '$code':
      return 'javascript';
    case '$dbPointer':
      return 'dbPointer';
    default:
      return 'object';
  }
}

/** Reads a number that may be plain or wrapped (`$numberLong`, `$numberDouble`, ...). */
export function toNumber(value: Json | undefined): number | null {
  if (typeof value === 'number') return value;
  if (isEjsonWrapper(value)) {
    const inner = Object.values(value)[0];
    if (typeof inner === 'string' && isNumeric(value)) {
      const parsed = Number(inner);
      return Number.isNaN(parsed) ? null : parsed;
    }
  }
  return null;
}

type ReviverContext = { source?: string } | undefined;

/**
 * Parses a log line without losing numeric type information.
 *
 * MongoDB logs are written in Relaxed Extended JSON, where int32, int64 and double all appear as
 * bare numbers. `JSON.parse` alone would turn `1.0` into `1` and round 64-bit integers, so the
 * source text of each number is inspected:
 *   - `1.0`, `1e3`          -> `{ "$numberDouble": "1.0" }` (an integer-valued double)
 *   - outside int32 range   -> `{ "$numberLong": "..." }`   (exact digits kept)
 *   - anything else         -> left as a plain number (int32, or a fractional double)
 */
export function parseLosslessJson(text: string): Json {
  const reviver = function (this: unknown, _key: string, value: unknown, context?: ReviverContext): unknown {
    if (typeof value !== 'number' || !Number.isInteger(value)) return value;
    const source = context?.source;
    if (source === undefined) return value;
    if (source.includes('.') || source.includes('e') || source.includes('E')) {
      return { $numberDouble: source };
    }
    if (value > 2147483647 || value < -2147483648) return { $numberLong: source };
    return value;
  };
  return JSON.parse(text, reviver as (key: string, value: unknown) => unknown) as Json;
}

export function sha(text: string): string {
  return createHash('sha256').update(text).digest('hex').slice(0, 32);
}

/** Deep check for a value anywhere in a tree. */
export function someValue(value: Json, test: (value: Json) => boolean): boolean {
  if (test(value)) return true;
  if (Array.isArray(value)) return value.some((item) => someValue(item, test));
  if (isObject(value)) return Object.values(value).some((item) => someValue(item, test));
  return false;
}

/** Deep check for an object key anywhere in a tree. */
export function someKey(value: Json, test: (key: string, value: Json) => boolean): boolean {
  if (Array.isArray(value)) return value.some((item) => someKey(item, test));
  if (isObject(value)) {
    for (const [key, item] of Object.entries(value)) {
      if (test(key, item) || someKey(item, test)) return true;
    }
  }
  return false;
}
