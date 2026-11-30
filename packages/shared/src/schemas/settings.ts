import { z } from 'zod';
import { HexColor, IsoDate, NonEmpty } from './common.js';

export const Provider = z.enum(['openai', 'anthropic', 'gemini', 'ollama', 'vertex']);
export type Provider = z.infer<typeof Provider>;

/**
 * `image`: the model draws images. `vision`: the model reads images given to it. `audio`: the model listens to audio.
 * `tts`: the model speaks (text in, audio out).
 */
export const Capability = z.enum(['text', 'json', 'audio', 'image', 'vision', 'tts']);
export type Capability = z.infer<typeof Capability>;

export const AgentRole = z.enum([
  'story_partner',
  'story_editor',
  'interviewer',
  'planner',
  'extractor',
  'transcriber',
  // Track 02: characters, locations and shot images.
  'storyboarder',
  'illustrator',
  'vision_reviewer',
  // Track 03: voices.
  'voice_actor',
  'audio_reviewer',
]);
export type AgentRole = z.infer<typeof AgentRole>;

/** What a model must be able to do to fill each role (the capability guard, KICKOFF.md section 6). */
export const ROLE_NEEDS: Record<AgentRole, readonly Capability[]> = {
  story_partner: ['text', 'json'],
  story_editor: ['text'],
  interviewer: ['text', 'json'],
  planner: ['text', 'json'],
  extractor: ['text', 'json'],
  transcriber: ['audio'],
  storyboarder: ['image'],
  illustrator: ['image'],
  vision_reviewer: ['text', 'json', 'vision'],
  voice_actor: ['tts'],
  audio_reviewer: ['text', 'json', 'audio'],
};

export function missingCapabilities(role: AgentRole, capabilities: readonly Capability[]): Capability[] {
  return ROLE_NEEDS[role].filter((c) => !capabilities.includes(c));
}

export const ModelRef = z.object({ provider: Provider, modelId: NonEmpty });
export type ModelRef = z.infer<typeof ModelRef>;

const Price = z.number().min(0).nullable();

export const ModelInfo = z.object({
  provider: Provider,
  modelId: NonEmpty,
  capabilities: z.array(Capability).min(1),
  contextTokens: z.number().int().positive().nullable().default(null),
  maxOutputTokens: z.number().int().positive().nullable().default(null),
  priceInPerMTok: Price.default(null),
  priceCachedInPerMTok: Price.default(null),
  priceOutPerMTok: Price.default(null),
  gpuSecondPrice: Price.default(null),
  /** Image output tokens (Gemini image models bill drawn images as tokens at their own rate). */
  priceImageOutPerMTok: Price.default(null),
  enabled: z.boolean().default(true),
});
export type ModelInfo = z.infer<typeof ModelInfo>;

/** What the browser may see about a provider connection. There is deliberately no key field. */
export const ProviderConnectionView = z.object({
  provider: Provider,
  status: z.enum(['connected', 'paused', 'error']),
  keyLast4: z.string().length(4).nullable(),
  baseUrl: z.string().url().nullable(),
  lastTestedAt: IsoDate.nullable(),
  lastError: z.string().nullable(),
});
export type ProviderConnectionView = z.infer<typeof ProviderConnectionView>;

export const CallParams = z.object({
  maxOutputTokens: z.number().int().positive().optional(),
  temperature: z.number().min(0).max(2).optional(),
  reasoningEffort: z.enum(['low', 'medium', 'high']).optional(),
});

export const AgentProfile = z
  .object({
    role: AgentRole,
    primaryModel: ModelRef,
    backupModel: ModelRef.nullable(),
    params: CallParams.default({}),
    promptVersion: NonEmpty,
  })
  .refine(
    (p) =>
      !p.backupModel ||
      p.backupModel.provider !== p.primaryModel.provider ||
      p.backupModel.modelId !== p.primaryModel.modelId,
    { message: 'the backup model must differ from the main model', path: ['backupModel'] },
  );
export type AgentProfile = z.infer<typeof AgentProfile>;

export const FORMATS = ['16:9 · 24 fps', '2.39:1 · 24 fps', '9:16 · 30 fps', '1:1 · 24 fps'] as const;

export const WorkspaceDefaults = z
  .object({
    format: z.enum(FORMATS),
    detail: z.enum(['core', 'extended']),
    shotMinSec: z.number().int().min(1).max(15),
    shotMaxSec: z.number().int().min(2).max(20),
    language: NonEmpty,
    storyTurns: z.number().int().min(1).max(12),
    intentTurns: z.number().int().min(1).max(15),
    chipsPerQuestion: z.union([z.literal(2), z.literal(3)]),
    autoRetries: z.number().int().min(0).max(2),
    paper: z.enum(['A4 landscape', 'US Letter landscape']),
    extendedAppendix: z.boolean(),
    approvedFooter: z.boolean(),
  })
  .refine((d) => d.shotMinSec < d.shotMaxSec, {
    message: 'the shortest shot must be shorter than the longest',
    path: ['shotMinSec'],
  });
export type WorkspaceDefaults = z.infer<typeof WorkspaceDefaults>;

export const RECOMMENDED_DEFAULTS: WorkspaceDefaults = {
  format: '16:9 · 24 fps',
  detail: 'core',
  shotMinSec: 3,
  shotMaxSec: 6,
  language: 'English',
  storyTurns: 6,
  intentTurns: 10,
  chipsPerQuestion: 3,
  autoRetries: 2,
  paper: 'A4 landscape',
  extendedAppendix: false,
  approvedFooter: true,
};

export const Budget = z
  .object({
    monthlyUsd: z.number().positive(),
    alertPercent: z.number().int().min(1).max(100),
    perProjectUsd: z.number().positive(),
  })
  .refine((b) => b.perProjectUsd <= b.monthlyUsd, {
    message: 'the per-project limit cannot exceed the monthly limit',
    path: ['perProjectUsd'],
  });
export type Budget = z.infer<typeof Budget>;

export const RECOMMENDED_BUDGET: Budget = { monthlyUsd: 15, alertPercent: 80, perProjectUsd: 1 };

export const UserProfile = z.object({
  displayName: NonEmpty.max(80),
  jobTitle: z.string().trim().max(80).default(''),
  avatarColor: HexColor,
  timeZone: NonEmpty,
});
export type UserProfile = z.infer<typeof UserProfile>;
