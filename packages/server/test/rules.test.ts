import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Json } from '@queryparity/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { JsonObject } from '../src/extract/ejson.ts';
import { buildShape } from '../src/extract/shape.ts';
import { loadRuleFiles, parseRuleSet, type Rule, type RuleSet } from '../src/rules/loader.ts';
import { dependsOnValues, evaluate, patternFacts } from '../src/rules/matcher.ts';
import { compareVersions, formatVersion, parseVersion, ruleSetApplies } from '../src/rules/version.ts';

const shippedRules = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'rules');

/** Does the rule flag this query, with these values? */
function flags(rule: Rule, operation: string, fields: JsonObject): boolean {
  const { shape, params, meta } = buildShape(fields);
  const facts = patternFacts(operation, shape, meta);
  // Same two steps as the application: can the pattern match at all, then does this value set.
  if (!evaluate(rule.when, facts, null)) return false;
  return evaluate(rule.when, facts, dependsOnValues(rule.when) ? params : []);
}

describe('versions', () => {
  it('parses what servers report', () => {
    expect(parseVersion('8.0.4')).toEqual([8, 0, 4]);
    expect(parseVersion('7.0')).toEqual([7, 0]);
    expect(parseVersion('8.1.0-rc3')).toEqual([8, 1, 0]);
    expect(parseVersion('v10.2.11')).toEqual([10, 2, 11]);
    expect(parseVersion('latest')).toBeNull();
    expect(formatVersion([8, 0, 4])).toBe('8.0.4');
  });

  it('compares numerically, not as text', () => {
    expect(compareVersions([10, 0], [9, 0])).toBeGreaterThan(0);
    expect(compareVersions([8, 0], [8, 0, 0])).toBe(0);
    expect(compareVersions([8, 0, 4], [8, 0, 12])).toBeLessThan(0);
    expect(compareVersions([7, 3], [8])).toBeLessThan(0);
  });

  it('applies a rule set when the upgrade crosses its version', () => {
    const applies = (set: string, source: string, target: string): boolean =>
      ruleSetApplies(parseVersion(set) as number[], parseVersion(source) as number[], parseVersion(target) as number[]);
    expect(applies('8.0', '7.0.14', '8.0.4')).toBe(true);
    expect(applies('8.0', '6.0.19', '8.0.4')).toBe(true);
    expect(applies('8.0', '7.0.14', '9.0.1')).toBe(true);
    // Already on 8.0: the change has happened on both sides.
    expect(applies('8.0', '8.0.1', '8.0.4')).toBe(false);
    expect(applies('8.0', '8.0.4', '9.0.1')).toBe(false);
    // Not reaching 8.0.
    expect(applies('8.0', '6.0.19', '7.0.14')).toBe(false);
    // Downgrade or same version.
    expect(applies('8.0', '8.0.4', '7.0.14')).toBe(false);
    expect(applies('8.0', '7.0.14', '7.0.14')).toBe(false);
    // The same logic serves any later version without a code change.
    expect(applies('9.0', '8.0.4', '9.0.1')).toBe(true);
    expect(applies('9.0', '7.0.14', '9.0.1')).toBe(true);
    expect(applies('9.0', '7.0.14', '8.0.4')).toBe(false);
    expect(applies('8.2', '8.0.4', '8.2.0')).toBe(true);
  });
});

