import { GatewayError, ModelGateway, ZERO_USAGE, type DiscoveredModel, type ProviderAdapter } from '@gcu/core';
import { createDb, DEFAULT_TENANT_ID, seedDatabase, type Db } from '@gcu/db';
import { afterAll, beforeAll, beforeEach, describe, expect, inject, it } from 'vitest';
import { buildApp } from '../app.js';
import { signInInjects, withAuth } from '../test/auth.js';
import { PrismaGatewayStore } from '../gateway/store.js';
import { ensureUsagePartitions, deleteExpiredIdempotencyKeys } from '../jobs/maintenance.js';
import { createLogger } from '../logger.js';
import { settingsRoutes } from './routes.js';

const url = inject('testDatabaseUrl');
const KEY = 'sk-proj-livekey-ABCD1234';
const appSecret = Buffer.alloc(32, 7);

/** A provider that answers from these variables, so each test can steer it. */
const fake = {
  models: [] as DiscoveredModel[],
  listError: null as GatewayError | null,
  text: '{"ok":true}',
  keysSeen: [] as Array<string | null>,
};
const openai: ProviderAdapter = {
  provider: 'openai',
  listModels(conn) {
    fake.keysSeen.push(conn.apiKey);
    return fake.listError ? Promise.reject(fake.listError) : Promise.resolve(fake.models);
  },
  generate(conn, req) {
    fake.keysSeen.push(conn.apiKey);
    return Promise.resolve({
      text: fake.text,
      finish: 'stop',
      servedModel: req.model,
      requestId: 'req_1',
      usage: { ...ZERO_USAGE, inputTokens: 1_000_000, outputTokens: 100_000 },
    });
  },
};

const model = (modelId: string, capabilities: DiscoveredModel['capabilities']): DiscoveredModel => ({
  modelId,
  displayName: modelId,
  capabilities,
  contextTokens: null,
  maxOutputTokens: null,
});

