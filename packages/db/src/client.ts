import { PrismaClient } from '@prisma/client';

export type Db = PrismaClient;

export interface CreateDbOptions {
  /** Log every SQL query (development only). */
  logQueries?: boolean;
}

/** One client per process. Set `connection_limit` in DATABASE_URL to cap connections per process. */
export function createDb(databaseUrl: string, options: CreateDbOptions = {}): Db {
  return new PrismaClient({
    datasourceUrl: databaseUrl,
    log: options.logQueries ? ['query', 'warn', 'error'] : ['warn', 'error'],
  });
}

/** Readiness check: throws if the database can't answer a trivial query. */
export async function pingDatabase(db: Db): Promise<void> {
  await db.$queryRaw`SELECT 1`;
}
