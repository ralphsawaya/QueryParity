import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { crc32, deflateRawSync, gzipSync } from 'node:zlib';
import { pack as tarPack } from 'tar-stream';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { openDatabase } from '../src/db.ts';
import { detectKind, openLogSources, type ReadProgress } from '../src/ingest/archive.ts';
import { forEachLine } from '../src/ingest/lines.ts';
import { parseLogFile } from '../src/ingest/parseLog.ts';
import { find, slowQuery } from './helpers.ts';

let directory = '';
beforeAll(async () => {
  directory = await mkdtemp(path.join(os.tmpdir(), 'queryparity-archive-'));
});
afterAll(async () => {
  await rm(directory, { recursive: true, force: true });
});

/** Builds a zip file by hand, so the test does not depend on any archiver being installed. */
function zip(entries: { name: string; content: Buffer; store?: boolean }[]): Buffer {
  const locals: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const entry of entries) {
    const name = Buffer.from(entry.name, 'utf8');
    const data = entry.store ? entry.content : deflateRawSync(entry.content);
    const method = entry.store ? 0 : 8;
    const checksum = crc32(entry.content);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6); // UTF-8 names
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(checksum, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(entry.content.length, 22);
    local.writeUInt16LE(name.length, 26);
    locals.push(local, name, data);

    const header = Buffer.alloc(46);
    header.writeUInt32LE(0x02014b50, 0);
    header.writeUInt16LE(20, 4);
    header.writeUInt16LE(20, 6);
    header.writeUInt16LE(0x0800, 8);
    header.writeUInt16LE(method, 10);
    header.writeUInt32LE(checksum, 16);
    header.writeUInt32LE(data.length, 20);
    header.writeUInt32LE(entry.content.length, 24);
    header.writeUInt16LE(name.length, 28);
    header.writeUInt32LE(offset, 42);
    central.push(header, name);
    offset += local.length + name.length + data.length;
  }
  const directoryBytes = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(directoryBytes.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directoryBytes, end]);
}

function tar(entries: { name: string; content: Buffer }[]): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const archive = tarPack();
    const chunks: Buffer[] = [];
    archive.on('data', (chunk) => chunks.push(chunk as Buffer));
    archive.on('end', () => resolve(Buffer.concat(chunks)));
    archive.on('error', reject);
    for (const entry of entries) archive.entry({ name: entry.name }, entry.content);
    archive.finalize();
  });
}

async function save(name: string, content: Buffer): Promise<string> {
  const file = path.join(directory, name);
  await writeFile(file, content);
  return file;
}

/** Reads an uploaded file the way the parser does: every log inside it, line by line. */
async function read(file: string): Promise<{ files: string[]; lines: string[]; progress: ReadProgress }> {
  const progress: ReadProgress = { bytesRead: 0, totalBytes: 0 };
  const files: string[] = [];
  const lines: string[] = [];
  for await (const source of openLogSources(file, path.basename(file), progress)) {
    files.push(source.name);
    await forEachLine(source.stream, (line) => lines.push(line));
  }
  return { files, lines, progress };
}

const LINES = ['{"n":1,"text":"première ligne"}', '{"n":2}', '{"n":3,"text":"dernière"}'];
const LOG = Buffer.from(`${LINES.join('\n')}\n`, 'utf8');
const OTHER_LINES = ['{"n":4}', '{"n":5}'];
const OTHER = Buffer.from(OTHER_LINES.join('\n'), 'utf8');

describe('recognizing the format from the content', () => {
  it('tells gzip, zip, tar and text apart', async () => {
    expect(detectKind(gzipSync(LOG))).toBe('gzip');
    expect(detectKind(zip([{ name: 'a.log', content: LOG }]))).toBe('zip');
    expect(detectKind(await tar([{ name: 'a.log', content: LOG }]))).toBe('tar');
    expect(detectKind(LOG)).toBe('text');
    expect(detectKind(Buffer.alloc(0))).toBe('text');
  });
});

