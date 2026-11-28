/**
 * Creates or resets the workspace owner's sign-in. The password is never an argument (it would land in shell
 * history and `ps`): it is read from standard input, hidden when typed at a terminal.
 *
 *   pnpm --filter @gcu/server admin:set -- --email you@example.com
 *   printf '%s' "$PASSWORD" | pnpm --filter @gcu/server admin:set -- --email you@example.com
 *
 * The first run turns the seeded placeholder owner (owner@workspace.local) into this account, so the projects
 * made before sign-in existed stay with it. Later runs reset the password and sign the account out everywhere.
 */
import { createInterface } from 'node:readline';
import { createDb, DEFAULT_OWNER_ID, DEFAULT_TENANT_ID } from '@gcu/db';
import { Email, Password } from '@gcu/shared';
import { loadConfig, loadRootEnvFile, redactDatabaseUrl } from '@gcu/shared/server';
import { hashPassword } from '../auth/password.js';

const PLACEHOLDER_EMAIL = 'owner@workspace.local';

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

async function readPassword(): Promise<string> {
  if (!process.stdin.isTTY) {
    const chunks: Buffer[] = [];
    for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
    return Buffer.concat(chunks)
      .toString('utf8')
      .replace(/\r?\n$/, '');
  }
  const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: true });
  // Echo nothing while the password is typed.
  (rl as unknown as { _writeToOutput: (s: string) => void })._writeToOutput = () => undefined;
  process.stdout.write('Password: ');
  const answer = await new Promise<string>((resolve) => rl.question('', resolve));
  rl.close();
  process.stdout.write('\n');
  return answer;
}

function fail(message: string): never {
  process.stderr.write(`${message}\n`);
  process.exit(1);
}

loadRootEnvFile();
const email = Email.safeParse(arg('email') ?? process.env.GCU_ADMIN_EMAIL ?? '');
if (!email.success) fail('Give the admin email with --email you@example.com');
const name = arg('name');
const password = Password.safeParse(await readPassword());
if (!password.success) fail(`Password not accepted: ${password.error.issues.map((i) => i.message).join('; ')}`);

const config = loadConfig();
const db = createDb(config.databaseUrl);
try {
  const passwordHash = await hashPassword(password.data);
  const result = await db.$transaction(async (tx) => {
    const [existing] = await tx.$queryRaw<Array<{ id: string }>>`
      SELECT id FROM users WHERE lower(email) = ${email.data} LIMIT 1 FOR UPDATE`;
    const placeholder = existing
      ? null
      : await tx.user.findFirst({ where: { id: DEFAULT_OWNER_ID, email: PLACEHOLDER_EMAIL } });
    const id = existing?.id ?? placeholder?.id ?? null;
    const data = {
      email: email.data,
      role: 'owner' as const,
      status: 'active' as const,
      passwordHash,
      failedLogins: 0,
      lockedUntil: null,
      ...(name ? { displayName: name } : {}),
    };
    const user = id
      ? await tx.user.update({ where: { id }, data })
      : await tx.user.create({
          data: { ...data, tenantId: DEFAULT_TENANT_ID, displayName: name ?? email.data.split('@')[0]! },
        });
    // A reset password ends every existing session.
    await tx.session.updateMany({ where: { userId: user.id, revokedAt: null }, data: { revokedAt: new Date() } });
    await tx.auditLog.create({
      data: {
        tenantId: user.tenantId,
        actorId: user.id,
        action: 'user.admin_set',
        target: `user:${user.id}`,
        diff: { email: email.data, from: existing ? 'existing' : placeholder ? 'placeholder' : 'new' },
      },
    });
    return { id: user.id, how: existing ? 'password reset' : placeholder ? 'placeholder owner converted' : 'created' };
  });
  process.stdout.write(
    `Owner ${email.data} ready on ${redactDatabaseUrl(config.databaseUrl)} (${result.how}; user ${result.id}).\n`,
  );
} finally {
  await db.$disconnect();
}
