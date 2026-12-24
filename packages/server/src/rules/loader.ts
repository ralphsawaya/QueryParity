import { readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import type { RuleSeverity } from '@queryparity/shared';
import type { Condition } from './matcher.ts';
import { parseVersion } from './version.ts';

export interface Rule {
  id: string;
  severity: RuleSeverity;
  title: string;
  explanation: string;
  when: Condition;
}

export interface RuleSet {
  file: string;
  /** Version as written in the file, e.g. "8.0". */
  versionText: string;
  version: number[];
  description: string | null;
  rules: Rule[];
}

export interface RuleFile {
  file: string;
  ruleSet: RuleSet | null;
  /** Why the file was rejected. A rejected file is ignored; the others still apply. */
  error: string | null;
}

const SEVERITIES: readonly string[] = ['high', 'medium', 'low'];

class RuleError extends Error {}

function fail(where: string, message: string): never {
  throw new RuleError(`${where}: ${message}`);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function text(value: unknown, where: string): string {
  if (typeof value !== 'string' || value.trim() === '') fail(where, 'expected a non-empty text');
  return value.trim();
}

/** Accepts "x" or ["x", "y"] and always returns a list. */
function textList(value: unknown, where: string): string[] {
  const list = Array.isArray(value) ? value : [value];
  if (list.length === 0) fail(where, 'expected at least one value');
  return list.map((item, index) => text(item, `${where}[${index}]`));
}

function onlyKeys(object: Record<string, unknown>, allowed: string[], where: string): void {
  for (const key of Object.keys(object)) {
    if (!allowed.includes(key)) fail(where, `unknown property "${key}" (allowed: ${allowed.join(', ')})`);
  }
}

function parseCondition(value: unknown, where: string): Condition {
  if (!isRecord(value)) fail(where, 'expected a condition object');
  if ('anyOf' in value || 'allOf' in value) {
    const key = 'anyOf' in value ? 'anyOf' : 'allOf';
    onlyKeys(value, [key], where);
    const list = value[key];
    if (!Array.isArray(list) || list.length === 0) fail(`${where}.${key}`, 'expected a non-empty list of conditions');
    const conditions = list.map((item, index) => parseCondition(item, `${where}.${key}[${index}]`));
    return key === 'anyOf' ? { anyOf: conditions } : { allOf: conditions };
  }
  if ('not' in value) {
    onlyKeys(value, ['not'], where);
    return { not: parseCondition(value.not, `${where}.not`) };
  }
  if ('predicate' in value) {
    onlyKeys(value, ['predicate'], where);
    const predicate = value.predicate;
    if (!isRecord(predicate)) fail(`${where}.predicate`, 'expected an object');
    onlyKeys(predicate, ['operator', 'valueType'], `${where}.predicate`);
    const out: { operator?: string[]; valueType?: string[] } = {};
    if (predicate.operator !== undefined) out.operator = textList(predicate.operator, `${where}.predicate.operator`);
    if (predicate.valueType !== undefined) out.valueType = textList(predicate.valueType, `${where}.predicate.valueType`);
    if (!out.operator && !out.valueType) fail(`${where}.predicate`, 'set "operator", "valueType" or both');
    return { predicate: out };
  }
  if ('stage' in value) {
    onlyKeys(value, ['stage', 'has', 'lacks'], where);
    const out: { stage: string; has?: string[]; lacks?: string[] } = { stage: text(value.stage, `${where}.stage`) };
    if (value.has !== undefined) out.has = textList(value.has, `${where}.has`);
    if (value.lacks !== undefined) out.lacks = textList(value.lacks, `${where}.lacks`);
    return out;
  }
  if ('usesOperator' in value) {
    onlyKeys(value, ['usesOperator'], where);
    return { usesOperator: textList(value.usesOperator, `${where}.usesOperator`) };
  }
  if ('operation' in value) {
    onlyKeys(value, ['operation'], where);
    return { operation: textList(value.operation, `${where}.operation`) };
  }
  return fail(where, 'expected one of: predicate, stage, usesOperator, operation, anyOf, allOf, not');
}

/** Validates the content of a rule file. Throws a readable message on the first problem. */
export function parseRuleSet(file: string, content: unknown): RuleSet {
  if (!isRecord(content)) fail(file, 'expected a JSON object');
  onlyKeys(content, ['version', 'description', 'rules', '$comment'], file);
  const versionText = text(content.version, 'version');
  const version = parseVersion(versionText);
  if (!version) fail('version', `"${versionText}" is not a version number such as "8.0"`);
  if (!Array.isArray(content.rules)) fail('rules', 'expected a list');

  const ids = new Set<string>();
  const rules = content.rules.map((raw, index): Rule => {
    const where = `rules[${index}]`;
    if (!isRecord(raw)) fail(where, 'expected an object');
    onlyKeys(raw, ['id', 'severity', 'title', 'explanation', 'when', '$comment'], where);
    const id = text(raw.id, `${where}.id`);
    if (ids.has(id)) fail(`${where}.id`, `"${id}" is used twice`);
    ids.add(id);
    const severity = raw.severity === undefined ? 'medium' : text(raw.severity, `${where}.severity`);
    if (!SEVERITIES.includes(severity)) fail(`${where}.severity`, `expected one of: ${SEVERITIES.join(', ')}`);
    return {
      id,
      severity: severity as RuleSeverity,
      title: text(raw.title, `${where}.title`),
      explanation: text(raw.explanation, `${where}.explanation`),
      when: parseCondition(raw.when, `${where}.when`),
    };
  });

  return {
    file,
    versionText,
    version,
    description: typeof content.description === 'string' ? content.description : null,
    rules,
  };
}

/** Loads every `.json` file of the rules folder. One broken file does not disable the others. */
export async function loadRuleFiles(directory: string): Promise<RuleFile[]> {
  let names: string[];
  try {
    names = (await readdir(directory)).filter((name) => name.toLowerCase().endsWith('.json')).sort();
  } catch {
    return [];
  }
  const files: RuleFile[] = [];
  for (const name of names) {
    try {
      // A byte order mark, as written by some Windows editors, is not valid JSON.
      const raw = (await readFile(path.join(directory, name), 'utf8')).replace(/^\uFEFF/, '');
      files.push({ file: name, ruleSet: parseRuleSet(name, JSON.parse(raw)), error: null });
    } catch (error) {
      files.push({ file: name, ruleSet: null, error: error instanceof Error ? error.message : String(error) });
    }
  }
  return files;
}
