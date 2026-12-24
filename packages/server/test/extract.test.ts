import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { patternize } from '../src/extract/extractor.ts';
import { bare, extractAll, extractOne, find, patternOf, slowQuery, type Layout } from './helpers.ts';

const LAYOUTS: Layout[] = ['older', 'newer'];
const fixtures = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures');

function fixtureLines(name: string): string[] {
  return readFileSync(path.join(fixtures, name), 'utf8').split(/\r?\n/).filter(Boolean);
}

describe.each(LAYOUTS)('log lines in the %s layout', (layout) => {
  it('extracts a find with its namespace and operation', () => {
    const operation = extractOne(
      slowQuery(layout, { ns: 'shop.orders', command: find({ status: 'OPEN' }, { sort: { createdAt: -1 }, limit: 20 }) }),
    );
    expect(operation).toMatchObject({
      db: 'shop',
      collection: 'orders',
      namespace: 'shop.orders',
      operation: 'find',
      notReplayable: null,
      timestamp: '2026-03-02T09:15:00.000+00:00',
    });
    expect(operation.fields).toEqual({ filter: { status: 'OPEN' }, sort: { createdAt: -1 }, limit: 20 });
  });

  it('leaves out session, cluster time and other driver fields', () => {
    const operation = extractOne(
      slowQuery(layout, {
        ns: 'shop.orders',
        command: {
          ...find({ status: 'OPEN' }),
          $clusterTime: { clusterTime: { $timestamp: { t: 1, i: 1 } } },
          $readPreference: { mode: 'secondaryPreferred' },
          readConcern: { level: 'majority' },
          maxTimeMS: 5000,
          comment: 'trace-1234',
        },
      }),
    );
    expect(operation.fields).toEqual({ filter: { status: 'OPEN' } });
  });

  it('keeps collation, hint and let', () => {
    const operation = extractOne(
      slowQuery(layout, {
        ns: 'shop.orders',
        command: find(
          { $expr: { $eq: ['$status', '$$wanted'] } },
          { collation: { locale: 'fr', strength: 2 }, hint: { status: 1 }, let: { wanted: 'OPEN' } },
        ),
      }),
    );
    expect(operation.fields).toMatchObject({
      collation: { locale: 'fr', strength: 2 },
      hint: { status: 1 },
      let: { wanted: 'OPEN' },
    });
  });

  it('keeps BSON types exactly as logged', () => {
    const filter = {
      _id: { $oid: '65f0a1b2c3d4e5f6a7b8c9d0' },
      total: { $numberDecimal: '19.90' },
      views: { $numberLong: '9007199254740993' },
      createdAt: { $date: '2026-01-01T00:00:00.000Z' },
      ratio: 1.0,
      quantity: 1,
    };
    const line = slowQuery(layout, { ns: 'shop.orders', command: find(filter) });
    // The log writes a double as 1.0 and an integer as 1: the difference must survive parsing.
    const withDouble = line.replace('"ratio":1,', '"ratio":1.0,');
    expect(withDouble).not.toBe(line);
    const fields = extractOne(withDouble).fields as { filter: Record<string, unknown> };
    expect(fields.filter).toEqual({
      ...filter,
      ratio: { $numberDouble: '1.0' },
    });
  });

  it('uses the originating command for a getMore and counts the cursor once', () => {
    const originating = find({ status: 'OPEN' }, { batchSize: 100 });
    const getMore = (): string =>
      slowQuery(layout, {
        ns: 'shop.orders',
        command: { getMore: bare('7731224718651054123'), collection: 'orders', batchSize: 100, $db: 'shop' },
        originatingCommand: originating,
        cursorid: '7731224718651054123',
      });
    const { operations, extractor } = extractAll([getMore(), getMore(), getMore()]);
    expect(operations).toHaveLength(1);
    expect(operations[0]).toMatchObject({ operation: 'find', namespace: 'shop.orders' });
    expect(operations[0]?.fields).toEqual({ filter: { status: 'OPEN' } });
    expect(extractor.stats.getMoreMerged).toBe(2);
  });

  it('does not count a query again when its getMore is logged after it', () => {
    const command = find({ status: 'OPEN' });
    const { operations, extractor } = extractAll([
      slowQuery(layout, { ns: 'shop.orders', command, cursorid: '4242424242424242424' }),
      slowQuery(layout, {
        ns: 'shop.orders',
        command: { getMore: bare('4242424242424242424'), collection: 'orders', $db: 'shop' },
        originatingCommand: command,
        cursorid: '4242424242424242424',
      }),
    ]);
    expect(operations).toHaveLength(1);
    expect(extractor.stats.getMoreMerged).toBe(1);
  });

  it('treats getMore on different cursors as different executions', () => {
    const line = (cursor: string): string =>
      slowQuery(layout, {
        ns: 'shop.orders',
        command: { getMore: bare(cursor), collection: 'orders', $db: 'shop' },
        originatingCommand: find({ status: 'OPEN' }),
      });
    expect(extractAll([line('1111111111111111111'), line('2222222222222222222')]).operations).toHaveLength(2);
  });

  it('reads update and delete statements, and skips the wrapping write command', () => {
    const { operations, extractor } = extractAll([
      slowQuery(layout, {
        ns: 'shop.orders',
        type: 'update',
        command: { q: { status: 'OPEN', customerId: 7 }, u: { $set: { status: 'CLOSED' } }, multi: true, upsert: false },
      }),
      slowQuery(layout, {
        ns: 'shop.$cmd',
        command: { update: 'orders', ordered: true, $db: 'shop' },
      }),
      slowQuery(layout, {
        ns: 'shop.orders',
        type: 'remove',
        command: { q: { status: 'CANCELLED' }, limit: 0 },
      }),
      slowQuery(layout, { ns: 'shop.$cmd', command: { delete: 'orders', ordered: true, $db: 'shop' } }),
      slowQuery(layout, { ns: 'shop.orders', command: { insert: 'orders', ordered: true, $db: 'shop' } }),
    ]);
    expect(operations.map((operation) => operation.operation)).toEqual(['update', 'delete']);
    // Only the part that selects documents is kept: the modification is never replayed.
    expect(operations[0]?.fields).toEqual({ filter: { status: 'OPEN', customerId: 7 } });
    expect(operations[1]?.fields).toEqual({ filter: { status: 'CANCELLED' } });
    expect(extractor.stats.excludedUnsupported).toBe(3);
  });

  it('reads findAndModify as its filter and sort', () => {
    const operation = extractOne(
      slowQuery(layout, {
        ns: 'shop.orders',
        command: {
          findAndModify: 'orders',
          query: { status: 'QUEUED' },
          sort: { priority: -1 },
          update: { $set: { status: 'RUNNING' } },
          new: true,
          $db: 'shop',
        },
      }),
    );
    expect(operation.operation).toBe('findAndModify');
    expect(operation.fields).toEqual({ filter: { status: 'QUEUED' }, sort: { priority: -1 } });
  });

  it.each([
    ['the admin database', { ns: 'admin.system.users', command: { find: 'system.users', filter: {}, $db: 'admin' } }],
    ['the local database', { ns: 'local.oplog.rs', command: { find: 'oplog.rs', filter: {}, $db: 'local' } }],
    ['the config database', { ns: 'config.chunks', command: { find: 'chunks', filter: {}, $db: 'config' } }],
    ['system collections', { ns: 'shop.system.views', command: { find: 'system.views', filter: {}, $db: 'shop' } }],
    ['heartbeats', { ns: 'admin.$cmd', command: { hello: 1, $db: 'admin' } }],
    ['replica set heartbeats', { ns: 'admin.$cmd', command: { replSetHeartbeat: 'rs0', $db: 'admin' } }],
    ['server status polling', { ns: 'shop.$cmd', command: { serverStatus: 1, $db: 'shop' } }],
    ['collection statistics', { ns: 'shop.orders', command: { collStats: 'orders', $db: 'shop' } }],
    [
      'statistics pipelines',
      { ns: 'shop.orders', command: { aggregate: 'orders', pipeline: [{ $collStats: { storageStats: {} } }], cursor: {}, $db: 'shop' } },
    ],
    [
      'the monitoring agent',
      { ns: 'shop.orders', appName: 'MongoDB Monitoring Module v13.9.0', command: find({ status: 'OPEN' }) },
    ],
    ['the automation agent', { ns: 'shop.orders', appName: 'MongoDB Automation Agent v13.9.0', command: find({}) }],
    ['Compass', { ns: 'shop.orders', appName: 'MongoDB Compass', command: find({ status: 'OPEN' }) }],
    ['its own replays', { ns: 'shop.orders', appName: 'QueryParity', command: find({ status: 'OPEN' }) }],
    ['internal threads', { ns: 'shop.orders', ctx: 'TTLMonitor', command: find({ status: 'OPEN' }) }],
    ['explain', { ns: 'shop.orders', command: { explain: { find: 'orders', filter: {} }, $db: 'shop' } }],
  ])('excludes %s', (_name, options) => {
    const { operations, extractor } = extractAll([slowQuery(layout, options)]);
    expect(operations).toEqual([]);
    expect(extractor.stats.extracted).toBe(0);
    expect(extractor.stats.excludedInternal + extractor.stats.excludedUnsupported).toBe(1);
  });

  it('flags a truncated query as not replayable', () => {
    const operation = extractOne(
      slowQuery(layout, {
        ns: 'shop.orders',
        command: find({ sku: { $in: ['A', 'B'] } }),
        entry: { truncated: { command: { filter: { sku: { $in: { '2': { type: 'string', size: 4096 } } } } } }, size: { command: 20480 } },
      }),
    );
    expect(operation.notReplayable).toMatch(/truncated/i);
  });

  it('flags a redacted query as not replayable', () => {
    const operation = extractOne(
      slowQuery(layout, { ns: 'shop.orders', command: find({ email: '###', status: { $in: ['###', '###'] } }) }),
    );
    expect(operation.notReplayable).toMatch(/redacted/i);
  });

  it('still lists a line that was cut short, as not replayable', () => {
    const line = slowQuery(layout, { ns: 'shop.orders', command: find({ status: 'OPEN' }) });
    const operation = extractOne(line.slice(0, line.indexOf('"filter"') + 20));
    expect(operation).toMatchObject({ namespace: 'shop.orders', operation: 'find', fields: null });
    expect(operation.notReplayable).toMatch(/cut short/i);
  });

  it('flags change streams and writing pipelines as not replayable', () => {
    const aggregate = (pipeline: unknown[]): string =>
      slowQuery(layout, {
        ns: 'shop.orders',
        command: { aggregate: 'orders', pipeline: pipeline as never, cursor: {}, $db: 'shop' },
      });
    expect(extractOne(aggregate([{ $changeStream: {} }])).notReplayable).toMatch(/change stream/i);
    expect(extractOne(aggregate([{ $match: { a: 1 } }, { $out: 'archive' }])).notReplayable).toMatch(/writes data/i);
    expect(extractOne(aggregate([{ $match: { a: 1 } }, { $merge: { into: 'archive' } }])).notReplayable).toMatch(/writes data/i);
  });

  it('ignores lines that are not slow query entries', () => {
    const { operations, extractor } = extractAll([
      '{"t":{"$date":"2026-03-02T09:15:00.000+00:00"},"s":"I","c":"NETWORK","id":22943,"ctx":"listener","msg":"Connection accepted","attr":{"remote":"10.0.0.5:51234"}}',
      'not json at all',
      '',
    ]);
    expect(operations).toEqual([]);
    expect(extractor.stats.slowQueryLines).toBe(0);
  });
});

