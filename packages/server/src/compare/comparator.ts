import type { ChangedDocument, FieldDiff, Json, ResultDiff } from '@queryparity/shared';
import { isEjsonWrapper, isObject } from '../extract/ejson.ts';
import { getPath, stableString } from './canonical.ts';
import type { Execution } from './executor.ts';
import type { ArrayField, ReplayPlan } from './plan.ts';

/**
 * Compares what the two clusters returned for the same read.
 *
 * Documents are compared as a multiset with their exact BSON types. Their order is compared only
 * when the query defines one, and even then documents that share the same sort key may come back
 * in any order: the query does not say which comes first.
 */

export type Verdict = 'match' | 'mismatch' | 'inconclusive';

export interface Comparison {
  verdict: Verdict;
  reason: string;
  diff?: ResultDiff;
  notes: string[];
}

/** Limits on what is stored for one result, so a large mismatch cannot bloat the store. */
const MAX_LISTED_DOCUMENTS = 25;
const MAX_LISTED_FIELDS = 40;
const MAX_VALUE_CHARS = 8_000;

function clip(value: Json): Json {
  const text = JSON.stringify(value);
  if (text.length <= MAX_VALUE_CHARS) return value;
  return { $clipped: `${text.slice(0, 1_000)}…`, $size: text.length };
}

function isDocument(value: Json | undefined): value is { [key: string]: Json } {
  return isObject(value) && !isEjsonWrapper(value);
}

/** Field-level differences between two versions of a document. */
export function diffFields(source: Json | undefined, target: Json | undefined, path = ''): FieldDiff[] {
  if (source === undefined && target === undefined) return [];
  if (source === undefined) return [{ path, kind: 'only-in-target', target: clip(target as Json) }];
  if (target === undefined) return [{ path, kind: 'only-in-source', source: clip(source) }];
  if (isDocument(source) && isDocument(target)) {
    const out: FieldDiff[] = [];
    const keys = new Set([...Object.keys(source), ...Object.keys(target)]);
    for (const key of keys) out.push(...diffFields(source[key], target[key], path ? `${path}.${key}` : key));
    return out;
  }
  if (Array.isArray(source) && Array.isArray(target) && source.length === target.length) {
    const out: FieldDiff[] = [];
    for (let index = 0; index < source.length; index += 1) {
      out.push(...diffFields(source[index], target[index], path ? `${path}.${index}` : String(index)));
    }
    return out;
  }
  if (stableString(source) === stableString(target)) return [];
  return [{ path, kind: 'changed', source: clip(source), target: clip(target) }];
}

function sortKeyOf(document: Json, sortKeys: string[]): string {
  return stableString(sortKeys.map((key) => getPath(document, key) ?? { $missing: true }));
}

/** True when a sort field is absent from every document (projected away), so ties cannot be read. */
function sortKeysUnreadable(documents: Json[], sortKeys: string[]): boolean {
  return sortKeys.some((key) => documents.every((document) => getPath(document, key) === undefined));
}

interface MultisetDiff {
  onlyInSource: number[];
  onlyInTarget: number[];
}

function multisetDiff(sourceKeys: string[], targetKeys: string[]): MultisetDiff {
  const counts = new Map<string, number>();
  for (const key of sourceKeys) counts.set(key, (counts.get(key) ?? 0) + 1);
  const onlyInTarget: number[] = [];
  targetKeys.forEach((key, index) => {
    const count = counts.get(key) ?? 0;
    if (count > 0) counts.set(key, count - 1);
    else onlyInTarget.push(index);
  });
  const onlyInSource: number[] = [];
  sourceKeys.forEach((key, index) => {
    const count = counts.get(key) ?? 0;
    if (count > 0) {
      counts.set(key, count - 1);
      onlyInSource.push(index);
    }
  });
  return { onlyInSource, onlyInTarget };
}

