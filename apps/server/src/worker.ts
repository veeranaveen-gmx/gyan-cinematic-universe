import type { Db } from '@gcu/db';
import { runWithSignal } from './call-scope.js';
import type { PgBoss } from 'pg-boss';
import { registerMaintenance } from './jobs/maintenance.js';
import { QUEUES, type ProjectJob } from './jobs/queue.js';
import type { Logger } from './logger.js';
import type { ExportService } from './export/service.js';
import type { LookService } from './look/service.js';
import type { VoiceService } from './voice/service.js';
import type { PlanService } from './projects/plan-service.js';
import type { ProjectService } from './projects/service.js';

export interface Worker {
  stop(): Promise<void>;
}

/** Model jobs in flight per worker process; the providers' own limits are enforced by the gateway. */
const JOB_CONCURRENCY = 8;
/**
 * Image jobs in flight per worker process. Image models allow few requests per minute on a new project, and a 2K
 * image takes 10 to 30 seconds, so two at a time stays under the limit; more workers add more.
 */
const IMAGE_JOB_CONCURRENCY = 2;

/**
 * Background jobs run on the Postgres queue (pg-boss) in the same database: drafting, extraction and, in later
 * phases, shot writing and PDF rendering. Any number of worker processes can run; each job runs once.
 */
export async function startWorker(
  boss: PgBoss,
  db: Db,
  logger: Logger,
  projects: ProjectService,
  plans: PlanService,
  exports: ExportService,
  look: LookService,
  voice: VoiceService,
): Promise<Worker> {
  await registerMaintenance(boss, db, logger);
  const handlers: Record<string, (job: ProjectJob) => Promise<void>> = {
    [QUEUES.ingest]: (job) => projects.ingest(job),
    [QUEUES.extract]: (job) => projects.extract(job),
    [QUEUES.intent]: (job) => projects.prepareIntent(job),
    [QUEUES.plan]: (job) => plans.plan(job),
    [QUEUES.writeScene]: (job) => plans.writeScene(job),
    [QUEUES.finalizePlan]: (job) => plans.finalize(job),
    [QUEUES.render]: (job) => exports.render(job),
  };
  for (const [name, handler] of Object.entries(handlers)) {
    await boss.work<ProjectJob>(name, { localConcurrency: JOB_CONCURRENCY }, async ([job]) => {
      if (!job) return;
      await projects.runJob(name, job.data, job.retryCount, () => handler(job.data), job.signal);
    });
  }
  // Track 02 image jobs: a failure marks that one image failed for a person, never the whole project.
  const lookHandlers: Record<string, (job: ProjectJob) => Promise<void>> = {
    [QUEUES.lookImage]: (job) => look.generate(job),
    [QUEUES.lookBoard]: (job) => look.board(job),
  };
  for (const [name, handler] of Object.entries(lookHandlers)) {
    await boss.work<ProjectJob>(name, { localConcurrency: IMAGE_JOB_CONCURRENCY }, async ([job]) => {
      if (!job) return;
      await look.runJob(name, job.data, job.retryCount, () => runWithSignal(job.signal, () => handler(job.data)));
    });
  }
  Object.assign(handlers, lookHandlers);
  // Track 03 voice jobs: a failure marks that one voice or line failed for a person; the rest carry on.
  const voiceHandlers: Record<string, (job: ProjectJob) => Promise<void>> = {
    [QUEUES.voiceCast]: (job) => voice.cast(job),
    [QUEUES.voiceTake]: (job) => voice.audition(job),
    [QUEUES.voiceLine]: (job) => voice.line(job),
  };
  for (const [name, handler] of Object.entries(voiceHandlers)) {
    await boss.work<ProjectJob>(name, { localConcurrency: IMAGE_JOB_CONCURRENCY }, async ([job]) => {
      if (!job) return;
      await voice.runJob(name, job.data, job.retryCount, () => runWithSignal(job.signal, () => handler(job.data)));
    });
  }
  Object.assign(handlers, voiceHandlers);
  logger.info({ queues: Object.keys(handlers) }, 'workers started');
  return {
    async stop() {
      for (const name of Object.keys(handlers)) await boss.offWork(name).catch(() => undefined);
    },
  };
}
