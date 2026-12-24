import type { DatabaseSync, SQLInputValue } from 'node:sqlite';
import {
  RUN_LIMITS,
  emptyStatusCounts,
  type Json,
  type Operation,
  type ResultDetail,
  type RunInfo,
  type RunOptions,
  type RunPreview,
  type RunScope,
  type RunState,
  type TestStatus,
} from '@queryparity/shared';
import { redact, type ConnectionManager } from '../connections.ts';
import { transaction } from '../db.ts';
import type { EventHub } from '../events.ts';
import { isObject, type JsonObject } from '../extract/ejson.ts';
import { fillShape } from '../extract/shape.ts';
import { HttpError } from '../ingest/uploads.ts';
import { patternWhere } from '../store/queries.ts';
import { compareExecutions } from './comparator.ts';
import { AbortedError, ReadOnlyExecutor, type Execution } from './executor.ts';
import { buildPlan, type ReplayPlan } from './plan.ts';

interface RunRow {
  id: number;
  upload_id: number;
  scope_json: string;
  scope_label: string;
  state: RunState;
  options_json: string;
  source_version: string;
  target_version: string;
  source_hosts: string;
  target_hosts: string;
  started_at: string;
  finished_at: string | null;
  total: number;
  completed: number;
  c_match: number;
  c_mismatch: number;
  c_inconclusive: number;
  c_error: number;
  c_skipped: number;
  cancelled_remaining: number;
}

interface WorkRow {
  id: number;
  pattern_id: number;
  params_json: string;
  replayable: number;
  reason: string | null;
  last_status: TestStatus | null;
}

interface PatternInfo {
  db: string;
  collection: string;
  operation: Operation;
  shape: Json;
}

interface ActiveRun {
  info: RunInfo;
  valueSetIds: number[];
  next: number;
  paused: boolean;
  abort: AbortController;
  wake: (() => void)[];
  patterns: Map<number, PatternInfo>;
  touchedPatterns: Set<number>;
  source: ReadOnlyExecutor;
  target: ReadOnlyExecutor;
  secrets: string[];
}

const PROGRESS_INTERVAL_MS = 250;
const RESULTS_INTERVAL_MS = 1_000;
const STATUS_COLUMNS: Record<TestStatus, string> = {
  match: 'match',
  mismatch: 'mismatch',
  inconclusive: 'inconclusive',
  error: 'error',
  skipped: 'skipped',
};

function clamp(value: unknown, limits: { min: number; max: number; default: number }): number {
  const number = typeof value === 'number' && Number.isFinite(value) ? Math.round(value) : limits.default;
  return Math.min(limits.max, Math.max(limits.min, number));
}

export function normalizeRunOptions(options: Partial<RunOptions> | undefined): RunOptions {
  return {
    concurrency: clamp(options?.concurrency, RUN_LIMITS.concurrency),
    timeoutMs: clamp(options?.timeoutMs, RUN_LIMITS.timeoutMs),
    documentCap: clamp(options?.documentCap, RUN_LIMITS.documentCap),
  };
}

function toRunInfo(row: RunRow): RunInfo {
  return {
    id: row.id,
    uploadId: row.upload_id,
    scope: JSON.parse(row.scope_json) as RunScope,
    scopeLabel: row.scope_label,
    state: row.state,
    options: JSON.parse(row.options_json) as RunOptions,
    sourceVersion: row.source_version,
    targetVersion: row.target_version,
    sourceHosts: JSON.parse(row.source_hosts) as string[],
    targetHosts: JSON.parse(row.target_hosts) as string[],
    startedAt: row.started_at,
    finishedAt: row.finished_at,
    total: row.total,
    completed: row.completed,
    counts: {
      match: row.c_match,
      mismatch: row.c_mismatch,
      inconclusive: row.c_inconclusive,
      error: row.c_error,
      skipped: row.c_skipped,
    },
    cancelledRemaining: row.cancelled_remaining,
  };
}

function describeFailure(side: string, execution: Execution): string {
  const { outcome } = execution;
  if (outcome.timedOut) return `The ${side} did not answer within the time limit.`;
  return `The ${side} returned an error: ${outcome.error?.message ?? 'unknown error'}`;
}

/**
 * Runs comparisons: one value set, one pattern, or everything.
 *
 * A fixed number of queries are in flight at any time; each is sent to both clusters at once.
 * A failing query is recorded as a result like any other and the run goes on.
 */
