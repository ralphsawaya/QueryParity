import type { Json, Operation } from '@queryparity/shared';
import { describe, expect, it } from 'vitest';
import type { JsonObject } from '../src/extract/ejson.ts';
import { READ_COMMANDS, ReadOnlyViolation, assertReadOnly, buildPlan, type ReplayPlan } from '../src/compare/plan.ts';

function plan(operation: Operation, fields: JsonObject, collection = 'orders'): ReplayPlan {
  const result = buildPlan(operation, 'shop', collection, fields, 30_000);
  if (!result.ok) throw new Error(result.reason);
  return result.plan;
}

const pipelinePlan = (pipeline: Json[]): ReplayPlan => plan('aggregate', { pipeline });

describe('read-only guard', () => {
  it('only knows four read commands', () => {
    expect([...READ_COMMANDS].sort()).toEqual(['aggregate', 'count', 'distinct', 'find']);
  });

  it.each([
    'insert',
    'update',
    'delete',
    'findAndModify',
    'bulkWrite',
    'drop',
    'dropDatabase',
    'create',
    'createIndexes',
    'dropIndexes',
    'renameCollection',
    'collMod',
    'mapReduce',
    'eval',
    'getMore',
    'killCursors',
  ])('refuses to run %s', (name) => {
    expect(() => assertReadOnly({ [name]: 'orders', $db: 'shop' })).toThrow(ReadOnlyViolation);
  });

  it('refuses an empty command', () => {
    expect(() => assertReadOnly({})).toThrow(ReadOnlyViolation);
  });

  it('refuses $out and $merge wherever they are in the pipeline', () => {
    const pipelines: Json[][] = [
      [{ $match: { a: 1 } }, { $out: 'archive' }],
      [{ $match: { a: 1 } }, { $out: { db: 'other', coll: 'archive' } }],
      [{ $merge: { into: 'archive', whenMatched: 'replace' } }],
      [{ $lookup: { from: 'b', pipeline: [{ $merge: { into: 'archive' } }], as: 'x' } }],
      [{ $unionWith: { coll: 'b', pipeline: [{ $out: 'archive' }] } }],
      [{ $facet: { a: [{ $out: 'archive' }] } }],
    ];
    for (const pipeline of pipelines) {
      expect(() => assertReadOnly({ aggregate: 'orders', pipeline, cursor: {} })).toThrow(/\$out or \$merge/);
      const result = buildPlan('aggregate', 'shop', 'orders', { pipeline }, 30_000);
      expect(result).toEqual({ ok: false, reason: expect.stringMatching(/\$out or \$merge/) });
    }
  });

  it('accepts the read commands', () => {
    expect(() => assertReadOnly({ find: 'orders', filter: { a: 1 } })).not.toThrow();
    expect(() => assertReadOnly({ aggregate: 'orders', pipeline: [{ $match: { a: 1 } }], cursor: {} })).not.toThrow();
    expect(() => assertReadOnly({ count: 'orders', query: {} })).not.toThrow();
    expect(() => assertReadOnly({ distinct: 'orders', key: 'status' })).not.toThrow();
  });
});

describe('writes are replayed as reads', () => {
  it('runs the filter of an update as a find', () => {
    const result = plan('update', { filter: { status: 'OPEN' }, collation: { locale: 'fr' }, hint: { status: 1 } });
    expect(result.command).toEqual({
      find: 'orders',
      filter: { status: 'OPEN' },
      collation: { locale: 'fr' },
      hint: { status: 1 },
      maxTimeMS: 30_000,
    });
    expect(result.rewrittenFrom).toBe('update');
    expect(result.kind).toBe('documents');
  });

  it('runs the filter of a delete as a find', () => {
    const result = plan('delete', { filter: { status: 'CANCELLED' } });
    expect(Object.keys(result.command)[0]).toBe('find');
    expect(result.rewrittenFrom).toBe('delete');
  });

  it('runs a findAndModify as a find on the document it would pick', () => {
    const sorted = plan('findAndModify', { filter: { status: 'QUEUED' }, sort: { priority: -1 } });
    expect(sorted.command).toMatchObject({ find: 'orders', filter: { status: 'QUEUED' }, sort: { priority: -1 }, limit: 1 });
    expect(sorted.rewrittenFrom).toBe('findAndModify');
    expect(sorted.limited).toBe(true);
    const unsorted = plan('findAndModify', { filter: { status: 'QUEUED' } });
    expect(unsorted.command.limit).toBeUndefined();
  });

  it('never produces anything but a read command', () => {
    const operations: Operation[] = ['find', 'aggregate', 'count', 'distinct', 'update', 'delete', 'findAndModify'];
    for (const operation of operations) {
      const result = plan(operation, { filter: { a: 1 }, pipeline: [{ $match: { a: 1 } }], key: 'status' });
      expect(READ_COMMANDS.has(Object.keys(result.command)[0] as string)).toBe(true);
    }
  });

  it('refuses an operation it could not identify', () => {
    expect(buildPlan('unknown', 'shop', 'orders', {}, 30_000).ok).toBe(false);
  });
});