describe('reading uploads', () => {
  it('reads a plain log', async () => {
    const result = await read(await save('mongodb.log', LOG));
    expect(result.files).toEqual(['mongodb.log']);
    expect(result.lines).toEqual(LINES);
    expect(result.progress.bytesRead).toBe(LOG.length);
    expect(result.progress.totalBytes).toBe(LOG.length);
  });

  it('reads a .gz', async () => {
    const compressed = gzipSync(LOG);
    const result = await read(await save('mongodb.log.gz', compressed));
    expect(result.lines).toEqual(LINES);
    expect(result.progress.bytesRead).toBe(compressed.length);
  });

  it('reads a .gz made of several members, as log rotation produces', async () => {
    const result = await read(await save('joined.log.gz', Buffer.concat([gzipSync(LOG), gzipSync(OTHER)])));
    expect(result.lines).toEqual([...LINES, ...OTHER_LINES]);
  });

  it('reads every log of a .zip, compressed or stored', async () => {
    const archive = zip([
      { name: 'logs/', content: Buffer.alloc(0), store: true },
      { name: 'logs/shard-00-00.log', content: LOG },
      { name: 'logs/shard-00-01.log', content: OTHER, store: true },
      { name: '__MACOSX/logs/._shard-00-00.log', content: Buffer.from('resource fork') },
      { name: 'logs/.DS_Store', content: Buffer.from('finder') },
    ]);
    const result = await read(await save('logs.zip', archive));
    expect(result.files).toEqual(['logs/shard-00-00.log', 'logs/shard-00-01.log']);
    expect(result.lines).toEqual([...LINES, ...OTHER_LINES]);
    expect(result.progress.bytesRead).toBe(result.progress.totalBytes);
  });

  it('reads a compressed log inside a .zip', async () => {
    const archive = zip([{ name: 'mongodb.log.gz', content: gzipSync(LOG) }]);
    expect((await read(await save('nested.zip', archive))).lines).toEqual(LINES);
  });

  it('reads every log of a .tgz', async () => {
    const archive = gzipSync(
      await tar([
        { name: 'atlas/host-1/mongodb.log', content: LOG },
        { name: 'atlas/host-2/mongodb.log', content: OTHER },
        { name: 'atlas/._mongodb.log', content: Buffer.from('resource fork') },
      ]),
    );
    const result = await read(await save('logs.tgz', archive));
    expect(result.files).toEqual(['atlas/host-1/mongodb.log', 'atlas/host-2/mongodb.log']);
    expect(result.lines).toEqual([...LINES, ...OTHER_LINES]);
  });

  it('reads a .tar that is not compressed', async () => {
    const archive = await tar([{ name: 'mongodb.log', content: LOG }]);
    expect((await read(await save('logs.tar', archive))).lines).toEqual(LINES);
  });

  it('does not rely on the file extension', async () => {
    expect((await read(await save('download', gzipSync(LOG)))).lines).toEqual(LINES);
    expect((await read(await save('wrong-name.log', zip([{ name: 'a.log', content: LOG }])))).lines).toEqual(LINES);
  });

  it('fails clearly on a damaged archive', async () => {
    const damaged = gzipSync(Buffer.alloc(200_000, 'queryparity log line\n')).subarray(0, 120);
    await expect(read(await save('damaged.gz', damaged))).rejects.toThrow();
  });
});

describe('reading lines', () => {
  async function linesOf(chunks: (string | Buffer)[]): Promise<string[]> {
    const lines: string[] = [];
    async function* stream(): AsyncGenerator<Buffer> {
      for (const chunk of chunks) yield Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8');
    }
    await forEachLine(stream(), (line) => lines.push(line));
    return lines;
  }

  it('handles Windows line endings', async () => {
    expect(await linesOf(['{"a":1}\r\n{"a":2}\r\n{"a":3}'])).toEqual(['{"a":1}', '{"a":2}', '{"a":3}']);
  });

  it('handles a byte order mark', async () => {
    expect(await linesOf([Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('{"a":1}\n{"a":2}\n')])])).toEqual([
      '{"a":1}',
      '{"a":2}',
    ]);
  });

  it('skips empty lines and reads a last line without a line break', async () => {
    expect(await linesOf(['{"a":1}\n\n\r\n{"a":2}'])).toEqual(['{"a":1}', '{"a":2}']);
  });

  it('joins lines and characters split across chunks', async () => {
    const text = Buffer.from('{"ville":"Besançon"}\r\n{"ville":"Nîmes"}\n', 'utf8');
    for (let cut = 1; cut < text.length; cut += 1) {
      expect(await linesOf([text.subarray(0, cut), text.subarray(cut)])).toEqual(['{"ville":"Besançon"}', '{"ville":"Nîmes"}']);
    }
  });
});

