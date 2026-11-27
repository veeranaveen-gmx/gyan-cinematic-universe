import {
  AnswerRequest,
  CreateProjectRequest,
  Flow,
  IntentDecisionRequest,
  PlanDecisionRequest,
  ShotPatchRequest,
  ProposeEditRequest,
  RewindRequest,
  StoryDecisionRequest,
  UpdateProjectRequest,
} from '@gcu/shared';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { actorFor } from '../actor.js';
import type { EventHub } from '../events/bus.js';
import { parseBody } from '../problems.js';
import type { ExportService } from '../export/service.js';
import { perShotCsv, usageCsv } from '../export/usage.js';
import type { JobQueue } from '../jobs/queue.js';
import type { PlanService } from './plan-service.js';
import type { ProjectService } from './service.js';

const IdParam = z.object({ id: z.string().uuid() });
const FlowParams = IdParam.extend({ flow: Flow });
const VersionParams = IdParam.extend({ version: z.coerce.number().int().min(1) });
const ProposalParams = IdParam.extend({ proposalId: z.string().uuid() });

/** SSE keep-alive; shorter than any proxy idle timeout in the path. */
const HEARTBEAT_MS = 25_000;

const PLAN_STAGES = new Set(['PLANNING', 'WRITING_SHOTS', 'VALIDATING']);
const ShotParams = IdParam.extend({ shotId: z.string().regex(/^S\d{2}_SH\d{2}$/) });

const EXPORT_STAGES = new Set(['LOCKED', 'RENDERING']);

