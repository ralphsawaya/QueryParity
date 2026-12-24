import { Double, Int32, Long, ObjectId } from 'bson';
import type { Json } from '@queryparity/shared';
import { describe, expect, it } from 'vitest';
import { toBson, toCanonical } from '../src/compare/canonical.ts';
import { compareExecutions, diffFields } from '../src/compare/comparator.ts';
import type { Execution } from '../src/compare/executor.ts';
import { buildPlan, type ReplayPlan } from '../src/compare/plan.ts';
import type { JsonObject } from '../src/extract/ejson.ts';

const CAP = 1000;

function run(items: Json[], capped = false): Execution {
  return { outcome: { ok: true, durationMs: 1, count: items.length, capped }, items, count: null };
}

function counted(count: number): Execution {
  return { outcome: { ok: true, durationMs: 1 }, items: [], count };
}

function find(fields: JsonObject): ReplayPlan {
  const result = buildPlan('find', 'shop', 'orders', fields, 30_000);
  if (!result.ok) throw new Error(result.reason);
  return result.plan;
}

function aggregate(pipeline: Json[]): ReplayPlan {
  const result = buildPlan('aggregate', 'shop', 'orders', { pipeline }, 30_000);
  if (!result.ok) throw new Error(result.reason);
  return result.plan;
}

const int = (value: number): Json => ({ $numberInt: String(value) });
const doc = (id: number, more: Record<string, Json> = {}): Json => ({ _id: int(id), ...more });

describe('documents', () => {
  const unordered = find({ filter: { status: 'OPEN' } });

  it('match when both sides return the same documents', () => {
    const result = compareExecutions(unordered, run([doc(1), doc(2)]), run([doc(1), doc(2)]), CAP);
    expect(result.verdict).toBe('match');
    expect(result.diff).toBeUndefined();
  });

  it('match when two empty results are returned', () => {
    expect(compareExecutions(unordered, run([]), run([]), CAP).verdict).toBe('match');
  });

  it('ignore the order when the query does not define one', () => {
    const result = compareExecutions(unordered, run([doc(1), doc(2), doc(3)]), run([doc(3), doc(1), doc(2)]), CAP);
    expect(result.verdict).toBe('match');
  });

  it('ignore the order of fields inside a document, and say so', () => {
    const result = compareExecutions(unordered, run([{ _id: int(1), a: 'x', b: 'y' }]), run([{ b: 'y', a: 'x', _id: int(1) }]), CAP);
    expect(result.verdict).toBe('match');
    expect(result.notes.join(' ')).toMatch(/field order/i);
  });

  it('report documents present on one side only', () => {
    const result = compareExecutions(unordered, run([doc(1), doc(2), doc(3)]), run([doc(1), doc(4)]), CAP);
    expect(result.verdict).toBe('mismatch');
    expect(result.diff).toMatchObject({
      onlyInSource: [doc(2), doc(3)],
      onlyInSourceCount: 2,
      onlyInTarget: [doc(4)],
      onlyInTargetCount: 1,
      changedCount: 0,
    });
    expect(result.reason).toMatch(/3 documents and the target 2/);
  });

  it('report the fields that differ in a document found on both sides', () => {
    const source = run([doc(1, { status: 'OPEN', total: int(10), tags: ['a', 'b'], address: { city: 'Paris', zip: '75001' } })]);
    const target = run([doc(1, { status: 'OPEN', total: int(12), tags: ['a', 'c'], address: { city: 'Paris' }, extra: true })]);
    const result = compareExecutions(unordered, source, target, CAP);
    expect(result.verdict).toBe('mismatch');
    expect(result.diff?.onlyInSourceCount).toBe(0);
    expect(result.diff?.onlyInTargetCount).toBe(0);
    expect(result.diff?.changed).toEqual([
      {
        id: int(1),
        fieldCount: 4,
        fields: [
          { path: 'total', kind: 'changed', source: int(10), target: int(12) },
          { path: 'tags.1', kind: 'changed', source: 'b', target: 'c' },
          { path: 'address.zip', kind: 'only-in-source', source: '75001' },
          { path: 'extra', kind: 'only-in-target', target: true },
        ],
      },
    ]);
  });

  it('tell duplicates apart', () => {
    const value: Json = { status: 'OPEN' };
    const result = compareExecutions(unordered, run([value, value, value]), run([value, value]), CAP);
    expect(result.verdict).toBe('mismatch');
    expect(result.diff?.onlyInSourceCount).toBe(1);
  });

  it('treat a different BSON type as a difference', () => {
    const cases: [Json, Json][] = [
      [int(5), { $numberLong: '5' }],
      [int(5), { $numberDouble: '5.0' }],
      [{ $numberDouble: '5.0' }, { $numberDecimal: '5.0' }],
      [null, { $undefined: true }],
      ['5', int(5)],
      [{ $date: { $numberLong: '0' } }, { $timestamp: { t: 0, i: 0 } }],
    ];
    for (const [source, target] of cases) {
      const result = compareExecutions(unordered, run([doc(1, { value: source })]), run([doc(1, { value: target })]), CAP);
      expect(result.verdict).toBe('mismatch');
      expect(result.diff?.changed[0]?.fields).toEqual([{ path: 'value', kind: 'changed', source, target }]);
    }
  });

  it('pair a single document without _id on each side and show its fields', () => {
    const plan = aggregate([{ $group: { _id: null, total: { $sum: '$total' } } }, { $project: { _id: 0 } }]);
    const result = compareExecutions(plan, run([{ total: int(10), orders: int(2) }]), run([{ total: int(11), orders: int(2) }]), CAP);
    expect(result.verdict).toBe('mismatch');
    expect(result.diff).toMatchObject({ onlyInSourceCount: 0, onlyInTargetCount: 0, changedCount: 1 });
    expect(result.diff?.changed[0]).toEqual({
      id: null,
      fieldCount: 1,
      fields: [{ path: 'total', kind: 'changed', source: int(10), target: int(11) }],
    });
  });
});

