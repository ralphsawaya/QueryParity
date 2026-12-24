import { DatabaseSync } from 'node:sqlite';

const SCHEMA_VERSION = 1;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS uploads (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  stored_name TEXT NOT NULL,
  size_bytes INTEGER NOT NULL,
  uploaded_at TEXT NOT NULL,
  status TEXT NOT NULL,
  error TEXT,
  parsed_at TEXT,
  stats_json TEXT
);

CREATE TABLE IF NOT EXISTS patterns (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  upload_id INTEGER NOT NULL REFERENCES uploads(id) ON DELETE CASCADE,
  key TEXT NOT NULL,
  db TEXT NOT NULL,
  coll TEXT NOT NULL,
  namespace TEXT NOT NULL,
  op TEXT NOT NULL,
  shape_json TEXT NOT NULL,
  params_json TEXT NOT NULL,
  relations_json TEXT NOT NULL,
  collections_json TEXT NOT NULL,
  multi_collection INTEGER NOT NULL DEFAULT 0,
  executions INTEGER NOT NULL DEFAULT 0,
  value_set_count INTEGER NOT NULL DEFAULT 0,
  not_replayable_count INTEGER NOT NULL DEFAULT 0,
  st_match INTEGER NOT NULL DEFAULT 0,
  st_mismatch INTEGER NOT NULL DEFAULT 0,
  st_inconclusive INTEGER NOT NULL DEFAULT 0,
  st_error INTEGER NOT NULL DEFAULT 0,
  st_skipped INTEGER NOT NULL DEFAULT 0,
  risk_count INTEGER NOT NULL DEFAULT 0,
  first_seen TEXT,
  last_seen TEXT,
  UNIQUE (upload_id, key)
);
CREATE INDEX IF NOT EXISTS patterns_upload ON patterns (upload_id, executions DESC);

CREATE TABLE IF NOT EXISTS pattern_collections (
  pattern_id INTEGER NOT NULL REFERENCES patterns(id) ON DELETE CASCADE,
  db TEXT NOT NULL,
  coll TEXT NOT NULL,
  role TEXT NOT NULL,
  PRIMARY KEY (pattern_id, db, coll, role)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS pattern_collections_coll ON pattern_collections (coll, db);

CREATE TABLE IF NOT EXISTS value_sets (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  pattern_id INTEGER NOT NULL REFERENCES patterns(id) ON DELETE CASCADE,
  key TEXT NOT NULL,
  params_json TEXT NOT NULL,
  occurrences INTEGER NOT NULL DEFAULT 0,
  replayable INTEGER NOT NULL DEFAULT 1,
  reason TEXT,
  first_seen TEXT,
  last_seen TEXT,
  last_status TEXT,
  last_result_id INTEGER,
  risk_ids TEXT,
  UNIQUE (pattern_id, key)
);
CREATE INDEX IF NOT EXISTS value_sets_pattern_occ ON value_sets (pattern_id, occurrences DESC);

CREATE TABLE IF NOT EXISTS pattern_risks (
  pattern_id INTEGER NOT NULL REFERENCES patterns(id) ON DELETE CASCADE,
  rule_id TEXT NOT NULL,
  rule_set_version TEXT NOT NULL,
  severity TEXT NOT NULL,
  title TEXT NOT NULL,
  explanation TEXT NOT NULL,
  value_sets INTEGER NOT NULL,
  applies_to_all INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (pattern_id, rule_set_version, rule_id)
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  upload_id INTEGER NOT NULL REFERENCES uploads(id) ON DELETE CASCADE,
  scope_json TEXT NOT NULL,
  scope_label TEXT NOT NULL,
  state TEXT NOT NULL,
  options_json TEXT NOT NULL,
  source_version TEXT NOT NULL,
  target_version TEXT NOT NULL,
  source_hosts TEXT NOT NULL,
  target_hosts TEXT NOT NULL,
  started_at TEXT NOT NULL,
  finished_at TEXT,
  total INTEGER NOT NULL DEFAULT 0,
  completed INTEGER NOT NULL DEFAULT 0,
  c_match INTEGER NOT NULL DEFAULT 0,
  c_mismatch INTEGER NOT NULL DEFAULT 0,
  c_inconclusive INTEGER NOT NULL DEFAULT 0,
  c_error INTEGER NOT NULL DEFAULT 0,
  c_skipped INTEGER NOT NULL DEFAULT 0,
  cancelled_remaining INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS results (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id INTEGER NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  pattern_id INTEGER NOT NULL,
  value_set_id INTEGER NOT NULL,
  status TEXT NOT NULL,
  executed_at TEXT NOT NULL,
  detail_json TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS results_run ON results (run_id, status);
CREATE INDEX IF NOT EXISTS results_value_set ON results (value_set_id);
`;

const TABLES = ['results', 'runs', 'pattern_risks', 'value_sets', 'pattern_collections', 'patterns', 'uploads'];

/**
 * Opens the local store. Both the server and the parse worker call this, each with its own
 * connection; WAL mode lets the UI keep reading while a log is being parsed.
 */
export function openDatabase(file: string): DatabaseSync {
  const db = new DatabaseSync(file);
  db.exec('PRAGMA journal_mode = WAL');
  db.exec('PRAGMA synchronous = NORMAL');
  db.exec('PRAGMA foreign_keys = ON');
  db.exec('PRAGMA busy_timeout = 15000');
  const row = db.prepare('PRAGMA user_version').get() as { user_version: number } | undefined;
  const current = row?.user_version ?? 0;
  if (current !== SCHEMA_VERSION) {
    if (current !== 0) {
      // Everything in the store is derived from uploaded logs, so an outdated schema is rebuilt.
      for (const table of TABLES) db.exec(`DROP TABLE IF EXISTS ${table}`);
    }
    db.exec(SCHEMA);
    db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
  }
  return db;
}

export function transaction<T>(db: DatabaseSync, work: () => T): T {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = work();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    try {
      db.exec('ROLLBACK');
    } catch {
      // The transaction is already closed; keep the original error.
    }
    throw error;
  }
}

/** Removes every row of every table ("Clear all logs"). */
export function wipeDatabase(db: DatabaseSync): void {
  transaction(db, () => {
    for (const table of TABLES) db.exec(`DELETE FROM ${table}`);
    db.exec("DELETE FROM sqlite_sequence WHERE name IN ('uploads','patterns','value_sets','runs','results')");
  });
  db.exec('VACUUM');
}

/** Removes everything derived from one upload, keeping the upload row itself. */
export function deleteDerivedData(db: DatabaseSync, uploadId: number): void {
  transaction(db, () => {
    db.prepare('DELETE FROM results WHERE run_id IN (SELECT id FROM runs WHERE upload_id = ?)').run(uploadId);
    db.prepare('DELETE FROM runs WHERE upload_id = ?').run(uploadId);
    db.prepare(
      'DELETE FROM pattern_risks WHERE pattern_id IN (SELECT id FROM patterns WHERE upload_id = ?)',
    ).run(uploadId);
    db.prepare('DELETE FROM value_sets WHERE pattern_id IN (SELECT id FROM patterns WHERE upload_id = ?)').run(
      uploadId,
    );
    db.prepare(
      'DELETE FROM pattern_collections WHERE pattern_id IN (SELECT id FROM patterns WHERE upload_id = ?)',
    ).run(uploadId);
    db.prepare('DELETE FROM patterns WHERE upload_id = ?').run(uploadId);
  });
}
