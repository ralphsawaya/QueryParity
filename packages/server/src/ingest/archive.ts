import { createReadStream } from 'node:fs';
import { open, stat } from 'node:fs/promises';
import path from 'node:path';
import { Readable, Transform } from 'node:stream';
import { createGunzip } from 'node:zlib';
import tar from 'tar-stream';
import yauzl from 'yauzl';

/**
 * Reads log files out of an upload, whatever its packaging: plain text, .gz, .zip, .tar or .tgz.
 *
 * Everything is done in JavaScript (node:zlib, tar-stream, yauzl): no external tool is called, so
 * behaviour is the same on macOS and Windows. Entries are streamed and never written to disk.
 * The format is recognized from the file content, not from its extension.
 */

export interface LogSource {
  /** Name of the file, or of the entry inside an archive (always with forward slashes). */
  name: string;
  stream: Readable;
}

/** Updated while reading, in bytes of the uploaded (compressed) file. */
export interface ReadProgress {
  bytesRead: number;
  totalBytes: number;
}

export type ArchiveKind = 'gzip' | 'zip' | 'tar' | 'text';

export function detectKind(head: Uint8Array): ArchiveKind {
  if (head.length >= 2 && head[0] === 0x1f && head[1] === 0x8b) return 'gzip';
  if (head.length >= 4 && head[0] === 0x50 && head[1] === 0x4b && (head[2] === 3 || head[2] === 5 || head[2] === 7)) {
    return 'zip';
  }
  if (head.length >= 262 && Buffer.from(head.subarray(257, 262)).toString('latin1') === 'ustar') return 'tar';
  return 'text';
}

async function readHead(file: string, length: number): Promise<Buffer> {
  const handle = await open(file, 'r');
  try {
    const buffer = Buffer.alloc(length);
    const { bytesRead } = await handle.read(buffer, 0, length, 0);
    return buffer.subarray(0, bytesRead);
  } finally {
    await handle.close();
  }
}

/** First bytes of the decompressed content of a gzip file, to tell .tgz from .gz. */
function gunzipHead(file: string, length: number): Promise<Buffer> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let size = 0;
    const input = createReadStream(file);
    const gunzip = createGunzip();
    const finish = (): void => {
      input.destroy();
      gunzip.destroy();
      resolve(Buffer.concat(chunks));
    };
    gunzip.on('data', (chunk: Buffer) => {
      chunks.push(chunk);
      size += chunk.length;
      if (size >= length) finish();
    });
    gunzip.on('end', finish);
    gunzip.on('error', finish);
    input.on('error', finish);
    input.pipe(gunzip);
  });
}

/** Files that archivers add on their own: folders, macOS resource forks, hidden files. */
function isJunkEntry(name: string): boolean {
  const normalized = name.replaceAll('\\', '/');
  if (normalized.endsWith('/')) return true;
  if (normalized.split('/').includes('__MACOSX')) return true;
  return path.posix.basename(normalized).startsWith('.');
}

function forwardError(from: { on(event: 'error', listener: (error: Error) => void): unknown }, to: Readable | tar.Extract): void {
  from.on('error', (error) => to.destroy(error));
}

/**
 * Archives often hold `.gz` files (one per host and day). The entry content decides, not its name.
 */
async function gunzipIfNeeded(stream: AsyncIterable<Buffer>): Promise<Readable> {
  const iterator = stream[Symbol.asyncIterator]();
  const head: Buffer[] = [];
  let size = 0;
  let ended = false;
  while (size < 2) {
    const next = await iterator.next();
    if (next.done) {
      ended = true;
      break;
    }
    head.push(next.value);
    size += next.value.length;
  }
  const first = Buffer.concat(head);
  const rest = Readable.from(
    (async function* () {
      if (first.length > 0) yield first;
      if (ended) return;
      for (;;) {
        const next = await iterator.next();
        if (next.done) return;
        yield next.value;
      }
    })(),
    { objectMode: false },
  );
  if (detectKind(first) !== 'gzip') return rest;
  const gunzip = createGunzip();
  forwardError(rest, gunzip);
  return rest.pipe(gunzip);
}

