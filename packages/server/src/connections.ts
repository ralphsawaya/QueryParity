import { MongoClient, type Document, type MongoClientOptions } from 'mongodb';
import type {
  ClusterInfo,
  ClusterRole,
  ConnectRequest,
  ConnectionWarning,
  ConnectionsState,
} from '@queryparity/shared';
import type { EventHub } from './events.ts';
import { HttpError } from './ingest/uploads.ts';
import { compareVersions, formatVersion } from './rules/version.ts';

interface Connection {
  client: MongoClient;
  hosts: string[];
  version: string;
  versionArray: number[];
  connectedAt: string;
  /** Strings that must never appear in a message sent to the browser. */
  secrets: string[];
}

const CLIENT_OPTIONS: MongoClientOptions = {
  appName: 'QueryParity',
  serverSelectionTimeoutMS: 15_000,
  connectTimeoutMS: 15_000,
};

/** Reads a number the driver may return as a BSON wrapper (promotion is disabled). */
export function plainNumber(value: unknown): number {
  if (typeof value === 'number') return value;
  if (typeof value === 'bigint') return Number(value);
  if (value && typeof value === 'object' && 'valueOf' in value) {
    const inner = (value as { valueOf(): unknown }).valueOf();
    if (typeof inner === 'number') return inner;
    if (typeof (value as { toNumber?: unknown }).toNumber === 'function') {
      return (value as { toNumber(): number }).toNumber();
    }
    return Number(String(value));
  }
  return Number(value);
}

/** Removes credentials from a text, whatever form they take in it. */
export function redact(text: string, secrets: string[]): string {
  let out = text;
  for (const secret of secrets) {
    if (!secret) continue;
    out = out.split(secret).join('***');
    const encoded = encodeURIComponent(secret);
    if (encoded !== secret) out = out.split(encoded).join('***');
  }
  // Any user:password@ left in a connection string.
  return out.replace(/(mongodb(?:\+srv)?:\/\/)[^@/\s]+@/gi, '$1***@');
}

function secretsOf(request: ConnectRequest): string[] {
  const secrets = [request.uri];
  if (request.password) secrets.push(request.password);
  const match = /^mongodb(?:\+srv)?:\/\/([^@/]+)@/i.exec(request.uri);
  if (match?.[1]) {
    secrets.push(match[1]);
    const colon = match[1].indexOf(':');
    if (colon !== -1) {
      const password = match[1].slice(colon + 1);
      secrets.push(password);
      try {
        secrets.push(decodeURIComponent(password));
      } catch {
        // Not percent-encoded.
      }
    }
  }
  return secrets.filter((secret) => secret.length >= 3);
}

function disconnected(role: ClusterRole): ClusterInfo {
  return { role, connected: false, hosts: [], version: null, versionArray: null, connectedAt: null };
}

/**
 * Holds the two cluster connections. Connection strings and passwords exist only here, in
 * memory: they are never written to the store or to logs, and never sent back to the browser.
 */
export class ConnectionManager {
  private readonly connections = new Map<ClusterRole, Connection>();
  private readonly events: EventHub;

  constructor(events: EventHub) {
    this.events = events;
  }

  async connect(role: ClusterRole, request: ConnectRequest): Promise<ConnectionsState> {
    const uri = request.uri?.trim();
    if (!uri) throw new HttpError(400, 'Enter a connection string.');
    if (!/^mongodb(\+srv)?:\/\//i.test(uri)) {
      throw new HttpError(400, 'The connection string must start with mongodb:// or mongodb+srv://.');
    }
    const secrets = secretsOf({ ...request, uri });
    const options: MongoClientOptions = { ...CLIENT_OPTIONS };
    if (request.username) options.auth = { username: request.username, password: request.password ?? '' };

    let client: MongoClient | null = null;
    try {
      client = new MongoClient(uri, options);
      await client.connect();
      const build: Document = await client.db('admin').command({ buildInfo: 1 });
      const versionArray = Array.isArray(build.versionArray)
        ? (build.versionArray as unknown[]).slice(0, 3).map(plainNumber)
        : String(build.version).split('.').map(Number);
      if (versionArray.length === 0 || versionArray.some((part) => !Number.isFinite(part))) {
        throw new Error('The server did not report a version.');
      }
      const hosts = client.options.srvHost
        ? [client.options.srvHost]
        : client.options.hosts.map((host) => host.toString());

      await this.disconnect(role, false);
      this.connections.set(role, {
        client,
        hosts,
        version: typeof build.version === 'string' ? build.version : formatVersion(versionArray),
        versionArray,
        connectedAt: new Date().toISOString(),
        secrets,
      });
    } catch (error) {
      await client?.close().catch(() => {});
      if (error instanceof HttpError) throw error;
      const message = error instanceof Error ? error.message : String(error);
      throw new HttpError(400, `Could not connect to the ${role} cluster: ${redact(message, secrets)}`);
    }
    this.events.emit({ type: 'connections-changed' });
    return this.state();
  }

  async disconnect(role: ClusterRole, notify = true): Promise<void> {
    const existing = this.connections.get(role);
    if (!existing) return;
    this.connections.delete(role);
    await existing.client.close().catch(() => {});
    if (notify) this.events.emit({ type: 'connections-changed' });
  }

  async closeAll(): Promise<void> {
    await Promise.all([this.disconnect('source', false), this.disconnect('target', false)]);
  }

  client(role: ClusterRole): MongoClient | null {
    return this.connections.get(role)?.client ?? null;
  }

  secrets(): string[] {
    return [...this.connections.values()].flatMap((connection) => connection.secrets);
  }

  info(role: ClusterRole): ClusterInfo {
    const connection = this.connections.get(role);
    if (!connection) return disconnected(role);
    return {
      role,
      connected: true,
      hosts: connection.hosts,
      version: connection.version,
      versionArray: connection.versionArray,
      connectedAt: connection.connectedAt,
    };
  }

  /** Both versions, once both clusters are connected. */
  versions(): { source: number[]; target: number[] } | null {
    const source = this.connections.get('source');
    const target = this.connections.get('target');
    if (!source || !target) return null;
    return { source: source.versionArray, target: target.versionArray };
  }

  state(): ConnectionsState {
    const source = this.info('source');
    const target = this.info('target');
    const warnings: ConnectionWarning[] = [];
    if (source.versionArray && target.versionArray) {
      const order = compareVersions(source.versionArray, target.versionArray);
      if (order === 0) {
        warnings.push({
          code: 'same-version',
          message: `Both clusters run MongoDB ${source.version}. A comparison only makes sense between two different versions.`,
        });
      } else if (order > 0) {
        warnings.push({
          code: 'target-older',
          message: `The target (${target.version}) is older than the source (${source.version}). The target should be the version you upgrade to.`,
        });
      }
    }
    return { source, target, warnings };
  }
}
