import type { ClusterRole, ConnectionsState, RunScope, TestStatus, UploadInfo } from '@queryparity/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useMemo, useState, type DragEvent, type ReactNode } from 'react';
import { api, errorText, uploadLog } from './api.ts';
import { LogBar, ParseSummary, Tracks } from './Deck.tsx';
import { ClearLogsDialog, ConnectDialog, ReportDialog, RulesDialog, TestAllDialog } from './Dialogs.tsx';
import { DEFAULT_RUN_OPTIONS, normalizeRunOptions, useDebounced, useLive, useStored } from './live.ts';
import type { TestActions } from './PatternPanel.tsx';
import { FilterBar, NO_FILTERS, PatternTable, toPatternFilters, type FilterState, type PatternSort } from './Patterns.tsx';
import { ResultPanel, type ResultTarget } from './ResultPanel.tsx';
import { RunBar } from './RunBar.tsx';
import { Button, cx, Notice } from './ui.tsx';

const EMPTY_CONNECTIONS: ConnectionsState = {
  source: { role: 'source', connected: false, hosts: [], version: null, versionArray: null, connectedAt: null },
  target: { role: 'target', connected: false, hosts: [], version: null, versionArray: null, connectedAt: null },
  warnings: [],
};

function EmptyState(props: { title: string; children: ReactNode; action?: ReactNode; onDropFile?: (file: File) => void }) {
  const [over, setOver] = useState(false);
  const drop = props.onDropFile;
  const handlers = drop
    ? {
        onDragOver: (event: DragEvent) => {
          event.preventDefault();
          setOver(true);
        },
        onDragLeave: () => setOver(false),
        onDrop: (event: DragEvent) => {
          event.preventDefault();
          setOver(false);
          const file = event.dataTransfer.files[0];
          if (file) drop(file);
        },
      }
    : {};
  return (
    <div
      {...handlers}
      className={cx(
        'flex min-h-0 flex-1 flex-col items-center justify-center rounded-xl border bg-surface px-6 py-12 text-center',
        drop ? 'border-dashed' : '',
        over ? 'border-ink bg-sunk' : 'border-line',
      )}
    >
      <h2 className="display text-[22px]">{props.title}</h2>
      <div className="mt-2 max-w-[620px] space-y-2 text-[14px] text-ink-2">{props.children}</div>
      {props.action && <div className="mt-5">{props.action}</div>}
    </div>
  );
}