describe('processing an uploaded log', () => {
  const lines = [
    slowQuery('older', { ns: 'shop.orders', command: find({ customerId: 7 }) }),
    slowQuery('older', { ns: 'shop.orders', command: find({ customerId: 7 }) }),
    slowQuery('newer', { ns: 'shop.orders', command: find({ customerId: 9 }) }),
    slowQuery('newer', { ns: 'shop.orders', command: find({ status: 'OPEN' }, { limit: 5 }) }),
    slowQuery('newer', {
      ns: 'shop.orders',
      command: {
        aggregate: 'orders',
        pipeline: [{ $lookup: { from: 'customers', localField: 'customerId', foreignField: '_id', as: 'customer' } }],
        cursor: {},
        $db: 'shop',
      },
    }),
    slowQuery('newer', { ns: 'admin.$cmd', command: { hello: 1, $db: 'admin' } }),
    slowQuery('older', { ns: 'local.oplog.rs', command: { find: 'oplog.rs', filter: {}, $db: 'local' } }),
  ];

  async function process(name: string, content: Buffer) {
    const file = await save(name, content);
    const db = openDatabase(path.join(directory, `${name}.sqlite`));
    try {
      db.prepare(
        "INSERT INTO uploads (name, stored_name, size_bytes, uploaded_at, status) VALUES (?, ?, ?, '2026-03-02T00:00:00Z', 'parsing')",
      ).run(name, name, content.length);
      const progress: number[] = [];
      const stats = await parseLogFile({
        db,
        uploadId: 1,
        file,
        displayName: name,
        onProgress: (update) => progress.push(update.bytesRead / Math.max(update.totalBytes, 1)),
      });
      const patterns = db
        .prepare('SELECT namespace, op, executions, value_set_count, collections_json FROM patterns ORDER BY executions DESC, op')
        .all() as { namespace: string; op: string; executions: number; value_set_count: number; collections_json: string }[];
      const occurrences = db.prepare('SELECT occurrences FROM value_sets ORDER BY occurrences DESC').all() as { occurrences: number }[];
      return { stats, patterns, occurrences: occurrences.map((row) => row.occurrences), progress };
    } finally {
      db.close();
    }
  }

  const expected = {
    stats: { lines: 7, extracted: 5, excludedInternal: 2, patterns: 3, valueSets: 4 },
    patterns: [
      { namespace: 'shop.orders', op: 'find', executions: 3, value_set_count: 2 },
      { namespace: 'shop.orders', op: 'aggregate', executions: 1, value_set_count: 1 },
      { namespace: 'shop.orders', op: 'find', executions: 1, value_set_count: 1 },
    ],
    // customerId 7 was logged twice: one value set, counted twice.
    occurrences: [2, 1, 1, 1],
  };

  it.each<[string, (text: string) => Buffer | Promise<Buffer>]>([
    ['app.log', (text) => Buffer.from(text)],
    ['app-crlf.log', (text) => Buffer.from(`\uFEFF${text.replaceAll('\n', '\r\n')}`)],
    ['app.log.gz', (text) => gzipSync(text)],
    ['app.zip', (text) => zip([{ name: 'logs/app.log', content: Buffer.from(text) }])],
    ['app.tgz', async (text) => gzipSync(await tar([{ name: 'logs/app.log', content: Buffer.from(text) }]))],
  ])('gives the same patterns from %s', async (name, build) => {
    const result = await process(name, await build(`${lines.join('\n')}\n`));
    expect(result.stats).toMatchObject(expected.stats);
    expect(result.patterns.map(({ collections_json: _collections, ...pattern }) => pattern)).toEqual(expected.patterns);
    expect(result.occurrences).toEqual(expected.occurrences);
    expect(JSON.parse(result.patterns[1]?.collections_json as string)).toHaveLength(2);
    expect(result.progress.at(-1)).toBe(1);
  });

  it('adds up the logs of several files in one archive', async () => {
    const half = Buffer.from(`${lines.join('\n')}\n`);
    const result = await process('two.zip', zip([{ name: 'a.log', content: half }, { name: 'b.log', content: half }]));
    expect(result.stats).toMatchObject({ files: 2, lines: 14, extracted: 10, patterns: 3, valueSets: 4 });
    expect(result.occurrences).toEqual([4, 2, 2, 2]);
  });
});
