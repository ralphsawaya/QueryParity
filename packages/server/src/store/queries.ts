import type { DatabaseSync, SQLInputValue } from 'node:sqlite';
import {
  formatShell,
  TEST_STATUSES,
  worstStatus,
  type CollectionRelation,
  type DisplayStatus,
  type Facets,
  type Json,
  type Operation,
  type Page,
  type ParamMeta,
  type PatternDetail,
  type PatternFilters,
  type PatternRisk,
  type PatternSortKey,
  type ResultDetail,
  type ResultInfo,
  type RuleSeverity,
  type StatusCounts,
  type TestStatus,
  type ValueSetRow,
  type PatternSummary,
} from '@queryparity/shared';
import { riskKey } from '../rules/service.ts';

/** Read queries behind the pattern list, the value set table and the result view. */

interface PatternRow {
  id: number;
  db: string;
  coll: string;
  namespace: string;
  op: string;
  shape_json: string;
  params_json: string;
  relations_json: string;
  collections_json: string;
  multi_collection: number;
  executions: number;
  value_set_count: number;
  not_replayable_count: number;
  st_match: number;
  st_mismatch: number;
  st_inconclusive: number;
  st_error: number;
  st_skipped: number;
  risk_count: number;
  first_seen: string | null;
  last_seen: string | null;
}

interface RiskRow {
  pattern_id: number;
  rule_id: string;
  rule_set_version: string;
  severity: RuleSeverity;
  title: string;
  explanation: string;
  value_sets: number;
  applies_to_all: number;
}

/** Status shown for a pattern: the worst one among its tested value sets. */
export const PATTERN_STATUS_SQL = `CASE
  WHEN p.st_mismatch > 0 THEN 'mismatch'
  WHEN p.st_error > 0 THEN 'error'
  WHEN p.st_inconclusive > 0 THEN 'inconclusive'
  WHEN p.st_skipped > 0 THEN 'skipped'
  WHEN p.st_match > 0 THEN 'match'
  ELSE 'untested' END`;

const STATUS_RANK_SQL = `CASE
  WHEN p.st_mismatch > 0 THEN 5
  WHEN p.st_error > 0 THEN 4
  WHEN p.st_inconclusive > 0 THEN 3
  WHEN p.st_skipped > 0 THEN 2
  WHEN p.st_match > 0 THEN 1
  ELSE 0 END`;

const PATTERN_SORTS: Record<PatternSortKey, string> = {
  namespace: 'p.namespace COLLATE NOCASE',
  operation: 'p.op',
  executions: 'p.executions',
  valueSets: 'p.value_set_count',
  status: STATUS_RANK_SQL,
  risk: 'p.risk_count',
};

function likePattern(term: string): string {
  return `%${term.replace(/[\\%_]/g, (char) => `\\${char}`)}%`;
}

/** WHERE clause shared by the pattern list and by "Test all" restricted to the current filters. */
export function patternWhere(uploadId: number, filters: PatternFilters = {}): { sql: string; params: SQLInputValue[] } {
  const clauses = ['p.upload_id = ?'];
  const params: SQLInputValue[] = [uploadId];

  // A collection filter also selects the patterns that reach the collection through a join.
  if (filters.collection) {
    clauses.push(
      filters.db
        ? 'EXISTS (SELECT 1 FROM pattern_collections c WHERE c.pattern_id = p.id AND c.coll = ? AND c.db = ?)'
        : 'EXISTS (SELECT 1 FROM pattern_collections c WHERE c.pattern_id = p.id AND c.coll = ?)',
    );
    params.push(filters.collection);
    if (filters.db) params.push(filters.db);
  } else if (filters.db) {
    clauses.push('EXISTS (SELECT 1 FROM pattern_collections c WHERE c.pattern_id = p.id AND c.db = ?)');
    params.push(filters.db);
  }
  if (filters.operation) {
    clauses.push('p.op = ?');
    params.push(filters.operation);
  }
  if (filters.status === 'not-replayable') {
    clauses.push('p.not_replayable_count > 0');
  } else if (filters.status) {
    clauses.push(`${PATTERN_STATUS_SQL} = ?`);
    params.push(filters.status);
  }
  if (filters.multiCollection) clauses.push('p.multi_collection = 1');
  if (filters.risk) clauses.push('p.risk_count > 0');
  const search = filters.search?.trim();
  if (search) {
    clauses.push("(p.namespace LIKE ? ESCAPE '\\' OR p.shape_json LIKE ? ESCAPE '\\')");
    params.push(likePattern(search), likePattern(search));
  }
  return { sql: clauses.join(' AND '), params };
}

function statusCounts(row: PatternRow): StatusCounts {
  return {
    match: row.st_match,
    mismatch: row.st_mismatch,
    inconclusive: row.st_inconclusive,
    error: row.st_error,
    skipped: row.st_skipped,
  };
}

const PREVIEW_CHARS = 260;

