import type { Prisma } from '@gcu/db';
import type { PgBoss } from 'pg-boss';

/** Every job payload carries IDs and a schema version, so a project that waited for days resumes safely after a deploy. */
export const JOB_SCHEMA_VERSION = 1;

/**
 * Queue names carry a version: a queue's policy is fixed when pg-boss creates it, so a policy change means new names.
 * v2 queues use the `exclusive` policy, under which a singleton key allows one queued-or-active job.
 */
export const QUEUES = {
  ingest: 'project.ingest.v2',
  extract: 'project.extract.v2',
  intent: 'project.intent.v2',
  plan: 'project.plan.v2',
  writeScene: 'project.write_scene.v2',
  finalizePlan: 'project.finalize_plan.v2',
  render: 'project.render.v2',
  // Track 02: one job per image version (target = the look_images row id), one per scene board (target = sceneId).
  // v2: image providers limit requests per minute, so these queues wait 30 s, then 60 s, before a retry.
  lookImage: 'look.image.v2',
  lookBoard: 'look.board.v2',
  // Track 03: casting (target "*" or a characterId), one audition take (target = voice_takes row id), one line round
  // (target = "S03_SH03_L01:<version>").
  voiceCast: 'voice.cast.v1',
  voiceTake: 'voice.take.v1',
  voiceLine: 'voice.line.v1',
} as const;
export type QueueName = (typeof QUEUES)[keyof typeof QUEUES];

export interface ProjectJob {
  v: number;
  tenantId: string;
  projectId: string;
  /** What this run is for, e.g. the story version to extract. */
  target?: string;
}

/** Automatic retries for model jobs before a person is asked (KICKOFF.md section 4, job rules). */
export const JOB_RETRY_LIMIT = 2;

export interface JobQueue {
  /**
   * Sends inside `tx`, so the job exists only if the stage change that created it commits. Sending work that is
   * already queued or running is a no-op, so retries and re-queues can never run the same work twice at once.
   */
  send(name: QueueName, job: Omit<ProjectJob, 'v'>, tx: Prisma.TransactionClient): Promise<void>;
}

export class PgBossQueue implements JobQueue {
  constructor(private readonly boss: PgBoss) {}

  async send(name: QueueName, job: Omit<ProjectJob, 'v'>, tx: Prisma.TransactionClient): Promise<void> {
    await this.boss.send(name, { ...job, v: JOB_SCHEMA_VERSION } satisfies ProjectJob, {
      // projectId:queue:target names the work; the exclusive policy keeps one queued-or-active job per key.
      singletonKey: `${job.projectId}:${name}:${job.target ?? '-'}`,
      db: {
        executeSql: async (text: string, values: unknown[] = []) => ({
          rows: await tx.$queryRawUnsafe<unknown[]>(text, ...values),
        }),
      },
    });
  }
}

/** Image jobs draw at up to 2K and may retry a slow provider inside the gateway, so they get longer than text jobs. */
const LONG_QUEUES: ReadonlySet<string> = new Set([
  QUEUES.lookImage,
  QUEUES.lookBoard,
  QUEUES.voiceCast,
  QUEUES.voiceTake,
  QUEUES.voiceLine,
]);

export async function createQueues(boss: PgBoss): Promise<void> {
  for (const name of Object.values(QUEUES)) {
    await boss.createQueue(name, {
      policy: 'exclusive',
      retryLimit: JOB_RETRY_LIMIT,
      // Image providers count requests per minute: an immediate retry would hit the same limit.
      retryDelay: LONG_QUEUES.has(name) ? 30 : 5,
      retryBackoff: true,
      // Model jobs time out after 5 minutes (KICKOFF.md section 4); the job's signal then aborts its model calls.
      expireInSeconds: LONG_QUEUES.has(name) ? 900 : 300,
    });
  }
}
