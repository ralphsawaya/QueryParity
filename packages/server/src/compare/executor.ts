import type { BSONSerializeOptions, Document, MongoClient, RunCommandCursor } from 'mongodb';
import type { Json, SideOutcome } from '@queryparity/shared';
import { plainNumber } from '../connections.ts';
import { toBson, toCanonical } from './canonical.ts';
import { assertReadOnly, type ReplayPlan } from './plan.ts';

/** Results are compared with their exact BSON types, so the driver converts nothing. */
const RESULT_BSON_OPTIONS: BSONSerializeOptions = {
  promoteValues: false,
  promoteLongs: false,
  promoteBuffers: false,
  bsonRegExp: true,
  ignoreUndefined: false,
};

/** Extra time given to the client beyond the server-side time limit before giving up. */
const CLIENT_GRACE_MS = 5_000;
const MAX_TIME_MS_EXPIRED = 50;

export interface Execution {
  outcome: SideOutcome;
  /** Documents (`find`, `aggregate`) or values (`distinct`), as canonical Extended JSON. */
  items: Json[];
  /** Result of a `count`. */
  count: number | null;
}

export interface ExecuteOptions {
  timeoutMs: number;
  documentCap: number;
  signal?: AbortSignal;
  /** Removes anything confidential from an error message before it is stored. */
  redact?: (text: string) => string;
}

export class AbortedError extends Error {}

class ClientTimeout extends Error {}

/**
 * Runs read commands on one cluster.
 *
 * Every command passes through `assertReadOnly` immediately before it is sent: whatever the
 * caller built, only find, aggregate, count and distinct can reach the server, and never with a
 * stage that writes.
 */
export class ReadOnlyExecutor {
  private readonly client: MongoClient;

  constructor(client: MongoClient) {
    this.client = client;
  }

  async run(plan: ReplayPlan, options: ExecuteOptions): Promise<Execution> {
    const started = performance.now();
    const elapsed = (): number => Math.round(performance.now() - started);
    let cursor: RunCommandCursor | null = null;
    let timer: NodeJS.Timeout | undefined;
    let onAbort: (() => void) | undefined;

    try {
      assertReadOnly(plan.command);
      const command = toBson(plan.command) as Document;
      const db = this.client.db(plan.db, RESULT_BSON_OPTIONS);

      const work = async (): Promise<Pick<Execution, 'items' | 'count'> & { capped: boolean }> => {
        if (plan.kind === 'documents') {
          cursor = db.runCursorCommand(command);
          const items: Json[] = [];
          let capped = false;
          for await (const document of cursor) {
            if (items.length >= options.documentCap) {
              capped = true;
              break;
            }
            items.push(toCanonical(document));
          }
          return { items, count: null, capped };
        }
        const reply = await db.command(command, RESULT_BSON_OPTIONS);
        if (plan.kind === 'count') return { items: [], count: plainNumber(reply.n), capped: false };
        const values = Array.isArray(reply.values) ? (reply.values as unknown[]) : [];
        return { items: values.map(toCanonical), count: null, capped: false };
      };

      const interrupted = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new ClientTimeout()), options.timeoutMs + CLIENT_GRACE_MS);
        if (options.signal) {
          if (options.signal.aborted) reject(new AbortedError());
          onAbort = () => reject(new AbortedError());
          options.signal.addEventListener('abort', onAbort, { once: true });
        }
      });

      const running = work();
      // If the race is lost, the command still settles later; its outcome is then irrelevant.
      running.catch(() => {});
      const result = await Promise.race([running, interrupted]);

      const outcome: SideOutcome = { ok: true, durationMs: elapsed() };
      outcome.count = plan.kind === 'count' ? (result.count ?? 0) : result.items.length;
      if (result.capped) outcome.capped = true;
      return { outcome, items: result.items, count: result.count };
    } catch (error) {
      if (error instanceof AbortedError) throw error;
      const outcome: SideOutcome = { ok: false, durationMs: elapsed() };
      if (error instanceof ClientTimeout) {
        outcome.timedOut = true;
        outcome.error = { message: `No answer within ${Math.round(options.timeoutMs / 1000)} s.` };
      } else {
        const failure = error as { code?: unknown; codeName?: unknown; message?: unknown };
        const message = typeof failure.message === 'string' ? failure.message : String(error);
        outcome.error = { message: options.redact ? options.redact(message) : message };
        if (typeof failure.code === 'number') outcome.error.code = failure.code;
        if (typeof failure.codeName === 'string') outcome.error.codeName = failure.codeName;
        if (failure.code === MAX_TIME_MS_EXPIRED) outcome.timedOut = true;
      }
      return { outcome, items: [], count: null };
    } finally {
      clearTimeout(timer);
      if (onAbort) options.signal?.removeEventListener('abort', onAbort);
      const open = cursor as RunCommandCursor | null;
      if (open) void open.close().catch(() => {});
    }
  }
}
