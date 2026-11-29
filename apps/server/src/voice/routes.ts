import {
  VoiceCastRequest,
  VoiceDecisionRequest,
  VoiceLinesRequest,
  VoiceRecordedRequest,
  VoiceUploadRequest,
} from '@gcu/shared';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { actorFor } from '../actor.js';
import { parseBody } from '../problems.js';
import type { VoiceService } from './service.js';

const IdParam = z.object({ id: z.string().uuid() });
const CharacterParams = IdParam.extend({ characterId: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/) });
const LineParams = IdParam.extend({ lineKey: z.string().regex(/^S\d{2}_SH\d{2}_L\d{2}$/) });
const TakeParams = IdParam.extend({ takeId: z.string().uuid() });

/** Track 03 ("Voice") API. Every write is idempotent through the Idempotency-Key header like the rest of /v1. */
export function voiceRoutes(voice: VoiceService) {
  return async function register(app: FastifyInstance): Promise<void> {
    app.get('/v1/projects/:id/voice', async (request) => {
      const { id } = parseBody(IdParam, request.params);
      return voice.view(actorFor(request), id);
    });

    app.post('/v1/projects/:id/voice/start', async (request) => {
      const { id } = parseBody(IdParam, request.params);
      return voice.start(actorFor(request), id);
    });

    app.put('/v1/projects/:id/voice/cast/:characterId', async (request) => {
      const { id, characterId } = parseBody(CharacterParams, request.params);
      return voice.setCast(actorFor(request), id, characterId, parseBody(VoiceCastRequest, request.body));
    });

    app.post('/v1/projects/:id/voice/cast/:characterId/decision', async (request) => {
      const { id, characterId } = parseBody(CharacterParams, request.params);
      return voice.decideCast(actorFor(request), id, characterId, parseBody(VoiceDecisionRequest, request.body));
    });

    app.post('/v1/projects/:id/voice/cast/:characterId/retry', async (request) => {
      const { id, characterId } = parseBody(CharacterParams, request.params);
      return voice.retry(actorFor(request), id, { characterId });
    });

    app.post('/v1/projects/:id/voice/lines', async (request) => {
      const { id } = parseBody(IdParam, request.params);
      return voice.startLines(actorFor(request), id, parseBody(VoiceLinesRequest, request.body ?? {}));
    });

    app.post('/v1/projects/:id/voice/lines/:lineKey/decision', async (request) => {
      const { id, lineKey } = parseBody(LineParams, request.params);
      return voice.decideLine(actorFor(request), id, lineKey, parseBody(VoiceDecisionRequest, request.body));
    });

    app.post('/v1/projects/:id/voice/lines/:lineKey/retry', async (request) => {
      const { id, lineKey } = parseBody(LineParams, request.params);
      return voice.retry(actorFor(request), id, { lineKey });
    });

    app.post('/v1/projects/:id/voice/takes/:takeId/choose', async (request) => {
      const { id, takeId } = parseBody(TakeParams, request.params);
      return voice.chooseTake(actorFor(request), id, takeId);
    });

    app.post('/v1/projects/:id/voice/uploads', async (request) => {
      const { id } = parseBody(IdParam, request.params);
      return voice.uploadTicket(actorFor(request), id, parseBody(VoiceUploadRequest, request.body));
    });

    // Converting and replicating a recording takes longer than an interactive request.
    app.post('/v1/projects/:id/voice/recorded', { config: { deadlineMs: 120_000 } }, async (request) => {
      const { id } = parseBody(IdParam, request.params);
      return voice.useRecording(actorFor(request), id, parseBody(VoiceRecordedRequest, request.body));
    });

    app.post('/v1/projects/:id/voice/export', { config: { deadlineMs: 180_000 } }, async (request) => {
      const { id } = parseBody(IdParam, request.params);
      return voice.export(actorFor(request), id);
    });
  };
}
