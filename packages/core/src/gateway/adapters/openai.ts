import type { Capability } from '@gcu/shared';
import { GatewayError, type GatewayErrorKind } from '../errors.js';
import { forDialect } from '../json-schema.js';
import type {
  AdapterRequest,
  AdapterResult,
  DiscoveredModel,
  FinishReason,
  ImageRequest,
  ImageResult,
  ImageSize,
  ProviderAdapter,
  ProviderConnection,
  TranscribeRequest,
  TranscribeResult,
} from '../types.js';
import { ZERO_USAGE } from '../types.js';
import { http, requireKey, trimSlash } from './http.js';

const DEFAULT_BASE_URL = 'https://api.openai.com/v1';
/** The transcription endpoint's per-file limit. Longer audio is split before it reaches the gateway. */
export const OPENAI_MAX_AUDIO_BYTES = 25 * 1024 * 1024;

/** 429s that mean money or quota ran out: waiting will not help. */
const QUOTA_CODES = new Set([
  'insufficient_quota',
  'credit_balance_exhausted',
  'organization_spend_limit_exceeded',
  'project_spend_limit_exceeded',
  'organization_usage_limit_exceeded',
]);

interface OpenAiError {
  error?: { code?: string | null; type?: string | null };
}

function classify(status: number, body: unknown): GatewayErrorKind | undefined {
  const { code, type } = (body as OpenAiError | undefined)?.error ?? {};
  // Image safety blocks: retrying the same request, or sending it to another model, must not get round them.
  if (code === 'moderation_blocked' || type === 'image_generation_user_error') return 'filtered';
  if (status === 429 && (QUOTA_CODES.has(code ?? '') || QUOTA_CODES.has(type ?? ''))) return 'quota';
  if (code === 'server_is_overloaded') return 'overloaded';
  if (code === 'model_not_found') return 'not_found';
  return undefined;
}

interface ResponsesBody {
  id?: string;
  model?: string;
  status?: string;
  error?: { message?: string } | null;
  incomplete_details?: { reason?: string } | null;
  output?: Array<{ type: string; content?: Array<{ type: string; text?: string; refusal?: string }> }>;
  usage?: {
    input_tokens?: number;
    input_tokens_details?: { cached_tokens?: number };
    output_tokens?: number;
    output_tokens_details?: { reasoning_tokens?: number };
  };
}

interface TranscriptionBody {
  text?: string;
  usage?: { type: 'tokens'; input_tokens?: number; output_tokens?: number } | { type: 'duration'; seconds?: number };
}

function base(conn: ProviderConnection): string {
  return trimSlash(conn.baseUrl ?? DEFAULT_BASE_URL);
}

function authHeaders(conn: ProviderConnection, model: string): Record<string, string> {
  return { authorization: `Bearer ${requireKey('openai', model, conn.apiKey)}` };
}

const SKIP_MODEL = /(tts|embedding|dall-e|moderation|realtime|search|computer-use|sora|babbage|davinci)/;

/** The models endpoint lists no capabilities, so they are read from the ID. Admins can correct them in Settings. */
export function openAiCapabilities(id: string): Capability[] | null {
  if (/transcribe|^whisper/.test(id)) return ['audio'];
  // GPT Image models draw, and read reference images through the edits endpoint.
  if (/^gpt-image-/.test(id)) return ['image', 'vision'];
  if (/image/.test(id)) return null;
  if (SKIP_MODEL.test(id)) return null;
  if (/^(gpt-|o\d|chatgpt-)/.test(id)) return ['text', 'json'];
  return null;
}

interface ImagesBody {
  data?: Array<{ b64_json?: string; revised_prompt?: string }>;
  usage?: {
    input_tokens?: number;
    input_tokens_details?: { text_tokens?: number; image_tokens?: number };
    output_tokens?: number;
    output_tokens_details?: { text_tokens?: number; image_tokens?: number };
  };
}

/** The Images API takes up to 16 input images; the first ones are the most specific (characters, then the panel). */
export const OPENAI_MAX_IMAGE_INPUTS = 16;

/** Target pixel counts for the gateway's size classes: about 1 MP, 2.4 MP (2K) and 8.3 MP (4K, the API's ceiling). */
const SIZE_PIXELS: Record<ImageSize, number> = { '1K': 1_048_576, '2K': 2_359_296, '4K': 8_294_400 };
const MIN_PIXELS = 655_360;
const MAX_PIXELS = 8_294_400;
const MAX_EDGE = 3840;

