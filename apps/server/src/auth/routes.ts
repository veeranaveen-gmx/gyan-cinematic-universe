import { DEFAULT_TENANT_ID, Prisma, type Db } from '@gcu/db';
import { LoginRequest, SignupRequest, type SessionResponse, type SessionUser } from '@gcu/shared';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { isAdminRole } from '../actor.js';
import { HttpProblem, parseBody } from '../problems.js';
import { burnPasswordCheck, hashPassword, needsRehash, verifyPassword } from './password.js';
import { WindowLimiter } from './rate-limit.js';
import {
  clearSessionCookie,
  newSessionToken,
  readSessionToken,
  SESSION_IDLE_MS,
  setSessionCookie,
  tokenHash,
} from './session-token.js';

/** Consecutive wrong passwords before the account locks, and for how long. */
export const MAX_FAILED_LOGINS = 5;
export const LOCKOUT_MS = 15 * 60 * 1000;

const AVATAR_COLORS = ['#355ea6', '#7a4fb3', '#b0503b', '#2f7d6b', '#a7792a', '#3b6fb0', '#8a3f78', '#4f7a2f'];

export interface AuthLimits {
  /** Sign-in attempts per IP address per window. */
  loginPerIp: WindowLimiter;
  /** Sign-in attempts per email per window, across IPs (slows a distributed guess at one account). */
  loginPerEmail: WindowLimiter;
  signupPerIp: WindowLimiter;
}

export function defaultAuthLimits(): AuthLimits {
  return {
    loginPerIp: new WindowLimiter(30, 10 * 60 * 1000),
    loginPerEmail: new WindowLimiter(10, 10 * 60 * 1000),
    signupPerIp: new WindowLimiter(10, 60 * 60 * 1000),
  };
}

function tooMany(reply: FastifyReply, seconds: number): never {
  reply.header('retry-after', String(seconds));
  throw new HttpProblem(429, 'too_many_attempts', 'Too many attempts', `Try again in ${Math.ceil(seconds / 60)} min.`);
}

export async function sessionUser(db: Db | Prisma.TransactionClient, userId: string): Promise<SessionUser> {
  const user = await db.user.findUniqueOrThrow({
    where: { id: userId },
    select: {
      id: true,
      email: true,
      displayName: true,
      role: true,
      status: true,
      avatarColor: true,
      tenant: { select: { id: true, name: true } },
    },
  });
  return {
    id: user.id,
    email: user.email,
    name: user.displayName,
    role: user.role,
    status: user.status,
    isAdmin: isAdminRole(user.role),
    avatarColor: user.avatarColor,
    workspace: user.tenant,
  };
}

/** One account per email, ignoring case; served by the users_email_lower_key index. */
async function userIdByEmail(db: Db, email: string): Promise<string | null> {
  const rows = await db.$queryRaw<Array<{ id: string }>>`SELECT id FROM users WHERE lower(email) = ${email} LIMIT 1`;
  return rows[0]?.id ?? null;
}

async function startSession(db: Db, request: FastifyRequest, reply: FastifyReply, userId: string): Promise<void> {
  const token = newSessionToken();
  const expiresAt = new Date(Date.now() + SESSION_IDLE_MS);
  await db.$transaction([
    // Expired and revoked sessions are kept no longer than the next sign-in, so the table stays small.
    db.session.deleteMany({ where: { userId, OR: [{ expiresAt: { lt: new Date() } }, { revokedAt: { not: null } }] } }),
    db.session.create({
      data: {
        tokenHash: tokenHash(token),
        userId,
        expiresAt,
        ip: request.ip.slice(0, 64),
        userAgent: (request.headers['user-agent'] ?? '').slice(0, 300) || null,
      },
    }),
  ]);
  setSessionCookie(request, reply, token, expiresAt);
}