describe('replayed commands', () => {
  it('keeps collation, hint and let', () => {
    const result = plan('find', {
      filter: { $expr: { $eq: ['$status', '$$wanted'] } },
      collation: { locale: 'fr', strength: 2 },
      hint: 'status_1',
      let: { wanted: 'OPEN' },
    });
    expect(result.command).toMatchObject({ collation: { locale: 'fr', strength: 2 }, hint: 'status_1', let: { wanted: 'OPEN' } });
  });

  it('applies the timeout on the server', () => {
    const result = buildPlan('find', 'shop', 'orders', { filter: {} }, 1234.4);
    expect(result.ok && result.plan.command.maxTimeMS).toBe(1234);
  });

  it('builds count and distinct', () => {
    expect(plan('count', { filter: { status: 'OPEN' } })).toMatchObject({
      kind: 'count',
      command: { count: 'orders', query: { status: 'OPEN' } },
    });
    expect(plan('distinct', { key: 'status', filter: { total: { $gt: 5 } } })).toMatchObject({
      kind: 'values',
      command: { distinct: 'orders', key: 'status', query: { total: { $gt: 5 } } },
    });
  });

  it('runs a database-level aggregate on the database', () => {
    const result = plan('aggregate', { pipeline: [{ $documents: [{ a: 1 }] }] }, '$cmd.aggregate');
    expect(result.command.aggregate).toBe(1);
  });
});

describe('order defined by the query', () => {
  it('is unordered without a sort', () => {
    expect(plan('find', { filter: { a: 1 } })).toMatchObject({ ordered: false, sortKeys: null, limited: false });
  });

  it('follows the sort of a find', () => {
    expect(plan('find', { sort: { createdAt: -1, _id: 1 } })).toMatchObject({ ordered: true, sortKeys: ['createdAt', '_id'] });
    expect(plan('find', { sort: { createdAt: -1 }, limit: 10 }).limited).toBe(true);
  });

  it('does not treat natural order as an order', () => {
    expect(plan('find', { sort: { $natural: -1 } }).ordered).toBe(false);
  });

  it('cannot read back a computed sort key', () => {
    expect(plan('find', { sort: { score: { $meta: 'textScore' } } })).toMatchObject({ ordered: true, sortKeys: null });
  });

  it('follows the last $sort of a pipeline', () => {
    expect(pipelinePlan([{ $sort: { a: 1 } }, { $match: { b: 1 } }, { $project: { a: 1 } }])).toMatchObject({
      ordered: true,
      sortKeys: ['a'],
    });
    expect(pipelinePlan([{ $sort: { a: 1 } }, { $sort: { b: -1 } }]).sortKeys).toEqual(['b']);
    expect(pipelinePlan([{ $sort: { a: 1 } }, { $limit: 5 }])).toMatchObject({ ordered: true, limited: true });
  });

  it('loses the order after a stage that reshuffles', () => {
    expect(pipelinePlan([{ $sort: { a: 1 } }, { $group: { _id: '$a', n: { $sum: 1 } } }]).ordered).toBe(false);
    expect(pipelinePlan([{ $sort: { a: 1 } }, { $unionWith: 'other' }]).ordered).toBe(false);
  });

  it('knows $sortByCount sorts on the count', () => {
    expect(pipelinePlan([{ $sortByCount: '$status' }])).toMatchObject({ ordered: true, sortKeys: ['count'] });
  });
});

