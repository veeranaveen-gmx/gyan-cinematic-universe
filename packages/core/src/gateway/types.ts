import type { AgentRole, Capability, Provider } from '@gcu/shared';

/** Decrypted connection details for one provider. Lives only in memory for the length of a call. */
export interface ProviderConnection {
  apiKey: string | null;
  baseUrl: string | null;
}

/** An image given to a model, with the words that introduce it ("Reference: Theo", "Panel S03_SH02"). */
export interface ImageInput {
  label: string;
  mimeType: string;
  data: Uint8Array;
}

export interface ChatMessage {
  role: 'user' | 'assistant';
  content: string;
  /** Images shown with a user message, each introduced by its label. Needs a model with the `vision` capability. */
  images?: readonly ImageInput[];
  /** Audio played with a user message, each introduced by its label. Needs a model with the `audio` capability. */
  audio?: readonly ImageInput[];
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
  /** Transcription billed by duration; for speech, the seconds produced. */
  audioSeconds: number;
  /** Part of outputTokens spent on drawn images, billed at the image output price. */
  imageOutputTokens: number;
  /** Part of inputTokens that were reference images, billed at the image input price when the model has one. */
  imageInputTokens: number;
  /** Images returned by the call. */
  images: number;
}

export const ZERO_USAGE: Usage = {
  inputTokens: 0,
  cachedInputTokens: 0,
  outputTokens: 0,
  reasoningTokens: 0,
  gpuSeconds: 0,
  audioSeconds: 0,
  imageOutputTokens: 0,
  imageInputTokens: 0,
  images: 0,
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

export type ImageSize = '1K' | '2K' | '4K';

export interface ImageRequest {
  model: string;
  system: string;
  prompt: string;
  /** Reference images attached to the request (approved character and location sheets, the panel to follow). */
  references: readonly ImageInput[];
  /** e.g. "16:9", "2:3". */
  aspectRatio: string;
  size: ImageSize;
  signal: AbortSignal;
}

export interface GeneratedImage {
  mimeType: string;
  data: Uint8Array;
}

export interface ImageResult {
  images: GeneratedImage[];
  /** Any words the model returned with the image. */
  text: string;
  finish: FinishReason;
  servedModel: string;
  usage: Usage;
  requestId: string | null;
}

/** One line of speech. `text` is read exactly as written; `style` directs how (emotion, intensity, pace). */
export interface SpeechRequest {
  model: string;
  text: string;
  style: string;
  /** A preset voice name, or a designed or replicated voice's ID. */
  voice: string;
  signal: AbortSignal;
}

export interface SpeechResult {
  /** Usually a WAV file (16-bit PCM, 24 kHz, mono). */
  audio: Uint8Array;
  mimeType: string;
  finish: FinishReason;
  servedModel: string;
  usage: Usage;
  requestId: string | null;
}

export interface AudioInputFile {
  mimeType: string;
  data: Uint8Array;
}

/** A custom voice: designed from a written description, or replicated from a recording plus the speaker's consent. */
export type VoiceCreateRequest = {
  model: string;
  displayName: string;
  signal: AbortSignal;
} & (
  { kind: 'designed'; description: string } | { kind: 'replicated'; source: AudioInputFile; consent: AudioInputFile }
);

export interface VoiceCreated {
  /** Used as `voice` in a SpeechRequest. */
  voiceId: string;
  /** A short sample the provider returns with a designed voice. */
  sample: AudioInputFile | null;
  finish: FinishReason;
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
  /** True when `generate` sends the images attached to messages; others refuse such requests. */
  readonly imageInput?: boolean;
  listModels(conn: ProviderConnection, signal: AbortSignal): Promise<DiscoveredModel[]>;
  generate(conn: ProviderConnection, req: AdapterRequest): Promise<AdapterResult>;
  transcribe?(conn: ProviderConnection, req: TranscribeRequest): Promise<TranscribeResult>;
  generateImage?(conn: ProviderConnection, req: ImageRequest): Promise<ImageResult>;
  speak?(conn: ProviderConnection, req: SpeechRequest): Promise<SpeechResult>;
  createVoice?(conn: ProviderConnection, req: VoiceCreateRequest): Promise<VoiceCreated>;
}

/** Prices in USD. A null price means unknown; the call is still metered but marked unpriced. */
export interface ModelPricing {
  inPerMTok: number | null;
  cachedInPerMTok: number | null;
  outPerMTok: number | null;
  gpuSecond: number | null;
  /** Image output tokens; null bills drawn images as unpriced. */
  imageOutPerMTok: number | null;
  /** Image input tokens (reference images); null bills them at the normal input price. */
  imageInPerMTok?: number | null;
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