describe('order', () => {
  const sorted = find({ filter: {}, sort: { total: -1 } });
  const a = doc(1, { total: int(30) });
  const b = doc(2, { total: int(20) });
  const c = doc(3, { total: int(20) });
  const d = doc(4, { total: int(10) });

  it('match when the order is the same', () => {
    const result = compareExecutions(sorted, run([a, b, c, d]), run([a, b, c, d]), CAP);
    expect(result.verdict).toBe('match');
    expect(result.reason).toMatch(/same order/);
  });

  it('report a different order where the query defines it', () => {
    const result = compareExecutions(sorted, run([a, b, c, d]), run([d, b, c, a]), CAP);
    expect(result.verdict).toBe('mismatch');
    expect(result.diff).toMatchObject({ orderDiffers: true, firstOrderDifference: 0 });
  });

  it('accept documents with the same sort key in any order', () => {
    const result = compareExecutions(sorted, run([a, b, c, d]), run([a, c, b, d]), CAP);
    expect(result.verdict).toBe('match');
    expect(result.notes.join(' ')).toMatch(/same sort key/);
  });

  it('cannot conclude when the sort key was projected away', () => {
    const strip = (value: Json): Json => ({ _id: (value as { _id: Json })._id });
    const result = compareExecutions(sorted, run([a, b, c, d].map(strip)), run([a, c, b, d].map(strip)), CAP);
    expect(result.verdict).toBe('inconclusive');
  });

  it('cannot conclude when a limit cuts through documents with the same sort key', () => {
    const limited = find({ filter: {}, sort: { total: -1 }, limit: 2 });
    const result = compareExecutions(limited, run([a, b]), run([a, c]), CAP);
    expect(result.verdict).toBe('inconclusive');
    expect(result.reason).toMatch(/not unique/);
  });

  it('still reports a real difference under a limit', () => {
    const limited = find({ filter: {}, sort: { total: -1 }, limit: 2 });
    const other = doc(9, { total: int(25) });
    expect(compareExecutions(limited, run([a, b]), run([a, other]), CAP).verdict).toBe('mismatch');
    expect(compareExecutions(limited, run([a, b]), run([b, c]), CAP).verdict).toBe('mismatch');
  });
});

describe('arrays built by the query', () => {
  const lookup = aggregate([{ $lookup: { from: 'lines', localField: '_id', foreignField: 'orderId', as: 'lines' } }]);
  const line = (n: number): Json => ({ _id: int(n), sku: `S${n}` });

  it('compare a $lookup array regardless of position', () => {
    const result = compareExecutions(
      lookup,
      run([doc(1, { lines: [line(1), line(2), line(3)] })]),
      run([doc(1, { lines: [line(3), line(1), line(2)] })]),
      CAP,
    );
    expect(result.verdict).toBe('match');
    expect(result.notes.join(' ')).toMatch(/lines/);
  });

  it('still report a joined document that is missing', () => {
    const result = compareExecutions(
      lookup,
      run([doc(1, { lines: [line(1), line(2), line(3)] })]),
      run([doc(1, { lines: [line(3), line(1)] })]),
      CAP,
    );
    expect(result.verdict).toBe('mismatch');
    expect(result.diff?.changed[0]?.fields.map((field) => field.path)).toEqual(['lines']);
  });

  it('keep the order of an array stored in the document', () => {
    const plan = find({ filter: {} });
    const result = compareExecutions(plan, run([doc(1, { tags: ['a', 'b'] })]), run([doc(1, { tags: ['b', 'a'] })]), CAP);
    expect(result.verdict).toBe('mismatch');
  });

  it('accept ties in a sorted facet, but not a different ranking', () => {
    const plan = aggregate([{ $facet: { byStatus: [{ $sortByCount: '$status' }] } }]);
    const bucket = (id: string, count: number): Json => ({ _id: id, count: int(count) });
    const base = [{ byStatus: [bucket('OPEN', 5), bucket('LATE', 3), bucket('PAID', 3)] }];
    const tied = [{ byStatus: [bucket('OPEN', 5), bucket('PAID', 3), bucket('LATE', 3)] }];
    const reordered = [{ byStatus: [bucket('LATE', 3), bucket('OPEN', 5), bucket('PAID', 3)] }];
    const different = [{ byStatus: [bucket('OPEN', 5), bucket('LATE', 4), bucket('PAID', 3)] }];
    expect(compareExecutions(plan, run(base), run(tied), CAP).verdict).toBe('match');
    expect(compareExecutions(plan, run(base), run(reordered), CAP).verdict).toBe('mismatch');
    expect(compareExecutions(plan, run(base), run(different), CAP).verdict).toBe('mismatch');
  });
});

