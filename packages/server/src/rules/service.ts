import { setImmediate as yieldToEventLoop } from 'node:timers/promises';
import type { DatabaseSync } from 'node:sqlite';
import type { Json, ParamMeta, RuleSetInfo, RulesState } from '@queryparity/shared';
import type { ConnectionManager } from '../connections.ts';
import { transaction } from '../db.ts';
import type { EventHub } from '../events.ts';
import { loadRuleFiles, type Rule, type RuleFile, type RuleSet } from './loader.ts';
import { dependsOnValues, evaluate, patternFacts } from './matcher.ts';
import { formatVersion, ruleSetApplies } from './version.ts';

interface PatternRow {
  id: number;
  op: string;
  shape_json: string;
  params_json: string;
  value_set_count: number;
}

const PATTERNS_PER_SLICE = 100;

/** Identifies a rule across rule sets, e.g. `8.0/null-equality-undefined`. */
export function riskKey(ruleSetVersion: string, ruleId: string): string {
  return `${ruleSetVersion}/${ruleId}`;
}

/**
 * Loads the rule files and flags the patterns they match.
 *
 * Which rule sets apply is decided from the two detected server versions only: a rule set for
 * version V applies when source < V <= target. Flags therefore exist only while both clusters
 * are connected, and are recomputed whenever a version, a rule file or a log changes.
 */
export class RulesService {
  private files: RuleFile[] = [];
  private queue: Promise<void> = Promise.resolve();
  private readonly db: DatabaseSync;
  private readonly directory: string;
  private readonly connections: ConnectionManager;
  private readonly events: EventHub;

  constructor(db: DatabaseSync, directory: string, connections: ConnectionManager, events: EventHub) {
    this.db = db;
    this.directory = directory;
    this.connections = connections;
    this.events = events;
  }

  /** Reads the rule files again, then re-evaluates every log. */
  async reload(): Promise<RulesState> {
    this.files = await loadRuleFiles(this.directory);
    this.refreshAll();
    return this.state();
  }

  /** Rule sets that lie between the two connected versions. */
  applicable(): RuleSet[] {
    const versions = this.connections.versions();
    if (!versions) return [];
    return this.files
      .map((file) => file.ruleSet)
      .filter((set): set is RuleSet => set !== null && ruleSetApplies(set.version, versions.source, versions.target));
  }

  state(): RulesState {
    const versions = this.connections.versions();
    const applicable = new Set(this.applicable().map((set) => set.file));
    const ruleSets: RuleSetInfo[] = this.files.map((file) => ({
      file: file.file,
      version: file.ruleSet?.versionText ?? null,
      description: file.ruleSet?.description ?? null,
      rules: (file.ruleSet?.rules ?? []).map(({ id, severity, title, explanation }) => ({
        id,
        severity,
        title,
        explanation,
      })),
      error: file.error,
      applies: applicable.has(file.file),
    }));
    return {
      directory: this.directory,
      ruleSets,
      evaluated: versions !== null,
      sourceVersion: versions ? formatVersion(versions.source) : null,
      targetVersion: versions ? formatVersion(versions.target) : null,
    };
  }

  /** Re-evaluates every parsed log, in the background, one after the other. */
  refreshAll(): void {
    const uploads = this.db.prepare("SELECT id FROM uploads WHERE status = 'parsed'").all() as { id: number }[];
    for (const upload of uploads) this.refreshUpload(upload.id);
    this.enqueue(async () => this.events.emit({ type: 'rules-changed' }));
  }

  refreshUpload(uploadId: number): void {
    this.enqueue(async () => {
      await this.evaluateUpload(uploadId, this.applicable());
      this.events.emit({ type: 'patterns-changed', uploadId });
    });
  }

  /** Resolves once every queued evaluation is done. */
  idle(): Promise<void> {
    return this.queue;
  }