describe('the shipped rule files', () => {
  let sets: RuleSet[] = [];
  let nullEquality: Rule;
  let lookup: Rule;

  beforeAll(async () => {
    const files = await loadRuleFiles(shippedRules);
    expect(files.map((file) => file.error)).toEqual(files.map(() => null));
    sets = files.map((file) => file.ruleSet as RuleSet);
    const first = sets.find((set) => set.versionText === '8.0') as RuleSet;
    nullEquality = first.rules.find((rule) => rule.id === 'null-equality-undefined') as Rule;
    lookup = first.rules.find((rule) => rule.id === 'lookup-null-undefined') as Rule;
  });

  it('are all valid and named after their version', () => {
    expect(sets.length).toBeGreaterThan(0);
    for (const set of sets) {
      expect(set.file).toBe(`${set.versionText}.json`);
      for (const rule of set.rules) {
        expect(rule.title.length).toBeGreaterThan(0);
        expect(rule.explanation.length).toBeGreaterThan(20);
      }
    }
  });

  it('8.0: flags an equality match on null', () => {
    expect(flags(nullEquality, 'find', { filter: { deletedAt: null } })).toBe(true);
    expect(flags(nullEquality, 'find', { filter: { deletedAt: { $eq: null } } })).toBe(true);
    expect(flags(nullEquality, 'find', { filter: { deletedAt: { $ne: null } } })).toBe(true);
    expect(flags(nullEquality, 'count', { filter: { status: 'OPEN', deletedAt: null } })).toBe(true);
    expect(flags(nullEquality, 'update', { filter: { deletedAt: null } })).toBe(true);
    expect(flags(nullEquality, 'delete', { filter: { $or: [{ a: 1 }, { deletedAt: null }] } })).toBe(true);
  });

  it('8.0: flags null inside $in and $nin', () => {
    expect(flags(nullEquality, 'find', { filter: { state: { $in: ['OPEN', null] } } })).toBe(true);
    expect(flags(nullEquality, 'find', { filter: { state: { $nin: [null] } } })).toBe(true);
    expect(flags(nullEquality, 'find', { filter: { state: { $in: ['OPEN', 'LATE'] } } })).toBe(false);
  });

  it('8.0: flags null in a $match, also inside a $lookup sub-pipeline', () => {
    expect(flags(nullEquality, 'aggregate', { pipeline: [{ $match: { deletedAt: null } }] })).toBe(true);
    expect(
      flags(nullEquality, 'aggregate', {
        pipeline: [{ $lookup: { from: 'b', pipeline: [{ $match: { archivedAt: null } }], as: 'b' } }],
      }),
    ).toBe(true);
  });

  it('8.0: decides per value set, so only the executions with null are flagged', () => {
    expect(flags(nullEquality, 'find', { filter: { deletedAt: { $date: '2026-01-01T00:00:00.000Z' } } })).toBe(false);
    expect(flags(nullEquality, 'find', { filter: { status: 'OPEN' } })).toBe(false);
    expect(dependsOnValues(nullEquality.when)).toBe(true);
  });

  it('8.0: leaves out comparisons that did not change', () => {
    expect(flags(nullEquality, 'find', { filter: { deletedAt: { $exists: false } } })).toBe(false);
    expect(flags(nullEquality, 'find', { filter: { deletedAt: { $type: 'null' } } })).toBe(false);
    expect(flags(nullEquality, 'find', { filter: { total: { $gt: null } } })).toBe(false);
    expect(flags(nullEquality, 'find', { filter: { $expr: { $eq: ['$deletedAt', null] } } })).toBe(false);
  });

  it('8.0: flags a $lookup that joins on equality of two fields', () => {
    const join: Json = { $lookup: { from: 'customers', localField: 'customerId', foreignField: '_id', as: 'customer' } };
    expect(flags(lookup, 'aggregate', { pipeline: [{ $match: { a: 1 } }, join] })).toBe(true);
    expect(flags(lookup, 'aggregate', { pipeline: [{ $facet: { x: [join] } }] })).toBe(true);
    expect(flags(lookup, 'aggregate', { pipeline: [{ $unionWith: { coll: 'b', pipeline: [join] } }] })).toBe(true);
    expect(
      flags(lookup, 'aggregate', {
        pipeline: [{ $lookup: { from: 'b', let: { id: '$_id' }, pipeline: [{ $match: { $expr: { $eq: ['$x', '$$id'] } } }], as: 'b' } }],
      }),
    ).toBe(false);
    expect(flags(lookup, 'aggregate', { pipeline: [{ $match: { a: 1 } }] })).toBe(false);
    expect(flags(lookup, 'find', { filter: { a: 1 } })).toBe(false);
    expect(dependsOnValues(lookup.when)).toBe(false);
  });
});