describe('queries that may legitimately differ between two runs', () => {
  it.each<[string, JsonObject, Operation]>([
    ['limit without sort', { filter: { a: 1 }, limit: 5 }, 'find'],
    ['skip without sort', { filter: { a: 1 }, skip: 5 }, 'find'],
    ['$sample', { pipeline: [{ $sample: { size: 3 } }] }, 'aggregate'],
    ['$limit without $sort', { pipeline: [{ $match: { a: 1 } }, { $limit: 3 }] }, 'aggregate'],
    ['$limit after a $group', { pipeline: [{ $sort: { a: 1 } }, { $group: { _id: '$a' } }, { $limit: 3 }] }, 'aggregate'],
    ['$first without $sort', { pipeline: [{ $group: { _id: '$a', first: { $first: '$b' } } }] }, 'aggregate'],
    ['$rand', { filter: { $expr: { $lt: [{ $rand: {} }, 0.5] } } }, 'find'],
    ['$$NOW', { pipeline: [{ $match: { $expr: { $lt: ['$expiresAt', '$$NOW'] } } }] }, 'aggregate'],
    [
      'a nested $sample',
      { pipeline: [{ $lookup: { from: 'b', pipeline: [{ $sample: { size: 1 } }], as: 'x' } }] },
      'aggregate',
    ],
  ])('flags %s', (_name, fields, operation) => {
    expect(plan(operation, fields).nonDeterministic).toEqual(expect.any(String));
  });

  it.each<[string, JsonObject, Operation]>([
    ['a plain find', { filter: { a: 1 } }, 'find'],
    ['a sorted limit', { filter: { a: 1 }, sort: { a: 1 }, limit: 5 }, 'find'],
    ['a sorted $limit', { pipeline: [{ $sort: { a: 1 } }, { $limit: 3 }] }, 'aggregate'],
    ['$first after $sort', { pipeline: [{ $sort: { b: 1 } }, { $group: { _id: '$a', first: { $first: '$b' } } }] }, 'aggregate'],
    ['$push without $sort', { pipeline: [{ $group: { _id: '$a', all: { $push: '$b' } } }] }, 'aggregate'],
  ])('does not flag %s', (_name, fields, operation) => {
    expect(plan(operation, fields).nonDeterministic).toBeNull();
  });
});

describe('arrays built by the pipeline', () => {
  it('knows which result fields hold an array with no defined order', () => {
    const result = pipelinePlan([
      { $lookup: { from: 'customers', localField: 'customerId', foreignField: '_id', as: 'customer' } },
      { $graphLookup: { from: 'categories', startWith: '$c', connectFromField: 'p', connectToField: '_id', as: 'ancestors' } },
      { $lookup: { from: 'payments', pipeline: [{ $sort: { paidAt: 1 } }], as: 'payments' } },
    ]);
    expect(result.arrayFields).toEqual([
      { path: 'customer', ordered: false, sortKeys: null },
      { path: 'ancestors', ordered: false, sortKeys: null },
      { path: 'payments', ordered: true, sortKeys: ['paidAt'] },
    ]);
  });

  it('covers $push on unsorted input, $addToSet and $facet', () => {
    expect(pipelinePlan([{ $group: { _id: '$a', all: { $push: '$b' }, set: { $addToSet: '$c' }, n: { $sum: 1 } } }]).arrayFields).toEqual([
      { path: 'all', ordered: false, sortKeys: null },
      { path: 'set', ordered: false, sortKeys: null },
    ]);
    expect(
      pipelinePlan([{ $sort: { b: 1 } }, { $group: { _id: '$a', all: { $push: '$b' }, set: { $addToSet: '$c' } } }]).arrayFields,
    ).toEqual([{ path: 'set', ordered: false, sortKeys: null }]);
    expect(
      pipelinePlan([{ $facet: { byStatus: [{ $sortByCount: '$status' }], sample: [{ $match: { a: 1 } }] } }]).arrayFields,
    ).toEqual([
      { path: 'byStatus', ordered: true, sortKeys: ['count'] },
      { path: 'sample', ordered: false, sortKeys: null },
    ]);
  });
});