/**
 * "16:9" at "2K" → "2048x1152". GPT Image takes any WIDTHxHEIGHT with both edges multiples of 16, a ratio between
 * 1:3 and 3:1, edges up to 3840 and between 655,360 and 8,294,400 pixels in all; this picks the closest legal size.
 */
export function openAiImageSize(aspectRatio: string, size: ImageSize): string {
  const [a, b] = aspectRatio.split(':').map(Number);
  let ratio = a && b && Number.isFinite(a / b) ? a / b : 1;
  ratio = Math.min(3, Math.max(1 / 3, ratio));
  const target = SIZE_PIXELS[size] ?? SIZE_PIXELS['1K'];
  const snap = (n: number) => Math.max(16, Math.round(n / 16) * 16);
  let w = Math.min(MAX_EDGE, snap(Math.sqrt(target * ratio)));
  let h = Math.min(MAX_EDGE, snap(w / ratio));
  while (w * h > MAX_PIXELS) {
    w -= 16;
    h = Math.min(MAX_EDGE, snap(w / ratio));
  }
  while (w * h < MIN_PIXELS) {
    w += 16;
    h = Math.min(MAX_EDGE, snap(w / ratio));
  }
  // Rounding to 16 can tip a 3:1 frame just past the limit; shrink the long edge back inside it.
  while (w > 3 * h) w -= 16;
  while (h > 3 * w) h -= 16;
  return `${w}x${h}`;
}

/** The Images API has no system message, and no labels on input images: both are written into the prompt. */
export function openAiImagePrompt(req: Pick<ImageRequest, 'system' | 'prompt' | 'references'>): string {
  const refs = req.references.slice(0, OPENAI_MAX_IMAGE_INPUTS);
  const list = refs.length
    ? `\n\nInput images, in order:\n${refs.map((r, i) => `${i + 1}. ${r.label}`).join('\n')}`
    : '';
  return `${req.system.trim()}${list}\n\n${req.prompt.trim()}`;
}

function extensionOf(mimeType: string): string {
  if (mimeType === 'image/jpeg') return 'jpg';
  if (mimeType === 'image/webp') return 'webp';
  return 'png';
}

