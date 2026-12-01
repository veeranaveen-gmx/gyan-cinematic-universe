import { afterAll, describe, expect, inject, it } from 'vitest';
import { Budget, WorkspaceDefaults } from '@gcu/shared';
import { createDb } from './client.js';
import { seedDatabase } from './seed.js';
import { DEFAULT_TENANT_ID, inTenant } from './workspace.js';

const url = inject('testDatabaseUrl');

describe.skipIf(!url)('database', () => {
  const db = createDb(url ?? 'postgresql://unused');
  afterAll(() => db.$disconnect());

  it('seeds idempotently', async () => {
    await seedDatabase(db);
    await seedDatabase(db);
    expect(await db.tenant.count()).toBe(1);
    expect(await db.user.count()).toBe(1);
    // The seed's 2 OpenAI models and 6 roles, the Vertex image catalogue's 3 models and 3 roles, and the voice
    // catalogue's 2 models and 2 roles, and GPT-Image-2.6 Sunburst (it takes over two image roles, adding none).
    expect(await db.model.count({ where: { tenantId: null } })).toBe(8);
    expect(await db.agentProfile.count({ where: { tenantId: null } })).toBe(11);

    const settings = await db.workspaceSettings.findUniqueOrThrow({ where: { tenantId: DEFAULT_TENANT_ID } });
    expect(WorkspaceDefaults.parse(settings.defaults).shotMaxSec).toBe(6);
    expect(Budget.parse(settings.budget).monthlyUsd).toBe(15);

    const transcriber = await db.agentProfile.findFirstOrThrow({
      where: { tenantId: null, role: 'transcriber' },
      include: { primaryModel: true },
    });
    expect(transcriber.primaryModel.modelId).toBe('gpt-transcribe');
  });

  it('keeps global models unique even though tenant_id is NULL', async () => {
    await expect(
      db.model.create({ data: { provider: 'openai', modelId: 'gpt-6.2-sol', capabilities: ['text'] } }),
    ).rejects.toThrow();
  });

  it('stores usage events in monthly partitions, with a default partition for anything else', async () => {
    const base = {
      tenantId: DEFAULT_TENANT_ID,
      step: 'test',
      provider: 'openai' as const,
      modelId: 'gpt-6.2-sol',
      inputTokens: 10,
      outputTokens: 5,
      costUsd: '0.001',
      latencyMs: 100,
    };
    await db.usageEvent.create({ data: { ...base, createdAt: new Date() } });
    await db.usageEvent.create({ data: { ...base, createdAt: new Date('2031-01-15T00:00:00Z') } });

    const rows = await db.$queryRaw<{ partition: string }[]>`
      SELECT tableoid::regclass::text AS partition FROM usage_events ORDER BY created_at`;
    const now = new Date();
    const expected = `usage_events_y${now.getUTCFullYear()}m${String(now.getUTCMonth() + 1).padStart(2, '0')}`;
    expect(rows.map((r) => r.partition)).toEqual([expected, 'usage_events_default']);
  });

  it('creates future partitions idempotently', async () => {
    const [first] = await db.$queryRaw<{ created: number }[]>`SELECT ensure_usage_events_partitions(6) AS created`;
    const [second] = await db.$queryRaw<{ created: number }[]>`SELECT ensure_usage_events_partitions(6) AS created`;
    expect(first!.created).toBe(3);
    expect(second!.created).toBe(0);
  });

  it('enforces one row per story version and per turn sequence', async () => {
    const project = await db.project.create({
      data: {
        tenantId: DEFAULT_TENANT_ID,
        ownerId: (await db.user.findFirstOrThrow()).id,
        title: 'Test',
        entryPath: 'idea',
      },
    });
    const version = {
      tenantId: DEFAULT_TENANT_ID,
      projectId: project.id,
      version: 1,
      content: {},
      source: 'draft' as const,
    };
    await db.storyVersion.create({ data: version });
    await expect(db.storyVersion.create({ data: version })).rejects.toThrow();

    const turn = {
      tenantId: DEFAULT_TENANT_ID,
      projectId: project.id,
      flow: 'story' as const,
      seq: 0,
      kind: 'question' as const,
      payload: {},
    };
    await db.conversationTurn.create({ data: turn });
    await expect(db.conversationTurn.create({ data: turn })).rejects.toThrow();

    expect(await db.project.count({ where: inTenant(DEFAULT_TENANT_ID, { id: project.id }) })).toBe(1);
    expect(
      await db.project.count({ where: inTenant('00000000-0000-4000-8000-0000000000ff', { id: project.id }) }),
    ).toBe(0);
  });
});