export class RunManager {
  private active: ActiveRun | null = null;
  private lastProgress = 0;
  private lastResults = 0;
  private readonly db: DatabaseSync;
  private readonly connections: ConnectionManager;
  private readonly events: EventHub;

  constructor(db: DatabaseSync, connections: ConnectionManager, events: EventHub) {
    this.db = db;
    this.connections = connections;
    this.events = events;
    // A run cut short by a shutdown cannot be resumed.
    db.prepare(
      `UPDATE runs SET state = 'cancelled', finished_at = COALESCE(finished_at, started_at),
         cancelled_remaining = total - completed
       WHERE state IN ('running', 'paused')`,
    ).run();
  }

  current(): RunInfo | null {
    return this.active?.info ?? null;
  }

  isActive(): boolean {
    return this.active !== null;
  }

  list(uploadId: number): RunInfo[] {
    const rows = this.db
      .prepare('SELECT * FROM runs WHERE upload_id = ? ORDER BY id DESC LIMIT 200')
      .all(uploadId) as unknown as RunRow[];
    return rows.map((row) => (this.active?.info.id === row.id ? this.active.info : toRunInfo(row)));
  }

  get(id: number): RunInfo | null {
    if (this.active?.info.id === id) return this.active.info;
    const row = this.db.prepare('SELECT * FROM runs WHERE id = ?').get(id) as unknown as RunRow | undefined;
    return row ? toRunInfo(row) : null;
  }

  // -------------------------------------------------------------------------
  // Scope
  // -------------------------------------------------------------------------

  private select(uploadId: number, scope: RunScope): { sql: string; params: SQLInputValue[]; label: string } {
    const from = 'FROM value_sets v JOIN patterns p ON p.id = v.pattern_id';
    if (scope.type === 'valueSet') {
      return {
        sql: `${from} WHERE p.upload_id = ? AND v.id = ?`,
        params: [uploadId, scope.valueSetId],
        label: 'One value set',
      };
    }
    if (scope.type === 'pattern') {
      const pattern = this.db.prepare('SELECT namespace, op FROM patterns WHERE id = ? AND upload_id = ?').get(
        scope.patternId,
        uploadId,
      ) as { namespace: string; op: string } | undefined;
      return {
        sql: `${from} WHERE p.upload_id = ? AND p.id = ?`,
        params: [uploadId, scope.patternId],
        label: pattern ? `Pattern ${pattern.op} on ${pattern.namespace}` : 'One pattern',
      };
    }
    const where = patternWhere(uploadId, scope.filters);
    const filtered = scope.filters && Object.values(scope.filters).some((value) => value !== undefined && value !== '' && value !== false);
    return {
      sql: `${from} WHERE ${where.sql}`,
      params: where.params,
      label: filtered ? 'All patterns matching the filters' : 'All patterns',
    };
  }

