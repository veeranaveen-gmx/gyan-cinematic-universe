import { ModelGateway } from '@gcu/core';
import { createDb, DEFAULT_OWNER_ID, DEFAULT_TENANT_ID, seedDatabase, type Db } from '@gcu/db';
import type { AdminUserListResponse, AdminUserView, ProjectListResponse, SessionResponse } from '@gcu/shared';
import { afterAll, beforeAll, beforeEach, describe, expect, inject, it } from 'vitest';
import { apiRoutes } from '../api.js';
import { buildApp } from '../app.js';
import { LookService } from '../look/service.js';
import { VoiceService } from '../voice/service.js';
import { ExportService } from '../export/service.js';
import { PrismaGatewayStore } from '../gateway/store.js';
import type { JobQueue } from '../jobs/queue.js';
import { createLogger } from '../logger.js';
import { PlanService } from '../projects/plan-service.js';
import { ProjectService } from '../projects/service.js';
import { sessionCookie } from '../test/auth.js';
import { hashPassword, needsRehash, verifyPassword } from './password.js';
import { WindowLimiter } from './rate-limit.js';
import { defaultAuthLimits, MAX_FAILED_LOGINS } from './routes.js';

const url = inject('testDatabaseUrl');

describe('passwords', () => {
  it('hashes with a fresh salt, verifies, and rejects a wrong or corrupted hash', async () => {
    const a = await hashPassword('correct horse 1');
    const b = await hashPassword('correct horse 1');
    expect(a).not.toBe(b);
    expect(a.startsWith('scrypt$32768$8$1$')).toBe(true);
    expect(await verifyPassword('correct horse 1', a)).toBe(true);
    expect(await verifyPassword('correct horse 2', a)).toBe(false);
    expect(await verifyPassword('correct horse 1', 'scrypt$1073741824$8$1$AAAA$AAAA')).toBe(false);
    expect(needsRehash(a)).toBe(false);
    expect(needsRehash('scrypt$16384$8$1$c2FsdHNhbHRzYWx0c2FsdA$a2V5a2V5a2V5a2V5a2V5a2V5')).toBe(true);
  });
});

describe('WindowLimiter', () => {
  it('allows the limit, then says how long to wait, and resets after the window', () => {
    let now = 0;
    const limiter = new WindowLimiter(2, 60_000, 10, () => now);
    expect([limiter.hit('ip'), limiter.hit('ip'), limiter.hit('ip')]).toEqual([0, 0, 60]);
    expect(limiter.hit('other')).toBe(0);
    now = 60_000;
    expect(limiter.hit('ip')).toBe(0);
  });
});

const idleQueue: JobQueue = { send: () => Promise.resolve() };

