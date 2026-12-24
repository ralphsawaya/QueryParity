import type { DatabaseSync } from 'node:sqlite';
import {
  TEST_STATUSES,
  emptyStatusCounts,
  worstStatus,
  type DisplayStatus,
  type Json,
  type ParamMeta,
  type ResultDetail,
  type RuleSeverity,
  type StatusCounts,
  type TestStatus,
} from '@queryparity/shared';

/** Details listed per status. Beyond this the report states how many were left out. */
const MAX_DETAILS_PER_STATUS = 500;

export interface ReportEntry {
  namespace: string;
  operation: string;
  parameters: { label: string; value: Json }[];
  occurrences: number;
  executedAt: string;
  detail: ResultDetail;
}

export interface ReportPattern {
  namespace: string;
  operation: string;
  executions: number;
  valueSets: number;
  status: DisplayStatus;
  counts: StatusCounts;
  notTested: number;
  risks: string[];
}

export interface ReportRisk {
  ruleSetVersion: string;
  ruleId: string;
  severity: RuleSeverity;
  title: string;
  explanation: string;
  patterns: { namespace: string; operation: string; valueSets: number }[];
}

export interface Report {
  application: 'QueryParity';
  generatedAt: string;
  log: { name: string; uploadedAt: string; firstEntry: string | null; lastEntry: string | null };
  scope: { type: 'latest' } | { type: 'run'; runId: number; label: string; state: string };
  /** Version pairs the results were obtained with. More than one means clusters changed between runs. */
  versions: { source: string; target: string; sourceHosts: string[]; targetHosts: string[]; results: number }[];
  tested: { first: string | null; last: string | null };
  counts: StatusCounts & { notTested: number; total: number };
  /** Value sets a cancelled run never reached. Included in `counts.skipped`. */
  cancelled: number;
  patternCounts: Record<DisplayStatus, number> & { total: number };
  risks: ReportRisk[];
  patterns: ReportPattern[];
  details: Record<Exclude<TestStatus, 'match'>, { entries: ReportEntry[]; omitted: number }>;
}

interface EntryRow {
  namespace: string;
  op: string;
  params_meta: string;
  params_json: string;
  occurrences: number;
  executed_at: string;
  detail_json: string;
}

