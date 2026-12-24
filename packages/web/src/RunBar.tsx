import { STATUS_LABELS, type RunInfo, type TestStatus } from '@queryparity/shared';
import { Button, cx, formatCount, plural, Spinner, StatusGlyph, StatusStrip } from './ui.tsx';

const ORDER: TestStatus[] = ['mismatch', 'error', 'inconclusive', 'skipped', 'match'];

const TEXT: Record<TestStatus, string> = {
  match: 'text-match',
  mismatch: 'text-mismatch',
  inconclusive: 'text-inconclusive',
  error: 'text-error',
  skipped: 'text-skipped',
};

interface RunBarProps {
  run: RunInfo;
  onControl: (action: 'pause' | 'resume' | 'cancel') => void;
  pending: boolean;
  onDismiss: () => void;
  onExport: () => void;
  onShow: (status: TestStatus) => void;
}

/** Progress of the comparison in hand, docked at the bottom while it runs and until dismissed. */
export function RunBar({ run, onControl, pending, onDismiss, onExport, onShow }: RunBarProps) {
  const active = run.state === 'running' || run.state === 'paused';
  const heading =
    run.state === 'running'
      ? 'Comparing'
      : run.state === 'paused'
        ? 'Paused'
        : run.state === 'cancelled'
          ? 'Cancelled'
          : 'Comparison finished';
  const percent = run.total > 0 ? Math.floor((run.completed / run.total) * 100) : 100;

  return (
    <section
      aria-label="Comparison progress"
      className="sticky bottom-0 z-30 border-t border-line bg-surface/95 px-5 py-3 shadow-[0_-6px_20px_-12px_rgb(23_32_43/0.35)] backdrop-blur"
    >
      <div className="mx-auto flex max-w-[1680px] flex-wrap items-center gap-x-5 gap-y-2">
        <div className="min-w-[230px]">
          <p className="flex items-center gap-2 text-[14px] font-semibold" role="status" aria-live="polite">
            {run.state === 'running' && <Spinner />}
            <span className="display">{heading}</span>
            <span className="num font-normal text-ink-2">
              {formatCount(run.completed)} of {formatCount(run.total)}
              {active && ` · ${percent}%`}
            </span>
          </p>
          <p className="truncate text-[12.5px] text-ink-3">
            {run.scopeLabel} · {run.sourceVersion} → {run.targetVersion}
            {run.state === 'cancelled' && run.cancelledRemaining > 0 && ` · ${plural(run.cancelledRemaining, 'query', 'queries')} not run`}
          </p>
        </div>

        <div className="min-w-[200px] flex-1">
          <StatusStrip counts={run.counts} total={run.total} live={run.state === 'running'} className="h-2.5" />
          <div className="mt-1.5 flex flex-wrap gap-x-4 gap-y-0.5">
            {ORDER.map((status) => (
              <button
                key={status}
                type="button"
                disabled={run.counts[status] === 0}
                onClick={() => onShow(status)}
                title={run.counts[status] > 0 ? `Show the patterns with ${STATUS_LABELS[status].toLowerCase()} results` : undefined}
                className={cx(
                  'flex items-center gap-1 rounded text-[12.5px]',
                  run.counts[status] > 0 ? cx(TEXT[status], 'font-semibold hover:underline') : 'text-ink-3',
                )}
              >
                <StatusGlyph status={status} />
                <span className="num">{formatCount(run.counts[status])}</span>
                <span className="font-normal">{STATUS_LABELS[status].toLowerCase()}</span>
              </button>
            ))}
          </div>
        </div>

        <div className="flex items-center gap-2">
          {active ? (
            <>
              {run.state === 'running' ? (
                <Button onClick={() => onControl('pause')} disabled={pending}>
                  Pause
                </Button>
              ) : (
                <Button kind="primary" onClick={() => onControl('resume')} disabled={pending}>
                  Resume
                </Button>
              )}
              <Button onClick={() => onControl('cancel')} disabled={pending}>
                Cancel run
              </Button>
            </>
          ) : (
            <>
              <Button onClick={onExport}>Export report</Button>
              <Button kind="ghost" onClick={onDismiss}>
                Dismiss
              </Button>
            </>
          )}
        </div>
      </div>
    </section>
  );
}
