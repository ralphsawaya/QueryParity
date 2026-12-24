import type { Json } from '@queryparity/shared';
import { describe, expect, it } from 'vitest';
import type { JsonObject } from '../src/extract/ejson.ts';
import { patternCollections } from '../src/extract/extractor.ts';
import { buildShape, collectRelations, fillShape } from '../src/extract/shape.ts';
import { find, patternOf, slowQuery } from './helpers.ts';

const P = (index: number): Json => ({ $qp: index });

function keyOf(command: Record<string, Json>, ns = 'shop.orders'): { pattern: string; values: string } {
  const { patternKey, valueSetKey } = patternOf(slowQuery('newer', { ns, command }));
  return { pattern: patternKey, values: valueSetKey };
}

const aggregate = (pipeline: Json[], more: Record<string, Json> = {}): Record<string, Json> => ({
  aggregate: 'orders',
  pipeline,
  cursor: {},
  ...more,
  $db: 'shop',
});

describe('query shapes', () => {
  it('replaces values with placeholders and keeps the structure', () => {
    const { shape, params, meta } = buildShape({
      filter: { status: 'OPEN', total: { $gte: 100, $lt: 500 } },
      sort: { createdAt: -1 },
      limit: 20,
    });
    expect(shape).toEqual({
      filter: { status: P(0), total: { $gte: P(1), $lt: P(2) } },
      sort: { createdAt: -1 },
      limit: P(3),
    });
    expect(params).toEqual(['OPEN', 100, 500, 20]);
    expect(meta.map((item) => item.label)).toEqual(['status', 'total.$gte', 'total.$lt', 'limit']);
    expect(meta.map((item) => item.operator)).toEqual(['$eq', '$gte', '$lt', undefined]);
  });

  it('gives back the original command when the values are put back', () => {
    const fields: JsonObject = {
      pipeline: [
        { $match: { status: { $in: ['OPEN', 'LATE'] }, createdAt: { $gte: { $date: '2026-01-01T00:00:00.000Z' } } } },
        { $lookup: { from: 'customers', localField: 'customerId', foreignField: '_id', as: 'customer' } },
        { $group: { _id: '$customer.country', total: { $sum: '$total' }, orders: { $sum: 1 } } },
        { $match: { total: { $gt: { $numberDecimal: '1000.00' } } } },
        { $sort: { total: -1 } },
        { $limit: 10 },
      ],
      collation: { locale: 'en', strength: 2 },
    };
    const { shape, params } = buildShape(fields);
    expect(params).toEqual([
      { $date: '2026-01-01T00:00:00.000Z' },
      ['OPEN', 'LATE'],
      { $numberDecimal: '1000.00' },
      10,
    ]);
    expect(fillShape(shape, params)).toEqual(fields);
  });

  it('keeps the BSON type of every value', () => {
    const values: Json[] = [
      { $oid: '65f0a1b2c3d4e5f6a7b8c9d0' },
      { $date: '2026-01-01T00:00:00.000Z' },
      { $numberLong: '42' },
      { $numberDecimal: '42' },
      { $numberDouble: '42.0' },
      42,
      { $uuid: '6fda8572-18d7-47cf-87c1-ee819710fe17' },
      { $binary: { base64: 'AAEC', subType: '00' } },
      { $regularExpression: { pattern: '^abc', options: 'i' } },
      { $timestamp: { t: 1, i: 2 } },
      { $undefined: true },
      { $minKey: 1 },
      null,
      true,
    ];
    for (const value of values) {
      const { shape, params } = buildShape({ filter: { field: value } });
      expect(shape).toEqual({ filter: { field: P(0) } });
      expect(params).toEqual([value]);
    }
  });
});

