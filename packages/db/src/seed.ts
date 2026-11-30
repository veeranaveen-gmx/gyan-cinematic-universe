import {
  AgentProfile as AgentProfileSchema,
  Budget,
  RECOMMENDED_BUDGET,
  RECOMMENDED_DEFAULTS,
  WorkspaceDefaults,
} from '@gcu/shared';
import type { AgentRole, Capability } from '@gcu/shared';
import type { Db } from './client.js';
import { DEFAULT_OWNER_ID, DEFAULT_TENANT_ID } from './workspace.js';

/**
 * Global models seeded for the OpenAI key that exists today, with their published prices (USD per million tokens);
 * a workspace can override them in Settings. gpt-transcribe is billed per minute and has no token price.
 */
const SEED_MODELS: {
  modelId: string;
  capabilities: Capability[];
  price?: { in: number; cachedIn: number; out: number };
}[] = [
  { modelId: 'gpt-6.2-sol', capabilities: ['text', 'json'], price: { in: 2, cachedIn: 0.1, out: 10 } },
  { modelId: 'gpt-transcribe', capabilities: ['audio'] },
];

/**
 * The "OpenAI only" preset (KICKOFF.md section 6) for the text and audio roles. The image roles (storyboarder,
 * illustrator, vision_reviewer) and voice roles (voice_actor, audio_reviewer) get their Vertex AI defaults from the
 * 20261129000100_vertex_catalog and 20261129020100_voice_catalog migrations.
 */
type TextRole = Exclude<
  AgentRole,
  'storyboarder' | 'illustrator' | 'vision_reviewer' | 'voice_actor' | 'audio_reviewer'
>;
const SEED_ROLES: Record<TextRole, string> = {
  story_partner: 'gpt-6.2-sol',
  story_editor: 'gpt-6.2-sol',
  interviewer: 'gpt-6.2-sol',
  planner: 'gpt-6.2-sol',
  extractor: 'gpt-6.2-sol',
  transcriber: 'gpt-transcribe',
};

export interface SeedSummary {
  tenantId: string;
  ownerId: string;
  models: number;
  roles: number;
}

/** Idempotent: running it again changes nothing that a person has edited since. */
export async function seedDatabase(db: Db): Promise<SeedSummary> {
  const defaults = WorkspaceDefaults.parse(RECOMMENDED_DEFAULTS);
  const budget = Budget.parse(RECOMMENDED_BUDGET);

  return db.$transaction(
    async (tx) => {
      await tx.tenant.upsert({
        where: { id: DEFAULT_TENANT_ID },
        create: { id: DEFAULT_TENANT_ID, name: 'My workspace' },
        update: {},
      });
      await tx.user.upsert({
        where: { id: DEFAULT_OWNER_ID },
        create: {
          id: DEFAULT_OWNER_ID,
          tenantId: DEFAULT_TENANT_ID,
          email: 'owner@workspace.local',
          role: 'owner',
          displayName: 'Workspace owner',
          timeZone: 'UTC',
        },
        update: {},
      });
      await tx.workspaceSettings.upsert({
        where: { tenantId: DEFAULT_TENANT_ID },
        create: { tenantId: DEFAULT_TENANT_ID, defaults, budget },
        update: {},
      });

      const modelIds = new Map<string, string>();
      for (const m of SEED_MODELS) {
        const existing = await tx.model.findFirst({
          where: { tenantId: null, provider: 'openai', modelId: m.modelId },
        });
        const row =
          existing ??
          (await tx.model.create({
            data: {
              provider: 'openai',
              modelId: m.modelId,
              capabilities: m.capabilities,
              ...(m.price
                ? { priceInPerMtok: m.price.in, priceCachedInPerMtok: m.price.cachedIn, priceOutPerMtok: m.price.out }
                : {}),
            },
          }));
        modelIds.set(m.modelId, row.id);
      }

      for (const [role, modelId] of Object.entries(SEED_ROLES) as [AgentRole, string][]) {
        AgentProfileSchema.parse({
          role,
          primaryModel: { provider: 'openai', modelId },
          backupModel: null,
          promptVersion: 'v1',
        });
        const existing = await tx.agentProfile.findFirst({ where: { tenantId: null, role } });
        if (!existing) {
          await tx.agentProfile.create({ data: { role, primaryModelId: modelIds.get(modelId)!, promptVersion: 'v1' } });
        }
      }

      return {
        tenantId: DEFAULT_TENANT_ID,
        ownerId: DEFAULT_OWNER_ID,
        models: SEED_MODELS.length,
        roles: Object.keys(SEED_ROLES).length,
      };
      // About 15 round trips: allow for running it from a laptop against a distant database, not just from the VM.
    },
    { maxWait: 10_000, timeout: 60_000 },
  );
}
