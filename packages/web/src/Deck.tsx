import type { ClusterInfo, ClusterRole, ConnectionsState, ParseProgress, RunInfo, UploadInfo } from '@queryparity/shared';
import { useRef, type ReactNode } from 'react';
import { Button, cx, formatBytes, formatCount, formatDateTime, plural, Spinner } from './ui.tsx';

// ---------------------------------------------------------------------------
// Log manager
// ---------------------------------------------------------------------------

const ACCEPT = '.log,.gz,.zip,.tgz,.txt,.json';

function uploadLabel(upload: UploadInfo): string {
  const state =
    upload.status === 'parsed'
      ? plural(upload.stats?.patterns ?? 0, 'pattern')
      : upload.status === 'parsing'
        ? 'processing…'
        : upload.status === 'failed'
          ? 'failed'
          : 'not processed yet';
  return `${upload.name} · ${formatBytes(upload.sizeBytes)} · ${state}`;
}

interface LogBarProps {
  uploads: UploadInfo[];
  selected: UploadInfo | null;
  onSelect: (id: number) => void;
  onUpload: (file: File) => void;
  uploading: number | null;
  onProcess: () => void;
  onClear: () => void;
  onOpenRules: () => void;
  parsing: ParseProgress | undefined;
  busy: boolean;
}

export function LogBar(props: LogBarProps) {
  const input = useRef<HTMLInputElement>(null);
  const { selected, parsing } = props;
  const isParsing = selected?.status === 'parsing';
  const fraction = parsing && parsing.totalBytes > 0 ? Math.min(1, parsing.bytesRead / parsing.totalBytes) : 0;

  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
      <label className="flex min-w-0 flex-1 items-center gap-2.5" style={{ flexBasis: 320 }}>
        <span className="eyebrow shrink-0 text-deck-ink-2">Log</span>
        <select
          value={selected?.id ?? ''}
          onChange={(event) => props.onSelect(Number(event.target.value))}
          disabled={props.uploads.length === 0}
          className="h-9 min-w-0 flex-1 rounded-md border border-deck-line bg-deck-2 pl-2.5 pr-7 text-[13.5px] text-deck-ink hover:border-deck-ink-2 disabled:text-deck-ink-2"
        >
          {props.uploads.length === 0 && <option value="">No log uploaded yet</option>}
          {props.uploads.map((upload) => (
            <option key={upload.id} value={upload.id}>
              {uploadLabel(upload)}
            </option>
          ))}
        </select>
      </label>

      <input
        ref={input}
        type="file"
        accept={ACCEPT}
        className="hidden"
        onChange={(event) => {
          const file = event.target.files?.[0];
          if (file) props.onUpload(file);
          event.target.value = '';
        }}
      />
      <Button kind="deck" onClick={() => input.current?.click()} disabled={props.uploading !== null}>
        {props.uploading !== null ? (
          <>
            <Spinner /> Uploading {Math.round(props.uploading * 100)}%
          </>
        ) : (
          'Upload a log'
        )}
      </Button>
      <Button
        kind={selected?.status === 'uploaded' ? 'deck-primary' : 'deck'}
        onClick={props.onProcess}
        disabled={!selected || isParsing || props.busy}
        title={props.busy ? 'A comparison is running on this log' : undefined}
      >
        {isParsing ? (
          <>
            <Spinner /> Processing
          </>
        ) : selected && selected.status !== 'uploaded' ? (
          'Process again'
        ) : (
          'Process log'
        )}
      </Button>
      <Button kind="deck" onClick={props.onClear} disabled={props.uploads.length === 0}>
        Clear all logs
      </Button>
      <span className="hidden h-5 w-px bg-deck-line sm:block" aria-hidden />
      <Button kind="deck" onClick={props.onOpenRules}>
        Risk rules
      </Button>

      {isParsing && (
        <div className="basis-full" role="status" aria-live="polite">
          <div className="h-1 overflow-hidden rounded-full bg-deck-line">
            <div className="bar-live h-full rounded-full bg-deck-ink transition-[width] duration-300" style={{ width: `${Math.max(2, fraction * 100)}%` }} />
          </div>
          <p className="mt-1.5 text-[12.5px] text-deck-ink-2">
            {parsing ? (
              <>
                Reading <span className="mono text-deck-ink">{parsing.currentFile ?? selected.name}</span> ·{' '}
                {Math.round(fraction * 100)}% · {plural(parsing.lines, 'line')} read, {plural(parsing.extracted, 'application query', 'application queries')} found
              </>
            ) : (
              'Starting…'
            )}
          </p>
        </div>
      )}
      {selected?.status === 'failed' && (
        <p className="basis-full text-[13px] text-[#ffb4a6]" role="alert">
          This log could not be processed: {selected.error ?? 'unknown error'}
        </p>
      )}
    </div>
  );
}