  private enqueue(task: () => Promise<void>): void {
    this.queue = this.queue.then(task).catch((error: unknown) => {
      console.error('Rule evaluation failed:', error instanceof Error ? error.message : error);
    });
  }

  private async evaluateUpload(uploadId: number, ruleSets: RuleSet[]): Promise<void> {
    const db = this.db;
    transaction(db, () => {
      db.prepare('DELETE FROM pattern_risks WHERE pattern_id IN (SELECT id FROM patterns WHERE upload_id = ?)').run(
        uploadId,
      );
      db.prepare(
        `UPDATE value_sets SET risk_ids = NULL
         WHERE risk_ids IS NOT NULL AND pattern_id IN (SELECT id FROM patterns WHERE upload_id = ?)`,
      ).run(uploadId);
      db.prepare('UPDATE patterns SET risk_count = 0 WHERE upload_id = ? AND risk_count <> 0').run(uploadId);
    });
    if (ruleSets.length === 0) return;

    const patterns = db
      .prepare('SELECT id, op, shape_json, params_json, value_set_count FROM patterns WHERE upload_id = ?')
      .all(uploadId) as unknown as PatternRow[];
    const selectValueSets = db.prepare('SELECT id, params_json FROM value_sets WHERE pattern_id = ?');
    const flagValueSet = db.prepare('UPDATE value_sets SET risk_ids = ? WHERE id = ?');
    const insertRisk = db.prepare(
      `INSERT INTO pattern_risks (pattern_id, rule_id, rule_set_version, severity, title, explanation, value_sets, applies_to_all)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    const setRiskCount = db.prepare('UPDATE patterns SET risk_count = ? WHERE id = ?');

    for (let start = 0; start < patterns.length; start += PATTERNS_PER_SLICE) {
      const slice = patterns.slice(start, start + PATTERNS_PER_SLICE);
      transaction(db, () => {
        for (const pattern of slice) {
          const shape = JSON.parse(pattern.shape_json) as Json;
          if (shape === null) continue;
          const facts = patternFacts(pattern.op, shape, JSON.parse(pattern.params_json) as ParamMeta[]);

          let riskCount = 0;
          const record = (set: RuleSet, rule: Rule, valueSets: number, all: boolean): void => {
            insertRisk.run(pattern.id, rule.id, set.versionText, rule.severity, rule.title, rule.explanation, valueSets, all ? 1 : 0);
            riskCount += 1;
          };

          // Rules that depend on parameter values are checked against every value set.
          const byValue: { set: RuleSet; rule: Rule; key: string; count: number }[] = [];
          for (const set of ruleSets) {
            for (const rule of set.rules) {
              if (!dependsOnValues(rule.when)) {
                if (evaluate(rule.when, facts, [])) record(set, rule, pattern.value_set_count, true);
              } else if (evaluate(rule.when, facts, null)) {
                byValue.push({ set, rule, key: riskKey(set.versionText, rule.id), count: 0 });
              }
            }
          }

          if (byValue.length > 0) {
            const flagged: { id: number; keys: string[] }[] = [];
            for (const row of selectValueSets.iterate(pattern.id) as Iterable<{ id: number; params_json: string }>) {
              const params = JSON.parse(row.params_json) as Json[];
              const keys: string[] = [];
              for (const candidate of byValue) {
                if (evaluate(candidate.rule.when, facts, params)) {
                  candidate.count += 1;
                  keys.push(candidate.key);
                }
              }
              if (keys.length > 0) flagged.push({ id: row.id, keys });
            }
            for (const item of flagged) flagValueSet.run(JSON.stringify(item.keys), item.id);
            for (const candidate of byValue) {
              if (candidate.count > 0) {
                record(candidate.set, candidate.rule, candidate.count, candidate.count === pattern.value_set_count);
              }
            }
          }
          if (riskCount > 0) setRiskCount.run(riskCount, pattern.id);
        }
      });
      await yieldToEventLoop();
    }
  }
}