describe('grouping into patterns', () => {
  it('groups executions that differ only by their values', () => {
    const a = keyOf(find({ customerId: 7, status: 'OPEN' }));
    const b = keyOf(find({ customerId: 9, status: 'CLOSED' }));
    expect(b.pattern).toBe(a.pattern);
    expect(b.values).not.toBe(a.values);
  });

  it('merges executions with identical values into one value set', () => {
    const a = keyOf(find({ customerId: 7, status: 'OPEN' }));
    const b = keyOf(find({ customerId: 7, status: 'OPEN' }));
    expect(b).toEqual(a);
  });

  it('separates values of different BSON types', () => {
    const int = keyOf(find({ customerId: 7 }));
    const long = keyOf(find({ customerId: { $numberLong: '7' } }));
    const text = keyOf(find({ customerId: '7' }));
    expect(long.pattern).toBe(int.pattern);
    expect(new Set([int.values, long.values, text.values]).size).toBe(3);
  });

  it('separates namespaces and operations', () => {
    const base = keyOf(find({ status: 'OPEN' }));
    expect(keyOf({ ...find({ status: 'OPEN' }), find: 'invoices' }, 'shop.invoices').pattern).not.toBe(base.pattern);
    expect(keyOf({ count: 'orders', query: { status: 'OPEN' }, $db: 'shop' }).pattern).not.toBe(base.pattern);
  });

  it('separates different structures', () => {
    const base = keyOf(find({ status: 'OPEN' })).pattern;
    const others = [
      find({ status: { $ne: 'OPEN' } }),
      find({ status: 'OPEN', customerId: 1 }),
      find({ status: 'OPEN' }, { sort: { createdAt: 1 } }),
      find({ status: 'OPEN' }, { sort: { createdAt: -1 } }),
      find({ status: 'OPEN' }, { projection: { total: 1 } }),
      find({ status: 'OPEN' }, { limit: 5 }),
      find({ status: 'OPEN' }, { collation: { locale: 'fr' } }),
      find({ status: 'OPEN' }, { hint: { status: 1 } }),
      find({ status: { $exists: true } }),
    ].map((command) => keyOf(command).pattern);
    expect(new Set([base, ...others]).size).toBe(others.length + 1);
  });

  it('does not depend on the order of the fields in a filter', () => {
    const a = keyOf(find({ customerId: 7, status: 'OPEN' }));
    const b = keyOf(find({ status: 'OPEN', customerId: 7 }));
    expect(b).toEqual(a);
  });

  it('keeps the order of pipeline stages and sort fields, which is meaningful', () => {
    const a = keyOf(aggregate([{ $match: { a: 1 } }, { $sort: { b: 1, c: 1 } }]));
    const b = keyOf(aggregate([{ $sort: { b: 1, c: 1 } }, { $match: { a: 1 } }]));
    const c = keyOf(aggregate([{ $match: { a: 1 } }, { $sort: { c: 1, b: 1 } }]));
    expect(new Set([a.pattern, b.pattern, c.pattern]).size).toBe(3);
  });

  it('treats an $in list as one value, whatever its length', () => {
    const one = keyOf(find({ sku: { $in: ['A'] } }));
    const three = keyOf(find({ sku: { $in: ['A', 'B', 'C'] } }));
    expect(three.pattern).toBe(one.pattern);
    expect(three.values).not.toBe(one.values);
    const { params } = buildShape({ filter: { sku: { $in: ['A', 'B', 'C'] } } });
    expect(params).toEqual([['A', 'B', 'C']]);
  });

  it('keeps structural arguments out of the values', () => {
    const { shape, params } = buildShape({
      filter: { deletedAt: { $exists: false }, kind: { $type: 'string' }, name: { $regex: '^a', $options: 'i' } },
    });
    expect(shape).toEqual({
      filter: { deletedAt: { $exists: false }, kind: { $type: 'string' }, name: { $options: 'i', $regex: P(0) } },
    });
    expect(params).toEqual(['^a']);
  });

  it('keeps counters and constant group keys in the shape', () => {
    const { shape, params } = buildShape({
      pipeline: [
        { $match: { status: 'OPEN' } },
        { $group: { _id: null, orders: { $sum: 1 }, total: { $sum: '$total' } } },
      ],
    });
    expect(params).toEqual(['OPEN']);
    expect((shape.pipeline as Json[])[1]).toEqual({
      $group: { _id: null, orders: { $sum: 1 }, total: { $sum: '$total' } },
    });
    const constantKey = buildShape({ pipeline: [{ $group: { _id: 1, n: { $sum: 1 } } }] });
    expect(constantKey.params).toEqual([]);
  });

  it('treats comparison operands in expressions as values', () => {
    const { shape, params } = buildShape({
      filter: { $expr: { $and: [{ $gt: ['$total', 100] }, { $eq: ['$status', 'OPEN'] }, { $eq: ['$archived', null] }] } },
    });
    expect(params).toEqual([100, 'OPEN', null]);
    expect(shape).toEqual({
      filter: { $expr: { $and: [{ $gt: ['$total', P(0)] }, { $eq: ['$status', P(1)] }, { $eq: ['$archived', P(2)] }] } },
    });
  });

  it('parameterizes let variables and sub-pipelines of a $lookup', () => {
    const { params, meta } = buildShape({
      pipeline: [
        {
          $lookup: {
            from: 'payments',
            let: { order: '$_id', minimum: 50 },
            pipeline: [{ $match: { $expr: { $eq: ['$orderId', '$$order'] }, state: 'PAID' } }],
            as: 'payments',
          },
        },
      ],
      let: { region: 'EU' },
    });
    expect(params).toEqual([50, 'PAID', 'EU']);
    expect(meta.map((item) => item.context)).toEqual(['expr', 'match', 'expr']);
  });

  it('ignores comments', () => {
    const a = keyOf(find({ status: 'OPEN', $comment: 'request 1' }));
    const b = keyOf(find({ status: 'OPEN', $comment: 'request 2' }));
    expect(b).toEqual(a);
  });
});

