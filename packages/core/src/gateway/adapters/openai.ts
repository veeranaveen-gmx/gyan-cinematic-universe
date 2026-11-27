import type { Capability } from '@gcu/shared';
import { GatewayError, type GatewayErrorKind } from '../errors.js';
import { forDialect } from '../json-schema.js';
import type {
  AdapterRequest,
  AdapterResult,
  DiscoveredModel,
  FinishReason,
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

const SKIP_MODEL = /(tts|embedding|image|dall-e|moderation|realtime|search|computer-use|sora|babbage|davinci)/;

/** The models endpoint lists no capabilities, so they are read from the ID. Admins can correct them in Settings. */
export function openAiCapabilities(id: string): Capability[] | null {
  if (/transcribe|^whisper/.test(id)) return ['audio'];
  if (SKIP_MODEL.test(id)) return null;
  if (/^(gpt-|o\d|chatgpt-)/.test(id)) return ['text', 'json'];
  return null;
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
