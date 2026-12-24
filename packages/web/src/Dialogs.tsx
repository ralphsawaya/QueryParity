import {
  RUN_LIMITS,
  type ClusterRole,
  type Json,
  type PatternFilters,
  type RulesState,
  type RunInfo,
  type RunOptions,
  type RunPreview,
} from '@queryparity/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useState, type FormEvent } from 'react';
import { api, errorText } from './api.ts';
import {
  Button,
  cx,
  Dialog,
  FieldLabel,
  formatCount,
  formatDateTime,
  INPUT_CLASS,
  Notice,
  plural,
  RiskFlag,
  Spinner,
} from './ui.tsx';
import { ShellBlock } from './value.tsx';

// ---------------------------------------------------------------------------
// Connect a cluster
// ---------------------------------------------------------------------------

export function ConnectDialog(props: { role: ClusterRole | null; onClose: () => void }) {
  const { role } = props;
  const client = useQueryClient();
  const [uri, setUri] = useState('');
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [reveal, setReveal] = useState(false);

  const forget = () => {
    setUri('');
    setUsername('');
    setPassword('');
    setReveal(false);
  };

  const connect = useMutation({
    mutationFn: () =>
      api.connect(role as ClusterRole, {
        uri: uri.trim(),
        ...(username ? { username } : {}),
        ...(password ? { password } : {}),
      }),
    onSuccess: (state) => {
      client.setQueryData(['connections'], state);
      // The page keeps nothing once the server holds the connection.
      forget();
      props.onClose();
    },
  });

  useEffect(() => {
    if (role === null) {
      forget();
      connect.reset();
    }
    // Only the dialog opening or closing matters here.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [role]);

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (uri.trim() && !connect.isPending) connect.mutate();
  };

  const isSource = role === 'source';
  return (
    <Dialog
      open={role !== null}
      onClose={props.onClose}
      title={isSource ? 'Connect the source cluster' : 'Connect the target cluster'}
      footer={
        <>
          <Button kind="ghost" onClick={props.onClose}>
            Cancel
          </Button>
          <Button kind="primary" type="submit" form="connect-form" disabled={!uri.trim() || connect.isPending}>
            {connect.isPending && <Spinner />}
            {connect.isPending ? 'Connecting' : 'Connect'}
          </Button>
        </>
      }
    >
      <form id="connect-form" onSubmit={submit} className="space-y-4" autoComplete="off">
        <p className="text-[13.5px] text-ink-2">
          {isSource
            ? 'The test cluster running the version the application uses today.'
            : 'The test cluster running the version you plan to upgrade to.'}{' '}
          Both clusters must hold the same data for a comparison to mean anything.
        </p>
        <FieldLabel label="Connection string" hint="mongodb:// or mongodb+srv://">
          <div className="flex gap-2">
            <input
              className={cx(INPUT_CLASS, 'mono')}
              type={reveal ? 'text' : 'password'}
              value={uri}
              onChange={(event) => setUri(event.target.value)}
              placeholder="mongodb+srv://cluster0.example.mongodb.net"
              autoComplete="off"
              spellCheck={false}
              autoFocus
              data-1p-ignore
              data-lpignore="true"
            />
            <Button onClick={() => setReveal(!reveal)} aria-pressed={reveal} className="shrink-0">
              {reveal ? 'Hide' : 'Show'}
            </Button>
          </div>
        </FieldLabel>
        <div className="grid grid-cols-2 gap-3">
          <FieldLabel label="Username" hint="optional">
            <input
              className={INPUT_CLASS}
              value={username}
              onChange={(event) => setUsername(event.target.value)}
              autoComplete="off"
              spellCheck={false}
              data-1p-ignore
              data-lpignore="true"
            />
          </FieldLabel>
          <FieldLabel label="Password" hint="optional">
            <input
              className={INPUT_CLASS}
              type="password"
              value={password}
              onChange={(event) => setPassword(event.target.value)}
              autoComplete="new-password"
              data-1p-ignore
              data-lpignore="true"
            />
          </FieldLabel>
        </div>
        <p className="text-[12.5px] text-ink-3">
          Fill in username and password here if they are not part of the connection string. A read-only database user is
          enough: QueryParity only ever reads.
        </p>
        <Notice tone="info">
          Credentials are held in the memory of the QueryParity program on this computer until you disconnect or stop
          it. They are not written to disk and are never sent back to this page.
        </Notice>
        {connect.isError && <Notice tone="error">{errorText(connect.error)}</Notice>}
      </form>
    </Dialog>
  );
}

// ---------------------------------------------------------------------------
// Clear all logs
// ---------------------------------------------------------------------------

export function ClearLogsDialog(props: { open: boolean; count: number; onClose: () => void; onCleared: () => void }) {
  const client = useQueryClient();
  const clear = useMutation({
    mutationFn: api.clearUploads,
    onSuccess: () => {
      void client.invalidateQueries();
      props.onCleared();
      props.onClose();
    },
  });
  return (
    <Dialog
      open={props.open}
      onClose={props.onClose}
      title="Clear all logs?"
      width={460}
      footer={
        <>
          <Button kind="ghost" onClick={props.onClose}>
            Keep the logs
          </Button>
          <Button kind="danger" onClick={() => clear.mutate()} disabled={clear.isPending}>
            {clear.isPending && <Spinner />}
            Clear all logs
          </Button>
        </>
      }
    >
      <p className="text-[13.5px] text-ink-2">
        This deletes {props.count === 1 ? 'the uploaded log file' : `all ${formatCount(props.count)} uploaded log files`}{' '}
        and everything derived from {props.count === 1 ? 'it' : 'them'}: query patterns, value sets and every comparison
        result. A comparison in progress is cancelled. It cannot be undone.
      </p>
      <p className="mt-3 text-[13.5px] text-ink-2">Export a report first if you need to keep the results.</p>
      {clear.isError && <Notice tone="error" className="mt-3">{errorText(clear.error)}</Notice>}
    </Dialog>
  );
}

// ---------------------------------------------------------------------------
// Test all
// ---------------------------------------------------------------------------

function NumberSetting(props: {
  label: string;
  hint: string;
  value: number;
  min: number;
  max: number;
  step?: number;
  onChange: (value: number) => void;
}) {
  return (
    <FieldLabel label={props.label} hint={props.hint}>
      <input
        className={cx(INPUT_CLASS, 'num')}
        type="number"
        min={props.min}
        max={props.max}
        step={props.step ?? 1}
        value={Number.isFinite(props.value) ? props.value : ''}
        onChange={(event) => props.onChange(event.target.valueAsNumber)}
      />
    </FieldLabel>
  );
}

function PreviewLine({ preview }: { preview: RunPreview | undefined }) {
  if (!preview) return <span className="text-ink-3">Counting…</span>;
  return (
    <span className="text-ink-2">
      <strong className="num font-semibold text-ink">{plural(preview.replayable, 'query', 'queries')}</strong> in{' '}
      {plural(preview.patterns, 'pattern')}
      {preview.notReplayable > 0 && <>, plus {formatCount(preview.notReplayable)} not replayable that will be marked Skipped</>}
    </span>
  );
}

export function hasFilters(filters: PatternFilters): boolean {
  return Object.keys(filters).length > 0;
}

interface TestAllDialogProps {
  open: boolean;
  onClose: () => void;
  uploadId: number | null;
  filters: PatternFilters;
  options: RunOptions;
  onOptions: (options: RunOptions) => void;
  onStart: (filtered: boolean) => void;
  starting: boolean;
  error: string | null;
  sourceVersion: string | null;
  targetVersion: string | null;
}

export function TestAllDialog(props: TestAllDialogProps) {
  const filtered = hasFilters(props.filters);
  const [scope, setScope] = useState<'all' | 'filtered'>('all');
  useEffect(() => {
    if (props.open) setScope('all');
  }, [props.open]);

  const all = useQuery({
    queryKey: ['preview', props.uploadId, 'all'],
    queryFn: () => api.previewRun(props.uploadId as number, { type: 'all' }),
    enabled: props.open && props.uploadId !== null,
    staleTime: 0,
  });
  const subset = useQuery({
    queryKey: ['preview', props.uploadId, props.filters],
    queryFn: () => api.previewRun(props.uploadId as number, { type: 'all', filters: props.filters }),
    enabled: props.open && props.uploadId !== null && filtered,
    staleTime: 0,
  });

  const chosen = scope === 'filtered' ? subset.data : all.data;
  const { options } = props;
  const valid =
    options.concurrency >= RUN_LIMITS.concurrency.min &&
    options.concurrency <= RUN_LIMITS.concurrency.max &&
    options.timeoutMs >= RUN_LIMITS.timeoutMs.min &&
    options.timeoutMs <= RUN_LIMITS.timeoutMs.max &&
    options.documentCap >= RUN_LIMITS.documentCap.min &&
    options.documentCap <= RUN_LIMITS.documentCap.max;
  const nothing = chosen !== undefined && chosen.total === 0;

  const choice = (value: 'all' | 'filtered', title: string, preview: RunPreview | undefined) => (
    <label
      className={cx(
        'flex cursor-pointer items-start gap-3 rounded-lg border px-3.5 py-3',
        scope === value ? 'border-ink bg-sunk' : 'border-line hover:border-ink-3',
      )}
    >
      <input type="radio" name="scope" className="mt-1 accent-ink" checked={scope === value} onChange={() => setScope(value)} />
      <span>
        <span className="block text-[13.5px] font-semibold">{title}</span>
        <span className="block text-[13px]">
          <PreviewLine preview={preview} />
        </span>
      </span>
    </label>
  );

  return (
    <Dialog
      open={props.open}
      onClose={props.onClose}
      title="Test all queries"
      width={560}
      footer={
        <>
          <Button kind="ghost" onClick={props.onClose}>
            Cancel
          </Button>
          <Button
            kind="primary"
            onClick={() => props.onStart(scope === 'filtered')}
            disabled={!chosen || nothing || !valid || props.starting}
          >
            {props.starting && <Spinner />}
            {chosen ? `Run ${plural(chosen.replayable, 'query', 'queries')}` : 'Run'}
          </Button>
        </>
      }
    >
      <div className="space-y-4">
        <p className="text-[13.5px] text-ink-2">
          Each query is read on the source ({props.sourceVersion}) and on the target ({props.targetVersion}), and the two
          results are compared. Nothing is written to either cluster.
        </p>
        <fieldset className="space-y-2">
          <legend className="sr-only">Which queries to run</legend>
          {choice('all', 'Every pattern in this log', all.data)}
          {filtered && choice('filtered', 'Only the patterns shown by the current filters', subset.data)}
        </fieldset>
        <div className="grid grid-cols-3 gap-3">
          <NumberSetting
            label="Queries in parallel"
            hint={`${RUN_LIMITS.concurrency.min} to ${RUN_LIMITS.concurrency.max}`}
            value={options.concurrency}
            min={RUN_LIMITS.concurrency.min}
            max={RUN_LIMITS.concurrency.max}
            onChange={(concurrency) => props.onOptions({ ...options, concurrency })}
          />
          <NumberSetting
            label="Timeout per query"
            hint="seconds"
            value={options.timeoutMs / 1000}
            min={RUN_LIMITS.timeoutMs.min / 1000}
            max={RUN_LIMITS.timeoutMs.max / 1000}
            onChange={(seconds) => props.onOptions({ ...options, timeoutMs: Math.round(seconds * 1000) })}
          />
          <NumberSetting
            label="Document limit"
            hint="per query"
            value={options.documentCap}
            min={RUN_LIMITS.documentCap.min}
            max={RUN_LIMITS.documentCap.max}
            step={1000}
            onChange={(documentCap) => props.onOptions({ ...options, documentCap })}
          />
        </div>
        {!valid && (
          <Notice tone="warning">
            Use {RUN_LIMITS.concurrency.min} to {RUN_LIMITS.concurrency.max} queries in parallel, a timeout of{' '}
            {RUN_LIMITS.timeoutMs.min / 1000} to {RUN_LIMITS.timeoutMs.max / 1000} seconds, and{' '}
            {formatCount(RUN_LIMITS.documentCap.min)} to {formatCount(RUN_LIMITS.documentCap.max)} documents.
          </Notice>
        )}
        <p className="text-[12.5px] text-ink-3">
          The run can be paused or cancelled at any time. A query that fails or times out is recorded as Error and the
          run carries on.
        </p>
        {nothing && <Notice tone="warning">No query matches this selection.</Notice>}
        {props.error && <Notice tone="error">{props.error}</Notice>}
      </div>
    </Dialog>
  );
}

// ---------------------------------------------------------------------------
// Export report
// ---------------------------------------------------------------------------

export function ReportDialog(props: { open: boolean; onClose: () => void; uploadId: number | null; logName: string }) {
  const [format, setFormat] = useState<'html' | 'json'>('html');
  const [runId, setRunId] = useState<number | null>(null);
  const runs = useQuery({
    queryKey: ['runs', props.uploadId],
    queryFn: () => api.runs(props.uploadId as number),
    enabled: props.open && props.uploadId !== null,
  });
  useEffect(() => {
    if (props.open) setRunId(null);
  }, [props.open]);

  const runLabel = (run: RunInfo): string =>
    `${formatDateTime(run.startedAt)} · ${run.scopeLabel} · ${run.sourceVersion} → ${run.targetVersion} · ${plural(run.completed, 'query', 'queries')}${run.state === 'cancelled' ? ' · cancelled' : ''}`;

  return (
    <Dialog
      open={props.open}
      onClose={props.onClose}
      title="Export report"
      width={560}
      footer={
        <>
          <Button kind="ghost" onClick={props.onClose}>
            Close
          </Button>
          {props.uploadId !== null && (
            <a
              href={api.reportUrl(props.uploadId, format, runId)}
              download
              className="inline-flex h-9 items-center justify-center rounded-md bg-ink px-3.5 text-[13.5px] font-medium text-white hover:bg-[#2a3747]"
            >
              Download {format === 'html' ? 'HTML' : 'JSON'} report
            </a>
          )}
        </>
      }
    >
      <div className="space-y-4">
        <p className="text-[13.5px] text-ink-2">
          The report for <span className="mono text-ink">{props.logName}</span> states the source and target versions,
          the date, the number of queries in each status, and the detail of every mismatch.
        </p>
        <FieldLabel label="Results to include">
          <select
            className={INPUT_CLASS}
            value={runId ?? ''}
            onChange={(event) => setRunId(event.target.value === '' ? null : Number(event.target.value))}
          >
            <option value="">Latest result of every query</option>
            {(runs.data ?? []).map((run) => (
              <option key={run.id} value={run.id}>
                Only the run of {runLabel(run)}
              </option>
            ))}
          </select>
        </FieldLabel>
        <fieldset>
          <legend className="mb-1 text-[12.5px] font-semibold">Format</legend>
          <div className="grid grid-cols-2 gap-2">
            {(
              [
                ['html', 'HTML', 'One self-contained page to read, print or send to the customer.'],
                ['json', 'JSON', 'The same content as data, for your own tooling.'],
              ] as const
            ).map(([value, title, text]) => (
              <label
                key={value}
                className={cx(
                  'flex cursor-pointer items-start gap-2.5 rounded-lg border px-3 py-2.5',
                  format === value ? 'border-ink bg-sunk' : 'border-line hover:border-ink-3',
                )}
              >
                <input type="radio" name="format" className="mt-1 accent-ink" checked={format === value} onChange={() => setFormat(value)} />
                <span>
                  <span className="block text-[13.5px] font-semibold">{title}</span>
                  <span className="block text-[12.5px] text-ink-2">{text}</span>
                </span>
              </label>
            ))}
          </div>
        </fieldset>
      </div>
    </Dialog>
  );
}

// ---------------------------------------------------------------------------
// Risk rules
// ---------------------------------------------------------------------------

export function RulesDialog(props: { open: boolean; onClose: () => void }) {
  const client = useQueryClient();
  const rules = useQuery({ queryKey: ['rules'], queryFn: api.rules, enabled: props.open });
  const reload = useMutation({
    mutationFn: api.reloadRules,
    onSuccess: (state: RulesState) => client.setQueryData(['rules'], state),
  });
  const state = rules.data;

  return (
    <Dialog
      open={props.open}
      onClose={props.onClose}
      title="Version risk rules"
      layout="side"
      width={600}
      footer={
        <>
          {reload.isError && <span className="mr-auto text-[13px] text-mismatch">{errorText(reload.error)}</span>}
          {reload.isSuccess && !reload.isPending && <span className="mr-auto text-[13px] text-match">Rule files reloaded.</span>}
          <Button onClick={() => reload.mutate()} disabled={reload.isPending}>
            {reload.isPending && <Spinner />}
            Reload rule files
          </Button>
        </>
      }
    >
      {!state ? (
        <p className="text-ink-3">Loading…</p>
      ) : (
        <div className="space-y-5">
          <div className="space-y-2 text-[13.5px] text-ink-2">
            <p>
              A rule describes a behaviour that changed in a MongoDB version. Patterns that a rule matches are flagged,
              so you know where to look first. A flag is a lead, not a verdict: only a comparison tells whether results
              differ.
            </p>
            <p>
              There is one editable file per version in{' '}
              <span className="mono break-all rounded bg-sunk px-1 py-0.5 text-ink">{state.directory}</span>. A file
              applies when its version is above the source and at or below the target.
            </p>
          </div>
          {state.evaluated ? (
            <Notice tone="info">
              Comparing {state.sourceVersion} with {state.targetVersion}:{' '}
              {state.ruleSets.some((set) => set.applies)
                ? `rules for ${state.ruleSets.filter((set) => set.applies).map((set) => set.version).join(', ')} apply.`
                : 'no rule file applies to this pair of versions.'}
            </Notice>
          ) : (
            <Notice tone="info">Connect both clusters to see which rules apply between their versions.</Notice>
          )}
          {state.ruleSets.length === 0 && <Notice tone="warning">No rule file was found in this folder.</Notice>}
          {state.ruleSets.map((set) => (
            <section key={set.file} className="rounded-lg border border-line">
              <header className="flex items-center justify-between gap-3 border-b border-line-2 px-3.5 py-2.5">
                <div className="min-w-0">
                  <h3 className="display text-[15px]">{set.version ? `MongoDB ${set.version}` : set.file}</h3>
                  <p className="mono truncate text-[12px] text-ink-3">{set.file}</p>
                </div>
                {set.error ? (
                  <span className="rounded bg-mismatch-soft px-1.5 py-0.5 text-[12px] font-semibold text-mismatch">Ignored</span>
                ) : state.evaluated ? (
                  <span
                    className={cx(
                      'rounded px-1.5 py-0.5 text-[12px] font-semibold',
                      set.applies ? 'bg-ink text-white' : 'bg-sunk text-ink-3',
                    )}
                  >
                    {set.applies ? 'Applies' : 'Outside this upgrade'}
                  </span>
                ) : null}
              </header>
              {set.error ? (
                <p className="px-3.5 py-3 text-[13px] text-mismatch">
                  This file is not used until it is fixed: {set.error}
                </p>
              ) : (
                <div className="divide-y divide-line-2">
                  {set.description && <p className="px-3.5 py-2.5 text-[13px] text-ink-2">{set.description}</p>}
                  {set.rules.map((rule) => (
                    <div key={rule.id} className="px-3.5 py-3">
                      <div className="flex items-center gap-2">
                        <RiskFlag severity={rule.severity} />
                        <h4 className="text-[13.5px] font-semibold">{rule.title}</h4>
                        <span className="ml-auto text-[12px] text-ink-3">{rule.severity} risk</span>
                      </div>
                      <p className="mt-1 text-[13px] text-ink-2">{rule.explanation}</p>
                      <p className="mono mt-1 text-[11.5px] text-ink-3">{rule.id}</p>
                    </div>
                  ))}
                </div>
              )}
            </section>
          ))}
        </div>
      )}
    </Dialog>
  );
}

// ---------------------------------------------------------------------------
// Whole value of a collapsed cell
// ---------------------------------------------------------------------------

export function ValueInspector(props: { value: { label: string; value: Json } | null; onClose: () => void }) {
  const { value } = props;
  const count = value && Array.isArray(value.value) ? value.value.length : null;
  return (
    <Dialog
      open={value !== null}
      onClose={props.onClose}
      title={value ? value.label : ''}
      width={640}
      footer={
        <>
          {count !== null && <span className="mr-auto text-[13px] text-ink-3">{plural(count, 'item')}</span>}
          <Button onClick={() => value && void navigator.clipboard?.writeText(JSON.stringify(value.value, null, 2))}>
            Copy as Extended JSON
          </Button>
          <Button kind="primary" onClick={props.onClose}>
            Close
          </Button>
        </>
      }
    >
      {value && <ShellBlock value={value.value} />}
    </Dialog>
  );
}
