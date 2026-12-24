import { STATUS_LABELS, type DisplayStatus, type RuleSeverity, type StatusCounts } from '@queryparity/shared';
import { useEffect, useRef, type ButtonHTMLAttributes, type ReactNode, type SelectHTMLAttributes } from 'react';

// ---------------------------------------------------------------------------
// Formatting
// ---------------------------------------------------------------------------

const numberFormat = new Intl.NumberFormat('en-US');

export function formatCount(value: number): string {
  return numberFormat.format(value);
}

export function plural(count: number, noun: string, many = `${noun}s`): string {
  return `${formatCount(count)} ${count === 1 ? noun : many}`;
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value >= 100 ? value.toFixed(0) : value.toFixed(1)} ${units[unit]}`;
}

const dateTimeFormat = new Intl.DateTimeFormat(undefined, {
  year: 'numeric',
  month: 'short',
  day: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
});

export function formatDateTime(value: string | null | undefined): string {
  if (!value) return '';
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : dateTimeFormat.format(date);
}

export function formatDuration(milliseconds: number): string {
  if (milliseconds < 1000) return `${Math.round(milliseconds)} ms`;
  const seconds = milliseconds / 1000;
  if (seconds < 60) return `${seconds.toFixed(seconds < 10 ? 1 : 0)} s`;
  const minutes = Math.floor(seconds / 60);
  return `${minutes} min ${Math.round(seconds - minutes * 60)} s`;
}

export function cx(...parts: (string | false | null | undefined)[]): string {
  return parts.filter(Boolean).join(' ');
}

// ---------------------------------------------------------------------------
// Buttons and fields
// ---------------------------------------------------------------------------

type ButtonKind = 'primary' | 'quiet' | 'ghost' | 'danger' | 'deck' | 'deck-primary';

const BUTTON_KINDS: Record<ButtonKind, string> = {
  primary: 'bg-ink text-white hover:bg-[#2a3747] disabled:bg-ink-3',
  quiet: 'bg-surface text-ink border border-line hover:border-ink-3 disabled:text-ink-3 disabled:hover:border-line',
  ghost: 'text-ink-2 hover:bg-sunk hover:text-ink disabled:text-ink-3 disabled:hover:bg-transparent',
  danger: 'bg-mismatch text-white hover:bg-[#a82816] disabled:opacity-50',
  deck: 'text-deck-ink border border-deck-line hover:border-deck-ink-2 hover:bg-deck-2 disabled:text-deck-ink-2 disabled:hover:bg-transparent disabled:hover:border-deck-line',
  'deck-primary': 'bg-white text-ink hover:bg-[#dfe6ee] disabled:bg-deck-line disabled:text-deck-ink-2',
};

interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  kind?: ButtonKind;
  size?: 'sm' | 'md';
}

export function Button({ kind = 'quiet', size = 'md', className, type = 'button', ...rest }: ButtonProps) {
  return (
    <button
      type={type}
      className={cx(
        'inline-flex items-center justify-center gap-1.5 rounded-md font-medium whitespace-nowrap transition-colors',
        size === 'sm' ? 'h-7 px-2.5 text-[12.5px]' : 'h-9 px-3.5 text-[13.5px]',
        BUTTON_KINDS[kind],
        className,
      )}
      {...rest}
    />
  );
}

export function Select({ className, children, ...rest }: SelectHTMLAttributes<HTMLSelectElement>) {
  return (
    <select
      className={cx(
        'h-8 max-w-full rounded-md border border-line bg-surface pl-2.5 pr-7 text-[13px] hover:border-ink-3',
        className,
      )}
      {...rest}
    >
      {children}
    </select>
  );
}

export function Toggle(props: { checked: boolean; onChange: (checked: boolean) => void; children: ReactNode }) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={props.checked}
      onClick={() => props.onChange(!props.checked)}
      className={cx(
        'inline-flex h-8 items-center gap-2 rounded-md border px-2.5 text-[13px] transition-colors',
        props.checked ? 'border-ink bg-ink text-white' : 'border-line bg-surface text-ink-2 hover:border-ink-3',
      )}
    >
      <span
        aria-hidden
        className={cx(
          'relative h-3.5 w-6 rounded-full transition-colors',
          props.checked ? 'bg-white/30' : 'bg-line',
        )}
      >
        <span
          className={cx(
            'absolute top-0.5 h-2.5 w-2.5 rounded-full bg-white transition-[left]',
            props.checked ? 'left-3' : 'left-0.5 bg-ink-3',
          )}
        />
      </span>
      {props.children}
    </button>
  );
}

export function Spinner({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 16 16" className={cx('h-3.5 w-3.5 animate-spin', className)} aria-hidden>
      <circle cx="8" cy="8" r="6" fill="none" stroke="currentColor" strokeOpacity="0.25" strokeWidth="2" />
      <path d="M14 8a6 6 0 0 0-6-6" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
    </svg>
  );
}

// ---------------------------------------------------------------------------
// Status
// ---------------------------------------------------------------------------

export const STATUS_ORDER: DisplayStatus[] = ['mismatch', 'error', 'inconclusive', 'skipped', 'match', 'untested'];

const STATUS_TEXT: Record<DisplayStatus, string> = {
  match: 'text-match',
  mismatch: 'text-mismatch',
  inconclusive: 'text-inconclusive',
  error: 'text-error',
  skipped: 'text-skipped',
  untested: 'text-ink-3',
};

const STATUS_SOFT: Record<DisplayStatus, string> = {
  match: 'bg-match-soft',
  mismatch: 'bg-mismatch-soft',
  inconclusive: 'bg-inconclusive-soft',
  error: 'bg-error-soft',
  skipped: 'bg-skipped-soft',
  untested: 'bg-transparent',
};

export const STATUS_FILL: Record<DisplayStatus, string> = {
  match: 'bg-match',
  mismatch: 'bg-mismatch',
  inconclusive: 'bg-inconclusive',
  error: 'bg-error',
  skipped: 'bg-skipped',
  untested: 'bg-untested',
};

/** One glyph per status, so the status reads without colour. */
export function StatusGlyph({ status, className }: { status: DisplayStatus; className?: string }) {
  const common = { fill: 'none', stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round' as const };
  return (
    <svg viewBox="0 0 14 14" className={cx('h-3.5 w-3.5 shrink-0', className)} aria-hidden>
      {status === 'match' && <path d="M3 7.4l2.6 2.6L11 4.4" {...common} strokeLinejoin="round" />}
      {status === 'mismatch' && <path d="M3 5h8M3 9h8M9.5 2.5l-5 9" {...common} />}
      {status === 'inconclusive' && (
        <>
          <path d="M4.6 5.2a2.4 2.4 0 1 1 3.6 2.1c-.8.5-1.2.9-1.2 1.7" {...common} />
          <circle cx="7" cy="11.3" r="0.9" fill="currentColor" />
        </>
      )}
      {status === 'error' && (
        <>
          <path d="M7 2.6v5.6" {...common} />
          <circle cx="7" cy="11" r="0.95" fill="currentColor" />
        </>
      )}
      {status === 'skipped' && <path d="M3 7h8" {...common} />}
      {status === 'untested' && <circle cx="7" cy="7" r="3.6" {...common} strokeWidth={1.5} />}
    </svg>
  );
}

export function StatusBadge({ status, label }: { status: DisplayStatus; label?: string }) {
  return (
    <span
      className={cx(
        'inline-flex h-6 items-center gap-1 rounded-[5px] pl-1.5 pr-2 text-[12.5px] font-semibold whitespace-nowrap',
        STATUS_TEXT[status],
        STATUS_SOFT[status],
      )}
    >
      <StatusGlyph status={status} />
      {label ?? STATUS_LABELS[status]}
    </span>
  );
}

/** Proportional strip of the statuses of a set of queries. */
export function StatusStrip(props: { counts: StatusCounts; total: number; className?: string; live?: boolean }) {
  const { counts, total } = props;
  const tested = counts.match + counts.mismatch + counts.inconclusive + counts.error + counts.skipped;
  const untested = Math.max(0, total - tested);
  const parts: [DisplayStatus, number][] = [
    ['mismatch', counts.mismatch],
    ['error', counts.error],
    ['inconclusive', counts.inconclusive],
    ['skipped', counts.skipped],
    ['match', counts.match],
    ['untested', untested],
  ];
  const title = parts
    .filter(([, count]) => count > 0)
    .map(([status, count]) => `${formatCount(count)} ${STATUS_LABELS[status].toLowerCase()}`)
    .join(', ');
  return (
    <span
      role="img"
      aria-label={title}
      title={title}
      className={cx('flex h-1.5 overflow-hidden rounded-full bg-line-2', props.className)}
    >
      {total > 0 &&
        parts.map(([status, count]) =>
          count > 0 ? (
            <span
              key={status}
              className={cx(status === 'untested' ? 'bg-line' : STATUS_FILL[status], props.live && status !== 'untested' && 'bar-live')}
              style={{ width: `${(count / total) * 100}%`, minWidth: 2 }}
            />
          ) : null,
        )}
    </span>
  );
}

const SEVERITY_TEXT: Record<RuleSeverity, string> = {
  high: 'text-risk-high',
  medium: 'text-risk-medium',
  low: 'text-risk-low',
};

export function RiskFlag({ severity, className }: { severity: RuleSeverity; className?: string }) {
  return (
    <svg viewBox="0 0 14 14" className={cx('h-3.5 w-3.5 shrink-0', SEVERITY_TEXT[severity], className)} aria-hidden>
      <path d="M3 12.5v-11" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" fill="none" />
      <path d="M3 2.2h7.6L8.8 5l1.8 2.8H3z" fill="currentColor" />
    </svg>
  );
}

export function severityTextClass(severity: RuleSeverity): string {
  return SEVERITY_TEXT[severity];
}

// ---------------------------------------------------------------------------
// Dialog
// ---------------------------------------------------------------------------

interface DialogProps {
  open: boolean;
  onClose: () => void;
  title: string;
  children: ReactNode;
  footer?: ReactNode;
  /** `side` docks the dialog to the right edge as a full-height panel. */
  layout?: 'center' | 'side';
  width?: number;
}

/** Modal built on the native dialog element: focus trapping and Escape come with it. */
export function Dialog({ open, onClose, title, children, footer, layout = 'center', width = 520 }: DialogProps) {
  const ref = useRef<HTMLDialogElement>(null);

  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    if (open && !dialog.open) dialog.showModal();
    if (!open && dialog.open) dialog.close();
  }, [open]);

  if (!open) return null;
  return (
    <dialog
      ref={ref}
      onClose={onClose}
      onCancel={onClose}
      onMouseDown={(event) => {
        if (event.target === ref.current) onClose();
      }}
      aria-label={title}
      className={cx(
        'bg-surface p-0 text-ink shadow-2xl',
        layout === 'center'
          ? 'm-auto max-h-[calc(100vh-48px)] rounded-xl'
          : 'mr-0 ml-auto h-screen max-h-screen rounded-none',
      )}
      style={{ width: `min(${width}px, calc(100vw - ${layout === 'center' ? 32 : 0}px))`, maxWidth: 'none' }}
    >
      <div className={cx('flex flex-col', layout === 'side' ? 'h-screen' : 'max-h-[calc(100vh-48px)]')}>
        <header className="flex items-start justify-between gap-4 border-b border-line-2 px-5 py-4">
          <h2 className="display text-[17px] leading-tight">{title}</h2>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close"
            className="-mr-1.5 -mt-1 flex h-7 w-7 items-center justify-center rounded-md text-ink-3 hover:bg-sunk hover:text-ink"
          >
            <svg viewBox="0 0 14 14" className="h-3.5 w-3.5" aria-hidden>
              <path d="M2.5 2.5l9 9M11.5 2.5l-9 9" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
            </svg>
          </button>
        </header>
        <div className="scroll-thin min-h-0 flex-1 overflow-y-auto px-5 py-4">{children}</div>
        {footer && <footer className="flex items-center justify-end gap-2 border-t border-line-2 px-5 py-3.5">{footer}</footer>}
      </div>
    </dialog>
  );
}

export function Notice(props: { tone: 'error' | 'warning' | 'info'; children: ReactNode; className?: string }) {
  const tones = {
    error: 'border-mismatch/30 bg-mismatch-soft text-[#7d1c10]',
    warning: 'border-inconclusive/30 bg-inconclusive-soft text-[#5e3d00]',
    info: 'border-line bg-sunk text-ink-2',
  };
  return (
    <div role={props.tone === 'error' ? 'alert' : 'status'} className={cx('rounded-md border px-3 py-2 text-[13px]', tones[props.tone], props.className)}>
      {props.children}
    </div>
  );
}

export function FieldLabel(props: { label: string; hint?: string; children: ReactNode }) {
  return (
    <label className="block">
      <span className="mb-1 flex items-baseline justify-between gap-3">
        <span className="text-[12.5px] font-semibold text-ink">{props.label}</span>
        {props.hint && <span className="text-[12px] text-ink-3">{props.hint}</span>}
      </span>
      {props.children}
    </label>
  );
}

export const INPUT_CLASS =
  'h-9 w-full rounded-md border border-line bg-surface px-2.5 text-[13.5px] placeholder:text-ink-3 hover:border-ink-3';