function fieldOrderNote(source: Json[], target: Json[]): string | null {
  const raw = new Set(source.map((document) => JSON.stringify(document)));
  return target.some((document) => !raw.has(JSON.stringify(document)))
    ? 'Fields come back in a different order inside some documents. Field order is not part of the comparison.'
    : null;
}

function plural(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? '' : 's'}`;
}

/** Applies `change` to the value at a dotted path, going through arrays of sub-documents. */
function mapPath(value: Json, segments: string[], change: (value: Json) => Json): Json {
  if (segments.length === 0) return change(value);
  if (Array.isArray(value)) return value.map((item) => mapPath(item, segments, change));
  if (!isDocument(value)) return value;
  const [head, ...rest] = segments as [string, ...string[]];
  const child = value[head];
  if (child === undefined) return value;
  return { ...value, [head]: mapPath(child, rest, change) };
}

/**
 * Puts the elements of an array into one agreed order wherever the query leaves it open: the
 * whole array when it is unsorted, runs of elements with equal sort keys when it is sorted.
 */
function settleArray(value: Json, field: ArrayField): Json {
  if (!Array.isArray(value) || value.length < 2) return value;
  const keyed = value.map((item) => ({ item, text: stableString(item) }));
  const byText = (a: { text: string }, b: { text: string }): number => (a.text < b.text ? -1 : a.text > b.text ? 1 : 0);
  if (!field.ordered || !field.sortKeys) return keyed.sort(byText).map((entry) => entry.item);
  const sortKeys = field.sortKeys;
  if (sortKeysUnreadable(value, sortKeys)) return value;
  const out: Json[] = [];
  let run: typeof keyed = [];
  let runKey: string | null = null;
  for (const entry of keyed) {
    const key = sortKeyOf(entry.item, sortKeys);
    if (key !== runKey) {
      out.push(...run.sort(byText).map((each) => each.item));
      run = [];
      runKey = key;
    }
    run.push(entry);
  }
  out.push(...run.sort(byText).map((each) => each.item));
  return out;
}

function settleArrays(documents: Json[], fields: ArrayField[]): Json[] {
  if (fields.length === 0) return documents;
  return documents.map((document) =>
    fields.reduce((current, field) => mapPath(current, field.path.split('.'), (value) => settleArray(value, field)), document),
  );
}

function compareDocuments(plan: ReplayPlan, rawSource: Execution, rawTarget: Execution, documentCap: number): Comparison {
  const notes: string[] = [];
  const source = { ...rawSource, items: settleArrays(rawSource.items, plan.arrayFields) };
  const target = { ...rawTarget, items: settleArrays(rawTarget.items, plan.arrayFields) };
  if (plan.arrayFields.length > 0) {
    const names = plan.arrayFields.map((field) => field.path).join(', ');
    notes.push(
      `The query builds the array${plan.arrayFields.length === 1 ? '' : 's'} ${names} without fully defining the order of the elements. Elements the query leaves unordered are compared regardless of position.`,
    );
  }
  const capped = source.outcome.capped === true || target.outcome.capped === true;
  const sourceKeys = source.items.map(stableString);
  const targetKeys = target.items.map(stableString);
  const { onlyInSource, onlyInTarget } = multisetDiff(sourceKeys, targetKeys);
  const sameSet = onlyInSource.length === 0 && onlyInTarget.length === 0;

  if (capped && !plan.ordered) {
    return {
      verdict: 'inconclusive',
      reason: `The query returns more than ${documentCap} documents and defines no order, so the two partial results cannot be compared. Raise the document limit to compare it fully.`,
      notes,
    };
  }
  if (capped) notes.push(`Only the first ${documentCap} documents were compared.`);

  if (sameSet) {
    const note = fieldOrderNote(source.items, target.items);
    if (note) notes.push(note);
    if (!plan.ordered) {
      return { verdict: 'match', reason: `Both clusters return the same ${plural(source.items.length, 'document')}.`, notes };
    }
    const firstDifference = sourceKeys.findIndex((key, index) => key !== targetKeys[index]);
    if (firstDifference === -1) {
      return {
        verdict: 'match',
        reason: `Both clusters return the same ${plural(source.items.length, 'document')} in the same order.`,
        notes,
      };
    }
    // Same documents, different sequence: a real difference only if the sort keys disagree.
    if (!plan.sortKeys || sortKeysUnreadable(source.items, plan.sortKeys)) {
      return {
        verdict: 'inconclusive',
        reason:
          'Both clusters return the same documents in a different order, and the sort key is not part of the result, so it cannot be told whether only documents with equal sort keys were swapped.',
        diff: emptyDiff({ orderDiffers: true, firstOrderDifference: firstDifference }),
        notes,
      };
    }
    const keys = plan.sortKeys;
    const sameKeyOrder = source.items.every(
      (document, index) => sortKeyOf(document, keys) === sortKeyOf(target.items[index] as Json, keys),
    );
    if (sameKeyOrder) {
      notes.push(
        'Documents with the same sort key come back in a different order. The query does not define an order among them, so this is not a difference.',
      );
      return {
        verdict: 'match',
        reason: `Both clusters return the same ${plural(source.items.length, 'document')}, in the order the query defines.`,
        notes,
      };
    }
    return {
      verdict: 'mismatch',
      reason: `Both clusters return the same documents, but in a different order from position ${firstDifference + 1}.`,
      diff: emptyDiff({ orderDiffers: true, firstOrderDifference: firstDifference }),
      notes,
    };
  }

  // Pair documents that exist on both sides under the same _id but with different content.
  const targetById = new Map<string, number[]>();
  for (const index of onlyInTarget) {
    const document = target.items[index];
    if (!isDocument(document) || document._id === undefined) continue;
    const id = stableString(document._id);
    const list = targetById.get(id);
    if (list) list.push(index);
    else targetById.set(id, [index]);
  }
  const pairedTarget = new Set<number>();
  const changed: ChangedDocument[] = [];
  let changedCount = 0;
  const sourceOnly: number[] = [];
  for (const index of onlyInSource) {
    const document = source.items[index];
    const id = isDocument(document) && document._id !== undefined ? stableString(document._id) : null;
    const candidate = id === null ? undefined : targetById.get(id)?.shift();
    if (candidate === undefined) {
      sourceOnly.push(index);
      continue;
    }
    pairedTarget.add(candidate);
    changedCount += 1;
    if (changed.length < MAX_LISTED_DOCUMENTS) {
      const fields = diffFields(document, target.items[candidate]);
      changed.push({
        id: clip((document as { _id: Json })._id),
        fields: fields.slice(0, MAX_LISTED_FIELDS),
        fieldCount: fields.length,
      });
    }
  }
  let targetOnly = onlyInTarget.filter((index) => !pairedTarget.has(index));

  // A single result document without _id on each side ($facet, $count, a $group over everything)
  // is the same document with different content: show which fields differ.
  if (source.items.length === 1 && target.items.length === 1 && sourceOnly.length === 1 && targetOnly.length === 1) {
    const [left, right] = [source.items[0] as Json, target.items[0] as Json];
    if (isDocument(left) && isDocument(right) && left._id === undefined && right._id === undefined) {
      const fields = diffFields(left, right);
      changed.push({ id: null, fields: fields.slice(0, MAX_LISTED_FIELDS), fieldCount: fields.length });
      changedCount += 1;
      sourceOnly.length = 0;
      targetOnly = [];
    }
  }

  const diff: ResultDiff = {
    onlyInSource: sourceOnly.slice(0, MAX_LISTED_DOCUMENTS).map((index) => clip(source.items[index] as Json)),
    onlyInSourceCount: sourceOnly.length,
    onlyInTarget: targetOnly.slice(0, MAX_LISTED_DOCUMENTS).map((index) => clip(target.items[index] as Json)),
    onlyInTargetCount: targetOnly.length,
    changed,
    changedCount,
  };

  // A sort on a non-unique key followed by a limit: the cut-off falls among documents with the
  // same key, and each server is free to keep different ones.
  if (
    plan.ordered &&
    plan.limited &&
    plan.sortKeys &&
    changedCount === 0 &&
    source.items.length > 0 &&
    source.items.length === target.items.length &&
    !sortKeysUnreadable(source.items, plan.sortKeys)
  ) {
    const keys = plan.sortKeys;
    const lastSource = sortKeyOf(source.items[source.items.length - 1] as Json, keys);
    const lastTarget = sortKeyOf(target.items[target.items.length - 1] as Json, keys);
    const atCutOff =
      lastSource === lastTarget &&
      sourceOnly.every((index) => sortKeyOf(source.items[index] as Json, keys) === lastSource) &&
      targetOnly.every((index) => sortKeyOf(target.items[index] as Json, keys) === lastTarget);
    if (atCutOff) {
      return {
        verdict: 'inconclusive',
        reason:
          'The sort key is not unique and the limit cuts through documents that share the same key. Which of them are returned is arbitrary; add a unique field to the sort to make the query deterministic.',
        diff,
        notes,
      };
    }
  }

  const parts: string[] = [];
  if (source.items.length !== target.items.length) {
    parts.push(`the source returns ${plural(source.items.length, 'document')} and the target ${target.items.length}`);
  }
  if (changedCount > 0) parts.push(`${plural(changedCount, 'document')} differ in content`);
  if (sourceOnly.length > 0) parts.push(`${plural(sourceOnly.length, 'document')} only on the source`);
  if (targetOnly.length > 0) parts.push(`${plural(targetOnly.length, 'document')} only on the target`);
  const text = parts.join('; ');
  return { verdict: 'mismatch', reason: `${text.charAt(0).toUpperCase()}${text.slice(1)}.`, diff, notes };
}

function emptyDiff(extra: Partial<ResultDiff>): ResultDiff {
  return { onlyInSource: [], onlyInSourceCount: 0, onlyInTarget: [], onlyInTargetCount: 0, changed: [], changedCount: 0, ...extra };
}

function compareValues(source: Execution, target: Execution): Comparison {
  const { onlyInSource, onlyInTarget } = multisetDiff(source.items.map(stableString), target.items.map(stableString));
  if (onlyInSource.length === 0 && onlyInTarget.length === 0) {
    return { verdict: 'match', reason: `Both clusters return the same ${plural(source.items.length, 'distinct value')}.`, notes: [] };
  }
  const parts: string[] = [];
  if (onlyInSource.length > 0) parts.push(`${plural(onlyInSource.length, 'value')} only on the source`);
  if (onlyInTarget.length > 0) parts.push(`${plural(onlyInTarget.length, 'value')} only on the target`);
  const text = parts.join('; ');
  return {
    verdict: 'mismatch',
    reason: `${text.charAt(0).toUpperCase()}${text.slice(1)}.`,
    diff: emptyDiff({
      onlyInSource: onlyInSource.slice(0, MAX_LISTED_DOCUMENTS).map((index) => clip(source.items[index] as Json)),
      onlyInSourceCount: onlyInSource.length,
      onlyInTarget: onlyInTarget.slice(0, MAX_LISTED_DOCUMENTS).map((index) => clip(target.items[index] as Json)),
      onlyInTargetCount: onlyInTarget.length,
    }),
    notes: [],
  };
}

/** Compares two successful executions of the same plan. */
export function compareExecutions(
  plan: ReplayPlan,
  source: Execution,
  target: Execution,
  documentCap: number,
): Comparison {
  if (plan.kind === 'count') {
    if (source.count === target.count) {
      return { verdict: 'match', reason: `Both clusters count ${source.count}.`, notes: [] };
    }
    return {
      verdict: 'mismatch',
      reason: `The source counts ${source.count} and the target ${target.count}.`,
      diff: emptyDiff({ scalar: { source: source.count, target: target.count } }),
      notes: [],
    };
  }
  if (plan.kind === 'values') return compareValues(source, target);
  return compareDocuments(plan, source, target, documentCap);
}
