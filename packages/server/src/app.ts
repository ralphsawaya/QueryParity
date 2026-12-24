import { existsSync } from 'node:fs';
import type { DatabaseSync } from 'node:sqlite';
import multipart from '@fastify/multipart';
import fastifyStatic from '@fastify/static';
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import {
  OPERATIONS,
  TEST_STATUSES,
  type AppInfo,
  type ClusterRole,
  type ConnectRequest,
  type PatternFilters,
  type PatternSortKey,
  type RunOptions,
  type RunScope,
  type ServerEvent,
} from '@queryparity/shared';
import { RunManager } from './compare/runManager.ts';
import { ConnectionManager } from './connections.ts';
import { EventHub } from './events.ts';
import { HttpError, UploadService } from './ingest/uploads.ts';
import type { AppPaths } from './paths.ts';
import { renderReportHtml } from './report/html.ts';
import { buildReport, reportFileName } from './report/report.ts';
import { RulesService } from './rules/service.ts';
import { getFacets, getPattern, getResult, listPatterns, listValueSets } from './store/queries.ts';

export const APP_VERSION = '1.0.0';

/** Uploads are streamed to disk, so the limit only guards against a runaway request. */
const MAX_UPLOAD_BYTES = 200 * 1024 * 1024 * 1024;

export interface Services {
  db: DatabaseSync;
  paths: AppPaths;
  events: EventHub;
  uploads: UploadService;
  connections: ConnectionManager;
  rules: RulesService;
  runs: RunManager;
}

export function createServices(db: DatabaseSync, paths: AppPaths): Services {
  const events = new EventHub();
  const uploads = new UploadService(db, paths, events);
  const connections = new ConnectionManager(events);
  const rules = new RulesService(db, paths.rulesDir, connections, events);
  const runs = new RunManager(db, connections, events);
  uploads.onParsed = (uploadId) => rules.refreshUpload(uploadId);
  return { db, paths, events, uploads, connections, rules, runs };
}

function integer(value: unknown, name: string): number {
  const number = typeof value === 'number' ? value : Number.parseInt(String(value), 10);
  if (!Number.isSafeInteger(number) || number < 0) throw new HttpError(400, `Invalid ${name}.`);
  return number;
}

function optionalInteger(value: unknown, name: string): number | undefined {
  return value === undefined || value === '' ? undefined : integer(value, name);
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined;
}

function flag(value: unknown): boolean {
  return value === true || value === '1' || value === 'true';
}

function role(value: unknown): ClusterRole {
  if (value === 'source' || value === 'target') return value;
  throw new HttpError(404, 'Unknown cluster.');
}

const STATUS_FILTERS: readonly string[] = [...TEST_STATUSES, 'untested', 'not-replayable'];
const PATTERN_SORT_KEYS: readonly string[] = ['namespace', 'operation', 'executions', 'valueSets', 'status', 'risk'];

function patternFilters(query: Record<string, unknown>): PatternFilters {
  const filters: PatternFilters = {};
  const db = text(query.db);
  const collection = text(query.collection);
  const operation = text(query.operation);
  const status = text(query.status);
  const search = text(query.search);
  if (db) filters.db = db;
  if (collection) filters.collection = collection;
  if (operation && ([...OPERATIONS, 'unknown'] as string[]).includes(operation)) filters.operation = operation;
  if (status && STATUS_FILTERS.includes(status)) filters.status = status;
  if (flag(query.multiCollection)) filters.multiCollection = true;
  if (flag(query.risk)) filters.risk = true;
  if (search) filters.search = search;
  return filters;
}

function parseScope(value: unknown): RunScope {
  if (typeof value === 'object' && value !== null) {
    const scope = value as Record<string, unknown>;
    if (scope.type === 'valueSet') return { type: 'valueSet', valueSetId: integer(scope.valueSetId, 'value set') };
    if (scope.type === 'pattern') return { type: 'pattern', patternId: integer(scope.patternId, 'pattern') };
    if (scope.type === 'all') {
      const filters = patternFilters((scope.filters ?? {}) as Record<string, unknown>);
      return Object.keys(filters).length > 0 ? { type: 'all', filters } : { type: 'all' };
    }
  }
  throw new HttpError(400, 'Invalid selection.');
}

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

function hostName(host: string): string {
  const bracket = host.startsWith('[') ? host.indexOf(']') : -1;
  if (bracket !== -1) return host.slice(0, bracket + 1).toLowerCase();
  const colon = host.lastIndexOf(':');
  return (colon === -1 ? host : host.slice(0, colon)).toLowerCase();
}