export function buildReport(db: DatabaseSync, uploadId: number, runId: number | null): Report | null {
  const upload = db.prepare('SELECT name, uploaded_at, stats_json FROM uploads WHERE id = ?').get(uploadId) as
    | { name: string; uploaded_at: string; stats_json: string | null }
    | undefined;
  if (!upload) return null;
  const stats = upload.stats_json
    ? (JSON.parse(upload.stats_json) as { firstTimestamp: string | null; lastTimestamp: string | null })
    : null;

  const run =
    runId === null
      ? null
      : (db.prepare('SELECT id, scope_label, state, cancelled_remaining FROM runs WHERE id = ? AND upload_id = ?').get(
          runId,
          uploadId,
        ) as { id: number; scope_label: string; state: string; cancelled_remaining: number } | undefined);
  if (runId !== null && !run) return null;

  // Results in scope: those of one run, or the latest result of every value set.
  const resultJoin = run
    ? 'JOIN results r ON r.value_set_id = v.id AND r.run_id = ?'
    : 'JOIN results r ON r.id = v.last_result_id';
  const resultParams = run ? [run.id] : [];
  const scoped = `FROM value_sets v JOIN patterns p ON p.id = v.pattern_id ${resultJoin} JOIN runs u ON u.id = r.run_id
                  WHERE p.upload_id = ?`;

  const counts = { ...emptyStatusCounts(), notTested: 0, total: 0 };
  const statusRows = db
    .prepare(`SELECT r.status AS status, COUNT(*) AS n ${scoped} GROUP BY r.status`)
    .all(...resultParams, uploadId) as { status: TestStatus; n: number }[];
  let tested = 0;
  for (const row of statusRows) {
    counts[row.status] = row.n;
    tested += row.n;
  }
  const cancelled = run?.cancelled_remaining ?? 0;
  counts.skipped += cancelled;
  if (run) {
    counts.total = tested + cancelled;
  } else {
    counts.total = (
      db
        .prepare('SELECT COUNT(*) AS n FROM value_sets v JOIN patterns p ON p.id = v.pattern_id WHERE p.upload_id = ?')
        .get(uploadId) as { n: number }
    ).n;
    counts.notTested = counts.total - tested;
  }

  const versions = (
    db
      .prepare(
        `SELECT u.source_version AS source, u.target_version AS target, u.source_hosts AS sourceHosts,
                u.target_hosts AS targetHosts, COUNT(*) AS results
         ${scoped} GROUP BY u.source_version, u.target_version, u.source_hosts, u.target_hosts ORDER BY results DESC`,
      )
      .all(...resultParams, uploadId) as {
      source: string;
      target: string;
      sourceHosts: string;
      targetHosts: string;
      results: number;
    }[]
  ).map((row) => ({
    source: row.source,
    target: row.target,
    sourceHosts: JSON.parse(row.sourceHosts) as string[],
    targetHosts: JSON.parse(row.targetHosts) as string[],
    results: row.results,
  }));

  const span = db
    .prepare(`SELECT MIN(r.executed_at) AS first, MAX(r.executed_at) AS last ${scoped}`)
    .get(...resultParams, uploadId) as { first: string | null; last: string | null };

  // Patterns, with the status counts of the results in scope.
  const patternRows = db
    .prepare(
      `SELECT p.id AS id, p.namespace AS namespace, p.op AS op, p.executions AS executions,
              p.value_set_count AS valueSets
       FROM patterns p WHERE p.upload_id = ? ORDER BY p.executions DESC, p.id`,
    )
    .all(uploadId) as { id: number; namespace: string; op: string; executions: number; valueSets: number }[];
  const perPattern = new Map<number, StatusCounts>();
  const perPatternRows = db
    .prepare(`SELECT p.id AS id, r.status AS status, COUNT(*) AS n ${scoped} GROUP BY p.id, r.status`)
    .all(...resultParams, uploadId) as { id: number; status: TestStatus; n: number }[];
  for (const row of perPatternRows) {
    const entry = perPattern.get(row.id) ?? emptyStatusCounts();
    entry[row.status] = row.n;
    perPattern.set(row.id, entry);
  }

  const riskRows = db
    .prepare(
      `SELECT k.pattern_id AS patternId, k.rule_id AS ruleId, k.rule_set_version AS ruleSetVersion,
              k.severity AS severity, k.title AS title, k.explanation AS explanation, k.value_sets AS valueSets
       FROM pattern_risks k JOIN patterns p ON p.id = k.pattern_id WHERE p.upload_id = ?`,
    )
    .all(uploadId) as {
    patternId: number;
    ruleId: string;
    ruleSetVersion: string;
    severity: RuleSeverity;
    title: string;
    explanation: string;
    valueSets: number;
  }[];
  const riskTitles = new Map<number, string[]>();
  const risks = new Map<string, ReportRisk>();
  const patternById = new Map(patternRows.map((row) => [row.id, row]));
  for (const row of riskRows) {
    const titles = riskTitles.get(row.patternId) ?? [];
    titles.push(row.title);
    riskTitles.set(row.patternId, titles);
    const key = `${row.ruleSetVersion}/${row.ruleId}`;
    let risk = risks.get(key);
    if (!risk) {
      risk = {
        ruleSetVersion: row.ruleSetVersion,
        ruleId: row.ruleId,
        severity: row.severity,
        title: row.title,
        explanation: row.explanation,
        patterns: [],
      };
      risks.set(key, risk);
    }
    const pattern = patternById.get(row.patternId);
    if (pattern) risk.patterns.push({ namespace: pattern.namespace, operation: pattern.op, valueSets: row.valueSets });
  }

  const patternCounts: Report['patternCounts'] = {
    match: 0,
    mismatch: 0,
    inconclusive: 0,
    error: 0,
    skipped: 0,
    untested: 0,
    total: 0,
  };
  const patterns: ReportPattern[] = [];
  for (const row of patternRows) {
    const statusCounts = perPattern.get(row.id);
    if (run && !statusCounts) continue; // the run did not touch this pattern
    const own = statusCounts ?? emptyStatusCounts();
    const status = worstStatus(own);
    const testedHere = TEST_STATUSES.reduce((sum, key) => sum + own[key], 0);
    patternCounts[status] += 1;
    patternCounts.total += 1;
    patterns.push({
      namespace: row.namespace,
      operation: row.op,
      executions: row.executions,
      valueSets: row.valueSets,
      status,
      counts: own,
      notTested: run ? 0 : Math.max(0, row.valueSets - testedHere),
      risks: riskTitles.get(row.id) ?? [],
    });
  }

  const details = {} as Report['details'];
  for (const status of ['mismatch', 'error', 'inconclusive', 'skipped'] as const) {
    const rows = db
      .prepare(
        `SELECT p.namespace AS namespace, p.op AS op, p.params_json AS params_meta, v.params_json AS params_json,
                v.occurrences AS occurrences, r.executed_at AS executed_at, r.detail_json AS detail_json
         ${scoped} AND r.status = ? ORDER BY p.executions DESC, p.id, v.occurrences DESC, v.id LIMIT ?`,
      )
      .all(...resultParams, uploadId, status, MAX_DETAILS_PER_STATUS) as unknown as EntryRow[];
    const total = statusRows.find((row) => row.status === status)?.n ?? 0;
    details[status] = {
      entries: rows.map((row) => {
        const meta = JSON.parse(row.params_meta) as ParamMeta[];
        const values = JSON.parse(row.params_json) as Json[];
        return {
          namespace: row.namespace,
          operation: row.op,
          parameters: values.map((value, index) => ({ label: meta[index]?.label ?? `#${index + 1}`, value })),
          occurrences: row.occurrences,
          executedAt: row.executed_at,
          detail: JSON.parse(row.detail_json) as ResultDetail,
        };
      }),
      omitted: Math.max(0, total - rows.length),
    };
  }

  return {
    application: 'QueryParity',
    generatedAt: new Date().toISOString(),
    log: {
      name: upload.name,
      uploadedAt: upload.uploaded_at,
      firstEntry: stats?.firstTimestamp ?? null,
      lastEntry: stats?.lastTimestamp ?? null,
    },
    scope: run ? { type: 'run', runId: run.id, label: run.scope_label, state: run.state } : { type: 'latest' },
    versions,
    tested: span,
    counts,
    cancelled,
    patternCounts,
    risks: [...risks.values()].sort((a, b) => a.ruleSetVersion.localeCompare(b.ruleSetVersion, undefined, { numeric: true })),
    patterns,
    details,
  };
}

export function reportFileName(report: Report, extension: string): string {
  const stamp = report.generatedAt.slice(0, 19).replace(/[-:]/g, '').replace('T', '-');
  return `queryparity-report-${stamp}.${extension}`;
}
