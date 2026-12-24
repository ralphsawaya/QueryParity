import { mkdirSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const APP_NAME = 'QueryParity';

/**
 * Per-user application data folder.
 *   macOS    ~/Library/Application Support/QueryParity
 *   Windows  %LOCALAPPDATA%\QueryParity
 *   other    $XDG_DATA_HOME/QueryParity or ~/.local/share/QueryParity
 * QUERYPARITY_DATA_DIR overrides it.
 */
export function resolveDataDir(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  home: string = os.homedir(),
): string {
  const override = env.QUERYPARITY_DATA_DIR?.trim();
  if (override) return path.resolve(override);
  if (platform === 'darwin') return path.join(home, 'Library', 'Application Support', APP_NAME);
  if (platform === 'win32') {
    const local = env.LOCALAPPDATA?.trim() || path.join(home, 'AppData', 'Local');
    return path.join(local, APP_NAME);
  }
  const xdg = env.XDG_DATA_HOME?.trim() || path.join(home, '.local', 'share');
  return path.join(xdg, APP_NAME);
}

const here = path.dirname(fileURLToPath(import.meta.url));
/** Repository root: this file lives in packages/server/{src,dist}. */
const repoRoot = path.resolve(here, '..', '..', '..');

export interface AppPaths {
  dataDir: string;
  uploadsDir: string;
  databaseFile: string;
  rulesDir: string;
  webDist: string;
}

export function getPaths(env: NodeJS.ProcessEnv = process.env): AppPaths {
  const dataDir = resolveDataDir(env);
  const rulesOverride = env.QUERYPARITY_RULES_DIR?.trim();
  return {
    dataDir,
    uploadsDir: path.join(dataDir, 'uploads'),
    databaseFile: path.join(dataDir, 'queryparity.sqlite'),
    rulesDir: rulesOverride ? path.resolve(rulesOverride) : path.join(repoRoot, 'rules'),
    webDist: path.join(repoRoot, 'packages', 'web', 'dist'),
  };
}

export function ensureDataDirs(paths: AppPaths): void {
  mkdirSync(paths.dataDir, { recursive: true });
  mkdirSync(paths.uploadsDir, { recursive: true });
}