export const openAiAdapter: ProviderAdapter = {
  provider: 'openai',

  async listModels(conn, signal) {
    const { data } = await http<{ data?: Array<{ id: string }> }>({
      provider: 'openai',
      model: '*',
      url: `${base(conn)}/models`,
      headers: authHeaders(conn, '*'),
      signal,
      classify,
    });
    const out: DiscoveredModel[] = [];
    for (const m of data.data ?? []) {
      const capabilities = openAiCapabilities(m.id);
      if (capabilities) {
        out.push({ modelId: m.id, displayName: m.id, capabilities, contextTokens: null, maxOutputTokens: null });
      }
    }
    return out.sort((a, b) => a.modelId.localeCompare(b.modelId));
  },

  async generate(conn, req: AdapterRequest): Promise<AdapterResult> {
    const body = {
      model: req.model,
      // A developer message rather than `instructions`, so the system prompt is part of the cacheable prefix.
      input: [
        { role: 'developer', content: req.system },
        ...req.messages.map((m) => ({ role: m.role, content: m.content })),
      ],
      max_output_tokens: req.params.maxOutputTokens,
      store: false,
      ...(req.params.reasoningEffort ? { reasoning: { effort: req.params.reasoningEffort } } : {}),
      ...(req.params.temperature !== undefined ? { temperature: req.params.temperature } : {}),
      ...(req.structured
        ? {
            text: {
              format: {
                type: 'json_schema',
                name: req.structured.name,
                strict: true,
                schema: forDialect(req.structured.schema, 'openai'),
              },
            },
          }
        : {}),
    };
    const { data, requestId } = await http<ResponsesBody>({
      provider: 'openai',
      model: req.model,
      url: `${base(conn)}/responses`,
      headers: authHeaders(conn, req.model),
      body,
      signal: req.signal,
      classify,
    });

    if (data.status === 'failed' || data.status === 'cancelled') {
      throw new GatewayError('server_error', `openai response ${data.status}: ${data.error?.message ?? 'no details'}`, {
        provider: 'openai',
        model: req.model,
        requestId,
      });
    }

    let text = '';
    let refused = false;
    for (const item of data.output ?? []) {
      if (item.type !== 'message') continue;
      for (const part of item.content ?? []) {
        if (part.type === 'output_text') text += part.text ?? '';
        else if (part.type === 'refusal') refused = true;
      }
    }

    let finish: FinishReason = 'stop';
    if (refused) finish = 'refusal';
    else if (data.status === 'incomplete') {
      finish = data.incomplete_details?.reason === 'content_filter' ? 'filtered' : 'length';
    }

    const u = data.usage ?? {};
    return {
      text,
      finish,
      servedModel: data.model ?? req.model,
      requestId,
      usage: {
        ...ZERO_USAGE,
        inputTokens: u.input_tokens ?? 0,
        cachedInputTokens: u.input_tokens_details?.cached_tokens ?? 0,
        outputTokens: u.output_tokens ?? 0,
        reasoningTokens: u.output_tokens_details?.reasoning_tokens ?? 0,
      },
    };
  },

  /**
   * GPT Image: generations for a new picture, edits when reference images come along (they keep characters and
   * locations consistent across shots). Quality "high" for everything: these are the frames a director signs off.
   */
  async generateImage(conn, req: ImageRequest): Promise<ImageResult> {
    const prompt = openAiImagePrompt(req);
    const size = openAiImageSize(req.aspectRatio, req.size);
    const refs = req.references.slice(0, OPENAI_MAX_IMAGE_INPUTS);
    const common = { model: req.model, prompt, size, quality: 'high', n: 1, output_format: 'png', moderation: 'low' };
    let body: FormData | Record<string, unknown>;
    let path: string;
    if (refs.length) {
      const form = new FormData();
      for (const [k, v] of Object.entries(common)) form.set(k, String(v));
      refs.forEach((r, i) =>
        form.append('image[]', new Blob([r.data], { type: r.mimeType }), `ref-${i + 1}.${extensionOf(r.mimeType)}`),
      );
      body = form;
      path = 'images/edits';
    } else {
      body = common;
      path = 'images/generations';
    }
    const { data, requestId } = await http<ImagesBody>({
      provider: 'openai',
      model: req.model,
      url: `${base(conn)}/${path}`,
      headers: authHeaders(conn, req.model),
      body,
      signal: req.signal,
      classify,
    });
    const images = (data.data ?? [])
      .filter((d): d is { b64_json: string } => typeof d.b64_json === 'string' && d.b64_json.length > 0)
      .map((d) => ({ mimeType: 'image/png', data: new Uint8Array(Buffer.from(d.b64_json, 'base64')) }));
    const u = data.usage ?? {};
    const out = u.output_tokens ?? 0;
    const textOut = u.output_tokens_details?.text_tokens ?? 0;
    return {
      images,
      text: '',
      finish: 'stop',
      servedModel: req.model,
      requestId,
      usage: {
        ...ZERO_USAGE,
        inputTokens: u.input_tokens ?? 0,
        imageInputTokens: u.input_tokens_details?.image_tokens ?? 0,
        outputTokens: out,
        imageOutputTokens: u.output_tokens_details?.image_tokens ?? Math.max(0, out - textOut),
        images: images.length,
      },
    };
  },

  async transcribe(conn, req: TranscribeRequest): Promise<TranscribeResult> {
    if (req.audio.byteLength > OPENAI_MAX_AUDIO_BYTES) {
      throw new GatewayError('bad_request', 'audio parts sent to OpenAI must be 25 MB or smaller', {
        provider: 'openai',
        model: req.model,
      });
    }
    const form = new FormData();
    form.set('model', req.model);
    form.set('response_format', 'json');
    if (req.language) form.set('language', req.language);
    form.set('file', new Blob([req.audio], { type: req.mimeType }), req.fileName);

    const { data, requestId } = await http<TranscriptionBody>({
      provider: 'openai',
      model: req.model,
      url: `${base(conn)}/audio/transcriptions`,
      headers: authHeaders(conn, req.model),
      body: form,
      signal: req.signal,
      classify,
    });
    const u = data.usage;
    return {
      text: data.text ?? '',
      servedModel: req.model,
      requestId,
      usage: {
        ...ZERO_USAGE,
        inputTokens: u?.type === 'tokens' ? (u.input_tokens ?? 0) : 0,
        outputTokens: u?.type === 'tokens' ? (u.output_tokens ?? 0) : 0,
        audioSeconds: u?.type === 'duration' ? (u.seconds ?? 0) : 0,
      },
    };
  },
};
