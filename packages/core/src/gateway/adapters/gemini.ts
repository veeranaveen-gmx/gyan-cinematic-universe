import type { Capability } from '@gcu/shared';
import { GatewayError, type GatewayErrorKind } from '../errors.js';
import { forDialect } from '../json-schema.js';
import { sleep } from '../retry.js';
import type {
  AdapterRequest,
  AdapterResult,
  DiscoveredModel,
  FinishReason,
  ProviderAdapter,
  ProviderConnection,
  TranscribeRequest,
  TranscribeResult,
  Usage,
} from '../types.js';
import { ZERO_USAGE } from '../types.js';
import { guardedFetch } from '../net-guard.js';
import { http, requireKey, trimSlash } from './http.js';

const DEFAULT_BASE_URL = 'https://generativelanguage.googleapis.com';
/** Inline audio is base64 (a third larger) and the request limit is 20 MB; bigger files go through the Files API. */
const MAX_INLINE_AUDIO_BYTES = 14 * 1024 * 1024;
const FILE_READY_TIMEOUT_MS = 60_000;

const TRANSCRIBE_PROMPT =
  'Transcribe this audio verbatim in its original language. Return only the transcript text, with no commentary.';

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
  'ESCALATION',
  'PUP_LIMITED_DISABLED',
]);

interface GeminiError {
  error?: { status?: string; details?: Array<{ '@type'?: string; retryDelay?: string }> };
}

function classify(status: number, body: unknown): GatewayErrorKind | undefined {
  const s = (body as GeminiError | undefined)?.error?.status;
  if (status === 402) return 'quota';
  if (s === 'RESOURCE_EXHAUSTED' && status === 429) return 'rate_limited';
  if (s === 'UNAVAILABLE') return 'overloaded';
  if (s === 'DEADLINE_EXCEEDED') return 'timeout';
  return undefined;
}

/** Reads google.rpc.RetryInfo when present ("12s", "1.5s"). */
function retryHint(body: unknown): number | undefined {
  const info = (body as GeminiError | undefined)?.error?.details?.find((d) => d['@type']?.endsWith('RetryInfo'));
  const match = info?.retryDelay?.match(/^([\d.]+)s$/);
  return match ? Math.round(Number(match[1]) * 1000) : undefined;
}

interface GenerateBody {
  modelVersion?: string;
  responseId?: string;
  promptFeedback?: { blockReason?: string };
  candidates?: Array<{ finishReason?: string; content?: { parts?: Array<{ text?: string; thought?: boolean }> } }>;
  usageMetadata?: {
    promptTokenCount?: number;
    cachedContentTokenCount?: number;
    candidatesTokenCount?: number;
    thoughtsTokenCount?: number;
    toolUsePromptTokenCount?: number;
  };
}

function base(conn: ProviderConnection): string {
  return trimSlash(conn.baseUrl ?? DEFAULT_BASE_URL);
}

function headers(conn: ProviderConnection, model: string): Record<string, string> {
  // The header keeps the key out of URLs, and so out of proxy and access logs.
  return { 'x-goog-api-key': requireKey('gemini', model, conn.apiKey) };
}

function modelPath(model: string): string {
  return model.startsWith('models/') ? model : `models/${model}`;
}

const SKIP_MODEL = /(image|imagen|veo|tts|embedding|aqa|live|robotics|computer-use)/;

export function geminiCapabilities(id: string): Capability[] | null {
  if (SKIP_MODEL.test(id)) return null;
  if (id.includes('transcribe')) return ['audio', 'text'];
  // Gemini text models take audio input as well.
  if (id.startsWith('gemini-')) return ['text', 'json', 'audio'];
  return null;
}

function usageFrom(body: GenerateBody): Usage {
  const u = body.usageMetadata ?? {};
  const thoughts = u.thoughtsTokenCount ?? 0;
  return {
    ...ZERO_USAGE,
    inputTokens: (u.promptTokenCount ?? 0) + (u.toolUsePromptTokenCount ?? 0),
    cachedInputTokens: u.cachedContentTokenCount ?? 0,
    outputTokens: (u.candidatesTokenCount ?? 0) + thoughts,
    reasoningTokens: thoughts,
  };
}