/** The query shape on one line, so patterns on the same collection can be told apart in the list. */
function previewOf(shapeJson: string): string {
  const shape = JSON.parse(shapeJson) as Json;
  if (shape === null) return '';
  const text = formatShell(shape, { placeholder: () => '?' });
  return text.length > PREVIEW_CHARS ? `${text.slice(0, PREVIEW_CHARS)}…` : text;
}

function toSummary(row: PatternRow, risks: PatternRisk[]): PatternSummary {
  const counts = statusCounts(row);
  return {
    id: row.id,
    db: row.db,
    collection: row.coll,
    namespace: row.namespace,
    operation: row.op as Operation,
    executions: row.executions,
    valueSetCount: row.value_set_count,
    notReplayableCount: row.not_replayable_count,
    paramCount: (JSON.parse(row.params_json) as unknown[]).length,
    preview: previewOf(row.shape_json),
    collections: JSON.parse(row.collections_json) as string[],
    multiCollection: row.multi_collection === 1,
    status: worstStatus(counts),
    statusCounts: counts,
    testedCount: TEST_STATUSES.reduce((sum, status) => sum + counts[status], 0),
    risks,
    firstSeen: row.first_seen,
    lastSeen: row.last_seen,
  };
}

function toRisk(row: RiskRow): PatternRisk {
  return {
    ruleId: row.rule_id,
    ruleSetVersion: row.rule_set_version,
    severity: row.severity,
    title: row.title,
    explanation: row.explanation,
    valueSets: row.value_sets,
  };
}

const SEVERITY_ORDER: Record<RuleSeverity, number> = { high: 0, medium: 1, low: 2 };

function risksFor(db: DatabaseSync, patternIds: number[]): Map<number, RiskRow[]> {
  const byPattern = new Map<number, RiskRow[]>();
  if (patternIds.length === 0) return byPattern;
  const rows = db
    .prepare(`SELECT * FROM pattern_risks WHERE pattern_id IN (${patternIds.map(() => '?').join(',')})`)
    .all(...patternIds) as unknown as RiskRow[];
  for (const row of rows) {
    const list = byPattern.get(row.pattern_id);
    if (list) list.push(row);
    else byPattern.set(row.pattern_id, [row]);
  }
  for (const list of byPattern.values()) list.sort((a, b) => SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity]);
  return byPattern;
}

export function listPatterns(
  db: DatabaseSync,
  uploadId: number,
  options: {
    filters?: PatternFilters;
    sort?: PatternSortKey;
    descending?: boolean;
    offset?: number;
    limit?: number;
  },
): Page<PatternSummary> {
  const where = patternWhere(uploadId, options.filters);
  const sort = PATTERN_SORTS[options.sort ?? 'executions'] ?? PATTERN_SORTS.executions;
  const direction = (options.descending ?? true) ? 'DESC' : 'ASC';
  const offset = Math.max(0, options.offset ?? 0);
  const limit = Math.min(1_000, Math.max(1, options.limit ?? 200));

  const total = (db.prepare(`SELECT COUNT(*) AS n FROM patterns p WHERE ${where.sql}`).get(...where.params) as { n: number }).n;
  const rows = db
    .prepare(`SELECT p.* FROM patterns p WHERE ${where.sql} ORDER BY ${sort} ${direction}, p.id ASC LIMIT ? OFFSET ?`)
    .all(...where.params, limit, offset) as unknown as PatternRow[];
  const risks = risksFor(db, rows.filter((row) => row.risk_count > 0).map((row) => row.id));
  return { total, offset, items: rows.map((row) => toSummary(row, (risks.get(row.id) ?? []).map(toRisk))) };
}

export function getPattern(db: DatabaseSync, id: number): (PatternDetail & { uploadId: number }) | null {
  const row = db.prepare('SELECT p.* FROM patterns p WHERE p.id = ?').get(id) as unknown as
    | (PatternRow & { upload_id: number })
    | undefined;
  if (!row) return null;
  const risks = (risksFor(db, [id]).get(id) ?? []).map(toRisk);
  return {
    ...toSummary(row, risks),
    uploadId: row.upload_id,
    shape: JSON.parse(row.shape_json) as Json,
    params: JSON.parse(row.params_json) as ParamMeta[],
    relations: JSON.parse(row.relations_json) as CollectionRelation[],
  };
}

export function getFacets(db: DatabaseSync, uploadId: number): Facets {
  const collections = db
    .prepare(
      `SELECT DISTINCT c.db AS db, c.coll AS collection
       FROM pattern_collections c JOIN patterns p ON p.id = c.pattern_id
       WHERE p.upload_id = ? ORDER BY c.db COLLATE NOCASE, c.coll COLLATE NOCASE`,
    )
    .all(uploadId) as unknown as { db: string; collection: string }[];
  const operations = db
    .prepare('SELECT DISTINCT op FROM patterns WHERE upload_id = ? ORDER BY op')
    .all(uploadId) as unknown as { op: Operation }[];
  return {
    databases: [...new Set(collections.map((entry) => entry.db))],
    collections,
    operations: operations.map((row) => row.op),
  };
}