export async function buildApp(services: Services, options: { loopbackOnly: boolean }): Promise<FastifyInstance> {
  const { db, paths, events, uploads, connections, rules, runs } = services;
  const app = Fastify({ logger: false, bodyLimit: 1024 * 1024 });

  // The server holds database credentials in memory. Only pages it served itself may call it:
  // requests from another site, or through a foreign host name, are refused.
  app.addHook('onRequest', async (request, reply) => {
    const host = request.headers.host ?? '';
    if (options.loopbackOnly && !LOOPBACK_HOSTS.has(hostName(host))) {
      return reply.code(403).send({ error: 'Forbidden host.' });
    }
    const origin = request.headers.origin;
    if (origin) {
      let originHost = '';
      try {
        originHost = new URL(origin).host;
      } catch {
        // Treated as a foreign origin below.
      }
      if (originHost !== host) return reply.code(403).send({ error: 'Cross-site requests are not allowed.' });
    }
  });

  app.setErrorHandler((error: unknown, _request, reply) => {
    const failure = error as { statusCode?: unknown; message?: unknown };
    const status = typeof failure.statusCode === 'number' && failure.statusCode >= 400 ? failure.statusCode : 500;
    const message = typeof failure.message === 'string' ? failure.message : 'Unexpected error.';
    if (status >= 500) console.error('Request failed:', message);
    void reply.code(status).send({ error: status >= 500 ? 'Unexpected server error. See the server console.' : message });
  });

  await app.register(multipart, { limits: { fileSize: MAX_UPLOAD_BYTES, files: 1, fields: 4 } });

  // --- Application -----------------------------------------------------------

  app.get('/api/info', async (): Promise<AppInfo> => ({
    version: APP_VERSION,
    dataDirectory: paths.dataDir,
    rulesDirectory: paths.rulesDir,
  }));

  app.get('/api/events', (request: FastifyRequest, reply: FastifyReply) => {
    reply.hijack();
    const response = reply.raw;
    response.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    const send = (event: ServerEvent): void => {
      response.write(`data: ${JSON.stringify(event)}\n\n`);
    };
    send({ type: 'run', run: runs.current() });
    const unsubscribe = events.subscribe(send);
    const heartbeat = setInterval(() => response.write(': ping\n\n'), 25_000);
    request.raw.on('close', () => {
      clearInterval(heartbeat);
      unsubscribe();
    });
  });

  // --- Logs ------------------------------------------------------------------

  app.get('/api/uploads', async () => uploads.list());

  app.post('/api/uploads', async (request) => {
    const file = await request.file();
    if (!file) throw new HttpError(400, 'No file was sent.');
    const stored = await uploads.store(file.filename, file.file);
    if (file.file.truncated) throw new HttpError(413, 'The file is too large.');
    return stored;
  });

  app.post<{ Params: { id: string } }>('/api/uploads/:id/process', async (request) => {
    const id = integer(request.params.id, 'log');
    if (runs.current()?.uploadId === id) {
      throw new HttpError(409, 'A comparison is running on this log. Cancel it before processing the log again.');
    }
    return uploads.process(id);
  });

  app.delete('/api/uploads', async () => {
    await runs.cancelActive();
    await uploads.clearAll();
    return { ok: true };
  });

  // --- Patterns --------------------------------------------------------------

  app.get<{ Params: { id: string } }>('/api/uploads/:id/facets', async (request) =>
    getFacets(db, integer(request.params.id, 'log')),
  );

  app.get<{ Params: { id: string }; Querystring: Record<string, string> }>(
    '/api/uploads/:id/patterns',
    async (request) => {
      const query = request.query;
      const sort = text(query.sort);
      return listPatterns(db, integer(request.params.id, 'log'), {
        filters: patternFilters(query),
        ...(sort && PATTERN_SORT_KEYS.includes(sort) ? { sort: sort as PatternSortKey } : {}),
        descending: query.dir !== 'asc',
        ...(query.offset !== undefined ? { offset: integer(query.offset, 'offset') } : {}),
        ...(query.limit !== undefined ? { limit: integer(query.limit, 'limit') } : {}),
      });
    },
  );

  app.get<{ Params: { id: string } }>('/api/patterns/:id', async (request) => {
    const pattern = getPattern(db, integer(request.params.id, 'pattern'));
    if (!pattern) throw new HttpError(404, 'Pattern not found.');
    return pattern;
  });

  app.get<{ Params: { id: string }; Querystring: Record<string, string> }>(
    '/api/patterns/:id/value-sets',
    async (request) => {
      const query = request.query;
      const status = text(query.status);
      const search = text(query.search);
      const sort = text(query.sort);
      return listValueSets(db, integer(request.params.id, 'pattern'), {
        ...(search ? { search } : {}),
        ...(status && STATUS_FILTERS.includes(status) ? { status } : {}),
        ...(sort ? { sort } : {}),
        risk: flag(query.risk),
        descending: query.dir !== 'asc',
        ...(query.offset !== undefined ? { offset: integer(query.offset, 'offset') } : {}),
        ...(query.limit !== undefined ? { limit: integer(query.limit, 'limit') } : {}),
      });
    },
  );

  app.get<{ Params: { id: string } }>('/api/results/:id', async (request) => {
    const result = getResult(db, integer(request.params.id, 'result'));
    if (!result) throw new HttpError(404, 'Result not found.');
    return result;
  });

  // --- Connections -----------------------------------------------------------

  app.get('/api/connections', async () => connections.state());

  app.put<{ Params: { role: string }; Body: ConnectRequest }>('/api/connections/:role', async (request) => {
    if (runs.isActive()) throw new HttpError(409, 'A comparison is running. Cancel it before changing a connection.');
    const body = (request.body ?? {}) as Partial<ConnectRequest>;
    const connect: ConnectRequest = { uri: typeof body.uri === 'string' ? body.uri : '' };
    if (typeof body.username === 'string' && body.username) connect.username = body.username;
    if (typeof body.password === 'string' && body.password) connect.password = body.password;
    const state = await connections.connect(role(request.params.role), connect);
    rules.refreshAll();
    return state;
  });

  app.delete<{ Params: { role: string } }>('/api/connections/:role', async (request) => {
    if (runs.isActive()) throw new HttpError(409, 'A comparison is running. Cancel it before changing a connection.');
    await connections.disconnect(role(request.params.role));
    rules.refreshAll();
    return connections.state();
  });

  // --- Runs ------------------------------------------------------------------

  app.post<{ Body: { uploadId: number; scope: unknown } }>('/api/runs/preview', async (request) => {
    const body = request.body ?? ({} as { uploadId: number; scope: unknown });
    return runs.preview(integer(body.uploadId, 'log'), parseScope(body.scope));
  });

  app.post<{ Body: { uploadId: number; scope: unknown; options?: Partial<RunOptions> } }>(
    '/api/runs',
    async (request) => {
      const body = request.body ?? ({} as { uploadId: number; scope: unknown; options?: Partial<RunOptions> });
      const uploadId = integer(body.uploadId, 'log');
      if (uploads.isParsing(uploadId)) throw new HttpError(409, 'This log is still being processed.');
      return runs.start(uploadId, parseScope(body.scope), body.options);
    },
  );

  app.get('/api/runs/current', async () => ({ run: runs.current() }));

  app.get<{ Params: { id: string } }>('/api/uploads/:id/runs', async (request) =>
    runs.list(integer(request.params.id, 'log')),
  );

  app.post<{ Params: { id: string; action: string } }>('/api/runs/:id/:action', async (request) => {
    const id = integer(request.params.id, 'run');
    switch (request.params.action) {
      case 'pause':
        return runs.pause(id);
      case 'resume':
        return runs.resume(id);
      case 'cancel':
        return runs.cancel(id);
      default:
        throw new HttpError(404, 'Unknown action.');
    }
  });

  // --- Rules -----------------------------------------------------------------

  app.get('/api/rules', async () => rules.state());
  app.post('/api/rules/reload', async () => rules.reload());

  // --- Report ----------------------------------------------------------------

  app.get<{ Params: { id: string }; Querystring: { format?: string; runId?: string } }>(
    '/api/uploads/:id/report',
    async (request, reply) => {
      const runId = optionalInteger(request.query.runId, 'run') ?? null;
      const report = buildReport(db, integer(request.params.id, 'log'), runId);
      if (!report) throw new HttpError(404, 'Nothing to report on.');
      if (request.query.format === 'json') {
        return reply
          .header('Content-Type', 'application/json; charset=utf-8')
          .header('Content-Disposition', `attachment; filename="${reportFileName(report, 'json')}"`)
          .send(JSON.stringify(report, null, 2));
      }
      return reply
        .header('Content-Type', 'text/html; charset=utf-8')
        .header('Content-Disposition', `attachment; filename="${reportFileName(report, 'html')}"`)
        .send(renderReportHtml(report));
    },
  );

  // --- Web UI ----------------------------------------------------------------

  if (existsSync(paths.webDist)) {
    await app.register(fastifyStatic, { root: paths.webDist });
    app.setNotFoundHandler((request, reply) => {
      if (request.method === 'GET' && !request.url.startsWith('/api/')) return reply.sendFile('index.html');
      return reply.code(404).send({ error: 'Not found.' });
    });
  } else {
    app.setNotFoundHandler((request, reply) => {
      if (request.url.startsWith('/api/')) return reply.code(404).send({ error: 'Not found.' });
      return reply
        .code(503)
        .type('text/plain; charset=utf-8')
        .send('The web UI has not been built yet. Run "npm run build", then "npm start".');
    });
  }

  return app;
}
