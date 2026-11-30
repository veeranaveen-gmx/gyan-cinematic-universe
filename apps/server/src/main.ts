import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ALL_ADAPTERS, assertAgents, ModelGateway, REQUIRED_AGENT_TASKS } from '@gcu/core';
import { createDb, pingDatabase } from '@gcu/db';
import { ConfigError, loadConfig, loadRootEnvFile, redactDatabaseUrl } from '@gcu/shared/server';
import { buildApp } from './app.js';
import { PrismaGatewayStore } from './gateway/store.js';
import { pgOptions } from './pg-options.js';
import { createLogger } from './logger.js';
import { PgBoss } from 'pg-boss';
import { apiRoutes } from './api.js';
import { EventHub } from './events/bus.js';
import { createQueues, PgBossQueue } from './jobs/queue.js';
import { ExportService } from './export/service.js';
import { LookService } from './look/service.js';
import { VoiceService } from './voice/service.js';
import { PlanService } from './projects/plan-service.js';
import { ProjectService } from './projects/service.js';
import { createStorage } from './storage/s3.js';
import { startWorker } from './worker.js';

type Role = 'web' | 'worker' | 'all';
const role = (process.argv[2] ?? 'web') as Role;
if (!['web', 'worker', 'all'].includes(role)) {
  process.stderr.write(`Unknown role "${role}". Use: web | worker | all\n`);
  process.exit(2);
}

loadRootEnvFile();
let config;
try {
  config = loadConfig();
} catch (err) {
  process.stderr.write(`${err instanceof ConfigError ? err.message : String(err)}\n`);
  process.exit(1);
}

const logger = createLogger(config.nodeEnv);
// The agents' instructions are markdown files shipped with @gcu/core; a broken file stops the start, not a chat.
try {
  assertAgents(REQUIRED_AGENT_TASKS);
} catch (err) {
  logger.fatal({ err }, 'agent definitions are invalid');
  process.exit(1);
}
const db = createDb(config.databaseUrl);
const stops: (() => Promise<void>)[] = [];

logger.info(
  { role, database: redactDatabaseUrl(config.databaseUrl), storage: config.storage ? 's3' : 'not configured' },
  'starting',
);

// One gateway per process: its circuit breakers, concurrency limits and caches are per process by design.
const gatewayLogger = logger.child({ component: 'gateway' });
const store = new PrismaGatewayStore(db, config.appSecret, gatewayLogger);
const gateway = new ModelGateway({
  adapters: ALL_ADAPTERS,
  config: store,
  budget: store,
  usage: store,
  logger: gatewayLogger,
});

// One job-queue client per process. Web processes only send jobs, so they skip pg-boss's maintenance and cron duties.
const boss = new PgBoss({
  ...pgOptions(config.databaseUrl),
  schema: 'pgboss',
  ...(role === 'web' ? { supervise: false, schedule: false } : {}),
});
boss.on('error', (err: unknown) => logger.error({ err }, 'job queue error'));
await boss.start();
await createQueues(boss);
stops.push(async () => {
  await boss.stop({ graceful: true, timeout: 30_000 });
  logger.info('job queue stopped');
});
const queue = new PgBossQueue(boss);
const projects = new ProjectService({ db, gateway, config: store, queue, logger });
const plans = new PlanService({ db, gateway, queue, logger });
const storage = createStorage(config.storage);
const exports = new ExportService({ db, plans, storage, logger });
const look = new LookService({
  db,
  gateway,
  config: store,
  plans,
  queue,
  storage,
  appSecret: config.appSecret,
  logger: logger.child({ component: 'look' }),
});
const voice = new VoiceService({
  db,
  gateway,
  config: store,
  plans,
  queue,
  storage,
  appSecret: config.appSecret,
  logger: logger.child({ component: 'voice' }),
});

if (role === 'web' || role === 'all') {
  const hub = new EventHub(config.databaseUrl, logger);
  await hub.start();
  stops.push(() => hub.stop());
  const webRoot = join(dirname(fileURLToPath(import.meta.url)), '..', 'public');
  const app = await buildApp({
    logger,
    health: { checkDatabase: () => pingDatabase(db) },
    webRoot,
    routes: apiRoutes({
      db,
      appSecret: config.appSecret,
      gateway,
      store,
      projects,
      plans,
      exports,
      look,
      voice,
      queue,
      hub,
      storage,
      tracks: config.tracks,
    }),
  });
  await app.listen({ host: '0.0.0.0', port: config.port });
  stops.push(() => app.close());
}

// Workers register after the API is listening, so the API answers as early as possible; jobs queued meanwhile
// simply wait in Postgres until a worker picks them up.
if (role === 'worker' || role === 'all') {
  const worker = await startWorker(boss, db, logger, projects, plans, exports, look, voice);
  stops.push(() => worker.stop());
}

let shuttingDown = false;
async function shutdown(signal: string) {
  if (shuttingDown) return;
  shuttingDown = true;
  logger.info({ signal }, 'shutting down');
  const timer = setTimeout(() => {
    logger.error('shutdown timed out');
    process.exit(1);
  }, 35_000);
  timer.unref();
  for (const stop of stops.reverse())
    await stop().catch((err: unknown) => logger.error({ err }, 'shutdown step failed'));
  await db.$disconnect();
  process.exit(0);
}
process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));