describe('collections touched by a pattern', () => {
  const pipeline: Json[] = [
    { $match: { status: 'OPEN' } },
    { $lookup: { from: 'customers', localField: 'customerId', foreignField: '_id', as: 'customer' } },
    {
      $lookup: {
        from: 'payments',
        let: { order: '$_id' },
        pipeline: [
          { $match: { $expr: { $eq: ['$orderId', '$$order'] } } },
          { $lookup: { from: 'refunds', localField: '_id', foreignField: 'paymentId', as: 'refunds' } },
        ],
        as: 'payments',
      },
    },
    { $unionWith: { coll: 'archivedOrders', pipeline: [{ $match: { status: 'OPEN' } }] } },
    { $unionWith: 'legacyOrders' },
    {
      $graphLookup: {
        from: 'categories',
        startWith: '$categoryId',
        connectFromField: 'parentId',
        connectToField: '_id',
        as: 'ancestors',
      },
    },
    {
      $facet: {
        byCountry: [{ $lookup: { from: 'countries', localField: 'country', foreignField: 'code', as: 'country' } }],
      },
    },
    { $lookup: { from: { db: 'reference', coll: 'currencies' }, localField: 'currency', foreignField: 'code', as: 'currency' } },
  ];

  it('lists every joined collection, including nested ones', () => {
    const relations = collectRelations('shop', 'orders', pipeline);
    expect(relations.map((relation) => `${relation.type} ${relation.from} -> ${relation.to}`)).toEqual([
      '$lookup shop.orders -> shop.customers',
      '$lookup shop.orders -> shop.payments',
      '$lookup shop.payments -> shop.refunds',
      '$unionWith shop.orders -> shop.archivedOrders',
      '$unionWith shop.orders -> shop.legacyOrders',
      '$graphLookup shop.orders -> shop.categories',
      '$lookup shop.orders -> shop.countries',
      '$lookup shop.orders -> reference.currencies',
    ]);
    expect(relations[0]).toMatchObject({ localField: 'customerId', foreignField: '_id', as: 'customer' });
  });

  it('tags the pattern with its own collection first, then each joined one once', () => {
    const { collections } = patternCollections({ db: 'shop', collection: 'orders' }, { pipeline });
    expect(collections.map((item) => `${item.db}.${item.collection}:${item.role}`)).toEqual([
      'shop.orders:primary',
      'shop.customers:$lookup',
      'shop.payments:$lookup',
      'shop.refunds:$lookup',
      'shop.archivedOrders:$unionWith',
      'shop.legacyOrders:$unionWith',
      'shop.categories:$graphLookup',
      'shop.countries:$lookup',
      'reference.currencies:$lookup',
    ]);
  });

  it('reports a single collection for a plain query', () => {
    const { collections, relations } = patternCollections({ db: 'shop', collection: 'orders' }, { filter: { a: 1 } });
    expect(collections).toHaveLength(1);
    expect(relations).toEqual([]);
  });
});
