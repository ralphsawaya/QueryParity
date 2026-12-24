// Development mode: rebuilds the shared package on change, restarts the server on change, and
// serves the web UI with hot reload. Plain Node, so it behaves the same on macOS and Windows.
//
//   npm run dev      then open http://localhost:5173
import { spawn, spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(path.join(root, 'package.json'));

/** Path of a package's command-line entry, so no shell or .cmd wrapper is needed. */
function bin(packageName, relative) {
  return path.join(path.dirname(require.resolve(`${packageName}/package.json`)), relative);
}

const tsc = bin('typescript', 'bin/tsc');
const vite = bin('vite', 'bin/vite.js');
const shared = path.join(root, 'packages', 'shared', 'tsconfig.json');

// The server and the web UI both import the built shared package: build it once before starting.
const first = spawnSync(process.execPath, [tsc, '-p', shared], { cwd: root, stdio: 'inherit' });
if (first.status !== 0) process.exit(first.status ?? 1);

const children = [];
let stopping = false;

function run(name, args, cwd = root) {
  const child = spawn(process.execPath, args, { cwd, stdio: 'inherit', env: process.env });
  child.on('exit', (code) => {
    if (stopping) return;
    console.error(`[dev] ${name} stopped (exit code ${code ?? 'none'}). Stopping the others.`);
    stop(code ?? 1);
  });
  children.push(child);
}

function stop(code) {
  if (stopping) return;
  stopping = true;
  for (const child of children) child.kill();
  setTimeout(() => process.exit(code), 200);
}

run('shared', [tsc, '-p', shared, '--watch', '--preserveWatchOutput']);
run('server', ['--watch', '--watch-preserve-output', path.join('packages', 'server', 'src', 'index.ts')]);
run('web', [vite], path.join(root, 'packages', 'web'));
console.log('[dev] Open http://localhost:5173 for the UI with hot reload (the server port only serves the last build).');

process.on('SIGINT', () => stop(0));
process.on('SIGTERM', () => stop(0));
