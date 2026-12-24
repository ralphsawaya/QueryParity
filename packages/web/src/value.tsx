import { formatScalar, formatShell, isEjsonWrapper, isJsonObject, type Json } from '@queryparity/shared';
import { memo, useMemo, type ReactNode } from 'react';
import { cx } from './ui.tsx';

/**
 * Display of query values and documents in MongoDB shell notation, with light syntax tints.
 * The text comes from the shared formatter, so the UI and the exported report read the same.
 */

const TOKEN =
  /("(?:[^"\\]|\\.)*")|\b(ObjectId|ISODate|Long|Int32|Double|Decimal128|BinData|UUID|Timestamp|MinKey|MaxKey|Code|Symbol|DBPointer)\b|\b(true|false|null|undefined)\b|(-?\b\d+(?:\.\d+)?(?:[eE][+-]?\d+)?\b)|\u0001(\d+)\u0002/g;

/** Splits shell notation into tinted spans. `chip` renders the placeholder of a parameter. */
function tint(text: string, chip?: (index: number, key: number) => ReactNode): ReactNode[] {
  const out: ReactNode[] = [];
  let last = 0;
  let key = 0;
  for (const match of text.matchAll(TOKEN)) {
    const index = match.index;
    if (index > last) out.push(text.slice(last, index));
    const [whole, string, type, keyword, number, placeholder] = match;
    if (string !== undefined) out.push(<span key={key} className="tok-str">{string}</span>);
    else if (type !== undefined) out.push(<span key={key} className="tok-type">{type}</span>);
    else if (keyword !== undefined) out.push(<span key={key} className="tok-kw">{keyword}</span>);
    else if (number !== undefined) out.push(<span key={key} className="tok-num">{number}</span>);
    else if (placeholder !== undefined) out.push(chip ? chip(Number(placeholder), key) : whole);
    key += 1;
    last = index + whole.length;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}

/** A value or document printed over several lines. */
export const ShellBlock = memo(function ShellBlock(props: { value: Json; className?: string; inlineWidth?: number }) {
  const nodes = useMemo(
    () => tint(formatShell(props.value, { indent: 2, inlineWidth: props.inlineWidth ?? 72 })),
    [props.value, props.inlineWidth],
  );
  return <pre className={cx('m-0 whitespace-pre-wrap break-words leading-[1.55]', props.className)}>{nodes}</pre>;
});

/** A value printed on one line. */
export function ShellInline({ value, className }: { value: Json; className?: string }) {
  const nodes = useMemo(() => tint(formatShell(value)), [value]);
  return <span className={cx('mono', className)}>{nodes}</span>;
}

export function paramChipLabel(index: number): string {
  return `?${index + 1}`;
}

export function ParamChip(props: { index: number; active?: boolean; onHover?: (index: number | null) => void }) {
  return (
    <span
      onMouseEnter={() => props.onHover?.(props.index)}
      onMouseLeave={() => props.onHover?.(null)}
      className={cx(
        'mono inline-block rounded-[4px] px-1 font-semibold leading-[1.35] transition-colors',
        props.active ? 'bg-ink text-white' : 'bg-[#dde5f3] text-[#1f3f8f]',
      )}
    >
      {paramChipLabel(props.index)}
    </span>
  );
}

/** The query shape, printed once, with a chip wherever a value varies between executions. */
export const ShapeView = memo(function ShapeView(props: {
  shape: Json;
  active: number | null;
  onHover: (index: number | null) => void;
}) {
  const text = useMemo(
    () => formatShell(props.shape, { indent: 2, inlineWidth: 76, placeholder: (index) => `\u0001${index}\u0002` }),
    [props.shape],
  );
  const nodes = tint(text, (index, key) => (
    <ParamChip key={key} index={index} active={props.active === index} onHover={props.onHover} />
  ));
  return <pre className="m-0 whitespace-pre-wrap break-words leading-[1.7]">{nodes}</pre>;
});

/** Items of an array or fields of an object: what a collapsed cell announces. */
function sizeOf(value: Json): { label: string; container: boolean } {
  if (Array.isArray(value)) return { label: `${value.length}`, container: true };
  if (isJsonObject(value) && !isEjsonWrapper(value) && formatScalar(value) === null) {
    return { label: `${Object.keys(value).length}`, container: true };
  }
  return { label: '', container: false };
}

const PREVIEW_CHARS = 64;

/**
 * One value in a table cell. Scalars are shown whole; arrays and nested objects are collapsed
 * to a count and a short preview, and open in full on click.
 */
export const ValueCell = memo(function ValueCell(props: { value: Json; onInspect: (value: Json) => void }) {
  const { value } = props;
  const size = sizeOf(value);
  const text = useMemo(() => formatShell(value), [value]);
  if (!size.container) {
    if (text.length <= 140) return <span className="mono block truncate" title={text}>{tint(text)}</span>;
    return (
      <button type="button" onClick={() => props.onInspect(value)} className="mono block max-w-full truncate text-left hover:underline" title="Show the whole value">
        {tint(text.slice(0, 140))}…
      </button>
    );
  }
  const isArray = Array.isArray(value);
  const short = text.length <= PREVIEW_CHARS;
  return (
    <button
      type="button"
      onClick={() => props.onInspect(value)}
      title={isArray ? `Array of ${size.label}. Show all items` : `Object with ${size.label} fields. Show it in full`}
      className="group flex max-w-full items-center gap-1.5 text-left"
    >
      <span className="mono shrink-0 rounded-[4px] border border-line bg-sunk px-1 text-[11px] font-semibold text-ink-2 group-hover:border-ink-3">
        {isArray ? `[${size.label}]` : `{${size.label}}`}
      </span>
      <span className="mono truncate text-ink-2 group-hover:text-ink">
        {short ? tint(text) : <>{tint(text.slice(0, PREVIEW_CHARS))}<span className="tok-dim">…</span></>}
      </span>
    </button>
  );
});