/** Text, finish reason and the error kinds that are Gemini-specific. */
function interpret(
  body: GenerateBody,
  model: string,
  requestId: string | null,
): { text: string; finish: FinishReason } {
  if (body.promptFeedback?.blockReason) return { text: '', finish: 'filtered' };
  const candidate = body.candidates?.[0];
  const reason = candidate?.finishReason ?? 'STOP';
  const text = (candidate?.content?.parts ?? [])
    .filter((p) => !p.thought && typeof p.text === 'string')
    .map((p) => p.text)
    .join('');
  if (STOP.has(reason)) return { text, finish: 'stop' };
  if (LENGTH.has(reason)) return { text, finish: 'length' };
  if (FILTERED.has(reason)) return { text, finish: 'filtered' };
  const kind = reason === 'MALFORMED_RESPONSE' ? 'invalid_output' : 'server_error';
  throw new GatewayError(kind, `gemini stopped with ${reason}`, { provider: 'gemini', model, requestId });
}

async function generateContent(
  conn: ProviderConnection,
  model: string,
  body: unknown,
  signal: AbortSignal,
): Promise<{ data: GenerateBody; requestId: string | null }> {
  return http<GenerateBody>({
    provider: 'gemini',
    model,
    url: `${base(conn)}/v1beta/${modelPath(model)}:generateContent`,
    headers: headers(conn, model),
    body,
    signal,
    classify,
    retryHint,
    requestIdHeader: 'x-goog-request-id',
  });
}

interface UploadedFile {
  name: string;
  uri: string;
  state?: string;
}

/** Resumable upload to the Files API. Files expire on their own after 48 hours; we also delete them after use. */
async function uploadFile(conn: ProviderConnection, req: TranscribeRequest): Promise<UploadedFile> {
  const start = await guardedFetch(`${base(conn)}/upload/v1beta/files`, {
    method: 'POST',
    headers: {
      ...headers(conn, req.model),
      'content-type': 'application/json',
      'x-goog-upload-protocol': 'resumable',
      'x-goog-upload-command': 'start',
      'x-goog-upload-header-content-length': String(req.audio.byteLength),
      'x-goog-upload-header-content-type': req.mimeType,
    },
    body: JSON.stringify({ file: { display_name: req.fileName } }),
    signal: req.signal,
  });
  const uploadUrl = start.headers.get('x-goog-upload-url');
  if (!start.ok || !uploadUrl) {
    throw new GatewayError(
      start.ok ? 'server_error' : (classify(start.status, undefined) ?? 'server_error'),
      `gemini file upload could not start (${start.status})`,
      {
        provider: 'gemini',
        model: req.model,
        status: start.status,
      },
    );
  }
  const { data } = await http<{ file?: UploadedFile }>({
    provider: 'gemini',
    model: req.model,
    url: uploadUrl,
    headers: { 'x-goog-upload-offset': '0', 'x-goog-upload-command': 'upload, finalize' },
    body: req.audio,
    signal: req.signal,
    classify,
  });
  if (!data.file?.uri) {
    throw new GatewayError('server_error', 'gemini file upload returned no file', {
      provider: 'gemini',
      model: req.model,
    });
  }
  return waitUntilActive(conn, req, data.file);
}

async function waitUntilActive(
  conn: ProviderConnection,
  req: TranscribeRequest,
  file: UploadedFile,
): Promise<UploadedFile> {
  const deadline = Date.now() + FILE_READY_TIMEOUT_MS;
  let current = file;
  while (current.state === 'PROCESSING') {
    if (Date.now() > deadline) {
      throw new GatewayError('timeout', 'gemini took too long to process the audio file', {
        provider: 'gemini',
        model: req.model,
      });
    }
    await sleep(1000, req.signal);
    current = (
      await http<UploadedFile>({
        provider: 'gemini',
        model: req.model,
        url: `${base(conn)}/v1beta/${file.name}`,
        headers: headers(conn, req.model),
        signal: req.signal,
        classify,
      })
    ).data;
  }
  if (current.state === 'FAILED') {
    throw new GatewayError('bad_request', 'gemini could not process the audio file', {
      provider: 'gemini',
      model: req.model,
    });
  }
  return current;
}

