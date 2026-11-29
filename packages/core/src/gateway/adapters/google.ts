import type { Capability, Provider } from '@gcu/shared';
import { GatewayError, type GatewayErrorKind } from '../errors.js';
import { forDialect } from '../json-schema.js';
import type {
  AdapterRequest,
  ChatMessage,
  FinishReason,
  GeneratedImage,
  ImageInput,
  ImageRequest,
  Usage,
} from '../types.js';
import { ZERO_USAGE } from '../types.js';

/**
 * The generateContent wire format shared by the Gemini API (API key) and Vertex AI (service account). The two
 * differ only in address and sign-in, so each adapter supplies those and uses these helpers for everything else.
 */

const STOP = new Set(['STOP', 'FINISH_REASON_UNSPECIFIED']);
const LENGTH = new Set(['MAX_TOKENS', 'CONTINUATION']);
const FILTERED = new Set([
  'SAFETY',
  'RECITATION',
  'BLOCKLIST',
  'PROHIBITED_CONTENT',
  'SPII',
  'LANGUAGE',
  'IMAGE_SAFETY',
  'IMAGE_PROHIBITED_CONTENT',
  'IMAGE_RECITATION',
  'IMAGE_OTHER',
  'NO_IMAGE',
  'ESCALATION',
  'PUP_LIMITED_DISABLED',
]);

interface GoogleError {
  error?: { status?: string; details?: Array<{ '@type'?: string; retryDelay?: string }> };
}

export function classify(status: number, body: unknown): GatewayErrorKind | undefined {
  const s = (body as GoogleError | undefined)?.error?.status;
  if (status === 402) return 'quota';
  if (s === 'RESOURCE_EXHAUSTED' && status === 429) return 'rate_limited';
  if (s === 'UNAVAILABLE') return 'overloaded';
  if (s === 'DEADLINE_EXCEEDED') return 'timeout';
  return undefined;
}

/** Reads google.rpc.RetryInfo when present ("12s", "1.5s"). */
export function retryHint(body: unknown): number | undefined {
  const info = (body as GoogleError | undefined)?.error?.details?.find((d) => d['@type']?.endsWith('RetryInfo'));
  const match = info?.retryDelay?.match(/^([\d.]+)s$/);
  return match ? Math.round(Number(match[1]) * 1000) : undefined;
}

interface Part {
  text?: string;
  thought?: boolean;
  inlineData?: { mimeType?: string; data?: string };
}

export interface GenerateBody {
  modelVersion?: string;
  responseId?: string;
  promptFeedback?: { blockReason?: string };
  candidates?: Array<{ finishReason?: string; content?: { parts?: Part[] } }>;
  usageMetadata?: {
    promptTokenCount?: number;
    cachedContentTokenCount?: number;
    candidatesTokenCount?: number;
    thoughtsTokenCount?: number;
    toolUsePromptTokenCount?: number;
    candidatesTokensDetails?: Array<{ modality?: string; tokenCount?: number }>;
  };
}

