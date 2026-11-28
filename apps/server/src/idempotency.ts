import { createHash } from 'node:crypto';
import type { Db } from '@gcu/db';
import type { Prisma } from '@gcu/db';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { actorFor } from './actor.js';
import { problem } from './problems.js';

const TTL_MS = 24 * 60 * 60 * 1000;
/**
 * A request still marked in progress after this long died with its process (crash or deploy); a retry may take the
 * key over. Longer than any request can run (interactive model work is capped at 60 s).
 */
const IN_PROGRESS_TTL_MS = 10 * 60 * 1000;
const KEY_PATTERN = /^[A-Za-z0-9_-]{8,128}$/;

declare module 'fastify' {
  interface FastifyRequest {
    idempotency?: { tenantId: string; key: string };
  }
}

function requestHash(request: FastifyRequest): string {
  return createHash('sha256')
    .update(
      `${request.method} ${request.routeOptions.url ?? request.url}\n${JSON.stringify(request.params)}\n${JSON.stringify(request.body ?? null)}`,
    )
    .digest('hex');
}

/**
 * `Idempotency-Key` on writes (KICKOFF.md section 8): the first request with a key runs and its response is stored;
 * a retry with the same key and body gets the stored response; the same key with a different body is refused.
 * A 5xx is not stored, so the client's retry runs again.
 */
export function installIdempotency(app: FastifyInstance, db: Db): void {
  {
    app.addHook('preHandler', async (request, reply) => {
      if (request.method === 'GET' || request.method === 'HEAD') return;
      const header = request.headers['idempotency-key'];
      if (typeof header !== 'string') return;
      if (!KEY_PATTERN.test(header)) {
        return reply
          .status(400)
          .type('application/problem+json')
          .send(problem(400, 'invalid_idempotency_key', 'Idempotency-Key must be 8–128 letters, digits, - or _'));
      }
      // Sign-in and sign-up run without a session and set cookies, which a stored response would not replay.
      if (!request.actor) return;
      const { tenantId, userId } = actorFor(request);
      // Keys are per user: one person's key can never return another person's stored response.
      const key = `${userId}:${header}`;
      const hash = requestHash(request);
      // ON CONFLICT DO NOTHING: a repeated key is an expected path, not an error to log.
      const inserted = await db.idempotencyKey.createMany({
        data: { tenantId, key, requestHash: hash, expiresAt: new Date(Date.now() + TTL_MS) },
        skipDuplicates: true,
      });
      if (inserted.count === 1) {
        request.idempotency = { tenantId, key };
        return;
      }
      const existing = await db.idempotencyKey.findUnique({ where: { tenantId_key: { tenantId, key } } });
      if (!existing) return;
      if (existing.requestHash !== hash) {
        return reply
          .status(422)
          .type('application/problem+json')
          .send(
            problem(422, 'idempotency_key_reused', 'This Idempotency-Key was already used for a different request'),
          );
      }
      if (existing.statusCode === null && Date.now() - existing.createdAt.getTime() > IN_PROGRESS_TTL_MS) {
        // Take over atomically: only one retry wins the abandoned key.
        const taken = await db.idempotencyKey.updateMany({
          where: { tenantId, key, statusCode: null, createdAt: existing.createdAt },
          data: { createdAt: new Date(), expiresAt: new Date(Date.now() + TTL_MS) },
        });
        if (taken.count === 1) {
          request.idempotency = { tenantId, key };
          return;
        }
      }
      if (existing.statusCode === null) {
        reply.header('retry-after', '5');
        return reply
          .status(409)
          .type('application/problem+json')
          .send(problem(409, 'request_in_progress', 'The same request is still being processed'));
      }
      reply.header('idempotent-replay', 'true');
      const body = existing.response as { contentType?: string; body?: unknown } | null;
      return reply
        .status(existing.statusCode)
        .type(body?.contentType ?? 'application/json')
        .send(body?.body ?? null);
    });

    app.addHook('onSend', async (request, reply, payload) => {
      const idem = request.idempotency;
      if (!idem) return payload;
      request.idempotency = undefined;
      const where = { tenantId_key: { tenantId: idem.tenantId, key: idem.key } };
      if (reply.statusCode >= 500) {
        await db.idempotencyKey.delete({ where }).catch(() => undefined);
        return payload;
      }
      let body: unknown = null;
      if (typeof payload === 'string' && payload.length > 0) {
        try {
          body = JSON.parse(payload);
        } catch {
          body = payload;
        }
      }
      const contentType = String(reply.getHeader('content-type') ?? 'application/json');
      try {
        await db.idempotencyKey.update({
          where,
          data: { statusCode: reply.statusCode, response: { contentType, body } as Prisma.InputJsonValue },
        });
      } catch (err) {
        // Never leave the key stuck "in progress": without a stored response, a retry simply runs again.
        request.log.error({ err }, 'storing the idempotent response failed');
        await db.idempotencyKey.delete({ where }).catch(() => undefined);
      }
      return payload;
    });
  }
}