describe('rule conditions', () => {
  const rule = (when: unknown): Rule =>
    parseRuleSet('x.json', { version: '9.0', rules: [{ id: 'r', title: 't', explanation: 'e', when }] }).rules[0] as Rule;

  it('match on operators, stages and operations', () => {
    const fields: JsonObject = { pipeline: [{ $match: { a: 1 } }, { $group: { _id: '$a', top: { $topN: { n: 3, sortBy: { b: 1 }, output: '$b' } } } }] };
    expect(flags(rule({ usesOperator: '$topN' }), 'aggregate', fields)).toBe(true);
    expect(flags(rule({ usesOperator: ['$median', '$percentile'] }), 'aggregate', fields)).toBe(false);
    expect(flags(rule({ stage: '$group' }), 'aggregate', fields)).toBe(true);
    expect(flags(rule({ stage: '$lookup' }), 'aggregate', fields)).toBe(false);
    expect(flags(rule({ operation: ['update', 'delete'] }), 'update', { filter: { a: 1 } })).toBe(true);
    expect(flags(rule({ operation: 'find' }), 'update', { filter: { a: 1 } })).toBe(false);
  });

  it('combine with anyOf, allOf and not', () => {
    const fields: JsonObject = { filter: { a: null, b: { $gt: 5 } } };
    const isNull = { predicate: { operator: '$eq', valueType: 'null' } };
    const greater = { predicate: { operator: '$gt' } };
    const regex = { predicate: { valueType: 'regex' } };
    expect(flags(rule({ allOf: [isNull, greater] }), 'find', fields)).toBe(true);
    expect(flags(rule({ allOf: [isNull, regex] }), 'find', fields)).toBe(false);
    expect(flags(rule({ anyOf: [regex, greater] }), 'find', fields)).toBe(true);
    expect(flags(rule({ not: isNull }), 'find', fields)).toBe(false);
    expect(flags(rule({ not: isNull }), 'find', { filter: { a: 1 } })).toBe(true);
    expect(flags(rule({ allOf: [{ operation: 'find' }, { not: { stage: '$lookup' } }] }), 'find', fields)).toBe(true);
  });

  it('match on the BSON type of a value', () => {
    const when = { predicate: { valueType: ['decimal', 'long'] } };
    expect(flags(rule(when), 'find', { filter: { total: { $numberDecimal: '1.5' } } })).toBe(true);
    expect(flags(rule(when), 'find', { filter: { total: { $gte: { $numberLong: '5' } } } })).toBe(true);
    expect(flags(rule(when), 'find', { filter: { total: 5 } })).toBe(false);
    expect(flags(rule({ predicate: { valueType: 'undefined' } }), 'find', { filter: { a: { $undefined: true } } })).toBe(true);
  });
});

describe('rule files', () => {
  let directory = '';
  beforeAll(async () => {
    directory = await mkdtemp(path.join(os.tmpdir(), 'queryparity-rules-'));
  });
  afterAll(async () => {
    await rm(directory, { recursive: true, force: true });
  });

  const valid = {
    version: '9.0',
    description: 'Changes in 9.0',
    rules: [{ id: 'a', severity: 'low', title: 'A', explanation: 'Something changed.', when: { usesOperator: '$where' } }],
  };

  it('rejects mistakes with a message that says where', () => {
    const broken: [unknown, RegExp][] = [
      [[], /expected a JSON object/],
      [{ rules: [] }, /version/],
      [{ version: 'next', rules: [] }, /not a version number/],
      [{ version: '9.0' }, /rules: expected a list/],
      [{ version: '9.0', rules: [], extra: 1 }, /unknown property "extra"/],
      [{ ...valid, rules: [{ ...valid.rules[0], severity: 'critical' }] }, /rules\[0\]\.severity/],
      [{ ...valid, rules: [{ ...valid.rules[0], title: '' }] }, /rules\[0\]\.title/],
      [{ ...valid, rules: [{ ...valid.rules[0], when: { matches: 'x' } }] }, /rules\[0\]\.when/],
      [{ ...valid, rules: [{ ...valid.rules[0], when: undefined }] }, /rules\[0\]\.when/],
      [{ ...valid, rules: [valid.rules[0], valid.rules[0]] }, /"a" is used twice/],
    ];
    for (const [content, message] of broken) {
      expect(() => parseRuleSet('x.json', content)).toThrow(message);
    }
  });

  it('defaults the severity to medium', () => {
    const { severity: _severity, ...withoutSeverity } = valid.rules[0] as Record<string, unknown>;
    expect(parseRuleSet('x.json', { ...valid, rules: [withoutSeverity] }).rules[0]?.severity).toBe('medium');
  });

  it('loads every file, and a broken one does not disable the others', async () => {
    await writeFile(path.join(directory, '9.0.json'), JSON.stringify(valid));
    // As saved by a Windows editor: byte order mark and CRLF line endings.
    await writeFile(
      path.join(directory, '10.0.json'),
      `\uFEFF${JSON.stringify({ ...valid, version: '10.0' }, null, 2).replaceAll('\n', '\r\n')}`,
    );
    await writeFile(path.join(directory, 'broken.json'), '{ "version": "11.0", ');
    await writeFile(path.join(directory, 'notes.txt'), 'not a rule file');
    const files = await loadRuleFiles(directory);
    expect(files.map((file) => file.file)).toEqual(['10.0.json', '9.0.json', 'broken.json']);
    expect(files[0]?.ruleSet?.version).toEqual([10, 0]);
    expect(files[1]?.ruleSet?.rules).toHaveLength(1);
    expect(files[2]).toMatchObject({ ruleSet: null, error: expect.any(String) });
  });

  it('returns nothing when the folder does not exist', async () => {
    expect(await loadRuleFiles(path.join(directory, 'missing'))).toEqual([]);
  });
});