/** One-line account of what processing kept and left out. */
export function ParseSummary({ upload }: { upload: UploadInfo }) {
  const stats = upload.stats;
  if (!stats) return null;
  const parts: ReactNode[] = [
    <span key="q">
      <strong className="font-semibold text-ink">{formatCount(stats.extracted)}</strong> application{' '}
      {stats.extracted === 1 ? 'query' : 'queries'} in <strong className="font-semibold text-ink">{plural(stats.patterns, 'pattern')}</strong>
    </span>,
    <span key="v">{plural(stats.valueSets, 'distinct value set')}</span>,
  ];
  if (stats.excludedInternal > 0) parts.push(<span key="i">{plural(stats.excludedInternal, 'internal operation')} left out</span>);
  if (stats.getMoreMerged > 0) parts.push(<span key="g">{plural(stats.getMoreMerged, 'getMore')} folded into their query</span>);
  if (stats.notReplayable > 0) parts.push(<span key="n">{formatCount(stats.notReplayable)} not replayable</span>);
  if (stats.unparseable > 0) parts.push(<span key="u">{plural(stats.unparseable, 'unreadable line')}</span>);
  return (
    <p className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[13px] text-ink-2">
      {parts.map((part, index) => (
        <span key={index} className="flex items-center gap-2">
          {index > 0 && <span className="text-line" aria-hidden>/</span>}
          {part}
        </span>
      ))}
      {stats.firstTimestamp && stats.lastTimestamp && (
        <span className="flex items-center gap-2">
          <span className="text-line" aria-hidden>/</span>
          logged {formatDateTime(stats.firstTimestamp)} to {formatDateTime(stats.lastTimestamp)}
        </span>
      )}
    </p>
  );
}

// ---------------------------------------------------------------------------
// The two tracks: source and target cluster
// ---------------------------------------------------------------------------

const ROLE_STYLE: Record<ClusterRole, { label: string; text: string; bg: string; border: string }> = {
  source: { label: 'Source', text: 'text-source-lit', bg: 'bg-source-lit', border: 'border-source-lit' },
  target: { label: 'Target', text: 'text-target-lit', bg: 'bg-target-lit', border: 'border-target-lit' },
};

function Track(props: {
  cluster: ClusterInfo;
  caption: string;
  locked: boolean;
  onConnect: () => void;
  onDisconnect: () => void;
}) {
  const { cluster } = props;
  const style = ROLE_STYLE[cluster.role];
  const rail = cx('h-[3px] rounded-full', cluster.connected ? style.bg : 'bg-deck-line');
  return (
    <div className="flex h-[52px] items-center gap-3">
      <div className="w-[68px] shrink-0">
        <div className={cx('eyebrow', style.text)}>{style.label}</div>
        <div className="text-[11.5px] leading-tight text-deck-ink-2">{props.caption}</div>
      </div>
      <span
        aria-hidden
        className={cx('h-3.5 w-3.5 shrink-0 rounded-full border-[3px]', style.border, cluster.connected ? style.bg : 'bg-deck')}
      />
      <span aria-hidden className={cx(rail, 'w-4 shrink-0')} />
      {cluster.connected ? (
        <>
          <span className="display num shrink-0 text-[24px] leading-none text-white" title="Server version reported by the cluster">
            {cluster.version}
          </span>
          <span aria-hidden className={cx(rail, 'hidden w-4 shrink-0 sm:block')} />
          <span className="mono hidden min-w-0 shrink truncate text-[12px] text-deck-ink-2 sm:block" title={cluster.hosts.join(', ')}>
            {cluster.hosts[0]}
            {cluster.hosts.length > 1 && ` +${cluster.hosts.length - 1}`}
          </span>
          <span aria-hidden className={cx(rail, 'min-w-4 flex-1')} />
          <Button kind="deck" size="sm" onClick={props.onDisconnect} disabled={props.locked} title={props.locked ? 'A comparison is running' : undefined}>
            Disconnect
          </Button>
        </>
      ) : (
        <>
          <span className="shrink-0 text-[13.5px] text-deck-ink-2">Not connected</span>
          <span aria-hidden className="h-0 min-w-4 flex-1 border-t-[3px] border-dotted border-deck-line" />
          <Button kind="deck-primary" size="sm" onClick={props.onConnect}>
            Connect
          </Button>
        </>
      )}
      <span aria-hidden className={cx(rail, 'hidden w-3 shrink-0 md:block')} />
    </div>
  );
}