describe.skipIf(!url)('sign-in, sign-up and Manage users (database)', () => {
  let db: Db;
  let app: Awaited<ReturnType<typeof buildApp>>;
  const ADMIN_PASSWORD = 'admin-pass-2026';

  beforeAll(async () => {
    db = createDb(url!);
    const logger = createLogger('test');
    logger.level = 'silent';
    const store = new PrismaGatewayStore(db, Buffer.alloc(32, 9), logger);
    const gateway = new ModelGateway({ adapters: {}, config: store, budget: store, usage: store, logger });
    const projects = new ProjectService({ db, gateway, config: store, queue: idleQueue, logger });
    const plans = new PlanService({ db, gateway, queue: idleQueue, logger });
    const exports = new ExportService({ db, plans, storage: null, logger });
    app = await buildApp({
      logger,
      health: { checkDatabase: async () => {} },
      routes: apiRoutes({
        db,
        appSecret: Buffer.alloc(32, 9),
        gateway,
        store,
        projects,
        plans,
        exports,
        look: new LookService({
          db,
          gateway,
          config: store,
          plans,
          queue: idleQueue,
          storage: null,
          appSecret: Buffer.alloc(32, 9),
          logger,
        }),
        voice: new VoiceService({
          db,
          gateway,
          config: store,
          plans,
          queue: idleQueue,
          storage: null,
          appSecret: Buffer.alloc(32, 9),
          logger,
        }),
        queue: idleQueue,
        hub: null,
        storage: null,
        // Generous, so the tests below exercise the per-account lockout rather than the in-memory limits.
        authLimits: {
          ...defaultAuthLimits(),
          loginPerIp: new WindowLimiter(1000, 60_000),
          loginPerEmail: new WindowLimiter(1000, 60_000),
        },
      }),
    });
    await seedDatabase(db);
  });

  afterAll(async () => {
    await app?.close();
    await db?.$disconnect();
  });

  beforeEach(async () => {
    await db.session.deleteMany();
    await db.project.deleteMany({ where: { tenantId: DEFAULT_TENANT_ID } });
    await db.user.deleteMany({ where: { tenantId: DEFAULT_TENANT_ID, id: { not: DEFAULT_OWNER_ID } } });
    await db.user.update({
      where: { id: DEFAULT_OWNER_ID },
      data: {
        email: 'admin@example.com',
        role: 'owner',
        status: 'active',
        passwordHash: await hashPassword(ADMIN_PASSWORD),
        failedLogins: 0,
        lockedUntil: null,
      },
    });
  });

  const cookieOf = (res: { headers: Record<string, unknown> }) =>
    String(res.headers['set-cookie'] ?? '').split(';')[0]!;

  async function signUp(email: string, password = 'member-pass-1') {
    return app.inject({ method: 'POST', url: '/v1/auth/signup', payload: { name: 'Mira', email, password } });
  }

  async function signIn(email: string, password: string) {
    return app.inject({ method: 'POST', url: '/v1/auth/login', payload: { email, password } });
  }

  async function adminCookie() {
    const res = await signIn('admin@example.com', ADMIN_PASSWORD);
    expect(res.statusCode).toBe(200);
    return cookieOf(res);
  }

  async function setStatus(cookie: string, id: string, status: string) {
    return app.inject({ method: 'PATCH', url: `/v1/admin/users/${id}`, payload: { status }, headers: { cookie } });
  }

  it('refuses the API without a session, and says nobody is signed in', async () => {
    expect((await app.inject({ method: 'GET', url: '/v1/projects' })).json()).toMatchObject({
      status: 401,
      code: 'unauthenticated',
    });
    expect((await app.inject({ method: 'GET', url: '/v1/auth/session' })).json<SessionResponse>()).toEqual({
      user: null,
      tracks: { look: true, voice: true },
    });
  });

  it('signs up as pending, keeps pending users out until approved, then lets them in', async () => {
    const res = await signUp('Mira@Example.com');
    expect(res.statusCode).toBe(201);
    const cookie = cookieOf(res);
    expect(res.headers['set-cookie']).toMatch(/HttpOnly; SameSite=Lax/);
    const user = res.json<SessionResponse>().user!;
    expect(user).toMatchObject({ email: 'mira@example.com', status: 'pending', role: 'editor', isAdmin: false });
    const row = await db.user.findUniqueOrThrow({ where: { id: user.id } });
    expect(row.passwordHash).toMatch(/^scrypt\$/);
    expect(row.passwordHash).not.toContain('member-pass-1');

    expect((await signUp('MIRA@example.com')).json()).toMatchObject({ status: 409, code: 'email_taken' });
    const blocked = await app.inject({ method: 'GET', url: '/v1/projects', headers: { cookie } });
    expect(blocked.json()).toMatchObject({ status: 403, code: 'account_pending' });

    const admin = await adminCookie();
    const list = await app.inject({ method: 'GET', url: '/v1/admin/users?status=pending', headers: { cookie: admin } });
    expect(list.json<AdminUserListResponse>()).toMatchObject({
      users: [{ email: 'mira@example.com', status: 'pending' }],
      counts: { pending: 1, active: 1 },
      nextCursor: null,
    });
    const approved = await setStatus(admin, user.id, 'active');
    expect(approved.json<AdminUserView>()).toMatchObject({ status: 'active' });
    expect((await app.inject({ method: 'GET', url: '/v1/projects', headers: { cookie } })).statusCode).toBe(200);
    const audit = await db.auditLog.findFirst({ where: { action: 'user.approve', target: `user:${user.id}` } });
    expect(audit?.actorId).toBe(DEFAULT_OWNER_ID);
  });

  it('shows members only their own projects, and the admin every project', async () => {
    const mira = (await signUp('mira@example.com')).json<SessionResponse>().user!;
    await db.user.update({ where: { id: mira.id }, data: { status: 'active' } });
    const mine = await db.project.create({
      data: { tenantId: DEFAULT_TENANT_ID, ownerId: mira.id, title: 'Mira’s film', entryPath: 'idea' },
    });
    const theirs = await db.project.create({
      data: { tenantId: DEFAULT_TENANT_ID, ownerId: DEFAULT_OWNER_ID, title: 'Admin film', entryPath: 'idea' },
    });
    const miraCookie = await sessionCookie(db, mira.id);
    const miraList = await app.inject({ method: 'GET', url: '/v1/projects', headers: { cookie: miraCookie } });
    expect(miraList.json<ProjectListResponse>().projects.map((p) => p.title)).toEqual(['Mira’s film']);
    const other = await app.inject({
      method: 'GET',
      url: `/v1/projects/${theirs.id}`,
      headers: { cookie: miraCookie },
    });
    expect(other.statusCode).toBe(404);

    const adminList = await app.inject({
      method: 'GET',
      url: '/v1/projects',
      headers: { cookie: await adminCookie() },
    });
    const projects = adminList.json<ProjectListResponse>().projects;
    expect(projects.map((p) => p.id).sort()).toEqual([mine.id, theirs.id].sort());
    expect(projects.find((p) => p.id === mine.id)?.owner).toEqual({ id: mira.id, name: 'Mira' });
  });

  it('makes a restricted account read-only, and a blocked one signed out and unable to sign in', async () => {
    const mira = (await signUp('mira@example.com')).json<SessionResponse>().user!;
    const admin = await adminCookie();
    await setStatus(admin, mira.id, 'restricted');
    const cookie = cookieOf(await signIn('mira@example.com', 'member-pass-1'));
    expect((await app.inject({ method: 'GET', url: '/v1/projects', headers: { cookie } })).statusCode).toBe(200);
    const write = await app.inject({
      method: 'POST',
      url: '/v1/projects',
      payload: { entryPath: 'idea', inputs: [{ kind: 'idea', text: 'A kite festival.' }] },
      headers: { cookie },
    });
    expect(write.json()).toMatchObject({ status: 403, code: 'account_restricted' });

    await setStatus(admin, mira.id, 'blocked');
    expect((await app.inject({ method: 'GET', url: '/v1/projects', headers: { cookie } })).statusCode).toBe(401);
    expect((await signIn('mira@example.com', 'member-pass-1')).json()).toMatchObject({
      status: 403,
      code: 'account_blocked',
    });
    // The block is told only to someone with the password.
    expect((await signIn('mira@example.com', 'wrong-pass-123')).json()).toMatchObject({ code: 'invalid_credentials' });
  });

  it('locks an account after repeated wrong passwords, even for the right one', async () => {
    for (let i = 0; i < MAX_FAILED_LOGINS; i++) {
      expect((await signIn('admin@example.com', 'nope-nope-1')).statusCode).toBe(401);
    }
    const locked = await signIn('admin@example.com', ADMIN_PASSWORD);
    expect(locked.statusCode).toBe(429);
    expect(Number(locked.headers['retry-after'])).toBeGreaterThan(0);
    expect((await signIn('nobody@example.com', 'whatever-1')).json()).toMatchObject({ code: 'invalid_credentials' });
  });

  it('keeps admins from changing themselves or the owner, and members out of Manage users', async () => {
    const admin = await adminCookie();
    expect((await setStatus(admin, DEFAULT_OWNER_ID, 'blocked')).json()).toMatchObject({
      code: 'cannot_change_self',
    });
    const mira = (await signUp('mira@example.com')).json<SessionResponse>().user!;
    await setStatus(admin, mira.id, 'active');
    const cookie = await sessionCookie(db, mira.id);
    expect((await app.inject({ method: 'GET', url: '/v1/admin/users', headers: { cookie } })).statusCode).toBe(403);
    expect((await setStatus(cookie, DEFAULT_OWNER_ID, 'blocked')).statusCode).toBe(403);
  });

  it('signs out by revoking the session, and refuses writes from another site', async () => {
    const cookie = await adminCookie();
    const crossSite = await app.inject({
      method: 'POST',
      url: '/v1/projects',
      payload: {},
      headers: { cookie, origin: 'https://evil.example', host: 'localhost' },
    });
    expect(crossSite.json()).toMatchObject({ status: 403, code: 'cross_site_request' });
    const out = await app.inject({ method: 'POST', url: '/v1/auth/logout', headers: { cookie } });
    expect(out.statusCode).toBe(204);
    expect(out.headers['set-cookie']).toMatch(/Max-Age=0/);
    expect((await app.inject({ method: 'GET', url: '/v1/projects', headers: { cookie } })).statusCode).toBe(401);
  });

  it('pages through users newest first with a stable cursor', async () => {
    const base = Date.now();
    await db.user.createMany({
      data: Array.from({ length: 60 }, (_, i) => ({
        tenantId: DEFAULT_TENANT_ID,
        email: `u${i}@example.com`,
        displayName: `User ${i}`,
        role: 'editor' as const,
        status: 'pending' as const,
        createdAt: new Date(base - i * 1000),
      })),
    });
    const cookie = await adminCookie();
    const first = (
      await app.inject({ method: 'GET', url: '/v1/admin/users?status=pending', headers: { cookie } })
    ).json<AdminUserListResponse>();
    expect(first.users).toHaveLength(50);
    expect(first.users[0]!.email).toBe('u0@example.com');
    const second = (
      await app.inject({
        method: 'GET',
        url: `/v1/admin/users?status=pending&cursor=${first.nextCursor}`,
        headers: { cookie },
      })
    ).json<AdminUserListResponse>();
    expect(second.users.map((u) => u.email)).toEqual(Array.from({ length: 10 }, (_, i) => `u${50 + i}@example.com`));
    expect(second.nextCursor).toBeNull();
    const search = (
      await app.inject({ method: 'GET', url: '/v1/admin/users?q=USER%2059', headers: { cookie } })
    ).json<AdminUserListResponse>();
    expect(search.users.map((u) => u.email)).toEqual(['u59@example.com']);
  });
});