describe('the same traffic logged by two server versions', () => {
  it('gives the same pattern and value set whatever the layout', () => {
    const options = {
      ns: 'shop.orders',
      command: find({ customerId: 7, status: { $in: ['OPEN', 'LATE'] } }, { sort: { createdAt: -1 }, limit: 20 }),
    };
    const older = patternOf(slowQuery('older', options));
    const newer = patternOf(slowQuery('newer', options));
    expect(newer.patternKey).toBe(older.patternKey);
    expect(newer.valueSetKey).toBe(older.valueSetKey);
    expect(newer.shapeJson).toBe(older.shapeJson);
  });

  it('does not depend on the query hashes the server computes', () => {
    const options = { ns: 'shop.orders', command: find({ customerId: 7 }) };
    const a = patternOf(slowQuery('newer', { ...options, attr: { queryHash: 'AAAAAAAA', planCacheKey: '11111111' } }));
    const b = patternOf(slowQuery('newer', { ...options, attr: { queryHash: 'BBBBBBBB', planCacheKey: '22222222' } }));
    const none = patternOf(slowQuery('older', { ...options, attr: { queryHash: null, planCacheKey: null } }));
    expect(b.patternKey).toBe(a.patternKey);
    expect(none.patternKey).toBe(a.patternKey);
  });

  // Real log files, written by two major versions for the same application traffic.
  it('finds the same patterns and value sets in both real log files', () => {
    const summarize = (name: string) => {
      const { operations, extractor } = extractAll(fixtureLines(name));
      const patterns = new Map<string, { namespace: string; operation: string; executions: number; valueSets: Set<string> }>();
      for (const operation of operations) {
        const { patternKey, valueSetKey } = patternize(operation);
        const entry = patterns.get(patternKey) ?? {
          namespace: operation.namespace,
          operation: operation.operation,
          executions: 0,
          valueSets: new Set<string>(),
        };
        entry.executions += 1;
        entry.valueSets.add(valueSetKey);
        patterns.set(patternKey, entry);
      }
      const { lines: _lines, slowQueryLines: _slow, excludedInternal: _internal, ...stats } = extractor.stats;
      return {
        stats,
        patterns: [...patterns.entries()]
          .map(([key, entry]) => ({ key, ...entry, valueSets: [...entry.valueSets].sort() }))
          .sort((a, b) => a.key.localeCompare(b.key)),
      };
    };
    const older = summarize('mongod-8.0.log');
    const newer = summarize('mongod-9.0.log');
    expect(older.patterns.length).toBeGreaterThan(15);
    expect(older.stats.getMoreMerged).toBeGreaterThan(0);
    expect(older.stats.notReplayable).toBeGreaterThan(0);
    expect(newer).toEqual(older);
    expect(new Set(older.patterns.map((pattern) => pattern.operation))).toEqual(
      new Set(['find', 'aggregate', 'count', 'distinct', 'update', 'delete', 'findAndModify']),
    );
  });

  it('keeps only application traffic from the real log files', () => {
    for (const name of ['mongod-8.0.log', 'mongod-9.0.log']) {
      const { operations } = extractAll(fixtureLines(name));
      expect(operations.length).toBeGreaterThan(0);
      for (const operation of operations) {
        expect(['admin', 'local', 'config']).not.toContain(operation.db);
        expect(operation.collection.startsWith('system.')).toBe(false);
      }
    }
  });
});