export function projectRoutes(
  service: ProjectService,
  plans: PlanService,
  exports: ExportService,
  queue: JobQueue,
  hub: EventHub | null,
) {
  return async function register(app: FastifyInstance): Promise<void> {
    app.get('/v1/projects', async (request) => service.list(actorFor(request)));

    app.post('/v1/projects', async (request, reply) => {
      const body = parseBody(CreateProjectRequest, request.body);
      return reply.status(201).send(await service.create(actorFor(request), body));
    });

    app.get('/v1/projects/:id', async (request) => {
      const { id } = parseBody(IdParam, request.params);
      return service.get(actorFor(request), id);
    });

    app.patch('/v1/projects/:id', async (request) => {
      const { id } = parseBody(IdParam, request.params);
      return service.update(actorFor(request), id, parseBody(UpdateProjectRequest, request.body));
    });

    app.delete('/v1/projects/:id', async (request, reply) => {
      const { id } = parseBody(IdParam, request.params);
      await service.remove(actorFor(request), id);
      return reply.status(204).send();
    });

    app.post('/v1/projects/:id/retry', async (request) => {
      const { id } = parseBody(IdParam, request.params);
      const actor = actorFor(request);
      const project = await service.get(actor, id);
      if (PLAN_STAGES.has(project.stage)) return plans.retry(actor, id);
      if (EXPORT_STAGES.has(project.stage)) return exports.retry(actor, id, queue);
      return service.retry(actor, id);
    });

    // ---- Conversations ----
    app.get('/v1/projects/:id/conversations/:flow', async (request) => {
      const { id, flow } = parseBody(FlowParams, request.params);
      return service.conversation(actorFor(request), id, flow);
    });

    app.post('/v1/projects/:id/conversations/:flow/answers', async (request) => {
      const { id, flow } = parseBody(FlowParams, request.params);
      return service.answer(actorFor(request), id, flow, parseBody(AnswerRequest, request.body), request.id);
    });

    app.post('/v1/projects/:id/conversations/:flow/rewind', async (request) => {
      const { id, flow } = parseBody(FlowParams, request.params);
      const { turnId } = parseBody(RewindRequest, request.body);
      return service.rewind(actorFor(request), id, flow, turnId, request.id);
    });

    // ---- Story ----
    app.get('/v1/projects/:id/story', async (request) => {
      const { id } = parseBody(IdParam, request.params);
      return service.story(actorFor(request), id);
    });

    app.get('/v1/projects/:id/story/versions/:version', async (request) => {
      const { id, version } = parseBody(VersionParams, request.params);
      return service.story(actorFor(request), id, version);
    });

    app.post('/v1/projects/:id/story/edits', async (request) => {
      const { id } = parseBody(IdParam, request.params);
      return service.proposeEdit(actorFor(request), id, parseBody(ProposeEditRequest, request.body), request.id);
    });

    app.post('/v1/projects/:id/story/edits/:proposalId/accept', async (request) => {
      const { id, proposalId } = parseBody(ProposalParams, request.params);
      return service.acceptEdit(actorFor(request), id, proposalId, request.id);
    });

    app.post('/v1/projects/:id/story/edits/:proposalId/discard', async (request, reply) => {
      const { id, proposalId } = parseBody(ProposalParams, request.params);
      await service.discardEdit(actorFor(request), id, proposalId);
      return reply.status(204).send();
    });

    app.post('/v1/projects/:id/story/approve', async (request) => {
      const { id } = parseBody(IdParam, request.params);
      return service.decideStory(actorFor(request), id, parseBody(StoryDecisionRequest, request.body), request.id);
    });

    // ---- Intent ----
    app.get('/v1/projects/:id/brief', async (request) => {
      const { id } = parseBody(IdParam, request.params);
      return service.brief(actorFor(request), id);
    });

    app.post('/v1/projects/:id/intent/approve', async (request) => {
      const { id } = parseBody(IdParam, request.params);
      return service.decideIntent(actorFor(request), id, parseBody(IntentDecisionRequest, request.body), request.id);
    });

    // ---- Shot plan ----
    app.get('/v1/projects/:id/plan', async (request) => {
      const { id } = parseBody(IdParam, request.params);
      return plans.get(actorFor(request), id);
    });

    app.get('/v1/projects/:id/plan/versions/:version', async (request) => {
      const { id, version } = parseBody(VersionParams, request.params);
      return plans.get(actorFor(request), id, version);
    });

    app.patch('/v1/projects/:id/shots/:shotId', async (request) => {
      const { id, shotId } = parseBody(ShotParams, request.params);
      return plans.patchShot(actorFor(request), id, shotId, parseBody(ShotPatchRequest, request.body));
    });

    app.post('/v1/projects/:id/plan/approve', async (request) => {
      const { id } = parseBody(IdParam, request.params);
      return plans.decide(actorFor(request), id, parseBody(PlanDecisionRequest, request.body), request.id);
    });

    // ---- Export and usage ----
    app.get('/v1/projects/:id/documents/latest', async (request) => {
      const { id } = parseBody(IdParam, request.params);
      return exports.latestDocument(actorFor(request), id);
    });

    app.get('/v1/projects/:id/usage', async (request) => {
      const { id } = parseBody(IdParam, request.params);
      return exports.usage(actorFor(request), id);
    });

    app.get('/v1/projects/:id/usage.csv', async (request, reply) => {
      const { id } = parseBody(IdParam, request.params);
      const report = await exports.usage(actorFor(request), id);
      return reply
        .type('text/csv; charset=utf-8')
        .header('content-disposition', `attachment; filename="usage-log_${id}.csv"`)
        .send(usageCsv(report));
    });

    app.get('/v1/projects/:id/usage-per-shot.csv', async (request, reply) => {
      const { id } = parseBody(IdParam, request.params);
      const report = await exports.usage(actorFor(request), id);
      return reply
        .type('text/csv; charset=utf-8')
        .header('content-disposition', `attachment; filename="cost-per-shot_${id}.csv"`)
        .send(perShotCsv(report));
    });

    // ---- Live events ----
    app.get('/v1/projects/:id/events', async (request, reply) => {
      const { id } = parseBody(IdParam, request.params);
      // Checks the project exists and belongs to the workspace before streaming anything.
      await service.assertExists(actorFor(request), id);
      if (!hub) return reply.status(503).send();
      reply.hijack();
      const res = reply.raw;
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache, no-transform',
        connection: 'keep-alive',
        'x-accel-buffering': 'no',
      });
      res.write('retry: 3000\n\n');
      const unsubscribe = hub.subscribe(id, (event) => {
        res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
      });
      const heartbeat = setInterval(() => res.write(': ping\n\n'), HEARTBEAT_MS);
      request.raw.on('close', () => {
        clearInterval(heartbeat);
        unsubscribe();
      });
    });
  };
}