  preview(uploadId: number, scope: RunScope): RunPreview {
    const { sql, params } = this.select(uploadId, scope);
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS total, COALESCE(SUM(v.replayable), 0) AS replayable, COUNT(DISTINCT p.id) AS patterns ${sql}`,
      )
      .get(...params) as { total: number; replayable: number; patterns: number };
    return {
      total: row.total,
      replayable: row.replayable,
      notReplayable: row.total - row.replayable,
      patterns: row.patterns,
    };
  }

  // -------------------------------------------------------------------------
  // Lifecycle
  // -------------------------------------------------------------------------

  start(uploadId: number, scope: RunScope, rawOptions?: Partial<RunOptions>): RunInfo {
    if (this.active) throw new HttpError(409, 'A comparison is already running. Wait for it to finish or cancel it.');
    const sourceClient = this.connections.client('source');
    const targetClient = this.connections.client('target');
    if (!sourceClient || !targetClient) {
      throw new HttpError(409, 'Connect the source and the target cluster before running a comparison.');
    }
    const upload = this.db.prepare('SELECT status FROM uploads WHERE id = ?').get(uploadId) as
      | { status: string }
      | undefined;
    if (!upload) throw new HttpError(404, 'Log not found.');
    if (upload.status !== 'parsed') throw new HttpError(409, 'Process the log before running a comparison.');

    const options = normalizeRunOptions(rawOptions);
    const selection = this.select(uploadId, scope);
    const order =
      scope.type === 'all' ? 'ORDER BY p.executions DESC, p.id, v.occurrences DESC, v.id' : 'ORDER BY v.occurrences DESC, v.id';
    const ids = (
      this.db.prepare(`SELECT v.id AS id ${selection.sql} ${order}`).all(...selection.params) as { id: number }[]
    ).map((row) => row.id);
    if (ids.length === 0) throw new HttpError(400, 'There is nothing to test in this selection.');

    const source = this.connections.info('source');
    const target = this.connections.info('target');
    const startedAt = new Date().toISOString();
    const inserted = this.db
      .prepare(
        `INSERT INTO runs (upload_id, scope_json, scope_label, state, options_json, source_version, target_version,
           source_hosts, target_hosts, started_at, total)
         VALUES (?, ?, ?, 'running', ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        uploadId,
        JSON.stringify(scope),
        selection.label,
        JSON.stringify(options),
        source.version ?? '',
        target.version ?? '',
        JSON.stringify(source.hosts),
        JSON.stringify(target.hosts),
        startedAt,
        ids.length,
      );

    const run: ActiveRun = {
      info: {
        id: Number(inserted.lastInsertRowid),
        uploadId,
        scope,
        scopeLabel: selection.label,
        state: 'running',
        options,
        sourceVersion: source.version ?? '',
        targetVersion: target.version ?? '',
        sourceHosts: source.hosts,
        targetHosts: target.hosts,
        startedAt,
        finishedAt: null,
        total: ids.length,
        completed: 0,
        counts: emptyStatusCounts(),
        cancelledRemaining: 0,
      },
      valueSetIds: ids,
      next: 0,
      paused: false,
      abort: new AbortController(),
      wake: [],
      patterns: new Map(),
      touchedPatterns: new Set(),
      source: new ReadOnlyExecutor(sourceClient),
      target: new ReadOnlyExecutor(targetClient),
      secrets: this.connections.secrets(),
    };
    this.active = run;
    this.emitProgress(run, true);

    const workers = Array.from({ length: Math.min(options.concurrency, ids.length) }, () => this.worker(run));
    void Promise.all(workers).then(
      () => this.finish(run),
      (error: unknown) => {
        console.error('Run failed:', error instanceof Error ? error.message : error);
        run.abort.abort();
        this.finish(run);
      },
    );
    return run.info;
  }

  pause(id: number): RunInfo {
    const run = this.require(id);
    if (run.info.state === 'running') {
      run.paused = true;
      run.info = { ...run.info, state: 'paused' };
      this.persistState(run);
      this.emitProgress(run, true);
    }
    return run.info;
  }

  resume(id: number): RunInfo {
    const run = this.require(id);
    if (run.info.state === 'paused') {
      run.paused = false;
      run.info = { ...run.info, state: 'running' };
      this.persistState(run);
      for (const wake of run.wake.splice(0)) wake();
      this.emitProgress(run, true);
    }
    return run.info;
  }

  cancel(id: number): RunInfo {
    const run = this.require(id);
    run.abort.abort();
    run.paused = false;
    for (const wake of run.wake.splice(0)) wake();
    return run.info;
  }

  /** Cancels the active run, if any, and waits until it has fully stopped. */
  async cancelActive(): Promise<void> {
    const run = this.active;
    if (!run) return;
    this.cancel(run.info.id);
    while (this.active === run) await new Promise((resolve) => setTimeout(resolve, 20));
  }

  private require(id: number): ActiveRun {
    if (!this.active || this.active.info.id !== id) throw new HttpError(409, 'This comparison is no longer running.');
    return this.active;
  }

  private persistState(run: ActiveRun): void {
    this.db.prepare('UPDATE runs SET state = ? WHERE id = ?').run(run.info.state, run.info.id);
  }

  private finish(run: ActiveRun): void {
    const cancelled = run.abort.signal.aborted;
    const remaining = run.info.total - run.info.completed;
    run.info = {
      ...run.info,
      state: cancelled ? 'cancelled' : 'completed',
      finishedAt: new Date().toISOString(),
      cancelledRemaining: cancelled ? remaining : 0,
    };
    this.db
      .prepare('UPDATE runs SET state = ?, finished_at = ?, cancelled_remaining = ? WHERE id = ?')
      .run(run.info.state, run.info.finishedAt, run.info.cancelledRemaining, run.info.id);
    if (this.active === run) this.active = null;
    this.events.emit({ type: 'run', run: run.info });
    this.emitResults(run, true);
  }

