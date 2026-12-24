import { parentPort, workerData } from 'node:worker_threads';
import type { ParseProgress, ParseStats } from '@queryparity/shared';
import { openDatabase } from '../db.ts';
import { parseLogFile } from './parseLog.ts';

/** Input of the worker thread that parses one uploaded log. */
export interface ParseWorkerInput {
  databaseFile: string;
  uploadId: number;
  file: string;
  displayName: string;
}

export type ParseWorkerMessage =
  | { type: 'progress'; progress: ParseProgress }
  | { type: 'done'; stats: ParseStats }
  | { type: 'error'; message: string };

const port = parentPort;
if (!port) throw new Error('parseWorker must be started as a worker thread');

const input = workerData as ParseWorkerInput;
const send = (message: ParseWorkerMessage): void => port.postMessage(message);

// The server asks for a clean stop (store closed, locks released) before "Clear all logs".
let cancelled = false;
port.on('message', (message: unknown) => {
  if (message === 'cancel') cancelled = true;
});
port.unref();

try {
  const db = openDatabase(input.databaseFile);
  try {
    const stats = await parseLogFile({
      db,
      uploadId: input.uploadId,
      file: input.file,
      displayName: input.displayName,
      onProgress: (progress) => send({ type: 'progress', progress }),
      isCancelled: () => cancelled,
    });
    send({ type: 'done', stats });
  } finally {
    db.close();
  }
} catch (error) {
  send({ type: 'error', message: error instanceof Error ? error.message : String(error) });
}
