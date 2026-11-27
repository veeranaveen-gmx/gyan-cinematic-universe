import type { Db } from '@gcu/db';
import type { PgBoss } from 'pg-boss';
import type { Logger } from '../logger.js';

export const USAGE_PARTITIONS_QUEUE = 'maintenance.usage-partitions';
export const IDEMPOTENCY_CLEANUP_QUEUE = 'maintenance.idempotency-cleanup';

/** Months of usage_events partitions kept ready ahead of time, so inserts never fall into the default partition. */
const PARTITION_MONTHS_AHEAD = 3;
/** Rows deleted per statement, so cleanup never holds long locks on a busy table. */
const CLEANUP_BATCH = 5_000;

export async function ensureUsagePartitions(db: Db): Promise<void> {
  await db.$executeRaw`SELECT ensure_usage_events_partitions(${PARTITION_MONTHS_AHEAD}::int)`;
}

export async function deleteExpiredIdempotencyKeys(db: Db): Promise<number> {
  let total = 0;
  for (;;) {
    const deleted = await db.$executeRaw`
      DELETE FROM idempotency_keys
      WHERE ctid IN (SELECT ctid FROM idempotency_keys WHERE expires_at < now() LIMIT ${CLEANUP_BATCH})`;
    total += deleted;
    if (deleted < CLEANUP_BATCH) return total;
  }
}

/**
 * Daily housekeeping on the job queue. Schedules live in Postgres, so any number of worker processes
 * can register them and pg-boss still sends one job per occurrence. Both jobs are safe to run twice.
 */
export async function registerMaintenance(boss: PgBoss, db: Db, logger: Logger): Promise<void> {
  for (const name of [USAGE_PARTITIONS_QUEUE, IDEMPOTENCY_CLEANUP_QUEUE]) await boss.createQueue(name);

  await boss.schedule(USAGE_PARTITIONS_QUEUE, '15 3 * * *', null, { tz: 'UTC', missed: 'once' });
  await boss.schedule(IDEMPOTENCY_CLEANUP_QUEUE, '45 3 * * *', null, { tz: 'UTC', missed: 'once' });

  await boss.work(USAGE_PARTITIONS_QUEUE, async () => {
    await ensureUsagePartitions(db);
    logger.info({ monthsAhead: PARTITION_MONTHS_AHEAD }, 'usage partitions ensured');
  });
  await boss.work(IDEMPOTENCY_CLEANUP_QUEUE, async () => {
    const deleted = await deleteExpiredIdempotencyKeys(db);
    logger.info({ deleted }, 'expired idempotency keys removed');
  });

  // Also on start, so a fresh database never waits for the first 03:15.
  await ensureUsagePartitions(db);
}