async function* tarSources(input: Readable): AsyncGenerator<LogSource> {
  const extract = tar.extract();
  forwardError(input, extract);
  input.pipe(extract);
  for await (const entry of extract) {
    const { name, type } = entry.header;
    if (type !== 'file' || isJunkEntry(name)) {
      entry.resume();
      continue;
    }
    yield { name: name.replaceAll('\\', '/'), stream: await gunzipIfNeeded(entry as AsyncIterable<Buffer>) };
  }
}

function openZip(file: string): Promise<yauzl.ZipFile> {
  return new Promise((resolve, reject) => {
    yauzl.open(file, { lazyEntries: true, autoClose: false }, (error, zip) => {
      if (error || !zip) reject(error ?? new Error('Cannot open zip file'));
      else resolve(zip);
    });
  });
}

function nextZipEntry(zip: yauzl.ZipFile): Promise<yauzl.Entry | null> {
  return new Promise((resolve, reject) => {
    const cleanup = (): void => {
      zip.off('entry', onEntry);
      zip.off('end', onEnd);
      zip.off('error', onError);
    };
    const onEntry = (entry: yauzl.Entry): void => {
      cleanup();
      resolve(entry);
    };
    const onEnd = (): void => {
      cleanup();
      resolve(null);
    };
    const onError = (error: Error): void => {
      cleanup();
      reject(error);
    };
    zip.on('entry', onEntry);
    zip.on('end', onEnd);
    zip.on('error', onError);
    zip.readEntry();
  });
}

function openZipEntry(zip: yauzl.ZipFile, entry: yauzl.Entry): Promise<Readable> {
  return new Promise((resolve, reject) => {
    zip.openReadStream(entry, (error, stream) => {
      if (error || !stream) reject(error ?? new Error(`Cannot read ${entry.fileName}`));
      else resolve(stream);
    });
  });
}

async function* zipSources(file: string, progress: ReadProgress): AsyncGenerator<LogSource> {
  const zip = await openZip(file);
  try {
    let done = 0;
    for (;;) {
      const entry = await nextZipEntry(zip);
      if (!entry) break;
      if (isJunkEntry(entry.fileName)) continue;
      const raw = await openZipEntry(zip, entry);
      // yauzl hands out decompressed data; progress is reported in compressed bytes.
      const ratio = entry.uncompressedSize > 0 ? entry.compressedSize / entry.uncompressedSize : 0;
      const base = done;
      let read = 0;
      const counter = new Transform({
        transform(chunk: Buffer, _encoding, callback) {
          read += chunk.length;
          progress.bytesRead = Math.min(progress.totalBytes, base + read * ratio);
          callback(null, chunk);
        },
      });
      forwardError(raw, counter);
      yield { name: entry.fileName.replaceAll('\\', '/'), stream: await gunzipIfNeeded(raw.pipe(counter) as AsyncIterable<Buffer>) };
      done += entry.compressedSize;
      progress.bytesRead = Math.min(progress.totalBytes, done);
    }
  } finally {
    zip.close();
  }
}

/**
 * Yields the log files contained in an upload. Each stream must be read to its end before the
 * next one is requested.
 */
export async function* openLogSources(
  file: string,
  displayName: string,
  progress: ReadProgress,
): AsyncGenerator<LogSource> {
  progress.totalBytes = (await stat(file)).size;
  progress.bytesRead = 0;
  const kind = detectKind(await readHead(file, 512));

  if (kind === 'zip') {
    yield* zipSources(file, progress);
    progress.bytesRead = progress.totalBytes;
    return;
  }

  const input = createReadStream(file, { highWaterMark: 1024 * 1024 });
  const counter = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      progress.bytesRead += chunk.length;
      callback(null, chunk);
    },
  });
  forwardError(input, counter);
  const counted = input.pipe(counter);

  try {
    if (kind === 'gzip') {
      const inner = detectKind(await gunzipHead(file, 512));
      const gunzip = createGunzip();
      forwardError(counted, gunzip);
      counted.pipe(gunzip);
      if (inner === 'tar') yield* tarSources(gunzip);
      else yield { name: displayName, stream: gunzip };
    } else if (kind === 'tar') {
      yield* tarSources(counted);
    } else {
      yield { name: displayName, stream: counted };
    }
  } finally {
    input.destroy();
  }
}