/** Which models a Google catalogue entry can serve; null leaves it out of discovery. */
export function googleCapabilities(id: string): Capability[] | null {
  const name = id.replace(/^(models|publishers\/google\/models)\//, '');
  if (/(imagen|veo|embedding|aqa|live|robotics|computer-use|translate|omni|lyria)/.test(name)) return null;
  // Gemini TTS models speak: text in, audio out.
  if (/-tts(-|$)/.test(name)) return ['tts'];
  // Gemini image models ("…-image", "nano-banana") draw images and read the references they are given.
  if (/-image(-|$)|nano-banana/.test(name)) return ['image', 'vision'];
  if (name.includes('transcribe')) return ['audio', 'text'];
  // Gemini text models take audio and images as input as well.
  if (name.startsWith('gemini-')) return ['text', 'json', 'audio', 'vision'];
  return null;
}

export function usageFrom(body: GenerateBody, images = 0): Usage {
  const u = body.usageMetadata ?? {};
  const thoughts = u.thoughtsTokenCount ?? 0;
  const imageTokens = (u.candidatesTokensDetails ?? [])
    .filter((d) => d.modality === 'IMAGE')
    .reduce((n, d) => n + (d.tokenCount ?? 0), 0);
  return {
    ...ZERO_USAGE,
    inputTokens: (u.promptTokenCount ?? 0) + (u.toolUsePromptTokenCount ?? 0),
    cachedInputTokens: u.cachedContentTokenCount ?? 0,
    outputTokens: (u.candidatesTokenCount ?? 0) + thoughts,
    reasoningTokens: thoughts,
    imageOutputTokens: imageTokens,
    images,
  };
}

function finishOf(
  body: GenerateBody,
  provider: Provider,
  model: string,
  requestId: string | null,
): { finish: FinishReason; parts: Part[] } {
  if (body.promptFeedback?.blockReason) return { finish: 'filtered', parts: [] };
  const candidate = body.candidates?.[0];
  const reason = candidate?.finishReason ?? 'STOP';
  const parts = (candidate?.content?.parts ?? []).filter((p) => !p.thought);
  if (STOP.has(reason)) return { finish: 'stop', parts };
  if (LENGTH.has(reason)) return { finish: 'length', parts };
  if (FILTERED.has(reason)) return { finish: 'filtered', parts };
  const kind = reason === 'MALFORMED_RESPONSE' ? 'invalid_output' : 'server_error';
  throw new GatewayError(kind, `${provider} stopped with ${reason}`, { provider, model, requestId });
}

/** Text and finish reason; thought parts are never shown. */
export function interpret(
  body: GenerateBody,
  provider: Provider,
  model: string,
  requestId: string | null,
): { text: string; finish: FinishReason } {
  const { finish, parts } = finishOf(body, provider, model, requestId);
  const text = parts
    .filter((p) => typeof p.text === 'string')
    .map((p) => p.text)
    .join('');
  return { text, finish };
}

/** The drawn images of a response (interim "thought" images are skipped), plus any words. */
export function interpretImages(
  body: GenerateBody,
  provider: Provider,
  model: string,
  requestId: string | null,
): { images: GeneratedImage[]; text: string; finish: FinishReason } {
  const { finish, parts } = finishOf(body, provider, model, requestId);
  const images: GeneratedImage[] = [];
  for (const p of parts) {
    const data = p.inlineData?.data;
    const mimeType = p.inlineData?.mimeType ?? '';
    if (data && mimeType.startsWith('image/'))
      images.push({ mimeType, data: new Uint8Array(Buffer.from(data, 'base64')) });
  }
  const text = parts
    .filter((p) => typeof p.text === 'string')
    .map((p) => p.text)
    .join('');
  return { images, text, finish };
}

function imageParts(images: readonly ImageInput[] | undefined): unknown[] {
  return (images ?? []).flatMap((img) => [
    { text: img.label },
    { inlineData: { mimeType: img.mimeType, data: Buffer.from(img.data).toString('base64') } },
  ]);
}

function contentOf(m: ChatMessage): unknown {
  return {
    role: m.role === 'assistant' ? 'model' : 'user',
    // Images come first, each after its label, so the question that follows can refer to them by name.
    parts: [
      ...imageParts(m.role === 'user' ? m.images : undefined),
      ...imageParts(m.role === 'user' ? m.audio : undefined),
      { text: m.content },
    ],
  };
}

export function textBody(req: AdapterRequest): unknown {
  return {
    systemInstruction: { parts: [{ text: req.system }] },
    contents: req.messages.map(contentOf),
    generationConfig: {
      maxOutputTokens: req.params.maxOutputTokens,
      ...(req.params.temperature !== undefined ? { temperature: req.params.temperature } : {}),
      ...(req.params.reasoningEffort
        ? { thinkingConfig: { thinkingLevel: req.params.reasoningEffort, includeThoughts: false } }
        : {}),
      ...(req.structured
        ? { responseMimeType: 'application/json', responseJsonSchema: forDialect(req.structured.schema, 'gemini') }
        : {}),
    },
  };
}

export function imageBody(req: ImageRequest): unknown {
  return {
    ...(req.system ? { systemInstruction: { parts: [{ text: req.system }] } } : {}),
    contents: [{ role: 'user', parts: [...imageParts(req.references), { text: req.prompt }] }],
    generationConfig: {
      responseModalities: ['TEXT', 'IMAGE'],
      imageConfig: { aspectRatio: req.aspectRatio, imageSize: req.size },
    },
  };
}

/** A speech request: the words exactly as written, the direction in speechMetadata.style, never read aloud. */
export function speechBody(req: { text: string; style: string; voice: string }): unknown {
  return {
    contents: [
      {
        role: 'user',
        parts: [{ text: req.text, ...(req.style ? { speechMetadata: { style: req.style } } : {}) }],
      },
    ],
    generationConfig: {
      responseModalities: ['AUDIO'],
      speechConfig: { voiceConfig: { voice: req.voice } },
    },
  };
}

/** The audio of a speech response; thought parts are skipped. */
export function interpretAudio(
  body: GenerateBody,
  provider: Provider,
  model: string,
  requestId: string | null,
): { audio: Uint8Array | null; mimeType: string; finish: FinishReason } {
  const { finish, parts } = finishOf(body, provider, model, requestId);
  for (const p of parts) {
    const data = p.inlineData?.data;
    const mimeType = p.inlineData?.mimeType ?? '';
    if (data && mimeType.startsWith('audio/')) {
      return { audio: new Uint8Array(Buffer.from(data, 'base64')), mimeType, finish };
    }
  }
  return { audio: null, mimeType: '', finish };
}
