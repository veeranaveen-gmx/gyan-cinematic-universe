import { randomBytes, scrypt as scryptCb, timingSafeEqual, type ScryptOptions } from 'node:crypto';

/**
 * Password hashing with scrypt (memory-hard, in Node's crypto, so no native add-on to build).
 * Stored as `scrypt$N$r$p$salt$hash` (base64url), so the cost can rise later: verify reads the stored parameters,
 * and needsRehash tells the caller to store a fresh hash after a successful sign-in.
 * The work runs on libuv's thread pool, so a burst of sign-ins never blocks the event loop.
 */
const N = 2 ** 15;
const R = 8;
const P = 1;
const KEY_LENGTH = 32;
const SALT_LENGTH = 16;
/** scrypt needs 128·N·r bytes; Node's default cap (32 MiB) is exactly too small for N = 2^15. */
const MAX_MEM = 64 * 1024 * 1024;

function scrypt(password: string, salt: Buffer, keyLength: number, options: ScryptOptions): Promise<Buffer> {
  return new Promise((resolve, reject) =>
    scryptCb(password.normalize('NFKC'), salt, keyLength, options, (err, key) => (err ? reject(err) : resolve(key))),
  );
}

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(SALT_LENGTH);
  const key = await scrypt(password, salt, KEY_LENGTH, { N, r: R, p: P, maxmem: MAX_MEM });
  return ['scrypt', N, R, P, salt.toString('base64url'), key.toString('base64url')].join('$');
}

interface Parsed {
  n: number;
  r: number;
  p: number;
  salt: Buffer;
  key: Buffer;
}

function parse(stored: string): Parsed | null {
  const [scheme, n, r, p, salt, key] = stored.split('$');
  if (scheme !== 'scrypt' || !n || !r || !p || !salt || !key) return null;
  const parsed = {
    n: Number(n),
    r: Number(r),
    p: Number(p),
    salt: Buffer.from(salt, 'base64url'),
    key: Buffer.from(key, 'base64url'),
  };
  // Bounds keep a corrupted row from asking for gigabytes of memory.
  const sane =
    Number.isInteger(parsed.n) &&
    parsed.n >= 2 ** 10 &&
    parsed.n <= 2 ** 20 &&
    parsed.r >= 1 &&
    parsed.r <= 32 &&
    parsed.p >= 1 &&
    parsed.p <= 16 &&
    parsed.key.length >= 16;
  return sane ? parsed : null;
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const parsed = parse(stored);
  if (!parsed) return false;
  const key = await scrypt(password, parsed.salt, parsed.key.length, {
    N: parsed.n,
    r: parsed.r,
    p: parsed.p,
    maxmem: Math.max(MAX_MEM, 256 * parsed.n * parsed.r),
  });
  return timingSafeEqual(key, parsed.key);
}

export function needsRehash(stored: string): boolean {
  const parsed = parse(stored);
  return !parsed || parsed.n < N || parsed.r !== R || parsed.p !== P;
}

/**
 * Sign-in for an unknown email, or one without a password, still spends a full hash, so response time does not
 * reveal which emails have accounts.
 */
let dummy: Promise<string> | null = null;
export async function burnPasswordCheck(password: string): Promise<void> {
  dummy ??= hashPassword(randomBytes(16).toString('hex'));
  await verifyPassword(password, await dummy);
}
