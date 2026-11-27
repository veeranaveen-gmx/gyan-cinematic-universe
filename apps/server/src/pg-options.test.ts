import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { pgOptions } from './pg-options.js';

describe('pgOptions', () => {
  it('leaves non-TLS URLs alone', () => {
    expect(pgOptions('postgresql://u@localhost:5432/db')).toEqual({
      connectionString: 'postgresql://u@localhost:5432/db',
    });
  });

  it('maps require to encrypted-unverified, as libpq and Prisma do', () => {
    const o = pgOptions('postgresql://u:p%21@10.0.0.1:5432/gcu?sslmode=require&connection_limit=5');
    expect(o.connectionString).toBe('postgresql://u:p%21@10.0.0.1:5432/gcu?connection_limit=5');
    expect(o.ssl).toEqual({ rejectUnauthorized: false });
  });

  it('verifies against a supplied CA, checking the host only for verify-full', () => {
    const dir = mkdtempSync(join(tmpdir(), 'pgopt-'));
    const ca = join(dir, 'server-ca.pem');
    writeFileSync(ca, '-----BEGIN CERTIFICATE-----\nX\n-----END CERTIFICATE-----\n');
    const verifyCa = pgOptions(`postgresql://u@db:5432/gcu?sslmode=verify-ca&sslrootcert=${encodeURIComponent(ca)}`);
    expect(verifyCa.ssl).toMatchObject({ rejectUnauthorized: true, ca: expect.stringContaining('BEGIN') });
    expect(typeof (verifyCa.ssl as { checkServerIdentity?: unknown }).checkServerIdentity).toBe('function');
    const full = pgOptions(`postgresql://u@db:5432/gcu?sslmode=verify-full&sslrootcert=${encodeURIComponent(ca)}`);
    expect((full.ssl as { checkServerIdentity?: unknown }).checkServerIdentity).toBeUndefined();
  });
});
