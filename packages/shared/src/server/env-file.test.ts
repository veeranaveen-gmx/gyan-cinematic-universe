import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { findRepoRoot, loadRootEnvFile } from './env-file.js';

function fakeRepo(envBody: string) {
  const root = mkdtempSync(join(tmpdir(), 'gcu-env-'));
  writeFileSync(join(root, 'pnpm-workspace.yaml'), 'packages: []\n');
  writeFileSync(join(root, '.env'), envBody);
  const nested = join(root, 'apps', 'server');
  mkdirSync(nested, { recursive: true });
  return { root, nested };
}

describe('loadRootEnvFile', () => {
  it('finds the repo root from a nested folder and loads .env without overriding set variables', () => {
    const { root, nested } = fakeRepo('PORT=9000\nDATABASE_URL=postgresql://from-file\n');
    const env: NodeJS.ProcessEnv = { PORT: '7000' };
    expect(findRepoRoot(nested)).toBe(root);
    expect(loadRootEnvFile(nested, env)).toBe(join(root, '.env'));
    expect(env).toEqual({ PORT: '7000', DATABASE_URL: 'postgresql://from-file' });
  });

  it('loads nothing in production', () => {
    const { nested } = fakeRepo('PORT=9000\n');
    const env: NodeJS.ProcessEnv = { NODE_ENV: 'production' };
    expect(loadRootEnvFile(nested, env)).toBeNull();
    expect(env.PORT).toBeUndefined();
  });
});
