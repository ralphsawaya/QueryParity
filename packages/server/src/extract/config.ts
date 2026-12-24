/**
 * What counts as a business application query.
 *
 * Everything that decides whether a logged operation is kept or dropped lives here, so the lists
 * can be adjusted without touching the parser.
 */

/** Databases that only hold server and Atlas internals. */
export const INTERNAL_DATABASES = new Set(['admin', 'local', 'config']);

/** Collection name prefixes reserved for the server. */
export const INTERNAL_COLLECTION_PREFIXES = ['system.'];

/** Database name prefixes used by Atlas internals (search, automation). */
export const INTERNAL_DATABASE_PREFIXES = ['__mdb_internal'];

/**
 * Client application names of agents, tooling and GUIs. Matched case-insensitively against the
 * start of `appName`.
 */
export const INTERNAL_APP_NAME_PREFIXES = [
  'mongodb automation agent',
  'mongodb monitoring module',
  'mongodb backup',
  'mongodb cps module',
  'mongodb atlas',
  'mongodb compass',
  'mongodb-compass',
  'mongot',
  'mongosync',
  'mongodump',
  'mongorestore',
  'mongoexport',
  'mongoimport',
  'mongostat',
  'mongotop',
  'oplogfetcher',
  'noopwriter',
  // This tool's own replays, when a log is taken from a cluster it has already tested.
  'queryparity',
];

/** Commands that are replayed. The first key of the logged command document is its name. */
export const SUPPORTED_COMMANDS: Record<string, 'find' | 'aggregate' | 'count' | 'distinct' | 'findAndModify'> = {
  find: 'find',
  aggregate: 'aggregate',
  count: 'count',
  distinct: 'distinct',
  findandmodify: 'findAndModify',
};

/**
 * Commands dropped as internal: handshakes, heartbeats, monitoring, administration.
 * Anything not listed here and not supported above is counted as "unsupported" instead.
 */
export const INTERNAL_COMMANDS = new Set(
  [
    'hello',
    'isMaster',
    'ping',
    'buildInfo',
    'serverStatus',
    'hostInfo',
    'getParameter',
    'getCmdLineOpts',
    'getLog',
    'top',
    'dbStats',
    'collStats',
    'dataSize',
    'connectionStatus',
    'currentOp',
    'killOp',
    'listDatabases',
    'listCollections',
    'listIndexes',
    'saslStart',
    'saslContinue',
    'authenticate',
    'logout',
    'endSessions',
    'refreshSessions',
    'killSessions',
    'killCursors',
    'replSetGetStatus',
    'replSetGetConfig',
    'replSetHeartbeat',
    'replSetUpdatePosition',
    'getDefaultRWConcern',
    'getShardMap',
    'balancerStatus',
    'features',
    'whatsmyuri',
    'profile',
    'usersInfo',
    'rolesInfo',
    'fsync',
    'validate',
    'compact',
  ].map((name) => name.toLowerCase()),
);

/** Write commands whose statements are read from their per-statement log entries instead. */
export const WRITE_WRAPPER_COMMANDS = new Set(['insert', 'update', 'delete', 'bulkwrite']);

/** Aggregation stages that report on the server rather than on application data. */
export const INTERNAL_STAGES = new Set([
  '$collStats',
  '$indexStats',
  '$currentOp',
  '$listSessions',
  '$listLocalSessions',
  '$planCacheStats',
  '$listSearchIndexes',
  '$listCatalog',
  '$listSampledQueries',
  '$queryStats',
  '$shardedDataDistribution',
  '$backupCursor',
  '$backupCursorExtend',
  '$querySettings',
]);

/** Stages that write. A pipeline containing one is never executed. */
export const WRITE_STAGES = new Set(['$out', '$merge']);

/** Value the server writes in place of every field value when log redaction is on. */
export const REDACTED_VALUE = '###';

export function isInternalDatabase(db: string): boolean {
  return INTERNAL_DATABASES.has(db) || INTERNAL_DATABASE_PREFIXES.some((prefix) => db.startsWith(prefix));
}

export function isInternalCollection(collection: string): boolean {
  return INTERNAL_COLLECTION_PREFIXES.some((prefix) => collection.startsWith(prefix));
}

export function isInternalAppName(appName: string | undefined): boolean {
  if (!appName) return false;
  const lower = appName.toLowerCase();
  return INTERNAL_APP_NAME_PREFIXES.some((prefix) => lower.startsWith(prefix));
}