/** Track 02 roles; their default models are on Vertex AI. */
// Track 02 image roles and Track 03 voice roles default to Vertex AI models.
const IMAGE_ROLES: ReadonlySet<string> = new Set([
  'storyboarder',
  'illustrator',
  'vision_reviewer',
  'voice_actor',
  'audio_reviewer',
]);
describe.skipIf(!url)('settings API (database)', () => {
  let db: Db;
  let app: Awaited<ReturnType<typeof buildApp>>;
  let store: PrismaGatewayStore;
  let gateway: ModelGateway;

  beforeAll(async () => {
    db = createDb(url!);
    const logger = createLogger('test');
    logger.level = 'silent';
    store = new PrismaGatewayStore(db, appSecret, logger);
    gateway = new ModelGateway({ adapters: { openai }, config: store, budget: store, usage: store, logger });
    app = await buildApp({
      logger,
      health: { checkDatabase: async () => {} },
      routes: withAuth(
        db,
        settingsRoutes({ db, appSecret, gateway, store, resolveHost: () => Promise.resolve(['10.0.0.5']) }),
      ),
    });
    await seedDatabase(db);
    await signInInjects(app, db);
  });

  afterAll(async () => {
    await app?.close();
    await db?.$disconnect();
  });

  beforeEach(async () => {
    const t = DEFAULT_TENANT_ID;
    await db.$transaction([
      db.agentProfile.deleteMany({ where: { tenantId: t } }),
      db.model.deleteMany({ where: { tenantId: t } }),
      db.providerConnection.deleteMany({ where: { tenantId: t } }),
      db.auditLog.deleteMany({ where: { tenantId: t } }),
      db.spendCounter.deleteMany({ where: { tenantId: t } }),
      db.usageEvent.deleteMany({ where: { tenantId: t } }),
      db.workspaceSettings.deleteMany({ where: { tenantId: t } }),
    ]);
    await seedDatabase(db);
    store.invalidate(t);
    fake.models = [
      model('gpt-6.2-sol', ['text', 'json']),
      model('gpt-transcribe', ['audio']),
      model('gpt-6.2-astra', ['text', 'json']),
    ];
    fake.listError = null;
    fake.text = '{"ok":true}';
    fake.keysSeen = [];
  });

  const connect = () => app.inject({ method: 'PUT', url: '/v1/settings/providers/openai', payload: { apiKey: KEY } });
  const roles = async () =>
    (await app.inject({ method: 'GET', url: '/v1/settings/roles' })).json<{
      roles: Array<{ role: string; primaryModelId: string; backupModelId: string | null; problems: string[] }>;
    }>().roles;
  const modelId = async (id: string) => {
    const res = await app.inject({ method: 'GET', url: '/v1/settings/models' });
    return res.json<{ models: Array<{ id: string; modelId: string }> }>().models.find((m) => m.modelId === id)!.id;
  };

  it('reads and updates the profile, refusing read-only fields', async () => {
    const me = await app.inject({ method: 'GET', url: '/v1/me' });
    expect(me.json()).toMatchObject({ role: 'owner', workspace: { name: 'My workspace' } });

    const ok = await app.inject({
      method: 'PATCH',
      url: '/v1/me',
      payload: { displayName: 'Asha Rao', timeZone: 'Asia/Kolkata' },
    });
    expect(ok.json()).toMatchObject({ displayName: 'Asha Rao', timeZone: 'Asia/Kolkata' });

    const bad = await app.inject({
      method: 'PATCH',
      url: '/v1/me',
      payload: { email: 'x@y.z', timeZone: 'Mars/Base' },
    });
    expect(bad.statusCode).toBe(422);
    expect(bad.headers['content-type']).toContain('application/problem+json');
    expect(await db.auditLog.count({ where: { action: 'profile.update' } })).toBe(1);
  });

  it('shows every job blocked until its provider is connected', async () => {
    for (const r of await roles()) {
      expect(r.problems).toContain(IMAGE_ROLES.has(r.role) ? 'Vertex AI is not connected' : 'OpenAI is not connected');
    }
  });

  it('connects a provider: encrypts the key, never returns or logs it, and adds new models', async () => {
    const res = await connect();
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({
      provider: { status: 'connected', keyLast4: '1234' },
      modelsFound: 3,
      modelsAdded: 1,
    });
    expect(res.body).not.toContain(KEY);
    expect(fake.keysSeen).toEqual([KEY]);

    const row = await db.providerConnection.findFirstOrThrow({ where: { tenantId: DEFAULT_TENANT_ID } });
    expect(row.apiKeyEncrypted).toMatch(/^v1:/);
    expect(row.apiKeyEncrypted).not.toContain(KEY);

    const list = await app.inject({ method: 'GET', url: '/v1/settings/providers' });
    expect(list.body).not.toContain(KEY);
    const audits = await db.auditLog.findMany({ where: { tenantId: DEFAULT_TENANT_ID } });
    expect(JSON.stringify(audits)).not.toContain(KEY);

    for (const r of await roles()) {
      // The image roles default to Vertex AI, which this test does not connect.
      expect(r.problems).toEqual(IMAGE_ROLES.has(r.role) ? ['Vertex AI is not connected'] : []);
    }
  });

  it('takes only a service account JSON key for Vertex AI, and never stores anything else', async () => {
    const res = await app.inject({
      method: 'PUT',
      url: '/v1/settings/providers/vertex',
      payload: { apiKey: 'AIza-not-a-service-account-key' },
    });
    expect(res.statusCode).toBe(422);
    expect(res.json()).toMatchObject({ code: 'invalid_key' });
    const region = await app.inject({
      method: 'PUT',
      url: '/v1/settings/providers/vertex',
      payload: {
        apiKey: JSON.stringify({ type: 'service_account', client_email: 'a@b.iam', private_key: 'k', project_id: 'p' }),
        baseUrl: 'https://example.com',
      },
    });
    expect(region.statusCode).toBe(422);
    expect(await db.providerConnection.count({ where: { provider: 'vertex' } })).toBe(0);
  });

  it('keeps the stored key when only the address changes', async () => {
    await connect();
    fake.keysSeen = [];
    const res = await app.inject({
      method: 'PUT',
      url: '/v1/settings/providers/openai',
      payload: { baseUrl: 'https://llm-proxy.example.com/v1' },
    });
    expect(res.json()).toMatchObject({ provider: { baseUrl: 'https://llm-proxy.example.com/v1', keyLast4: '1234' } });
    expect(fake.keysSeen).toEqual([KEY]);
  });

  it('saves nothing when the provider rejects the key', async () => {
    fake.listError = new GatewayError('auth', 'Incorrect API key provided: sk-proj-bad***', { provider: 'openai' });
    const res = await connect();
    expect(res.statusCode).toBe(422);
    expect(res.json()).toMatchObject({ code: 'provider_rejected' });
    expect(await db.providerConnection.count()).toBe(0);
  });

  it('saves the key with an error status when the provider is only unreachable', async () => {
    fake.listError = new GatewayError('network', 'could not reach openai', { provider: 'openai' });
    const res = await connect();
    expect(res.json()).toMatchObject({ provider: { status: 'error', lastError: 'could not reach openai' } });
  });

  it('asks for a key and checks addresses', async () => {
    expect(
      (await app.inject({ method: 'PUT', url: '/v1/settings/providers/openai', payload: {} })).json(),
    ).toMatchObject({
      code: 'api_key_required',
    });
    const meta = await app.inject({
      method: 'PUT',
      url: '/v1/settings/providers/ollama',
      payload: { baseUrl: 'http://169.254.169.254' },
    });
    expect(meta.json()).toMatchObject({ code: 'invalid_base_url' });
  });

  it('blocks role assignments the models cannot do', async () => {
    await connect();
    const sol = await modelId('gpt-6.2-sol');
    const res = await app.inject({
      method: 'PUT',
      url: '/v1/settings/roles',
      payload: {
        roles: [
          { role: 'transcriber', primaryModelId: sol, backupModelId: null },
          { role: 'planner', primaryModelId: sol, backupModelId: sol },
        ],
      },
    });
    expect(res.statusCode).toBe(422);
    expect(res.json()).toMatchObject({
      code: 'capability_guard',
      errors: [
        { role: 'transcriber', problems: ["Main model gpt-6.2-sol can't do audio input"] },
        { role: 'planner', problems: ['The backup must differ from the main model'] },
      ],
    });
  });

  it('saves a workspace role override and the gateway uses it', async () => {
    await connect();
    const astra = await modelId('gpt-6.2-astra');
    const res = await app.inject({
      method: 'PUT',
      url: '/v1/settings/roles',
      payload: {
        roles: [{ role: 'extractor', primaryModelId: astra, backupModelId: null, params: { maxOutputTokens: 800 } }],
      },
    });
    expect(res.statusCode).toBe(200);
    const profile = await store.resolveProfile(DEFAULT_TENANT_ID, 'extractor');
    expect(profile).toMatchObject({ primary: { modelId: 'gpt-6.2-astra' }, params: { maxOutputTokens: 800 } });
  });

  it('prices a platform model through a workspace copy, and meters spend against the budget', async () => {
    await connect();
    const sol = await modelId('gpt-6.2-sol');
    const priced = await app.inject({
      method: 'PATCH',
      url: `/v1/settings/models/${sol}`,
      payload: { priceInPerMTok: 2, priceOutPerMTok: 8 },
    });
    expect(priced.json()).toMatchObject({ scope: 'workspace', unpriced: false, priceInPerMTok: 2 });
    expect((await roles()).find((r) => r.role === 'planner')!.primaryModelId).toBe(priced.json<{ id: string }>().id);

    const ctx = { tenantId: DEFAULT_TENANT_ID, projectId: null, step: 'plan_scene', requestId: 'r1' };
    const out = await gateway.generateText('planner', ctx, { system: 's', messages: [{ role: 'user', content: 'u' }] });
    expect(out.costUsd).toBeCloseTo(2.8);
    const usage = await db.usageEvent.findFirstOrThrow({ where: { tenantId: DEFAULT_TENANT_ID } });
    expect(usage).toMatchObject({ step: 'plan_scene', role: 'planner', modelId: 'gpt-6.2-sol' });
    expect(usage.costUsd.toNumber()).toBeCloseTo(2.8);

    const budget = await app.inject({ method: 'GET', url: '/v1/settings/budget' });
    expect(budget.json<{ spend: { monthUsd: number } }>().spend.monthUsd).toBeCloseTo(2.8);

    await app.inject({
      method: 'PUT',
      url: '/v1/settings/budget',
      payload: { monthlyUsd: 2, alertPercent: 80, perProjectUsd: 1 },
    });
    await expect(
      gateway.generateText('planner', ctx, { system: 's', messages: [{ role: 'user', content: 'u' }] }),
    ).rejects.toMatchObject({
      kind: 'budget_exceeded',
    });
  });

  it('adds concurrent spend without losing any', async () => {
    const ctx = {
      tenantId: DEFAULT_TENANT_ID,
      projectId: '11111111-1111-4111-8111-111111111111',
      step: 'x',
      requestId: 'r',
    };
    await Promise.all(Array.from({ length: 25 }, () => store.add(ctx, 0.01)));
    const rows = await db.spendCounter.findMany({ where: { tenantId: DEFAULT_TENANT_ID } });
    expect(rows.map((r) => r.spentUsd.toNumber())).toEqual([0.25, 0.25]);
  });

  it('validates defaults and budget', async () => {
    const d = await app.inject({ method: 'GET', url: '/v1/settings/defaults' });
    const bad = await app.inject({
      method: 'PUT',
      url: '/v1/settings/defaults',
      payload: { ...d.json<{ defaults: object }>().defaults, shotMinSec: 8, shotMaxSec: 6 },
    });
    expect(bad.statusCode).toBe(422);
    expect(bad.json<{ errors: Array<{ path: string }> }>().errors[0]?.path).toBe('shotMinSec');

    const b = await app.inject({
      method: 'PUT',
      url: '/v1/settings/budget',
      payload: { monthlyUsd: 5, alertPercent: 80, perProjectUsd: 9 },
    });
    expect(b.statusCode).toBe(422);
  });

  it('pauses, tests and disconnects a provider', async () => {
    await connect();
    await app.inject({ method: 'PATCH', url: '/v1/settings/providers/openai', payload: { paused: true } });
    expect((await roles())[0]?.problems).toContain('OpenAI is paused');
    expect(await store.resolveProfile(DEFAULT_TENANT_ID, 'planner')).toBeNull();

    const test = await app.inject({ method: 'POST', url: '/v1/settings/providers/openai/test' });
    expect(test.json()).toMatchObject({ ok: true, checkedModel: 'gpt-6.2-sol', provider: { status: 'paused' } });

    await app.inject({ method: 'PATCH', url: '/v1/settings/providers/openai', payload: { paused: false } });
    const all = await app.inject({ method: 'POST', url: '/v1/settings/roles/test' });
    const body = all.json<{ ok: boolean; roles: Array<{ role: string; ok: boolean }> }>();
    expect(body.roles.filter((r) => !r.ok).map((r) => r.role)).toEqual(['transcriber', ...IMAGE_ROLES]);

    const del = await app.inject({ method: 'DELETE', url: '/v1/settings/providers/openai' });
    expect(del.statusCode).toBe(204);
    expect(await db.providerConnection.count()).toBe(0);
  });

  it('runs maintenance safely more than once', async () => {
    await ensureUsagePartitions(db);
    await ensureUsagePartitions(db);
    await db.idempotencyKey.create({
      data: { tenantId: DEFAULT_TENANT_ID, key: 'k1', requestHash: 'h', expiresAt: new Date(Date.now() - 1000) },
    });
    expect(await deleteExpiredIdempotencyKeys(db)).toBe(1);
  });
});
