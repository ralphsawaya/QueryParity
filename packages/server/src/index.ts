import { APP_VERSION, buildApp, createServices } from './app.ts';
import { openDatabase } from './db.ts';
import { ensureDataDirs, getPaths } from './paths.ts';

const DEFAULT_PORT = 4317;

async function main(): Promise<void> {
  const [major = 0, minor = 0] = process.versions.node.split('.').map(Number);
  if (major < 22 || (major === 22 && minor < 24)) {
    console.error(`QueryParity needs Node.js 22.24 or later. This is Node.js ${process.versions.node}.`);
    process.exit(1);
  }

  const paths = getPaths();
  ensureDataDirs(paths);
  const db = openDatabase(paths.databaseFile);
  const services = createServices(db, paths);
  await services.rules.reload();

  // The server listens on the loopback interface only: it is a single-user local tool.
  const host = process.env.QUERYPARITY_HOST?.trim() || '127.0.0.1';
  const port = Number.parseInt(process.env.QUERYPARITY_PORT ?? process.env.PORT ?? '', 10) || DEFAULT_PORT;
  const loopbackOnly = host === '127.0.0.1' || host === 'localhost' || host === '::1';
  const app = await buildApp(services, { loopbackOnly });

  try {
    await app.listen({ host, port });
  } catch (error) {
    const code = (error as { code?: string }).code;
    if (code === 'EADDRINUSE') {
      console.error(`Port ${port} is already in use. Set QUERYPARITY_PORT to another port and start again.`);
    } else {
      console.error('Could not start the server:', error instanceof Error ? error.message : error);
    }
    process.exit(1);
  }

  const shown = host.includes(':') ? `[${host}]` : host === '127.0.0.1' ? 'localhost' : host;
  console.log(`QueryParity ${APP_VERSION}`);
  console.log(`  Open        http://${shown}:${port}`);
  console.log(`  Data        ${paths.dataDir}`);
  console.log(`  Risk rules  ${paths.rulesDir}`);
  console.log('Press Ctrl+C to stop.');

  let stopping = false;
  const stop = (): void => {
    if (stopping) return;
    stopping = true;
    void (async () => {
      await services.runs.cancelActive().catch(() => {});
      await services.connections.closeAll().catch(() => {});
      await app.close().catch(() => {});
      db.close();
      process.exit(0);
    })();
    // Open event streams keep the server from closing; do not wait for them forever.
    setTimeout(() => process.exit(0), 3_000).unref();
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}

void main();
