import {
  BoardStartRequest,
  KeyframeStartRequest,
  LookDecisionRequest,
  LookStartRequest,
  LookStyleRequest,
  LookUploadConfirm,
  LookUploadRequest,
} from '@gcu/shared';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { actorFor } from '../actor.js';
import { parseBody } from '../problems.js';
import type { LookService } from './service.js';

const IdParam = z.object({ id: z.string().uuid() });
const ImageParams = IdParam.extend({ imageId: z.string().uuid() });

/** Track 02 ("Look") API. Every write is idempotent through the Idempotency-Key header like the rest of /v1. */
export function lookRoutes(look: LookService) {
  return async function register(app: FastifyInstance): Promise<void> {
    app.get('/v1/projects/:id/look', async (request) => {
      const { id } = parseBody(IdParam, request.params);
      return look.view(actorFor(request), id);
    });

    app.post('/v1/projects/:id/look/start', async (request) => {
      const { id } = parseBody(IdParam, request.params);
      return look.start(actorFor(request), id, parseBody(LookStartRequest, request.body ?? {}));
    });

    app.put('/v1/projects/:id/look/style', async (request) => {
      const { id } = parseBody(IdParam, request.params);
      return look.setStyle(actorFor(request), id, parseBody(LookStyleRequest, request.body).style);
    });

    app.post('/v1/projects/:id/look/images/:imageId/decision', async (request) => {
      const { id, imageId } = parseBody(ImageParams, request.params);
      return look.decide(actorFor(request), id, imageId, parseBody(LookDecisionRequest, request.body));
    });

    app.post('/v1/projects/:id/look/images/:imageId/retry', async (request) => {
      const { id, imageId } = parseBody(ImageParams, request.params);
      return look.retry(actorFor(request), id, imageId);
    });

    app.post('/v1/projects/:id/look/boards', async (request) => {
      const { id } = parseBody(IdParam, request.params);
      return look.startBoards(actorFor(request), id, parseBody(BoardStartRequest, request.body));
    });

    app.post('/v1/projects/:id/look/keyframes', async (request) => {
      const { id } = parseBody(IdParam, request.params);
      return look.startKeyframes(actorFor(request), id, parseBody(KeyframeStartRequest, request.body ?? {}));
    });

    app.post('/v1/projects/:id/look/uploads', async (request) => {
      const { id } = parseBody(IdParam, request.params);
      return look.uploadTicket(actorFor(request), id, parseBody(LookUploadRequest, request.body));
    });

    app.post('/v1/projects/:id/look/uploads/confirm', async (request) => {
      const { id } = parseBody(IdParam, request.params);
      return look.confirmUpload(actorFor(request), id, parseBody(LookUploadConfirm, request.body).token);
    });

    // Zipping a whole film's images takes longer than an interactive request.
    app.post('/v1/projects/:id/look/export', { config: { deadlineMs: 180_000 } }, async (request) => {
      const { id } = parseBody(IdParam, request.params);
      return look.export(actorFor(request), id);
    });
  };
}
