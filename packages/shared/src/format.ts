import { PLACEHOLDER_KEY, type Json } from './model.ts';

/**
 * Display of Extended JSON values in the notation MongoDB users know from the shell:
 * `ObjectId("...")`, `ISODate("...")`, `Long("...")`, and so on. Used by the UI and the report.
 */

type JsonObject = { [key: string]: Json };

/** Keys that mark an Extended JSON type wrapper, e.g. `{ "$oid": "..." }`. */
const WRAPPER_KEYS = new Set([
  '$oid',
  '$date',
  '$numberLong',
  '$numberInt',
  '$numberDouble',
  '$numberDecimal',
  '$binary',
  '$uuid',
  '$regularExpression',
  '$timestamp',
  '$minKey',
  '$maxKey',
  '$undefined',
  '$symbol',
  '$code',
  '$dbPointer',
]);

export function isJsonObject(value: Json | undefined): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

declare const wrapperBrand: unique symbol;
/** An object known to be a type wrapper. Branded so that a failed test does not rule out plain objects. */
export type EjsonWrapper = JsonObject & { readonly [wrapperBrand]: true };

/** True for a BSON value written as an Extended JSON wrapper (ObjectId, date, long, ...). */
export function isEjsonWrapper(value: Json | undefined): value is EjsonWrapper {
  if (!isJsonObject(value)) return false;
  const keys = Object.keys(value);
  if (keys.length === 0 || keys.length > 2) return false;
  const first = keys[0] as string;
  if (!WRAPPER_KEYS.has(first)) return false;
  if (keys.length === 2) return first === '$code' && keys[1] === '$scope';
  return true;
}

/** Marker stored in place of a value too large to keep in a result. */
export function isClipped(value: Json | undefined): value is { $clipped: string; $size: number } {
  return isJsonObject(value) && typeof value.$clipped === 'string' && typeof value.$size === 'number';
}

function quote(text: string): string {
  return JSON.stringify(text);
}

function isoDate(value: Json | undefined): string {
  if (typeof value === 'string') return value;
  const millis = isJsonObject(value) && typeof value.$numberLong === 'string' ? Number(value.$numberLong) : Number(value);
  const date = new Date(millis);
  return Number.isNaN(date.getTime()) ? String(millis) : date.toISOString();
}

function doubleText(text: string): string {
  return /^-?\d+$/.test(text) ? `${text}.0` : text;
}

/** Shell notation of a scalar Extended JSON wrapper. */
export function formatWrapper(value: JsonObject): string {
  const key = Object.keys(value)[0] as string;
  const inner = value[key] as Json;
  switch (key) {
    case '$oid':
      return `ObjectId(${quote(String(inner))})`;
    case '$date':
      return `ISODate(${quote(isoDate(inner))})`;
    case '$numberLong':
      return `Long(${quote(String(inner))})`;
    case '$numberInt':
      return String(inner);
    case '$numberDouble':
      return doubleText(String(inner));
    case '$numberDecimal':
      return `Decimal128(${quote(String(inner))})`;
    case '$uuid':
      return `UUID(${quote(String(inner))})`;
    case '$binary': {
      const binary = isJsonObject(inner) ? inner : {};
      const base64 = String(binary.base64 ?? '');
      const shown = base64.length > 48 ? `${base64.slice(0, 48)}…` : base64;
      return `BinData(${Number.parseInt(String(binary.subType ?? '0'), 16)}, ${quote(shown)})`;
    }
    case '$regularExpression': {
      const regex = isJsonObject(inner) ? inner : {};
      return `/${String(regex.pattern ?? '')}/${String(regex.options ?? '')}`;
    }
    case '$timestamp': {
      const stamp = isJsonObject(inner) ? inner : {};
      return `Timestamp({ t: ${String(stamp.t ?? 0)}, i: ${String(stamp.i ?? 0)} })`;
    }
    case '$minKey':
      return 'MinKey()';
    case '$maxKey':
      return 'MaxKey()';
    case '$undefined':
      return 'undefined';
    case '$symbol':
      return `BSONSymbol(${quote(String(inner))})`;
    case '$code':
      return `Code(${quote(String(inner))})`;
    default:
      return JSON.stringify(value);
  }
}

/** Shell notation of a scalar: a primitive or a type wrapper. Null when the value is a container. */
export function formatScalar(value: Json): string | null {
  if (value === null) return 'null';
  if (typeof value === 'string') return quote(value);
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (Array.isArray(value)) return null;
  if (isClipped(value)) return `${value.$clipped} (${value.$size} characters)`;
  if (isPlaceholderObject(value)) return null;
  return isEjsonWrapper(value) ? formatWrapper(value) : null;
}

function isPlaceholderObject(value: JsonObject): boolean {
  return typeof value[PLACEHOLDER_KEY] === 'number' && Object.keys(value).length === 1;
}

export function formatKey(key: string): string {
  return /^[A-Za-z_$][\w$]*$/.test(key) ? key : quote(key);
}

export interface FormatOptions {
  /** Spaces per indentation level; 0 prints on one line. */
  indent?: number;
  /** Text shown for the placeholder of parameter `index` in a query shape. */
  placeholder?: (index: number) => string;
  /** Containers shorter than this are kept on one line even when indenting. */
  inlineWidth?: number;
}

/** Prints a whole Extended JSON tree in shell notation. */
export function formatShell(value: Json, options: FormatOptions = {}): string {
  const indent = options.indent ?? 0;
  const inlineWidth = options.inlineWidth ?? 60;

  const oneLine = (item: Json): string => {
    const scalar = formatScalar(item);
    if (scalar !== null) return scalar;
    if (Array.isArray(item)) return item.length === 0 ? '[]' : `[${item.map(oneLine).join(', ')}]`;
    const object = item as JsonObject;
    if (isPlaceholderObject(object)) {
      const index = object[PLACEHOLDER_KEY] as number;
      return options.placeholder ? options.placeholder(index) : `?${index + 1}`;
    }
    const entries = Object.entries(object);
    if (entries.length === 0) return '{}';
    return `{ ${entries.map(([key, inner]) => `${formatKey(key)}: ${oneLine(inner)}`).join(', ')} }`;
  };

  if (indent <= 0) return oneLine(value);

  const print = (item: Json, depth: number): string => {
    const flat = oneLine(item);
    const isContainer = formatScalar(item) === null && !(isJsonObject(item) && isPlaceholderObject(item));
    if (!isContainer || flat.length <= inlineWidth) return flat;
    const pad = ' '.repeat(indent * (depth + 1));
    const close = ' '.repeat(indent * depth);
    if (Array.isArray(item)) {
      return `[\n${item.map((inner) => `${pad}${print(inner, depth + 1)}`).join(',\n')}\n${close}]`;
    }
    const entries = Object.entries(item as JsonObject);
    return `{\n${entries.map(([key, inner]) => `${pad}${formatKey(key)}: ${print(inner, depth + 1)}`).join(',\n')}\n${close}}`;
  };
  return print(value, 0);
}
