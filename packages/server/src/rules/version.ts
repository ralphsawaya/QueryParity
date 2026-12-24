/**
 * Version arithmetic. Versions are compared as lists of numbers, so nothing in the application
 * knows about any particular MongoDB release.
 */

/** Parses "8.0", "8.0.4" or "8.0.4-rc1" into numbers. Returns null when the text is not a version. */
export function parseVersion(text: string): number[] | null {
  const match = /^\s*v?(\d+(?:\.\d+)*)/.exec(text);
  if (!match?.[1]) return null;
  const parts = match[1].split('.').map(Number);
  return parts.every((part) => Number.isSafeInteger(part)) ? parts : null;
}

export function formatVersion(version: readonly number[]): string {
  return version.join('.');
}

/** Negative when a < b, zero when equal, positive when a > b. Missing parts count as zero. */
export function compareVersions(a: readonly number[], b: readonly number[]): number {
  const length = Math.max(a.length, b.length);
  for (let index = 0; index < length; index += 1) {
    const difference = (a[index] ?? 0) - (b[index] ?? 0);
    if (difference !== 0) return difference;
  }
  return 0;
}

/**
 * A rule set written for version V describes what changes when crossing into V. It applies to an
 * upgrade when the source is still before V and the target has reached it: source < V <= target.
 */
export function ruleSetApplies(
  ruleSetVersion: readonly number[],
  source: readonly number[],
  target: readonly number[],
): boolean {
  return compareVersions(source, ruleSetVersion) < 0 && compareVersions(ruleSetVersion, target) <= 0;
}
