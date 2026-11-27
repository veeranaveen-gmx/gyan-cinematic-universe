import type { AgentRole, Capability, Provider } from '@gcu/shared';

/** Decrypted connection details for one provider. Lives only in memory for the length of a call. */
export interface ProviderConnection {
  apiKey: string | null;
  baseUrl: string | null;
}

export interface ChatMessage {
  role: 'user' | 'assistant';
  content: string;
}

export type ReasoningEffort = 'low' | 'medium' | 'high';

export interface CallSettings {
  maxOutputTokens: number;
  temperature?: number;
  reasoningEffort?: ReasoningEffort;
}

export type JsonSchema = Record<string, unknown>;

export interface StructuredOutput {
  /** Letters, digits, _ and - only; some providers show it to the model. */
  name: string;
  schema: JsonSchema;
}

export interface AdapterRequest {
  model: string;
  system: string;
  messages: readonly ChatMessage[];
  params: CallSettings;
  structured?: StructuredOutput;
  signal: AbortSignal;
}

export interface Usage {
  /** All prompt tokens, cached ones included. */
  inputTokens: number;
  cachedInputTokens: number;
  /** All generated tokens, reasoning included. */
  outputTokens: number;
  reasoningTokens: number;
  /** Local models only: wall-clock seconds the model spent on the call. */
  gpuSeconds: number;
  /** Transcription billed by duration. */
  audioSeconds: number;
}

export const ZERO_USAGE: Usage = {
  inputTokens: 0,
  cachedInputTokens: 0,
  outputTokens: 0,
  reasoningTokens: 0,
  gpuSeconds: 0,
  audioSeconds: 0,
};

export type FinishReason = 'stop' | 'length' | 'refusal' | 'filtered';

export interface AdapterResult {
  text: string;
  finish: FinishReason;
  /** The model that actually answered; can differ from the request after a provider-side fallback. */
  servedModel: string;
  usage: Usage;
  requestId: string | null;
}

export interface TranscribeRequest {
  model: string;
  audio: Uint8Array;
  mimeType: string;
  fileName: string;
  language?: string;
  signal: AbortSignal;
}

export interface TranscribeResult {
  text: string;
  servedModel: string;
  usage: Usage;
  requestId: string | null;
}

export interface DiscoveredModel {
  modelId: string;
  displayName: string;
  capabilities: Capability[];
  contextTokens: number | null;
  maxOutputTokens: number | null;
}

/** One provider's API behind a common shape. Adapters hold no state between calls and never retry. */
export interface ProviderAdapter {
  readonly provider: Provider;
  listModels(conn: ProviderConnection, signal: AbortSignal): Promise<DiscoveredModel[]>;
  generate(conn: ProviderConnection, req: AdapterRequest): Promise<AdapterResult>;
  transcribe?(conn: ProviderConnection, req: TranscribeRequest): Promise<TranscribeResult>;
}

/** Prices in USD. A null price means unknown; the call is still metered but marked unpriced. */
export interface ModelPricing {
  inPerMTok: number | null;
  cachedInPerMTok: number | null;
  outPerMTok: number | null;
  gpuSecond: number | null;
}

export interface ResolvedModel {
  /** Row id in `models`. */
  id: string;
  provider: Provider;
  modelId: string;
  capabilities: readonly Capability[];
  maxOutputTokens: number | null;
  pricing: ModelPricing;
  connection: ProviderConnection;
}

export interface ResolvedProfile {
  role: AgentRole;
  primary: ResolvedModel;
  backup: ResolvedModel | null;
  params: Partial<CallSettings>;
  promptVersion: string;
}

/** Who and what a call is for. Every metered row carries these. */
export interface CallContext {
  tenantId: string;
  projectId: string | null;
  /** Pipeline step for the usage log, e.g. `story_turn`, `plan_scene`. */
  step: string;
  shotId?: string | null;
  requestId: string;
  signal?: AbortSignal;
}
