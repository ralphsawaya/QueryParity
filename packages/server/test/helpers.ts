import type { Json } from '@queryparity/shared';
import { LogExtractor, patternize, type ExtractedOperation } from '../src/extract/extractor.ts';

/**
 * Builds a "Slow query" log line the way different server generations write it. The query is the
 * same; only the surrounding fields change, which is exactly what the parser must not depend on.
 */
export type Layout = 'older' | 'newer';

export interface LineOptions {
  ns: string;
  command: Record<string, Json>;
  type?: string;
  appName?: string;
  ctx?: string;
  originatingCommand?: Record<string, Json>;
  cursorid?: number | string;
  /** Extra top-level members of the log entry, e.g. `truncated`. */
  entry?: Record<string, Json>;
  /** Extra members of `attr`. */
  attr?: Record<string, Json>;
}

/** Numbers a JSON log writes bare, including 64-bit cursor ids that do not fit a JS number. */
function raw(text: string): string {
  return text.replace(/"@raw:(-?\d+)"/g, '$1');
}

export function slowQuery(layout: Layout, options: LineOptions): string {
  const attr: Record<string, Json> = { type: options.type ?? 'command' };
  if (layout === 'newer') {
    attr.isFromUserConnection = true;
    attr.isFromPriorityPortConnection = false;
  }
  attr.ns = options.ns;
  if (layout === 'newer') attr.collectionType = 'normal';
  attr.appName = options.appName ?? 'orders-api';
  if (layout === 'newer') attr.queryShapeHash = '6A593F61E459FDF10E65D87D0FC1E528DC821FB7873E8D16F9CB1D7F4E8AC2FC';
  attr.command = options.command;
  if (layout === 'newer') attr.opid = 17409;
  if (options.originatingCommand) attr.originatingCommand = options.originatingCommand;
  attr.planSummary = 'IXSCAN { customerId: 1 }';
  if (options.cursorid !== undefined) attr.cursorid = `@raw:${options.cursorid}`;
  Object.assign(attr, {
    keysExamined: 6,
    docsExamined: 6,
    nreturned: 6,
    queryHash: 'E10E4E46',
    planCacheKey: '13BE5752',
  });
  if (layout === 'newer') {
    Object.assign(attr, {
      planCacheShapeHash: 'E10E4E46',
      queryFramework: 'classic',
      planRanker: 'mp',
      queues: { ingress: { admissions: 1, totalTimeQueuedMicros: 0 }, execution: { admissions: 2 } },
      workingMillis: 4,
    });
  }
  Object.assign(attr, { reslen: 100, remote: '10.0.0.5:51234', protocol: 'op_msg', durationMillis: 4 }, options.attr);
  return raw(
    JSON.stringify({
      t: { $date: '2026-03-02T09:15:00.000+00:00' },
      s: 'I',
      c: options.type === 'update' || options.type === 'remove' ? 'WRITE' : 'COMMAND',
      id: 51803,
      ctx: options.ctx ?? 'conn42',
      msg: 'Slow query',
      attr,
      ...options.entry,
    }),
  );
}

/** A 64-bit number written bare in the log line, e.g. a cursor id. */
export function bare(value: string): Json {
  return `@raw:${value}`;
}

export function extractAll(lines: string[]): { operations: ExtractedOperation[]; extractor: LogExtractor } {
  const extractor = new LogExtractor();
  const operations: ExtractedOperation[] = [];
  for (const line of lines) {
    const operation = extractor.process(line);
    if (operation) operations.push(operation);
  }
  return { operations, extractor };
}

export function extractOne(line: string): ExtractedOperation {
  const { operations } = extractAll([line]);
  if (operations.length !== 1) throw new Error(`expected one operation, got ${operations.length}`);
  return operations[0] as ExtractedOperation;
}

export function patternOf(line: string): ReturnType<typeof patternize> {
  return patternize(extractOne(line));
}

export const find = (filter: Record<string, Json>, more: Record<string, Json> = {}): Record<string, Json> => ({
  find: 'orders',
  filter,
  ...more,
  lsid: { id: { $uuid: '6fda8572-18d7-47cf-87c1-ee819710fe17' } },
  $db: 'shop',
});
