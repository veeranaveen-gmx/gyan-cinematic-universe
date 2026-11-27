import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

const VERSION = 'v1';
const NONCE_BYTES = 12;
const TAG_BYTES = 16;

/**
 * Encrypts a secret (an AI provider key) with AES-256-GCM and a fresh random nonce.
 * Output: `v1:<base64(nonce | ciphertext | tag)>`. The version prefix allows key rotation later.
 */
export function encryptSecret(plaintext: string, key: Buffer): string {
  assertKey(key);
  const nonce = randomBytes(NONCE_BYTES);
  const cipher = createCipheriv('aes-256-gcm', key, nonce);
  const body = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  return `${VERSION}:${Buffer.concat([nonce, body, cipher.getAuthTag()]).toString('base64')}`;
}

/** Decrypts a value from `encryptSecret`. Throws if the key is wrong or the value was tampered with. */
export function decryptSecret(sealed: string, key: Buffer): string {
  assertKey(key);
  const [version, payload] = sealed.split(':', 2);
  if (version !== VERSION || !payload) throw new Error('Unsupported encrypted value');
  const raw = Buffer.from(payload, 'base64');
  if (raw.length < NONCE_BYTES + TAG_BYTES) throw new Error('Encrypted value is truncated');
  const decipher = createDecipheriv('aes-256-gcm', key, raw.subarray(0, NONCE_BYTES));
  decipher.setAuthTag(raw.subarray(raw.length - TAG_BYTES));
  return Buffer.concat([decipher.update(raw.subarray(NONCE_BYTES, raw.length - TAG_BYTES)), decipher.final()]).toString(
    'utf8',
  );
}

/** The last 4 characters, the only part of a key ever shown again. */
export function keyLast4(secret: string): string {
  return secret.trim().slice(-4);
}

function assertKey(key: Buffer): void {
  if (key.length !== 32) throw new Error('Encryption key must be 32 bytes');
}