async function deleteFile(conn: ProviderConnection, model: string, name: string): Promise<void> {
  try {
    await guardedFetch(`${base(conn)}/v1beta/${name}`, {
      method: 'DELETE',
      headers: headers(conn, model),
      signal: AbortSignal.timeout(10_000),
    });
  } catch {
    // Best effort: the file expires on its own after 48 hours.
  }
}

export const geminiAdapter: ProviderAdapter = {
  provider: 'gemini',

  async listModels(conn, signal) {
    const out: DiscoveredModel[] = [];
    let pageToken: string | undefined;
    do {
      const query = new URLSearchParams({ pageSize: '1000', ...(pageToken ? { pageToken } : {}) });
      const { data } = await http<{
        models?: Array<{
          name: string;
          displayName?: string;
          inputTokenLimit?: number;
          outputTokenLimit?: number;
          supportedGenerationMethods?: string[];
        }>;
        nextPageToken?: string;
      }>({
        provider: 'gemini',
        model: '*',
        url: `${base(conn)}/v1beta/models?${query.toString()}`,
        headers: headers(conn, '*'),
        signal,
        classify,
      });
      for (const m of data.models ?? []) {
        const id = m.name.replace(/^models\//, '');
        const capabilities = geminiCapabilities(id);
        if (!capabilities || !m.supportedGenerationMethods?.includes('generateContent')) continue;
        out.push({
          modelId: id,
          displayName: m.displayName ?? id,
          capabilities,
          contextTokens: m.inputTokenLimit ?? null,
          maxOutputTokens: m.outputTokenLimit ?? null,
        });
      }
      pageToken = data.nextPageToken || undefined;
    } while (pageToken);
    return out.sort((a, b) => a.modelId.localeCompare(b.modelId));
  },

  async generate(conn, req: AdapterRequest): Promise<AdapterResult> {
    const body = {
      systemInstruction: { parts: [{ text: req.system }] },
      contents: req.messages.map((m) => ({
        role: m.role === 'assistant' ? 'model' : 'user',
        parts: [{ text: m.content }],
      })),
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
    const { data, requestId } = await generateContent(conn, req.model, body, req.signal);
    const { text, finish } = interpret(data, req.model, requestId);
    return {
      text,
      finish,
      servedModel: data.modelVersion ?? req.model,
      requestId: requestId ?? data.responseId ?? null,
      usage: usageFrom(data),
    };
  },

  async transcribe(conn, req: TranscribeRequest): Promise<TranscribeResult> {
    let uploaded: UploadedFile | null = null;
    try {
      let audioPart: unknown;
      if (req.audio.byteLength <= MAX_INLINE_AUDIO_BYTES) {
        audioPart = { inlineData: { mimeType: req.mimeType, data: Buffer.from(req.audio).toString('base64') } };
      } else {
        uploaded = await uploadFile(conn, req);
        audioPart = { fileData: { mimeType: req.mimeType, fileUri: uploaded.uri } };
      }
      const prompt = req.language ? `${TRANSCRIBE_PROMPT} The language is ${req.language}.` : TRANSCRIBE_PROMPT;
      const { data, requestId } = await generateContent(
        conn,
        req.model,
        { contents: [{ role: 'user', parts: [{ text: prompt }, audioPart] }] },
        req.signal,
      );
      const { text, finish } = interpret(data, req.model, requestId);
      if (finish !== 'stop') {
        const kind = finish === 'length' ? 'truncated' : 'filtered';
        throw new GatewayError(kind, `gemini transcription ended with ${finish}`, {
          provider: 'gemini',
          model: req.model,
          requestId,
        });
      }
      return { text: text.trim(), servedModel: data.modelVersion ?? req.model, requestId, usage: usageFrom(data) };
    } finally {
      if (uploaded) await deleteFile(conn, req.model, uploaded.name);
    }
  },
};
