import type { DatabaseSync } from 'node:sqlite';
import type { ParseProgress, ParseStats } from '@queryparity/shared';
import { deleteDerivedData, transaction } from '../db.ts';
import {
  LogExtractor,
  patternCollections,
  patternize,
  type ExtractedOperation,
  type PatternizedOperation,
} from '../extract/extractor.ts';
import { openLogSources, type ReadProgress } from './archive.ts';
import { forEachLine } from './lines.ts';

/** Operations buffered in memory before they are written to the store in one transaction. */
const BATCH_SIZE = 20_000;
const PROGRESS_INTERVAL_MS = 200;

interface PendingValueSet {
  paramsJson: string;
  occurrences: number;
  reason: string | null;
  first: string | null;
  last: string | null;
}

interface PendingPattern {
  operation: ExtractedOperation;
  patternized: PatternizedOperation;
  executions: number;
  first: string | null;
  last: string | null;
  valueSets: Map<string, PendingValueSet>;
}

function earlier(a: string | null, b: string | null): string | null {
  if (a === null) return b;
  if (b === null) return a;
  return a < b ? a : b;
}

function later(a: string | null, b: string | null): string | null {
  if (a === null) return b;
  if (b === null) return a;
  return a > b ? a : b;
}

/**
 * Parses one uploaded file into patterns and value sets.
 *
 * The file is read as a stream and aggregated in batches, so memory use stays flat whatever the
 * size of the log. Runs inside a worker thread (see parseWorker.ts), but has no dependency on it.
 */
