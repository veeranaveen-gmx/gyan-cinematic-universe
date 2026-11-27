import { z } from 'zod';
import { IsoDate, NonEmpty, ShotRef, Uuid } from './common.js';
import { AgentRole, Provider } from './settings.js';

/** The brief's usage-log columns, in order (KICKOFF.md section 7). */
export const USAGE_CSV_COLUMNS = [
  'time',
  'shot_id',
  'step',
  'model',
  'input_tokens',
  'output_tokens',
  'images',
  'gpu_seconds',
  'cost_usd',
  'note',
] as const;

export const UsageEvent = z.object({
  tenantId: Uuid,
  projectId: Uuid.nullable(),
  shotId: ShotRef.nullable(),
  step: NonEmpty,
  role: AgentRole.nullable(),
  provider: Provider,
  modelId: NonEmpty,
  inputTokens: z.number().int().min(0),
  cachedInputTokens: z.number().int().min(0).default(0),
  outputTokens: z.number().int().min(0),
  images: z.number().int().min(0).default(0),
  gpuSeconds: z.number().min(0).default(0),
  costUsd: z.number().min(0),
  latencyMs: z.number().int().min(0),
  note: z.string().default(''),
  createdAt: IsoDate,
});
export type UsageEvent = z.infer<typeof UsageEvent>;