describe('results cut short by the document limit', () => {
  it('cannot compare two partial results without an order', () => {
    const plan = find({ filter: {} });
    const result = compareExecutions(plan, run([doc(1)], true), run([doc(2)], true), 1);
    expect(result.verdict).toBe('inconclusive');
    expect(result.reason).toMatch(/document limit/);
  });

  it('compares the first documents of a sorted result, and says so', () => {
    const plan = find({ filter: {}, sort: { _id: 1 } });
    const result = compareExecutions(plan, run([doc(1), doc(2)], true), run([doc(1), doc(2)], true), 2);
    expect(result.verdict).toBe('match');
    expect(result.notes.join(' ')).toMatch(/first 2 documents/);
  });
});

describe('counts and distinct values', () => {
  const count = buildPlan('count', 'shop', 'orders', { filter: {} }, 30_000);
  const distinct = buildPlan('distinct', 'shop', 'orders', { key: 'status' }, 30_000);
  if (!count.ok || !distinct.ok) throw new Error('plan');

  it('compare counts', () => {
    expect(compareExecutions(count.plan, counted(12), counted(12), CAP).verdict).toBe('match');
    const result = compareExecutions(count.plan, counted(12), counted(11), CAP);
    expect(result.verdict).toBe('mismatch');
    expect(result.diff?.scalar).toEqual({ source: 12, target: 11 });
  });

  it('compare distinct values as a set', () => {
    expect(compareExecutions(distinct.plan, run(['A', 'B', null]), run([null, 'B', 'A']), CAP).verdict).toBe('match');
    const result = compareExecutions(distinct.plan, run(['A', 'B', null]), run(['A', 'B', { $undefined: true }, 'C']), CAP);
    expect(result.verdict).toBe('mismatch');
    expect(result.diff).toMatchObject({ onlyInSource: [null], onlyInTarget: [{ $undefined: true }, 'C'] });
  });
});

describe('field differences', () => {
  it('is empty for equal values', () => {
    expect(diffFields({ a: [int(1), { b: 'x' }] }, { a: [int(1), { b: 'x' }] })).toEqual([]);
  });

  it('reports an array of a different length as a whole', () => {
    expect(diffFields({ a: ['x'] }, { a: ['x', 'y'] })).toEqual([{ path: 'a', kind: 'changed', source: ['x'], target: ['x', 'y'] }]);
  });
});

describe('BSON conversion', () => {
  it('keeps types from the server apart', () => {
    expect(toCanonical(new Int32(5))).toEqual({ $numberInt: '5' });
    expect(toCanonical(Long.fromNumber(5))).toEqual({ $numberLong: '5' });
    expect(toCanonical(new Double(5))).toEqual({ $numberDouble: '5.0' });
    expect(toCanonical(undefined)).toEqual({ $undefined: true });
    expect(toCanonical(null)).toBeNull();
    expect(toCanonical({ a: [new ObjectId('65f0a1b2c3d4e5f6a7b8c9d0'), undefined] })).toEqual({
      a: [{ $oid: '65f0a1b2c3d4e5f6a7b8c9d0' }, { $undefined: true }],
    });
  });

  it('sends values to the server with the type they had in the log', () => {
    const sent = toBson({
      int: 5,
      double: { $numberDouble: '5.0' },
      long: { $numberLong: '5' },
      id: { $oid: '65f0a1b2c3d4e5f6a7b8c9d0' },
      when: { $date: '2026-01-01T00:00:00.000Z' },
      nothing: null,
    }) as Record<string, unknown>;
    expect(sent.int).toBeInstanceOf(Int32);
    expect(sent.double).toBeInstanceOf(Double);
    expect(sent.long).toBeInstanceOf(Long);
    expect(sent.id).toBeInstanceOf(ObjectId);
    expect(sent.when).toBeInstanceOf(Date);
    expect(sent.nothing).toBeNull();
  });

  it('keeps a $regex operator with its options as an operator', () => {
    expect(toBson({ name: { $regex: '^a', $options: 'i' } })).toEqual({ name: { $regex: '^a', $options: 'i' } });
  });
});
