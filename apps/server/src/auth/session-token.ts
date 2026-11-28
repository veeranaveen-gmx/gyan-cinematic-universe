import { createHash, randomBytes } from 'node:crypto';
import type { FastifyReply, FastifyRequest } from 'fastify';

/** Idle sessions end after a week; any session ends 30 days after sign-in, however active. */
export const SESSION_IDLE_MS = 7 * 24 * 60 * 60 * 1000;
export const SESSION_MAX_MS = 30 * 24 * 60 * 60 * 1000;
/** lastSeenAt and the idle expiry move forward at most this often, so reads don't each cost a write. */
export const SESSION_TOUCH_MS = 60 * 60 * 1000;

/**
 * Over HTTPS the cookie uses the `__Host-` prefix: the browser then insists on Secure, Path=/ and no Domain, so a
 * sibling subdomain cannot plant or overwrite it. Plain-HTTP development uses the bare name.
 */
const SECURE_NAME = '__Host-gcu_session';
const DEV_NAME = 'gcu_session';

/** 256 bits from the CSPRNG; the browser holds the token, the database only its SHA-256. */
export function newSessionToken(): string {
  return randomBytes(32).toString('base64url');
}

export function tokenHash(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

function isSecure(request: FastifyRequest): boolean {
  return request.protocol === 'https' || process.env.NODE_ENV === 'production';
}

export function readSessionToken(request: FastifyRequest): string | null {
  const header = request.headers.cookie;
  if (!header) return null;
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq < 0) continue;
    const name = part.slice(0, eq).trim();
    if (name !== SECURE_NAME && name !== DEV_NAME) continue;
    const value = part.slice(eq + 1).trim();
    // Tokens are 43 base64url characters; anything else is not ours.
    if (/^[A-Za-z0-9_-]{43}$/.test(value)) return value;
  }
  return null;
}

export function setSessionCookie(request: FastifyRequest, reply: FastifyReply, token: string, expiresAt: Date): void {
  const secure = isSecure(request);
  const attrs = [
    `${secure ? SECURE_NAME : DEV_NAME}=${token}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Expires=${expiresAt.toUTCString()}`,
    ...(secure ? ['Secure'] : []),
  ];
  reply.header('set-cookie', attrs.join('; '));
}

export function clearSessionCookie(request: FastifyRequest, reply: FastifyReply): void {
  const secure = isSecure(request);
  reply.header(
    'set-cookie',
    `${secure ? SECURE_NAME : DEV_NAME}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${secure ? '; Secure' : ''}`,
  );
}
