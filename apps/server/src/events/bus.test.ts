import pg from 'pg';
import { afterAll, describe, expect, inject, it } from 'vitest';
import { createLogger } from '../logger.js';
import { EventHub } from './bus.js';

const url = inject('testDatabaseUrl');

describe.skipIf(!url)('EventHub (database)', () => {
  const name = `gcu_events_${Date.now()}`;
  const withName = () => {
    const u = new URL(url!);
    u.searchParams.set('application_name', name);
    return u.toString();
  };
  const admin = new pg.Client({ connectionString: url! });
  const listeners = async () =>
    Number(
      (await admin.query('SELECT count(*) FROM pg_stat_activity WHERE application_name = $1', [name])).rows[0].count,
    );

  afterAll(async () => {
    await admin.end();
  });

  it('reconnects exactly once after its connection is killed', async () => {
    await admin.connect();
    const logger = createLogger('test');
    logger.level = 'silent';
    const hub = new EventHub(withName(), logger);
    await hub.start();
    expect(await listeners()).toBe(1);

    await admin.query('SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE application_name = $1', [name]);
    // 'error' and 'end' both fire for one failure; wait past the first reconnect delay.
    await new Promise((r) => setTimeout(r, 1500));
    expect(await listeners()).toBe(1);
    await hub.stop();
  });
});