// ---------------------------------------------------------------------------
// Value sets
// ---------------------------------------------------------------------------

interface ValueSetDbRow {
  id: number;
  params_json: string;
  occurrences: number;
  replayable: number;
  reason: string | null;
  first_seen: string | null;
  last_seen: string | null;
  last_status: TestStatus | null;
  last_result_id: number | null;
  risk_ids: string | null;
}

export interface ValueSetQuery {
  search?: string;
  status?: string;
  risk?: boolean;
  /** `occurrences`, `status`, `lastSeen`, or `p<index>` to sort on a parameter column. */
  sort?: string;
  descending?: boolean;
  offset?: number;
  limit?: number;
}

export function listValueSets(db: DatabaseSync, patternId: number, query: ValueSetQuery): Page<ValueSetRow> {
  const clauses = ['v.pattern_id = ?'];
  const params: SQLInputValue[] = [patternId];
  const search = query.search?.trim();
  if (search) {
    clauses.push("v.params_json LIKE ? ESCAPE '\\'");
    // Values are stored as JSON text, where a double quote inside a string is escaped.
    params.push(likePattern(JSON.stringify(search).slice(1, -1)));
  }
  if (query.status === 'untested') clauses.push('v.last_status IS NULL');
  else if (query.status === 'not-replayable') clauses.push('v.replayable = 0');
  else if (query.status) {
    clauses.push('v.last_status = ?');
    params.push(query.status);
  }

  const allRisks = db
    .prepare('SELECT rule_id, rule_set_version FROM pattern_risks WHERE pattern_id = ? AND applies_to_all = 1')
    .all(patternId) as unknown as { rule_id: string; rule_set_version: string }[];
  const patternWide = allRisks.map((row) => riskKey(row.rule_set_version, row.rule_id));
  if (query.risk && patternWide.length === 0) clauses.push('v.risk_ids IS NOT NULL');

  const parameter = /^p(\d+)$/.exec(query.sort ?? '');
  let order = 'v.occurrences';
  if (parameter) {
    order = 'json_extract(v.params_json, ?)';
  } else if (query.sort === 'status') {
    order = "COALESCE(v.last_status, 'zz')";
  } else if (query.sort === 'lastSeen') {
    order = 'v.last_seen';
  }
  const direction = (query.descending ?? true) ? 'DESC' : 'ASC';
  const offset = Math.max(0, query.offset ?? 0);
  const limit = Math.min(1_000, Math.max(1, query.limit ?? 200));
  const where = clauses.join(' AND ');

  const total = (db.prepare(`SELECT COUNT(*) AS n FROM value_sets v WHERE ${where}`).get(...params) as { n: number }).n;
  const orderParams: SQLInputValue[] = parameter ? [`$[${parameter[1]}]`] : [];
  const rows = db
    .prepare(`SELECT v.* FROM value_sets v WHERE ${where} ORDER BY ${order} ${direction}, v.id ASC LIMIT ? OFFSET ?`)
    .all(...params, ...orderParams, limit, offset) as unknown as ValueSetDbRow[];

  return {
    total,
    offset,
    items: rows.map((row) => ({
      id: row.id,
      params: JSON.parse(row.params_json) as Json[],
      occurrences: row.occurrences,
      replayable: row.replayable === 1,
      notReplayableReason: row.reason,
      status: (row.last_status ?? 'untested') as DisplayStatus,
      resultId: row.last_result_id,
      riskRuleIds: [...new Set([...patternWide, ...(row.risk_ids ? (JSON.parse(row.risk_ids) as string[]) : [])])],
      firstSeen: row.first_seen,
      lastSeen: row.last_seen,
    })),
  };
}

// ---------------------------------------------------------------------------
// Results
// ---------------------------------------------------------------------------

export function getResult(db: DatabaseSync, id: number): ResultInfo | null {
  const row = db
    .prepare(
      `SELECT r.*, u.source_version, u.target_version
       FROM results r JOIN runs u ON u.id = r.run_id WHERE r.id = ?`,
    )
    .get(id) as
    | {
        id: number;
        run_id: number;
        pattern_id: number;
        value_set_id: number;
        status: TestStatus;
        executed_at: string;
        detail_json: string;
        source_version: string;
        target_version: string;
      }
    | undefined;
  if (!row) return null;
  return {
    id: row.id,
    runId: row.run_id,
    patternId: row.pattern_id,
    valueSetId: row.value_set_id,
    status: row.status,
    executedAt: row.executed_at,
    sourceVersion: row.source_version,
    targetVersion: row.target_version,
    detail: JSON.parse(row.detail_json) as ResultDetail,
  };
}
