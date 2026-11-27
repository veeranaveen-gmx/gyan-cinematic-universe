import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { parseEnv } from 'node:util';

/** Walks up from `startDir` to the workspace root (the folder holding pnpm-workspace.yaml). */
export function findRepoRoot(startDir: string = process.cwd()): string | null {
  let dir = startDir;
  for (;;) {
    if (existsSync(join(dir, 'pnpm-workspace.yaml'))) return dir;
    const parent = dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

/**
 * Adds variables from the repo-root .env for local development. Variables already in the environment win,
 * and nothing is loaded when NODE_ENV=production (the VM passes variables through Docker Compose).
 * Returns the file that was read, or null.
 */
export function loadRootEnvFile(startDir: string = process.cwd(), env: NodeJS.ProcessEnv = process.env): string | null {
  if (env.NODE_ENV === 'production') return null;
  const root = findRepoRoot(startDir);
  const file = root ? join(root, '.env') : null;
  if (!file || !existsSync(file)) return null;
  for (const [key, value] of Object.entries(parseEnv(readFileSync(file, 'utf8')))) {
    if (env[key] === undefined) env[key] = value;
  }
  return file;
}
