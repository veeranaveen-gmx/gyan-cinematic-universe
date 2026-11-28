import { DEFAULT_OWNER_ID, type Db } from '@gcu/db';
import type { FastifyPluginAsync } from 'fastify';
import { installAuth } from '../auth/hook.js';
import { newSessionToken, SESSION_IDLE_MS, tokenHash } from '../auth/session-token.js';

/** Wraps routes with the real auth hook, for tests that build the app from one route group. */
export function withAuth(db: Db, routes: FastifyPluginAsync): FastifyPluginAsync {
  return async (app) => {
    installAuth(app, db);
    await app.register(routes);
  };
}

/** A real session row for the user; returns the Cookie header that carries it. */
export async function sessionCookie(db: Db, userId: string = DEFAULT_OWNER_ID): Promise<string> {
  const token = newSessionToken();
  await db.session.create({
    data: { tokenHash: tokenHash(token), userId, expiresAt: new Date(Date.now() + SESSION_IDLE_MS) },
  });
  return `gcu_session=${token}`;
}

/** Makes every app.inject() in a test file carry the user's session cookie unless the test sets its own. */
export async function signInInjects(
  app: { inject: unknown },
  db: Db,
  userId: string = DEFAULT_OWNER_ID,
): Promise<void> {
  const cookie = await sessionCookie(db, userId);
  const target = app as { inject: (opts: unknown) => unknown };
  const inject = target.inject.bind(app);
  target.inject = (opts: unknown) => {
    const o = (typeof opts === 'string' ? { url: opts } : opts) as { headers?: Record<string, string> };
    return inject({ ...o, headers: { cookie, ...o.headers } });
  };
}
