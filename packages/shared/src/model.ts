/**
 * Types and constants shared by the QueryParity server and web UI.
 * Everything here is plain data: it travels over HTTP as JSON.
 */

/** A JSON value. Queries and documents are carried as Extended JSON trees. */
export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };

// ---------------------------------------------------------------------------
// Statuses and operations
// ---------------------------------------------------------------------------

export const TEST_STATUSES = ['match', 'mismatch', 'inconclusive', 'error', 'skipped'] as const;
export type TestStatus = (typeof TEST_STATUSES)[number];
export type DisplayStatus = TestStatus | 'untested';

/** Worst first. A pattern takes the worst status found among its tested value sets. */
export const STATUS_SEVERITY: readonly TestStatus[] = ['mismatch', 'error', 'inconclusive', 'skipped', 'match'];

export const STATUS_LABELS: Record<DisplayStatus, string> = {
  match: 'Match',
  mismatch: 'Mismatch',
  inconclusive: 'Inconclusive',
  error: 'Error',
  skipped: 'Skipped',
  untested: 'Not tested',
};

export const OPERATIONS = ['find', 'aggregate', 'count', 'distinct', 'update', 'delete', 'findAndModify'] as const;
export type Operation = (typeof OPERATIONS)[number] | 'unknown';

export type StatusCounts = Record<TestStatus, number>;

export function emptyStatusCounts(): StatusCounts {
  return { match: 0, mismatch: 0, inconclusive: 0, error: 0, skipped: 0 };
}

export function worstStatus(counts: StatusCounts): DisplayStatus {
  for (const status of STATUS_SEVERITY) {
    if (counts[status] > 0) return status;
  }
  return 'untested';
}

// ---------------------------------------------------------------------------
// Query shape
// ---------------------------------------------------------------------------

/** Key of the object that stands for a parameter inside a stored query shape: `{ "$qp": 0 }`. */
export const PLACEHOLDER_KEY = '$qp';

export function isPlaceholder(value: Json | undefined): value is { [PLACEHOLDER_KEY]: number } {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    typeof value[PLACEHOLDER_KEY] === 'number' &&
    Object.keys(value).length === 1
  );
}

export interface ParamMeta {
  /** Human readable location, e.g. `status`, `createdAt.$gte`, `[0].$match.customerId`. */
  label: string;
  /** Operator the value is used with, when it sits in a predicate (`$eq` for implicit equality). */
  operator?: string;
  /** Where the value sits: a match predicate, an aggregation expression, or a command option. */
  context: 'match' | 'expr' | 'option';
}

export type RelationType = '$lookup' | '$unionWith' | '$graphLookup';

export interface CollectionRelation {
  type: RelationType;
  /** Namespace the stage runs on. */
  from: string;
  /** Namespace the stage reads from. */
  to: string;
  localField?: string;
  foreignField?: string;
  as?: string;
}

// ---------------------------------------------------------------------------
// Uploads
// ---------------------------------------------------------------------------

export type UploadStatus = 'uploaded' | 'parsing' | 'parsed' | 'failed';

export interface UploadInfo {
  id: number;
  name: string;
  sizeBytes: number;
  uploadedAt: string;
  status: UploadStatus;
  error: string | null;
  parsedAt: string | null;
  stats: ParseStats | null;
}

export interface ParseStats {
  files: number;
  lines: number;
  slowQueryLines: number;
  extracted: number;
  excludedInternal: number;
  excludedUnsupported: number;
  getMoreMerged: number;
  notReplayable: number;
  unparseable: number;
  patterns: number;
  valueSets: number;
  firstTimestamp: string | null;
  lastTimestamp: string | null;
}

export interface ParseProgress {
  uploadId: number;
  bytesRead: number;
  totalBytes: number;
  lines: number;
  extracted: number;
  currentFile: string | null;
}

// ---------------------------------------------------------------------------
// Patterns and value sets
// ---------------------------------------------------------------------------

export interface PatternRisk {
  ruleId: string;
  ruleSetVersion: string;
  severity: RuleSeverity;
  title: string;
  explanation: string;
  /** Number of value sets of the pattern the rule matches. */
  valueSets: number;
}

export interface PatternSummary {
  id: number;
  db: string;
  collection: string;
  namespace: string;
  operation: Operation;
  executions: number;
  valueSetCount: number;
  notReplayableCount: number;
  paramCount: number;
  /** The query shape on one line, with `?` for each parameter; cut short when long. */
  preview: string;
  /** Every collection the pattern touches, the primary one first. */
  collections: string[];
  multiCollection: boolean;
  status: DisplayStatus;
  statusCounts: StatusCounts;
  testedCount: number;
  risks: PatternRisk[];
  firstSeen: string | null;
  lastSeen: string | null;
}

export interface PatternDetail extends PatternSummary {
  /** Normalized command with `{ "$qp": n }` placeholders in place of parameter values. */
  shape: Json;
  params: ParamMeta[];
  relations: CollectionRelation[];
}

export interface ValueSetRow {
  id: number;
  params: Json[];
  occurrences: number;
  replayable: boolean;
  notReplayableReason: string | null;
  status: DisplayStatus;
  resultId: number | null;
  riskRuleIds: string[];
  firstSeen: string | null;
  lastSeen: string | null;
}

export interface Page<T> {
  total: number;
  offset: number;
  items: T[];
}

export interface Facets {
  databases: string[];
  collections: { db: string; collection: string }[];
  operations: Operation[];
}

export type PatternSortKey = 'namespace' | 'operation' | 'executions' | 'valueSets' | 'status' | 'risk';

// ---------------------------------------------------------------------------
// Connections
// ---------------------------------------------------------------------------

