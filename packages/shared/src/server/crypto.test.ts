import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { decryptSecret, encryptSecret, keyLast4 } from './crypto.js';

const key = randomBytes(32);

describe('encryptSecret / decryptSecret', () => {
  it('round-trips and uses a fresh nonce each time', () => {
    const a = encryptSecret('sk-test-1234', key);
    const b = encryptSecret('sk-test-1234', key);
    expect(a).toMatch(/^v1:/);
    expect(a).not.toBe(b);
    expect(decryptSecret(a, key)).toBe('sk-test-1234');
  });

  it('fails with the wrong key or a tampered value', () => {
    const sealed = encryptSecret('sk-test-1234', key);
    expect(() => decryptSecret(sealed, randomBytes(32))).toThrow();
    const raw = Buffer.from(sealed.slice(3), 'base64');
    raw[15] = raw[15]! ^ 0xff;
    expect(() => decryptSecret(`v1:${raw.toString('base64')}`, key)).toThrow();
  });

  it('rejects keys that are not 32 bytes', () => {
    expect(() => encryptSecret('x', randomBytes(16))).toThrow(/32 bytes/);
  });
});

describe('keyLast4', () => {
  it('returns the last four characters only', () => {
    expect(keyLast4('  sk-abcdef9f2a ')).toBe('9f2a');
  });
});