/** Where the two tracks meet: the place comparisons are launched from. */
function Junction({ source, target, live }: { source: boolean; target: boolean; live: boolean }) {
  const idle = 'var(--color-deck-line)';
  return (
    <svg width="44" height="104" viewBox="0 0 44 104" className="hidden shrink-0 md:block" aria-hidden>
      <path d="M0 26 C 22 26, 20 52, 44 52" fill="none" stroke={source ? 'var(--color-source-lit)' : idle} strokeWidth="3" strokeLinecap="round" className={cx(live && 'track-live')} />
      <path d="M0 78 C 22 78, 20 52, 44 52" fill="none" stroke={target ? 'var(--color-target-lit)' : idle} strokeWidth="3" strokeLinecap="round" className={cx(live && 'track-live')} />
    </svg>
  );
}

interface TracksProps {
  connections: ConnectionsState;
  run: RunInfo | null;
  onConnect: (role: ClusterRole) => void;
  onDisconnect: (role: ClusterRole) => void;
  /** Why "Test all" cannot be used right now, if it cannot. */
  blocked: string | null;
  replayable: number | null;
  onTestAll: () => void;
  onExport: () => void;
  canExport: boolean;
}

export function Tracks(props: TracksProps) {
  const { connections, run } = props;
  const live = run?.state === 'running';
  const locked = run?.state === 'running' || run?.state === 'paused';
  return (
    <div>
      <div className="flex flex-col md:flex-row md:items-center">
        <div className="min-w-0 flex-1">
          <Track
            cluster={connections.source}
            caption="current"
            locked={locked}
            onConnect={() => props.onConnect('source')}
            onDisconnect={() => props.onDisconnect('source')}
          />
          <Track
            cluster={connections.target}
            caption="upgrade"
            locked={locked}
            onConnect={() => props.onConnect('target')}
            onDisconnect={() => props.onDisconnect('target')}
          />
        </div>
        <Junction source={connections.source.connected} target={connections.target.connected} live={live} />
        <div className="mt-1.5 flex shrink-0 gap-2 md:mt-0 md:w-[190px] md:flex-col md:pl-3">
          <Button kind="deck-primary" onClick={props.onTestAll} disabled={props.blocked !== null} className="w-full">
            Test all
            {props.replayable !== null && props.blocked === null && (
              <span className="num font-normal text-ink-2">{formatCount(props.replayable)}</span>
            )}
          </Button>
          <Button kind="deck" onClick={props.onExport} disabled={!props.canExport} className="w-full">
            Export report
          </Button>
        </div>
      </div>
      {props.blocked && <p className="mt-1 text-right text-[12.5px] text-deck-ink-2">{props.blocked}</p>}
      {connections.warnings.map((warning) => (
        <p key={warning.code} role="alert" className="mt-2 flex items-start gap-2 rounded-md border border-[#6b5620] bg-[#3a3016] px-3 py-2 text-[13px] text-[#f4dc9a]">
          <svg viewBox="0 0 14 14" className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden>
            <path d="M7 1.6l5.8 10.4H1.2z" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinejoin="round" />
            <path d="M7 5.6v3M7 10.2v.2" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
          </svg>
          {warning.message}
        </p>
      ))}
    </div>
  );
}
