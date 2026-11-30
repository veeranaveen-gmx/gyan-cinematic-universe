import type { ModelGateway } from '@gcu/core';
import type { Db } from '@gcu/db';
import type { FastifyInstance } from 'fastify';
import { installAuth } from './auth/hook.js';
import { authRoutes, type AuthLimits } from './auth/routes.js';
import { INTERACTIVE_DEADLINE_MS, runWithSignal } from './call-scope.js';
import type { EventHub } from './events/bus.js';
import type { ExportService } from './export/service.js';
import type { PrismaGatewayStore } from './gateway/store.js';
import { installIdempotency } from './idempotency.js';
import { lookRoutes } from './look/routes.js';
import type { LookService } from './look/service.js';
import { voiceRoutes } from './voice/routes.js';
import type { VoiceService } from './voice/service.js';
import type { JobQueue } from './jobs/queue.js';
import { projectRoutes } from './projects/routes.js';
import type { PlanService } from './projects/plan-service.js';
import type { ProjectService } from './projects/service.js';
import { settingsRoutes } from './settings/routes.js';
import type { ObjectStorage } from './storage/s3.js';
import { uploadRoutes } from './uploads/routes.js';
import { userRoutes } from './users/routes.js';

export interface ApiDeps {
  db: Db;
  appSecret: Buffer;
  gateway: ModelGateway;
  store: PrismaGatewayStore;
  projects: ProjectService;
  plans: PlanService;
  exports: ExportService;
  look: LookService;
  voice: VoiceService;
  queue: JobQueue;
  hub: EventHub | null;
  storage: ObjectStorage | null;
  resolveHost?: (host: string) => Promise<string[]>;
  /** Sign-in and sign-up rate limits; tests pass their own. */
  authLimits?: AuthLimits;
  /** Bonus steps switched on (BONUS_TRACKS). A step that is off has no routes, so it cannot be used. Default: all on. */
  tracks?: { look: boolean; voice: boolean };
}

/**
 * Runs every request under a deadline that also ends when the client goes away, so model work started for a request
 * never outlives it. Routes may set `config.deadlineMs` for longer work.
 */
export function installRequestDeadline(app: FastifyInstance): void {
  app.addHook('onRequest', (request, reply, done) => {
    const closed = new AbortController();
    // The response's 'close' fires when the connection ends; before the response finished, the client went away.
    // (The request's own 'close' fires as soon as its body has been read, so it cannot be used for this.)
    reply.raw.once('close', () => {
      if (!reply.raw.writableFinished) closed.abort(new Error('the client closed the connection'));
    });
    const deadline =
      (request.routeOptions.config as { deadlineMs?: number } | undefined)?.deadlineMs ?? INTERACTIVE_DEADLINE_MS;
    runWithSignal(AbortSignal.any([closed.signal, AbortSignal.timeout(deadline)]), done);
  });
}

/**
 * Every /v1 route. The auth, idempotency and deadline hooks sit on this scope, so they apply to all of them;
 * auth runs first, so nothing else runs for a request that is not signed in.
 */
export function apiRoutes(deps: ApiDeps) {
  return async function register(app: FastifyInstance): Promise<void> {
    installAuth(app, deps.db);
    installIdempotency(app, deps.db);
    installRequestDeadline(app);
    const tracks = deps.tracks ?? { look: true, voice: true };
    await app.register(authRoutes(deps.db, deps.authLimits, tracks));
    await app.register(userRoutes(deps.db));
    await app.register(settingsRoutes(deps));
    await app.register(projectRoutes(deps.projects, deps.plans, deps.exports, deps.queue, deps.hub));
    await app.register(uploadRoutes(deps.db, deps.storage, deps.gateway));
    if (tracks.look) await app.register(lookRoutes(deps.look));
    if (tracks.voice) await app.register(voiceRoutes(deps.voice));
  };
}