  private emitProgress(run: ActiveRun, force: boolean): void {
    const now = Date.now();
    if (!force && now - this.lastProgress < PROGRESS_INTERVAL_MS) return;
    this.lastProgress = now;
    this.events.emit({ type: 'run', run: run.info });
  }

  private emitResults(run: ActiveRun, force: boolean): void {
    const now = Date.now();
    if (run.touchedPatterns.size === 0) return;
    if (!force && now - this.lastResults < RESULTS_INTERVAL_MS) return;
    this.lastResults = now;
    const patternIds = [...run.touchedPatterns];
    run.touchedPatterns.clear();
    this.events.emit({ type: 'results-changed', patternIds });
  }

  // -------------------------------------------------------------------------
  // Execution
  // -------------------------------------------------------------------------

  private async worker(run: ActiveRun): Promise<void> {
    for (;;) {
      while (run.paused && !run.abort.signal.aborted) {
        await new Promise<void>((resolve) => run.wake.push(resolve));
      }
      if (run.abort.signal.aborted) return;
      const index = run.next;
      if (index >= run.valueSetIds.length) return;
      run.next += 1;
      const valueSetId = run.valueSetIds[index] as number;

      const row = this.db
        .prepare('SELECT id, pattern_id, params_json, replayable, reason, last_status FROM value_sets WHERE id = ?')
        .get(valueSetId) as unknown as WorkRow | undefined;
      if (!row) continue; // removed meanwhile by "Clear all logs"

      let detail: ResultDetail;
      try {
        detail = await this.test(run, row);
      } catch (error) {
        if (error instanceof AbortedError) return;
        // Nothing a single query does may stop the run.
        detail = {
          status: 'error',
          reason: `The comparison failed unexpectedly: ${redact(error instanceof Error ? error.message : String(error), run.secrets)}`,
          kind: 'none',
          ordered: false,
          command: null,
          notes: [],
        };
      }
      if (run.abort.signal.aborted) return;
      this.record(run, row, detail);
    }
  }

  private pattern(run: ActiveRun, patternId: number): PatternInfo | null {
    const cached = run.patterns.get(patternId);
    if (cached) return cached;
    const row = this.db.prepare('SELECT db, coll, op, shape_json FROM patterns WHERE id = ?').get(patternId) as
      | { db: string; coll: string; op: Operation; shape_json: string }
      | undefined;
    if (!row) return null;
    const info: PatternInfo = {
      db: row.db,
      collection: row.coll,
      operation: row.op,
      shape: JSON.parse(row.shape_json) as Json,
    };
    run.patterns.set(patternId, info);
    return info;
  }

