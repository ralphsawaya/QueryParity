import { randomUUID } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { readdir, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import type { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import type { DatabaseSync } from 'node:sqlite';
import { Worker } from 'node:worker_threads';
import type { ParseStats, UploadInfo, UploadStatus } from '@queryparity/shared';
import { wipeDatabase } from '../db.ts';
import type { EventHub } from '../events.ts';
import type { AppPaths } from '../paths.ts';
import type { ParseWorkerInput, ParseWorkerMessage } from './parseWorker.ts';

export const ACCEPTED_EXTENSIONS = ['.log', '.gz', '.zip', '.tgz', '.tar', '.txt', '.json'];

interface UploadRow {
  id: number;
  name: string;
  stored_name: string;
  size_bytes: number;
  uploaded_at: string;
  status: UploadStatus;
  error: string | null;
  parsed_at: string | null;
  stats_json: string | null;
}

function toInfo(row: UploadRow): UploadInfo {
  return {
    id: row.id,
    name: row.name,
    sizeBytes: row.size_bytes,
    uploadedAt: row.uploaded_at,
    status: row.status,
    error: row.error,
    parsedAt: row.parsed_at,
    stats: row.stats_json ? (JSON.parse(row.stats_json) as ParseStats) : null,
  };
}

/** Keeps only the file name, whatever path separators the browser or OS sent. */
export function displayFileName(raw: string): string {
  const base = raw.replaceAll('\\', '/').split('/').pop() ?? '';
  // eslint-disable-next-line no-control-regex
  const cleaned = base.replace(/[\u0000-\u001f]/g, '').trim();
  return cleaned || 'upload.log';
}

export class HttpError extends Error {
  readonly statusCode: number;
  constructor(statusCode: number, message: string) {
    super(message);
    this.statusCode = statusCode;
  }
}

/** Stores uploaded logs on disk, keeps their history and runs the parser in a worker thread. */
export class UploadService {
  private readonly workers = new Map<number, Worker>();
  private readonly db: DatabaseSync;
  private readonly paths: AppPaths;
  private readonly events: EventHub;
  /** Called after a log has been parsed, e.g. to evaluate risk rules. */
  onParsed: (uploadId: number) => void = () => {};

  constructor(db: DatabaseSync, paths: AppPaths, events: EventHub) {
    this.db = db;
    this.paths = paths;
    this.events = events;
    // A parse interrupted by a shutdown leaves partial data behind; it must be run again.
    db.prepare(
      "UPDATE uploads SET status = 'failed', error = 'Processing was interrupted. Process the log again.' WHERE status = 'parsing'",
    ).run();
  }

  list(): UploadInfo[] {
    const rows = this.db.prepare('SELECT * FROM uploads ORDER BY id DESC').all() as unknown as UploadRow[];
    return rows.map(toInfo);
  }

  get(id: number): UploadInfo | null {
    const row = this.row(id);
    return row ? toInfo(row) : null;
  }

  private row(id: number): UploadRow | undefined {
    return this.db.prepare('SELECT * FROM uploads WHERE id = ?').get(id) as unknown as UploadRow | undefined;
  }

  /** Streams an uploaded file to the data folder. The content is never held in memory. */
  async store(originalName: string, content: Readable): Promise<UploadInfo> {
    const name = displayFileName(originalName);
    const extension = path.extname(name).toLowerCase();
    if (!ACCEPTED_EXTENSIONS.includes(extension)) {
      content.resume();
      throw new HttpError(400, `Unsupported file type "${extension || name}". Upload a .log, .gz, .zip or .tgz file.`);
    }
    // The stored name is generated: the original one may hold characters the file system rejects.
    const storedName = `${randomUUID()}${extension}`;
    const target = path.join(this.paths.uploadsDir, storedName);
    try {
      await pipeline(content, createWriteStream(target));
    } catch (error) {
      await rm(target, { force: true });
      throw error;
    }
    const { size } = await stat(target);
    if (size === 0) {
      await rm(target, { force: true });
      throw new HttpError(400, 'The file is empty.');
    }
    const inserted = this.db
      .prepare(
        "INSERT INTO uploads (name, stored_name, size_bytes, uploaded_at, status) VALUES (?, ?, ?, ?, 'uploaded')",
      )
      .run(name, storedName, size, new Date().toISOString());
    this.events.emit({ type: 'uploads-changed' });
    return this.get(Number(inserted.lastInsertRowid)) as UploadInfo;
  }

  isParsing(id?: number): boolean {
    return id === undefined ? this.workers.size > 0 : this.workers.has(id);
  }

  /** Starts parsing in a worker thread and returns at once; progress arrives as events. */
  process(id: number): UploadInfo {
    const row = this.row(id);
    if (!row) throw new HttpError(404, 'Log not found.');
    if (this.workers.has(id)) throw new HttpError(409, 'This log is already being processed.');

    this.db.prepare("UPDATE uploads SET status = 'parsing', error = NULL, stats_json = NULL WHERE id = ?").run(id);
    this.events.emit({ type: 'uploads-changed' });
    this.events.emit({ type: 'patterns-changed', uploadId: id });

    const input: ParseWorkerInput = {
      databaseFile: this.paths.databaseFile,
      uploadId: id,
      file: path.join(this.paths.uploadsDir, row.stored_name),
      displayName: row.name,
    };
    // Same file extension as this module: .ts when run from source, .js once compiled.
    const extension = path.extname(fileURLToPath(import.meta.url));
    const worker = new Worker(new URL(`./parseWorker${extension}`, import.meta.url), { workerData: input });
    this.workers.set(id, worker);

    let settled = false;
    const finish = (status: UploadStatus, error: string | null, stats: ParseStats | null): void => {
      if (settled) return;
      settled = true;
      this.workers.delete(id);
      this.db
        .prepare('UPDATE uploads SET status = ?, error = ?, stats_json = ?, parsed_at = ? WHERE id = ?')
        .run(status, error, stats ? JSON.stringify(stats) : null, stats ? new Date().toISOString() : null, id);
      this.events.emit({ type: 'uploads-changed' });
      this.events.emit({ type: 'patterns-changed', uploadId: id });
      if (status === 'parsed') this.onParsed(id);
    };

    worker.on('message', (message: ParseWorkerMessage) => {
      if (message.type === 'progress') this.events.emit({ type: 'parse-progress', progress: message.progress });
      else if (message.type === 'done') finish('parsed', null, message.stats);
      else finish('failed', message.message, null);
    });
    worker.on('error', (error) => finish('failed', error.message, null));
    worker.on('exit', (code) => {
      if (code !== 0) finish('failed', 'Processing stopped unexpectedly.', null);
    });

    return this.get(id) as UploadInfo;
  }

  /** Removes every uploaded file and all data derived from them. */
  async clearAll(): Promise<void> {
    const workers = [...this.workers.values()];
    this.workers.clear();
    await Promise.all(
      workers.map(
        (worker) =>
          new Promise<void>((resolve) => {
            // Ask for a clean stop first, so the worker closes its store connection.
            const timer = setTimeout(() => void worker.terminate(), 10_000);
            worker.once('exit', () => {
              clearTimeout(timer);
              resolve();
            });
            worker.postMessage('cancel');
          }),
      ),
    );
    wipeDatabase(this.db);
    for (const entry of await readdir(this.paths.uploadsDir)) {
      // Retries cover Windows, where a file stays locked for a moment after it was closed.
      await rm(path.join(this.paths.uploadsDir, entry), { recursive: true, force: true, maxRetries: 5, retryDelay: 150 });
    }
    this.events.emit({ type: 'uploads-changed' });
    this.events.emit({ type: 'patterns-changed', uploadId: null });
  }
}