export async function parseLogFile(options: {
  db: DatabaseSync;
  uploadId: number;
  file: string;
  displayName: string;
  onProgress: (progress: ParseProgress) => void;
  /** Checked between chunks of input; parsing stops with an error once it returns true. */
  isCancelled?: () => boolean;
}): Promise<ParseStats> {
  const { db, uploadId, file, displayName, onProgress } = options;
  const checkCancelled = (): void => {
    if (options.isCancelled?.()) throw new Error('Processing was cancelled.');
  };
  deleteDerivedData(db, uploadId);

  const insertPattern = db.prepare(
    `INSERT INTO patterns (upload_id, key, db, coll, namespace, op, shape_json, params_json, relations_json,
       collections_json, multi_collection)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const insertCollection = db.prepare(
    'INSERT OR IGNORE INTO pattern_collections (pattern_id, db, coll, role) VALUES (?, ?, ?, ?)',
  );
  const bumpPattern = db.prepare(
    `UPDATE patterns SET
       executions = executions + ?,
       first_seen = CASE WHEN first_seen IS NULL OR ? < first_seen THEN COALESCE(?, first_seen) ELSE first_seen END,
       last_seen = CASE WHEN last_seen IS NULL OR ? > last_seen THEN COALESCE(?, last_seen) ELSE last_seen END
     WHERE id = ?`,
  );
  const upsertValueSet = db.prepare(
    `INSERT INTO value_sets (pattern_id, key, params_json, occurrences, replayable, reason, first_seen, last_seen)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (pattern_id, key) DO UPDATE SET
       occurrences = occurrences + excluded.occurrences,
       first_seen = CASE WHEN first_seen IS NULL OR excluded.first_seen < first_seen
                         THEN COALESCE(excluded.first_seen, first_seen) ELSE first_seen END,
       last_seen = CASE WHEN last_seen IS NULL OR excluded.last_seen > last_seen
                        THEN COALESCE(excluded.last_seen, last_seen) ELSE last_seen END`,
  );

  const extractor = new LogExtractor();
  const patternIds = new Map<string, number>();
  let pending = new Map<string, PendingPattern>();
  let pendingCount = 0;
  let firstTimestamp: string | null = null;
  let lastTimestamp: string | null = null;

  const flush = (): void => {
    if (pendingCount === 0) return;
    const batch = pending;
    pending = new Map();
    pendingCount = 0;
    transaction(db, () => {
      for (const [key, item] of batch) {
        let patternId = patternIds.get(key);
        if (patternId === undefined) {
          const { operation, patternized } = item;
          const { collections, relations } = patternCollections(operation, patternized.fields);
          const names = collections.map((entry) => `${entry.db}.${entry.collection}`);
          const inserted = insertPattern.run(
            uploadId,
            key,
            operation.db,
            operation.collection,
            operation.namespace,
            operation.operation,
            patternized.shapeJson,
            JSON.stringify(patternized.meta),
            JSON.stringify(relations),
            JSON.stringify([...new Set(names)]),
            new Set(names).size > 1 ? 1 : 0,
          );
          patternId = Number(inserted.lastInsertRowid);
          patternIds.set(key, patternId);
          for (const entry of collections) insertCollection.run(patternId, entry.db, entry.collection, entry.role);
        }
        bumpPattern.run(item.executions, item.first, item.first, item.last, item.last, patternId);
        for (const [valueSetKey, valueSet] of item.valueSets) {
          upsertValueSet.run(
            patternId,
            valueSetKey,
            valueSet.paramsJson,
            valueSet.occurrences,
            valueSet.reason === null ? 1 : 0,
            valueSet.reason,
            valueSet.first,
            valueSet.last,
          );
        }
      }
    });
  };

  const add = (operation: ExtractedOperation): void => {
    const patternized = patternize(operation);
    const timestamp = operation.timestamp;
    firstTimestamp = earlier(firstTimestamp, timestamp);
    lastTimestamp = later(lastTimestamp, timestamp);

    let item = pending.get(patternized.patternKey);
    if (!item) {
      item = { operation, patternized, executions: 0, first: null, last: null, valueSets: new Map() };
      pending.set(patternized.patternKey, item);
    }
    item.executions += 1;
    item.first = earlier(item.first, timestamp);
    item.last = later(item.last, timestamp);

    const valueSet = item.valueSets.get(patternized.valueSetKey);
    if (valueSet) {
      valueSet.occurrences += 1;
      valueSet.first = earlier(valueSet.first, timestamp);
      valueSet.last = later(valueSet.last, timestamp);
    } else {
      item.valueSets.set(patternized.valueSetKey, {
        paramsJson: patternized.paramsJson,
        occurrences: 1,
        reason: operation.notReplayable,
        first: timestamp,
        last: timestamp,
      });
    }
    pendingCount += 1;
    if (pendingCount >= BATCH_SIZE) flush();
  };

  const progress: ReadProgress = { bytesRead: 0, totalBytes: 0 };
  let files = 0;
  let currentFile: string | null = null;
  let lastReport = 0;
  const report = (force: boolean): void => {
    const now = Date.now();
    if (!force && now - lastReport < PROGRESS_INTERVAL_MS) return;
    lastReport = now;
    onProgress({
      uploadId,
      bytesRead: Math.round(progress.bytesRead),
      totalBytes: progress.totalBytes,
      lines: extractor.stats.lines,
      extracted: extractor.stats.extracted,
      currentFile,
    });
  };

  for await (const source of openLogSources(file, displayName, progress)) {
    files += 1;
    currentFile = source.name;
    report(true);
    let sinceReport = 0;
    await forEachLine(source.stream, (line) => {
      const operation = extractor.process(line);
      if (operation) add(operation);
      sinceReport += 1;
      if (sinceReport >= 2_000) {
        sinceReport = 0;
        report(false);
        checkCancelled();
      }
    });
  }
  flush();

  db.prepare(
    `UPDATE patterns SET
       value_set_count = (SELECT COUNT(*) FROM value_sets v WHERE v.pattern_id = patterns.id),
       not_replayable_count = (SELECT COUNT(*) FROM value_sets v WHERE v.pattern_id = patterns.id AND v.replayable = 0)
     WHERE upload_id = ?`,
  ).run(uploadId);

  const totals = db
    .prepare(
      `SELECT COUNT(*) AS patterns, COALESCE(SUM(value_set_count), 0) AS valueSets
       FROM patterns WHERE upload_id = ?`,
    )
    .get(uploadId) as { patterns: number; valueSets: number };

  progress.bytesRead = progress.totalBytes;
  report(true);

  return {
    files,
    ...extractor.stats,
    patterns: totals.patterns,
    valueSets: totals.valueSets,
    firstTimestamp,
    lastTimestamp,
  };
}
