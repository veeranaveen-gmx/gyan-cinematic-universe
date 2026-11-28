import type { Db } from '@gcu/db';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { isAdminRole, type Actor } from '../actor.js';
import { problem } from '../problems.js';
import { readSessionToken, SESSION_IDLE_MS, SESSION_MAX_MS, SESSION_TOUCH_MS, tokenHash } from './session-token.js';

/** Reachable without a session: signing in, signing up, signing out, and asking who is signed in. */
const PUBLIC_PATHS = new Set(['/v1/auth/login', '/v1/auth/signup', '/v1/auth/logout', '/v1/auth/session']);
const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

function pathOf(request: FastifyRequest): string {
  const q = request.url.indexOf('?');
  return q < 0 ? request.url : request.url.slice(0, q);
}

/**
 * Browsers send Origin on every cross-site write. A write whose Origin is another site is refused, on top of the
 * SameSite=Lax cookie, so no other page can act as the signed-in user. Requests without Origin (curl, server to
 * server) still need the session cookie.
 */
function crossSite(request: FastifyRequest): boolean {
  const origin = request.headers.origin;
  if (!origin || SAFE_METHODS.has(request.method)) return false;
  try {
    return new URL(origin).host !== request.host;
  } catch {
    return true;
  }
}

/** Looks the session up and returns the actor, or null when the cookie is missing, unknown, expired or revoked. */
export async function sessionActor(db: Db, request: FastifyRequest): Promise<Actor | null> {
  const token = readSessionToken(request);
  if (!token) return null;
  const session = await db.session.findUnique({
    where: { tokenHash: tokenHash(token) },
    select: {
      id: true,
      createdAt: true,
      lastSeenAt: true,
      expiresAt: true,
      revokedAt: true,
      user: { select: { id: true, tenantId: true, role: true, status: true } },
    },
  });
  const now = Date.now();
  if (!session || session.revokedAt || session.expiresAt.getTime() <= now) return null;
  // Blocking revokes sessions too; this check also covers a block that raced a sign-in.
  if (session.user.status === 'blocked') return null;
  if (now - session.lastSeenAt.getTime() > SESSION_TOUCH_MS) {
    const expiresAt = new Date(Math.min(now + SESSION_IDLE_MS, session.createdAt.getTime() + SESSION_MAX_MS));
    // Best effort: a failed touch only means the idle expiry moves forward on a later request.
    void db.session
      .updateMany({ where: { id: session.id, revokedAt: null }, data: { lastSeenAt: new Date(now), expiresAt } })
      .catch((err: unknown) => request.log.warn({ err }, 'session touch failed'));
  }
  return {
    tenantId: session.user.tenantId,
    userId: session.user.id,
    role: session.user.role,
    status: session.user.status,
    isAdmin: isAdminRole(session.user.role),
    sessionId: session.id,
  };
}

/**
 * Every /v1 request: resolves the session cookie to an actor, then enforces account status.
 * - no session: 401, except the public auth routes
 * - pending (waiting for an admin): 403 on everything but the auth routes
 * - restricted: read-only, so any write is 403
 * Runs at onRequest, before the body is parsed, so refused requests cost one indexed lookup.
 */
export function installAuth(app: FastifyInstance, db: Db): void {
  app.addHook('onRequest', async (request, reply) => {
    if (crossSite(request)) {
      return reply
        .status(403)
        .type('application/problem+json')
        .send(problem(403, 'cross_site_request', 'This request came from another site and was refused'));
    }
    const actor = await sessionActor(db, request);
    if (actor) request.actor = actor;
    const path = pathOf(request);
    if (PUBLIC_PATHS.has(path)) return;
    if (!actor) {
      return reply
        .status(401)
        .type('application/problem+json')
        .send(problem(401, 'unauthenticated', 'Sign in to continue'));
    }
    if (actor.status === 'pending') {
      return reply
        .status(403)
        .type('application/problem+json')
        .send(
          problem(
            403,
            'account_pending',
            'Your account is waiting for approval',
            'An admin needs to approve it first.',
          ),
        );
    }
    if (actor.status === 'restricted' && !SAFE_METHODS.has(request.method)) {
      return reply
        .status(403)
        .type('application/problem+json')
        .send(
          problem(
            403,
            'account_restricted',
            'Your account is read-only',
            'An admin has restricted it, so you can view projects but not change them.',
          ),
        );
    }
  });
}