export type ClusterRole = 'source' | 'target';

export interface ClusterInfo {
  role: ClusterRole;
  connected: boolean;
  /** Host names only. Credentials never leave the server. */
  hosts: string[];
  version: string | null;
  versionArray: number[] | null;
  connectedAt: string | null;
}

export interface ConnectionWarning {
  code: 'same-version' | 'target-older';
  message: string;
}

export interface ConnectionsState {
  source: ClusterInfo;
  target: ClusterInfo;
  warnings: ConnectionWarning[];
}

export interface ConnectRequest {
  uri: string;
  username?: string;
  password?: string;
}

// ---------------------------------------------------------------------------
// Runs and results
// ---------------------------------------------------------------------------

export type RunScope =
  | { type: 'valueSet'; valueSetId: number }
  | { type: 'pattern'; patternId: number }
  | { type: 'all'; filters?: PatternFilters };

export interface PatternFilters {
  db?: string;
  collection?: string;
  operation?: string;
  status?: string;
  multiCollection?: boolean;
  risk?: boolean;
  search?: string;
}

export interface RunOptions {
  /** Queries executed in parallel. Each query runs on both clusters. */
  concurrency: number;
  /** Per-query timeout in milliseconds. */
  timeoutMs: number;
  /** Maximum number of documents fetched per query and per cluster. */
  documentCap: number;
}

export const RUN_LIMITS = {
  concurrency: { min: 1, max: 10, default: 5 },
  timeoutMs: { min: 1_000, max: 600_000, default: 30_000 },
  documentCap: { min: 100, max: 200_000, default: 10_000 },
} as const;

export interface RunPreview {
  total: number;
  replayable: number;
  notReplayable: number;
  patterns: number;
}

export type RunState = 'running' | 'paused' | 'completed' | 'cancelled';

export interface RunInfo {
  id: number;
  uploadId: number;
  scope: RunScope;
  scopeLabel: string;
  state: RunState;
  options: RunOptions;
  sourceVersion: string;
  targetVersion: string;
  sourceHosts: string[];
  targetHosts: string[];
  startedAt: string;
  finishedAt: string | null;
  total: number;
  completed: number;
  counts: StatusCounts;
  /** Value sets left untouched because the run was cancelled. */
  cancelledRemaining: number;
}

export interface SideOutcome {
  ok: boolean;
  durationMs: number;
  /** Number of documents or values returned. */
  count?: number;
  /** True when the document cap cut the result short. */
  capped?: boolean;
  timedOut?: boolean;
  error?: { code?: number; codeName?: string; message: string };
}

export interface FieldDiff {
  path: string;
  kind: 'changed' | 'only-in-source' | 'only-in-target';
  source?: Json;
  target?: Json;
}

export interface ChangedDocument {
  id: Json;
  fields: FieldDiff[];
  fieldCount: number;
}

export interface ResultDiff {
  /** Documents (or distinct values) returned only by the source. */
  onlyInSource: Json[];
  onlyInSourceCount: number;
  onlyInTarget: Json[];
  onlyInTargetCount: number;
  /** Documents present on both sides with the same `_id` but different content. */
  changed: ChangedDocument[];
  changedCount: number;
  /** Same documents, different order, on a query that defines an order. */
  orderDiffers?: boolean;
  firstOrderDifference?: number;
  /** For `count`: the two numbers. */
  scalar?: { source: Json; target: Json };
}

export interface ResultDetail {
  status: TestStatus;
  /** One-sentence explanation of the status. */
  reason: string;
  kind: 'documents' | 'count' | 'values' | 'none';
  /** True when the query defines a result order, so order was compared. */
  ordered: boolean;
  /** The exact read command sent to both clusters, as Extended JSON. */
  command: Json | null;
  /** Set when the logged operation was replaced by a read, e.g. an update replayed as a find. */
  rewrittenFrom?: string;
  source?: SideOutcome;
  target?: SideOutcome;
  diff?: ResultDiff;
  notes: string[];
}

export interface ResultInfo {
  id: number;
  runId: number;
  patternId: number;
  valueSetId: number;
  status: TestStatus;
  executedAt: string;
  sourceVersion: string;
  targetVersion: string;
  detail: ResultDetail;
}

// ---------------------------------------------------------------------------
// Version risk rules
// ---------------------------------------------------------------------------

export type RuleSeverity = 'high' | 'medium' | 'low';

export interface RuleInfo {
  id: string;
  severity: RuleSeverity;
  title: string;
  explanation: string;
}

export interface RuleSetInfo {
  file: string;
  version: string | null;
  description: string | null;
  rules: RuleInfo[];
  /** Set when the file could not be loaded; the file is then ignored. */
  error: string | null;
  /** True when the rule set lies between the source and target versions. */
  applies: boolean;
}

export interface RulesState {
  directory: string;
  ruleSets: RuleSetInfo[];
  /** False until both cluster versions are known. */
  evaluated: boolean;
  sourceVersion: string | null;
  targetVersion: string | null;
}

// ---------------------------------------------------------------------------
// Server events (SSE)
// ---------------------------------------------------------------------------

export type ServerEvent =
  | { type: 'parse-progress'; progress: ParseProgress }
  | { type: 'uploads-changed' }
  | { type: 'patterns-changed'; uploadId: number | null }
  | { type: 'connections-changed' }
  | { type: 'rules-changed' }
  | { type: 'run'; run: RunInfo | null }
  | { type: 'results-changed'; patternIds: number[] };

export interface AppInfo {
  version: string;
  dataDirectory: string;
  rulesDirectory: string;
}

export interface ApiError {
  error: string;
}