export function App() {
  const client = useQueryClient();
  const live = useLive();

  const uploads = useQuery({ queryKey: ['uploads'], queryFn: api.uploads });
  const connections = useQuery({ queryKey: ['connections'], queryFn: api.connections });
  const info = useQuery({ queryKey: ['info'], queryFn: api.info, staleTime: Infinity });

  const [storedUpload, setStoredUpload] = useStored<number | null>('queryparity.log', null);
  const [options, setOptions] = useStored('queryparity.runOptions', DEFAULT_RUN_OPTIONS);
  const [filters, setFilters] = useState<FilterState>(NO_FILTERS);
  const [sort, setSort] = useState<PatternSort>({ key: 'executions', descending: true });
  const [expanded, setExpanded] = useState<number | null>(null);
  const [total, setTotal] = useState<number | null>(null);

  const [connecting, setConnecting] = useState<ClusterRole | null>(null);
  const [dialog, setDialog] = useState<'clear' | 'rules' | 'report' | 'testAll' | null>(null);
  const [result, setResult] = useState<ResultTarget | null>(null);
  const [uploading, setUploading] = useState<number | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [startError, setStartError] = useState<string | null>(null);

  const list = uploads.data ?? [];
  const selected: UploadInfo | null = list.find((upload) => upload.id === storedUpload) ?? list[0] ?? null;
  const uploadId = selected?.id ?? null;
  const parsed = selected?.status === 'parsed';
  const state = connections.data ?? EMPTY_CONNECTIONS;
  const bothConnected = state.source.connected && state.target.connected;
  const run = live.run;
  const runActive = run?.state === 'running' || run?.state === 'paused';

  // Another log means another set of patterns: start from a clean view.
  useEffect(() => {
    setExpanded(null);
    setFilters(NO_FILTERS);
    setTotal(null);
  }, [uploadId]);

  const facets = useQuery({
    queryKey: ['facets', uploadId],
    queryFn: () => api.facets(uploadId as number),
    enabled: uploadId !== null && parsed,
  });

  const searched = useDebounced(filters.search, 250);
  const patternFilters = useMemo(() => toPatternFilters({ ...filters, search: searched }), [filters, searched]);
  const filtered = Object.keys(patternFilters).length > 0;

  // --- Logs ------------------------------------------------------------------

  const upload = useCallback(
    async (file: File) => {
      setProblem(null);
      setUploading(0);
      try {
        const stored = await uploadLog(file, setUploading);
        await client.invalidateQueries({ queryKey: ['uploads'] });
        setStoredUpload(stored.id);
      } catch (error) {
        setProblem(errorText(error));
      } finally {
        setUploading(null);
      }
    },
    // `setStoredUpload` writes to local storage and keeps no state of its own.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [client],
  );

  const processLog = useMutation({
    mutationFn: (id: number) => api.processUpload(id),
    onMutate: () => setProblem(null),
    onSuccess: () => client.invalidateQueries({ queryKey: ['uploads'] }),
    onError: (error) => setProblem(errorText(error)),
  });

  // --- Connections -----------------------------------------------------------

  const disconnect = useMutation({
    mutationFn: (role: ClusterRole) => api.disconnect(role),
    onSuccess: (next) => client.setQueryData(['connections'], next),
    onError: (error) => setProblem(errorText(error)),
  });

  // --- Comparisons -----------------------------------------------------------

  const start = useMutation({
    mutationFn: (scope: RunScope) => api.startRun(uploadId as number, scope, normalizeRunOptions(options)),
    onMutate: () => {
      setProblem(null);
      setStartError(null);
    },
    onSuccess: () => setDialog((current) => (current === 'testAll' ? null : current)),
    onError: (error, scope) => {
      if (scope.type === 'all') setStartError(errorText(error));
      else setProblem(errorText(error));
    },
  });

  const control = useMutation({
    mutationFn: (action: 'pause' | 'resume' | 'cancel') => api.controlRun((run as { id: number }).id, action),
    onError: (error) => setProblem(errorText(error)),
  });

  const blocked = !parsed
    ? 'Process a log to list its queries.'
    : !bothConnected
      ? 'Connect both clusters to compare results.'
      : runActive
        ? 'A comparison is already running.'
        : start.isPending
          ? 'Starting…'
          : null;

  const startScope = start.mutate;
  const actions: TestActions = useMemo(
    () => ({ blocked, start: (scope: RunScope) => startScope(scope), openResult: setResult }),
    [blocked, startScope],
  );

  const showStatus = (status: TestStatus) => {
    setFilters({ ...NO_FILTERS, status });
    setExpanded(null);
  };

  const replayable = selected?.stats ? selected.stats.valueSets - selected.stats.notReplayable : null;

  return (
    <div className="flex min-h-screen flex-col lg:h-screen lg:min-h-[600px]">
      <header className="deck bg-deck text-deck-ink">
        <div className="mx-auto max-w-[1680px] px-4 pb-3 pt-3.5 sm:px-5">
          <div className="flex flex-wrap items-center gap-x-8 gap-y-3">
            <div className="flex items-baseline gap-2.5">
              <h1 className="display text-[21px] leading-none text-white" style={{ fontStretch: '120%' }}>
                QueryParity
              </h1>
              {info.data && <span className="num text-[11.5px] text-deck-ink-2">{info.data.version}</span>}
            </div>
            <div className="min-w-0 flex-1" style={{ flexBasis: 520 }}>
              <LogBar
                uploads={list}
                selected={selected}
                onSelect={setStoredUpload}
                onUpload={(file) => void upload(file)}
                uploading={uploading}
                onProcess={() => uploadId !== null && processLog.mutate(uploadId)}
                onClear={() => setDialog('clear')}
                onOpenRules={() => setDialog('rules')}
                parsing={uploadId !== null ? live.parsing[uploadId] : undefined}
                busy={runActive && run?.uploadId === uploadId}
              />
            </div>
          </div>
          <div className="mt-2.5 border-t border-deck-line pt-1.5">
            <Tracks
              connections={state}
              run={run}
              onConnect={setConnecting}
              onDisconnect={(role) => disconnect.mutate(role)}
              blocked={blocked}
              replayable={replayable}
              onTestAll={() => {
                setStartError(null);
                setDialog('testAll');
              }}
              onExport={() => setDialog('report')}
              canExport={parsed}
            />
          </div>
        </div>
      </header>

      <main className="mx-auto flex w-full max-w-[1680px] flex-1 flex-col gap-3 px-4 py-4 sm:px-5 lg:min-h-0">
        {!live.online && (
          <Notice tone="error">
            QueryParity stopped answering. Start it again in your terminal with <span className="mono">npm start</span>;
            this page reconnects by itself. Cluster connections have to be entered again after a restart.
          </Notice>
        )}
        {problem && (
          <Notice tone="error" className="flex items-start justify-between gap-3">
            <span>{problem}</span>
            <button type="button" className="shrink-0 font-semibold underline" onClick={() => setProblem(null)}>
              Dismiss
            </button>
          </Notice>
        )}
        {uploads.isError && <Notice tone="error">{errorText(uploads.error)}</Notice>}

        {uploads.isPending ? (
          <p className="text-ink-3">Loading…</p>
        ) : !selected ? (
          <EmptyState
            title="Upload an Atlas log to begin"
            onDropFile={(file) => void upload(file)}
            action={
              <p className="text-[13px] text-ink-3">
                Drop a file here, or use <strong className="font-semibold text-ink-2">Upload a log</strong> above.
              </p>
            }
          >
            <p>
              QueryParity reads the application queries out of a MongoDB log, replays them on two clusters running
              different versions, and shows where the results differ.
            </p>
            <p>
              Accepted: <span className="mono">.log</span>, <span className="mono">.gz</span>,{' '}
              <span className="mono">.zip</span> and <span className="mono">.tgz</span>, as downloaded from Atlas.
            </p>
          </EmptyState>
        ) : selected.status === 'uploaded' ? (
          <EmptyState
            title="This log has not been processed yet"
            action={
              <Button kind="primary" onClick={() => processLog.mutate(selected.id)} disabled={processLog.isPending}>
                Process log
              </Button>
            }
          >
            <p>
              Processing reads <span className="mono text-ink">{selected.name}</span>, keeps the application queries and
              groups them into patterns. Internal and system operations are left out.
            </p>
          </EmptyState>
        ) : selected.status === 'parsing' ? (
          <EmptyState title="Reading the log">
            <p>Patterns appear here when processing is complete. Large logs take a few minutes.</p>
          </EmptyState>
        ) : selected.status === 'failed' ? (
          <EmptyState
            title="This log could not be processed"
            action={<Button onClick={() => processLog.mutate(selected.id)}>Process again</Button>}
          >
            <p>{selected.error ?? 'The file could not be read.'}</p>
            <p>Check that it is a MongoDB 4.4 or later log in JSON format, then upload it again.</p>
          </EmptyState>
        ) : (
          <>
            <ParseSummary upload={selected} />
            <FilterBar facets={facets.data} value={filters} onChange={setFilters} total={total} risksKnown={bothConnected} />
            <PatternTable
              uploadId={selected.id}
              filters={patternFilters}
              sort={sort}
              onSort={setSort}
              expanded={expanded}
              onExpand={setExpanded}
              actions={actions}
              onTotal={setTotal}
              filtered={filtered}
              onClearFilters={() => setFilters(NO_FILTERS)}
            />
          </>
        )}
      </main>

      {run && (
        <RunBar
          run={run}
          onControl={(action) => control.mutate(action)}
          pending={control.isPending}
          onDismiss={live.dismissRun}
          onExport={() => setDialog('report')}
          onShow={showStatus}
        />
      )}

      <ConnectDialog role={connecting} onClose={() => setConnecting(null)} />
      <ClearLogsDialog
        open={dialog === 'clear'}
        count={list.length}
        onClose={() => setDialog(null)}
        onCleared={() => {
          live.dismissRun();
          setResult(null);
        }}
      />
      <RulesDialog open={dialog === 'rules'} onClose={() => setDialog(null)} />
      <ReportDialog open={dialog === 'report'} onClose={() => setDialog(null)} uploadId={uploadId} logName={selected?.name ?? ''} />
      <TestAllDialog
        open={dialog === 'testAll'}
        onClose={() => setDialog(null)}
        uploadId={uploadId}
        filters={patternFilters}
        options={options}
        onOptions={setOptions}
        onStart={(onlyFiltered) => start.mutate(onlyFiltered && filtered ? { type: 'all', filters: patternFilters } : { type: 'all' })}
        starting={start.isPending}
        error={startError}
        sourceVersion={state.source.version}
        targetVersion={state.target.version}
      />
      <ResultPanel target={result} onClose={() => setResult(null)} />
    </div>
  );
}