/** Sign up, sign in, sign out, and who is signed in. Passwords are only ever stored as scrypt hashes. */
export function authRoutes(
  db: Db,
  limits: AuthLimits = defaultAuthLimits(),
  tracks: NonNullable<SessionResponse['tracks']> = { look: true, voice: true },
) {
  return async function register(app: FastifyInstance): Promise<void> {
    app.get('/v1/auth/session', async (request): Promise<SessionResponse> => {
      if (!request.actor) return { user: null, tracks };
      return { user: await sessionUser(db, request.actor.userId), tracks };
    });

    app.post('/v1/auth/signup', async (request, reply): Promise<SessionResponse> => {
      const wait = limits.signupPerIp.hit(request.ip);
      if (wait) tooMany(reply, wait);
      const body = parseBody(SignupRequest, request.body);
      if (await userIdByEmail(db, body.email)) {
        throw new HttpProblem(409, 'email_taken', 'An account with this email already exists', 'Sign in instead.');
      }
      const passwordHash = await hashPassword(body.password);
      let userId: string;
      try {
        userId = await db.$transaction(async (tx) => {
          const user = await tx.user.create({
            data: {
              // One workspace today; signing up joins it, as an editor, once an admin approves.
              tenantId: DEFAULT_TENANT_ID,
              email: body.email,
              displayName: body.name,
              role: 'editor',
              status: 'pending',
              passwordHash,
              avatarColor: AVATAR_COLORS[Math.floor(Math.random() * AVATAR_COLORS.length)]!,
            },
          });
          await tx.auditLog.create({
            data: {
              tenantId: DEFAULT_TENANT_ID,
              actorId: user.id,
              action: 'user.signup',
              target: `user:${user.id}`,
              diff: { email: body.email },
            },
          });
          return user.id;
        });
      } catch (e) {
        // Two sign-ups with one email at once: the unique index lets exactly one through.
        if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002') {
          throw new HttpProblem(409, 'email_taken', 'An account with this email already exists', 'Sign in instead.');
        }
        throw e;
      }
      await startSession(db, request, reply, userId);
      reply.status(201);
      return { user: await sessionUser(db, userId) };
    });

    app.post('/v1/auth/login', async (request, reply): Promise<SessionResponse> => {
      const ipWait = limits.loginPerIp.hit(request.ip);
      if (ipWait) tooMany(reply, ipWait);
      const body = parseBody(LoginRequest, request.body);
      const emailWait = limits.loginPerEmail.hit(body.email);
      if (emailWait) tooMany(reply, emailWait);

      const id = await userIdByEmail(db, body.email);
      const user = id ? await db.user.findUnique({ where: { id } }) : null;
      const invalid = new HttpProblem(401, 'invalid_credentials', 'The email or password is not right');
      if (!user?.passwordHash) {
        await burnPasswordCheck(body.password);
        throw invalid;
      }
      if (user.lockedUntil && user.lockedUntil.getTime() > Date.now()) {
        tooMany(reply, Math.ceil((user.lockedUntil.getTime() - Date.now()) / 1000));
      }
      if (!(await verifyPassword(body.password, user.passwordHash))) {
        // Atomic increment, so parallel guesses all count; the lock starts on the attempt that reaches the limit.
        const after = await db.user.update({
          where: { id: user.id },
          data: { failedLogins: { increment: 1 } },
          select: { failedLogins: true },
        });
        if (after.failedLogins >= MAX_FAILED_LOGINS) {
          await db.user.update({
            where: { id: user.id },
            data: { failedLogins: 0, lockedUntil: new Date(Date.now() + LOCKOUT_MS) },
          });
          await db.auditLog.create({
            data: {
              tenantId: user.tenantId,
              actorId: user.id,
              action: 'user.locked',
              target: `user:${user.id}`,
              diff: { ip: request.ip },
            },
          });
        }
        throw invalid;
      }
      // Status is told only to someone who knows the password.
      if (user.status === 'blocked') {
        throw new HttpProblem(
          403,
          'account_blocked',
          'This account has been blocked',
          'Contact your workspace admin if you think this is a mistake.',
        );
      }
      await db.user.update({
        where: { id: user.id },
        data: {
          failedLogins: 0,
          lockedUntil: null,
          lastLoginAt: new Date(),
          ...(needsRehash(user.passwordHash) ? { passwordHash: await hashPassword(body.password) } : {}),
        },
      });
      await startSession(db, request, reply, user.id);
      return { user: await sessionUser(db, user.id) };
    });

    app.post('/v1/auth/logout', async (request, reply) => {
      const token = readSessionToken(request);
      if (token) {
        await db.session.updateMany({
          where: { tokenHash: tokenHash(token), revokedAt: null },
          data: { revokedAt: new Date() },
        });
      }
      clearSessionCookie(request, reply);
      return reply.status(204).send();
    });
  };
}