  private async test(run: ActiveRun, row: WorkRow): Promise<ResultDetail> {
    const skipped = (reason: string): ResultDetail => ({
      status: 'skipped',
      reason,
      kind: 'none',
      ordered: false,
      command: null,
      notes: [],
    });

    if (row.replayable !== 1) return skipped(row.reason ?? 'The query cannot be replayed.');
    const pattern = this.pattern(run, row.pattern_id);
    if (!pattern || pattern.shape === null) return skipped('The query text is not available.');

    const fields = fillShape(pattern.shape, JSON.parse(row.params_json) as Json[]);
    if (!isObject(fields)) return skipped('The query text is not available.');
    const { options } = run.info;
    const built = buildPlan(pattern.operation, pattern.db, pattern.collection, fields as JsonObject, options.timeoutMs);
    if (!built.ok) return skipped(built.reason);
    const plan = built.plan;

    const execute = (executor: ReadOnlyExecutor): Promise<Execution> =>
      executor.run(plan, {
        timeoutMs: options.timeoutMs,
        documentCap: options.documentCap,
        signal: run.abort.signal,
        redact: (text) => redact(text, run.secrets),
      });

    const [source, target] = await Promise.all([execute(run.source), execute(run.target)]);

    const detail: ResultDetail = {
      status: 'match',
      reason: '',
      kind: plan.kind,
      ordered: plan.ordered,
      command: plan.command,
      source: source.outcome,
      target: target.outcome,
      notes: [],
    };
    if (plan.rewrittenFrom) {
      detail.rewrittenFrom = plan.rewrittenFrom;
      detail.notes.push(
        `Logged as ${plan.rewrittenFrom}. Nothing was written: the documents selected by its filter were read and compared instead.`,
      );
    }

    if (!source.outcome.ok || !target.outcome.ok) {
      detail.status = 'error';
      if (!source.outcome.ok && !target.outcome.ok) {
        const same =
          source.outcome.error?.code !== undefined && source.outcome.error.code === target.outcome.error?.code;
        detail.reason = same
          ? `Both clusters returned the same error: ${source.outcome.error?.message ?? ''}`
          : `${describeFailure('source', source)} ${describeFailure('target', target)}`;
      } else if (!source.outcome.ok) {
        detail.reason = `${describeFailure('source', source)} The target answered normally.`;
      } else {
        detail.reason = `${describeFailure('target', target)} The source answered normally.`;
      }
      return detail;
    }

    const comparison = compareExecutions(plan, source, target, options.documentCap);
    detail.status = comparison.verdict;
    detail.reason = comparison.reason;
    detail.notes.push(...comparison.notes);
    if (comparison.diff) detail.diff = comparison.diff;

    if (comparison.verdict === 'mismatch') {
      const recheck = await this.recheck(plan, source, execute, run);
      if (recheck) {
        detail.status = 'inconclusive';
        detail.reason = recheck;
      }
    }
    return detail;
  }

  /**
   * Before reporting a mismatch, rules out results that differ for reasons unrelated to the
   * server version. Returns the explanation when the difference is not conclusive.
   */
  private async recheck(
    plan: ReplayPlan,
    first: Execution,
    execute: (executor: ReadOnlyExecutor) => Promise<Execution>,
    run: ActiveRun,
  ): Promise<string | null> {
    if (plan.nonDeterministic) {
      return `The results differ, but the query is not deterministic: ${plan.nonDeterministic}. The difference cannot be attributed to the version.`;
    }
    const second = await execute(run.source);
    if (!second.outcome.ok) return null;
    const repeat = compareExecutions(plan, first, second, run.info.options.documentCap);
    if (repeat.verdict !== 'match') {
      return 'The results differ, but the source itself returned a different result when the query was run a second time. The data is changing or the query is not deterministic.';
    }
    return null;
  }

  private record(run: ActiveRun, row: WorkRow, detail: ResultDetail): void {
    const db = this.db;
    const status = detail.status;
    const column = STATUS_COLUMNS[status];
    transaction(db, () => {
      const inserted = db
        .prepare(
          'INSERT INTO results (run_id, pattern_id, value_set_id, status, executed_at, detail_json) VALUES (?, ?, ?, ?, ?, ?)',
        )
        .run(run.info.id, row.pattern_id, row.id, status, new Date().toISOString(), JSON.stringify(detail));
      // Read again inside the transaction: the same value set may have been tested by an earlier run.
      const previous = db.prepare('SELECT last_status FROM value_sets WHERE id = ?').get(row.id) as
        | { last_status: TestStatus | null }
        | undefined;
      db.prepare('UPDATE value_sets SET last_status = ?, last_result_id = ? WHERE id = ?').run(
        status,
        Number(inserted.lastInsertRowid),
        row.id,
      );
      if (previous?.last_status && previous.last_status !== status) {
        const old = STATUS_COLUMNS[previous.last_status];
        db.prepare(`UPDATE patterns SET st_${old} = MAX(0, st_${old} - 1), st_${column} = st_${column} + 1 WHERE id = ?`).run(
          row.pattern_id,
        );
      } else if (!previous?.last_status) {
        db.prepare(`UPDATE patterns SET st_${column} = st_${column} + 1 WHERE id = ?`).run(row.pattern_id);
      }
      db.prepare(`UPDATE runs SET completed = completed + 1, c_${column} = c_${column} + 1 WHERE id = ?`).run(run.info.id);
    });

    run.info = {
      ...run.info,
      completed: run.info.completed + 1,
      counts: { ...run.info.counts, [status]: run.info.counts[status] + 1 },
    };
    run.touchedPatterns.add(row.pattern_id);
    this.emitProgress(run, false);
    this.emitResults(run, false);
  }
}
