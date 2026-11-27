import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import type { TestProject } from 'vitest/node';
import { PrismaClient } from '@prisma/client';

declare module 'vitest' {
  export interface ProvidedContext {
    testDatabaseUrl: string | null;
  }
}

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);

/**
 * Creates a fresh, uniquely named database for this run on the local test server named by TEST_DATABASE_URL,
 * applies the committed migrations with `prisma migrate deploy`, and drops that one database afterwards.
 * Nothing else is ever reset or dropped, and only local servers are accepted.
 */
export default async function setup(project: TestProject) {
  const adminUrl = process.env.TEST_DATABASE_URL;
  if (!adminUrl) {
    process.stderr.write('TEST_DATABASE_URL is not set: database tests are skipped.\n');
    project.provide('testDatabaseUrl', null);
    return;
  }
  const admin = new URL(adminUrl);
  if (!LOCAL_HOSTS.has(admin.hostname)) {
    throw new Error(`TEST_DATABASE_URL must point at a local test server, not ${admin.hostname}`);
  }

  const name = `gcu_t_${Date.now()}_${randomBytes(3).toString('hex')}`;
  const adminDb = new PrismaClient({ datasourceUrl: adminUrl });
  await adminDb.$executeRawUnsafe(`CREATE DATABASE "${name}"`);

  const testUrl = new URL(adminUrl);
  testUrl.pathname = `/${name}`;
  // Run from this package so Prisma finds its schema whichever package's tests started the setup.
  execFileSync('npx', ['prisma', 'migrate', 'deploy'], {
    cwd: fileURLToPath(new URL('../..', import.meta.url)),
    stdio: 'pipe',
    env: { ...process.env, DATABASE_URL: testUrl.toString() },
  });
  project.provide('testDatabaseUrl', testUrl.toString());

  return async () => {
    await adminDb.$executeRawUnsafe(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
    await adminDb.$disconnect();
  };
}
