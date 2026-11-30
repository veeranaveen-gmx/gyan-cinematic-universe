import type { Capability } from '@gcu/shared';
import { GatewayError } from '../errors.js';
import { sleep } from '../retry.js';
import type {
  AdapterRequest,
  AdapterResult,
  DiscoveredModel,
  ImageRequest,
  ImageResult,
  ProviderAdapter,
  ProviderConnection,
  TranscribeRequest,
  TranscribeResult,
} from '../types.js';
import { guardedFetch } from '../net-guard.js';
import {
  classify,
  googleCapabilities,
  imageBody,
  interpret as interpretGoogle,
  interpretImages,
  retryHint,
  textBody,
  usageFrom,
  type GenerateBody,
} from './google.js';
import { http, requireKey, trimSlash } from './http.js';

const DEFAULT_BASE_URL = 'https://generativelanguage.googleapis.com';
/** Inline audio is base64 (a third larger) and the request limit is 20 MB; bigger files go through the Files API. */
const MAX_INLINE_AUDIO_BYTES = 14 * 1024 * 1024;
const FILE_READY_TIMEOUT_MS = 60_000;

const TRANSCRIBE_PROMPT =
  'Transcribe this audio verbatim in its original language. Return only the transcript text, with no commentary.';

const interpret = (body: GenerateBody, model: string, requestId: string | null) =>
  interpretGoogle(body, 'gemini', model, requestId);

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

/** Kept for callers and tests that import it from here. */
export function geminiCapabilities(id: string): Capability[] | null {
  return googleCapabilities(id);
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
  imageInput: true,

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
    const { data, requestId } = await generateContent(conn, req.model, textBody(req), req.signal);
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

  async generateImage(conn, req: ImageRequest): Promise<ImageResult> {
    const { data, requestId } = await generateContent(conn, req.model, imageBody(req), req.signal);
    const { images, text, finish } = interpretImages(data, 'gemini', req.model, requestId);
    return {
      images,
      text,
      finish,
      servedModel: data.modelVersion ?? req.model,
      requestId: requestId ?? data.responseId ?? null,
      usage: usageFrom(data, images.length),
    };
  },
};
