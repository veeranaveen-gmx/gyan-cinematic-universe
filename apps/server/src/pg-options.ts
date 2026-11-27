import { readFileSync } from 'node:fs';
import type { ConnectionOptions } from 'node:tls';

export interface PgOptions {
  connectionString: string;
  ssl?: ConnectionOptions | false;
}

const SSL_PARAMS = ['sslmode', 'sslrootcert', 'sslcert', 'sslkey', 'uselibpqcompat'];

/**
 * Connection options for node-postgres clients (the job queue and the event listener). Prisma reads DATABASE_URL
 * itself; node-postgres now treats `sslmode=require` as full certificate verification, which a Cloud SQL server
 * certificate (issued for the instance, not its IP) cannot pass. The modes are mapped as libpq does:
 * - `sslrootcert=<file>`: the server certificate is verified against that CA (Cloud SQL's server CA); with
 *   `sslmode=verify-full` the host name is checked too.
 * - `sslmode=verify-full` without a CA file: verified against the public roots.
 * - `require` / `prefer` / `verify-ca` without a CA file: encrypted, certificate not verified (Prisma's behaviour).
 */
export function pgOptions(databaseUrl: string): PgOptions {
  const url = new URL(databaseUrl);
  const mode = url.searchParams.get('sslmode');
  const rootCert = url.searchParams.get('sslrootcert');
  if (!mode || mode === 'disable') return { connectionString: databaseUrl };
  for (const p of SSL_PARAMS) url.searchParams.delete(p);
  const connectionString = url.toString();
  if (rootCert) {
    return {
      connectionString,
      ssl: {
        ca: readFileSync(rootCert, 'utf8'),
        rejectUnauthorized: true,
        // verify-ca checks the chain only; the certificate names the instance, not the address we dial.
        ...(mode === 'verify-full' ? {} : { checkServerIdentity: () => undefined }),
      },
    };
  }
  if (mode === 'verify-full') return { connectionString, ssl: { rejectUnauthorized: true } };
  return { connectionString, ssl: { rejectUnauthorized: false } };
}
