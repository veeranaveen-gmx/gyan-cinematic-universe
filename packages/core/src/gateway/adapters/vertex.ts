import { createHash, createSign } from 'node:crypto';
import { GatewayError } from '../errors.js';
import type {
  AdapterRequest,
  AdapterResult,
  DiscoveredModel,
  ImageRequest,
  ImageResult,
  ProviderAdapter,
  ProviderConnection,
  SpeechRequest,
  SpeechResult,
  TranscribeRequest,
  TranscribeResult,
  VoiceCreateRequest,
  VoiceCreated,
} from '../types.js';
import { ZERO_USAGE } from '../types.js';
import {
  classify,
  googleCapabilities,
  imageBody,
  interpret,
  interpretAudio,
  interpretImages,
  retryHint,
  speechBody,
  textBody,
  usageFrom,
  type GenerateBody,
} from './google.js';
import { http, trimSlash } from './http.js';

/**
 * Gemini on Vertex AI, billed to the workspace's own Google Cloud project. Three ways to sign in, all exchanged for
 * short-lived access tokens cached per process:
 *
 *   - `{"type":"vm_service_account"}`: no secret at all. The server's own Google identity (the service account
 *     attached to the Compute Engine VM, role Vertex AI User) answers from the metadata server. Recommended, and the
 *     only choice where an organisation policy forbids service account keys.
 *   - a service account JSON key (`"type":"service_account"`), signed into a JWT bearer grant;
 *   - a user's application default credentials (`"type":"authorized_user"`, from `gcloud auth application-default
 *     login`), for local development; it needs `project_id` or `quota_project_id`.
 *
 * Only Google's fixed token addresses are ever called for sign-in, whatever a pasted file says. The base URL is
 * optional: a regional endpoint (https://us-central1-aiplatform.googleapis.com) pins the region, otherwise the global
 * endpoint serves every model.
 */

const GLOBAL_HOST = 'https://aiplatform.googleapis.com';
const TOKEN_URI = 'https://oauth2.googleapis.com/token';
/**
 * The Compute Engine metadata server. The network guard refuses metadata addresses for every address a person can
 * configure; this one is a constant in code, used only to fetch the VM's own access token and project ID.
 */
const METADATA = 'http://169.254.169.254/computeMetadata/v1';
const SCOPE = 'https://www.googleapis.com/auth/cloud-platform';
/** Tokens last an hour; refresh with five minutes to spare. */
const REFRESH_MARGIN_MS = 5 * 60_000;
const MAX_CACHED_TOKENS = 100;

export type VertexCredential =
  | { kind: 'service_account'; clientEmail: string; privateKey: string; privateKeyId: string; projectId: string }
  | { kind: 'authorized_user'; clientId: string; clientSecret: string; refreshToken: string; projectId: string }
  | { kind: 'vm'; projectId: string | null };

/** Kept for callers that only accept key files. */
export type ServiceAccountKey = Extract<VertexCredential, { kind: 'service_account' }>;

const REGION_HOST = /^https:\/\/([a-z0-9-]+)-aiplatform\.googleapis\.com$/;

const SHAPES =
  'Vertex AI takes {"type":"vm_service_account"} (the server\'s own Google identity), a service account JSON key, or application default credentials with a project ID';

/** Reads what was saved for Vertex AI. Throws `auth` with a plain reason when it is none of the accepted shapes. */
export function parseVertexCredential(text: string | null): VertexCredential {
  if (!text) throw new GatewayError('not_configured', 'no sign-in is saved for Vertex AI', { provider: 'vertex' });
  let json: Record<string, unknown>;
  try {
    json = JSON.parse(text) as Record<string, unknown>;
  } catch {
    throw new GatewayError('auth', SHAPES, { provider: 'vertex' });
  }
  const str = (k: string) => (typeof json[k] === 'string' ? (json[k] as string).trim() : '');
  if (json.type === 'vm_service_account') return { kind: 'vm', projectId: str('project_id') || null };
  if (json.type === 'service_account' && str('client_email') && str('private_key') && str('project_id')) {
    return {
      kind: 'service_account',
      clientEmail: str('client_email'),
      privateKey: str('private_key'),
      privateKeyId: str('private_key_id'),
      projectId: str('project_id'),
    };
  }
  const project = str('project_id') || str('quota_project_id');
  if (json.type === 'authorized_user' && str('client_id') && str('client_secret') && str('refresh_token') && project) {
    return {
      kind: 'authorized_user',
      clientId: str('client_id'),
      clientSecret: str('client_secret'),
      refreshToken: str('refresh_token'),
      projectId: project,
    };
  }
  throw new GatewayError('auth', SHAPES, { provider: 'vertex' });
}

/** A service account JSON key only (tests and callers that need the key's fields). */
export function parseServiceAccountKey(text: string | null): ServiceAccountKey {
  const c = parseVertexCredential(text);
  if (c.kind !== 'service_account') {
    throw new GatewayError('auth', 'this is not a service account JSON key', { provider: 'vertex' });
  }
  return c;
}

/**
 * What Settings shows instead of the secret (always 4 characters): the end of a key's own ID, "user" for application
 * default credentials, "host" for the server's own identity.
 */
export function vertexKeyLabel(text: string): string {
  const c = parseVertexCredential(text);
  if (c.kind === 'vm') return 'host';
  if (c.kind === 'authorized_user') return 'user';
  return (c.privateKeyId || createHash('sha256').update(c.clientEmail).digest('hex')).slice(-4);
}

interface Endpoint {
  host: string;
  location: string;
}

export function vertexEndpoint(baseUrl: string | null): Endpoint {
  if (!baseUrl) return { host: GLOBAL_HOST, location: 'global' };
  const url = trimSlash(baseUrl);
  if (url === GLOBAL_HOST) return { host: GLOBAL_HOST, location: 'global' };
  const m = REGION_HOST.exec(url);
  if (!m) {
    throw new GatewayError(
      'bad_request',
      'the Vertex AI address must be https://aiplatform.googleapis.com or a regional one like https://us-central1-aiplatform.googleapis.com',
      { provider: 'vertex' },
    );
  }
  return { host: url, location: m[1]! };
}

function base64url(input: Buffer | string): string {
  return Buffer.from(input).toString('base64url');
}

interface CachedToken {
  token: string;
  expiresAt: number;
  /** The VM's project, read from the metadata server along with the token. */
  projectId?: string;
}

const tokens = new Map<string, CachedToken>();
const pending = new Map<string, Promise<CachedToken>>();

function cacheKey(c: VertexCredential): string {
  // Secrets are hashed, so a replaced key or login never reuses the old one's token.
  const h = createHash('sha256').update(c.kind);
  if (c.kind === 'service_account') h.update(c.clientEmail).update('\0').update(c.privateKey);
  if (c.kind === 'authorized_user') h.update(c.clientId).update('\0').update(c.refreshToken);
  return h.digest('hex');
}

/** Google answers a bad, revoked or expired credential with 400 invalid_grant: a sign-in problem, not a bad request. */
const authClassify = (status: number) => (status === 400 || status === 401 ? ('auth' as const) : undefined);

async function tokenGrant(form: URLSearchParams, signal: AbortSignal): Promise<CachedToken> {
  const { data } = await http<{ access_token?: string; expires_in?: number }>({
    provider: 'vertex',
    model: '*',
    url: TOKEN_URI,
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: form.toString(),
    signal,
    classify: authClassify,
  });
  if (!data.access_token) {
    throw new GatewayError('auth', 'Google did not issue an access token for this sign-in', { provider: 'vertex' });
  }
  return { token: data.access_token, expiresAt: Date.now() + (data.expires_in ?? 3600) * 1000 };
}

/** Signs a JWT with the service account's key and trades it for an access token (RFC 7523). */
async function serviceAccountToken(key: ServiceAccountKey, signal: AbortSignal): Promise<CachedToken> {
  const now = Math.floor(Date.now() / 1000);
  const header = base64url(
    JSON.stringify({ alg: 'RS256', typ: 'JWT', ...(key.privateKeyId ? { kid: key.privateKeyId } : {}) }),
  );
  const claims = base64url(
    JSON.stringify({ iss: key.clientEmail, scope: SCOPE, aud: TOKEN_URI, iat: now, exp: now + 3600 }),
  );
  let signature: string;
  try {
    signature = createSign('RSA-SHA256').update(`${header}.${claims}`).sign(key.privateKey, 'base64url');
  } catch {
    throw new GatewayError('auth', 'the Vertex AI service account key could not sign a request', {
      provider: 'vertex',
    });
  }
  return tokenGrant(
    new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion: `${header}.${claims}.${signature}`,
    }),
    signal,
  );
}

/** The VM's own identity from the metadata server; refused with a plain reason when not on Google Cloud. */
async function vmToken(signal: AbortSignal): Promise<CachedToken> {
  const get = async (path: string): Promise<Response> => {
    try {
      // Plain fetch on purpose (see METADATA): a fixed address, never one a person configured.
      return await fetch(`${METADATA}${path}`, {
        headers: { 'Metadata-Flavor': 'Google' },
        signal: AbortSignal.any([signal, AbortSignal.timeout(5_000)]),
        redirect: 'error',
      });
    } catch {
      throw new GatewayError(
        'auth',
        'this server has no Google Cloud identity: run it on a VM with a service account attached, or save a key',
        { provider: 'vertex' },
      );
    }
  };
  const res = await get(`/instance/service-accounts/default/token?scopes=${encodeURIComponent(SCOPE)}`);
  if (!res.ok) {
    throw new GatewayError(
      'auth',
      `the VM's service account could not get a token (${res.status}); attach one with the cloud-platform scope`,
      { provider: 'vertex' },
    );
  }
  const body = (await res.json()) as { access_token?: string; expires_in?: number };
  if (!body.access_token) throw new GatewayError('auth', 'the VM returned no access token', { provider: 'vertex' });
  const project = await get('/project/project-id');
  return {
    token: body.access_token,
    expiresAt: Date.now() + (body.expires_in ?? 300) * 1000,
    projectId: project.ok ? (await project.text()).trim() : undefined,
  };
}

function fetchToken(c: VertexCredential, signal: AbortSignal): Promise<CachedToken> {
  if (c.kind === 'service_account') return serviceAccountToken(c, signal);
  if (c.kind === 'authorized_user') {
    return tokenGrant(
      new URLSearchParams({
        grant_type: 'refresh_token',
        client_id: c.clientId,
        client_secret: c.clientSecret,
        refresh_token: c.refreshToken,
      }),
      signal,
    );
  }
  return vmToken(signal);
}

async function cachedToken(c: VertexCredential, signal: AbortSignal): Promise<CachedToken> {
  const id = cacheKey(c);
  const cached = tokens.get(id);
  // Metadata tokens are refreshed by the VM itself well before expiry; ask again once inside the margin.
  if (cached && cached.expiresAt - REFRESH_MARGIN_MS > Date.now()) return cached;
  let inflight = pending.get(id);
  if (!inflight) {
    // Concurrent calls share one token request.
    inflight = fetchToken(c, signal).finally(() => pending.delete(id));
    pending.set(id, inflight);
  }
  const fresh = await inflight;
  if (tokens.size >= MAX_CACHED_TOKENS) tokens.clear();
  tokens.set(id, fresh);
  return fresh;
}

/** An access token for a service account key (kept for tests and scripts). */
export async function vertexAccessToken(key: ServiceAccountKey, signal: AbortSignal): Promise<string> {
  return (await cachedToken(key, signal)).token;
}

/** Test hook: forget every cached token. */
export function clearVertexTokens(): void {
  tokens.clear();
  pending.clear();
}

async function authHeaders(
  conn: ProviderConnection,
  signal: AbortSignal,
): Promise<{ projectId: string; headers: Record<string, string> }> {
  const c = parseVertexCredential(conn.apiKey);
  const t = await cachedToken(c, signal);
  const projectId = (c.kind === 'vm' ? (c.projectId ?? t.projectId) : c.projectId) ?? '';
  if (!projectId) {
    throw new GatewayError('auth', 'the Google Cloud project could not be found for this sign-in', {
      provider: 'vertex',
    });
  }
  // Bills quota and usage to that project.
  return { projectId, headers: { authorization: `Bearer ${t.token}`, 'x-goog-user-project': projectId } };
}

function modelName(model: string): string {
  return model.replace(/^publishers\/google\/models\//, '');
}

async function generateContent(
  conn: ProviderConnection,
  model: string,
  body: unknown,
  signal: AbortSignal,
): Promise<{ data: GenerateBody; requestId: string | null }> {
  const { host, location } = vertexEndpoint(conn.baseUrl);
  const { projectId, headers } = await authHeaders(conn, signal);
  return http<GenerateBody>({
    provider: 'vertex',
    model,
    url: `${host}/v1/projects/${encodeURIComponent(projectId)}/locations/${location}/publishers/google/models/${encodeURIComponent(modelName(model))}:generateContent`,
    headers,
    body,
    signal,
    classify,
    retryHint,
    requestIdHeader: 'x-goog-request-id',
  });
}

const TRANSCRIBE_PROMPT =
  'Transcribe this audio verbatim in its original language. Return only the transcript text, with no commentary.';
/** Inline audio is base64 (a third larger) and requests are limited to about 20 MB. */
const MAX_INLINE_AUDIO_BYTES = 14 * 1024 * 1024;

interface VoiceCreateBody {
  id?: string;
  name?: string;
  sampleAudio?: { data?: string; mimeType?: string };
  usage?: { promptTokenCount?: number; candidatesTokenCount?: number; inputTokens?: number; outputTokens?: number };
  usageMetadata?: GenerateBody['usageMetadata'];
}

function voiceUsage(body: VoiceCreateBody) {
  if (body.usageMetadata) return usageFrom({ usageMetadata: body.usageMetadata });
  const u = body.usage ?? {};
  return {
    ...ZERO_USAGE,
    inputTokens: u.promptTokenCount ?? u.inputTokens ?? 0,
    outputTokens: u.candidatesTokenCount ?? u.outputTokens ?? 0,
  };
}

export const vertexAdapter: ProviderAdapter = {
  provider: 'vertex',
  imageInput: true,

  async listModels(conn, signal) {
    const { host } = vertexEndpoint(conn.baseUrl);
    const { headers } = await authHeaders(conn, signal);
    const out: DiscoveredModel[] = [];
    let pageToken: string | undefined;
    do {
      const query = new URLSearchParams({ pageSize: '200', ...(pageToken ? { pageToken } : {}) });
      const { data } = await http<{
        publisherModels?: Array<{ name: string; launchStage?: string }>;
        nextPageToken?: string;
      }>({
        provider: 'vertex',
        model: '*',
        // The publisher catalogue is global; the regional host serves the same list.
        url: `${host}/v1beta1/publishers/google/models?${query.toString()}`,
        headers,
        signal,
        classify,
      });
      for (const m of data.publisherModels ?? []) {
        const id = modelName(m.name);
        if (m.launchStage === 'EXPERIMENTAL' || m.launchStage === 'DEPRECATED') continue;
        const capabilities = googleCapabilities(id);
        if (!capabilities) continue;
        out.push({ modelId: id, displayName: id, capabilities, contextTokens: null, maxOutputTokens: null });
      }
      pageToken = data.nextPageToken || undefined;
    } while (pageToken);
    return out.sort((a, b) => a.modelId.localeCompare(b.modelId));
  },

  async generate(conn, req: AdapterRequest): Promise<AdapterResult> {
    const { data, requestId } = await generateContent(conn, req.model, textBody(req), req.signal);
    const { text, finish } = interpret(data, 'vertex', req.model, requestId);
    return {
      text,
      finish,
      servedModel: data.modelVersion ?? req.model,
      requestId: requestId ?? data.responseId ?? null,
      usage: usageFrom(data),
    };
  },

  async generateImage(conn, req: ImageRequest): Promise<ImageResult> {
    const { data, requestId } = await generateContent(conn, req.model, imageBody(req), req.signal);
    const { images, text, finish } = interpretImages(data, 'vertex', req.model, requestId);
    return {
      images,
      text,
      finish,
      servedModel: data.modelVersion ?? req.model,
      requestId: requestId ?? data.responseId ?? null,
      usage: usageFrom(data, images.length),
    };
  },

  async speak(conn, req: SpeechRequest): Promise<SpeechResult> {
    const { data, requestId } = await generateContent(conn, req.model, speechBody(req), req.signal);
    const { audio, mimeType, finish } = interpretAudio(data, 'vertex', req.model, requestId);
    if (!audio && finish === 'stop') {
      throw new GatewayError('invalid_output', 'the model answered without audio', {
        provider: 'vertex',
        model: req.model,
        requestId,
      });
    }
    return {
      audio: audio ?? new Uint8Array(),
      mimeType,
      finish,
      servedModel: data.modelVersion ?? req.model,
      requestId: requestId ?? data.responseId ?? null,
      usage: usageFrom(data),
    };
  },

  /** Creates a stored custom voice (Voices API, global only) and returns its ID for `voice` in later requests. */
  async createVoice(conn, req: VoiceCreateRequest): Promise<VoiceCreated> {
    const { projectId, headers } = await authHeaders(conn, req.signal);
    const b64 = (u: Uint8Array) => Buffer.from(u).toString('base64');
    const voice =
      req.kind === 'designed'
        ? { type: 'VOICE_TYPE_PROMPTED', displayName: req.displayName, prompted: { input: req.description } }
        : {
            type: 'VOICE_TYPE_REPLICATED',
            displayName: req.displayName,
            replicated: {
              sourceAudio: { mimeType: req.source.mimeType, data: b64(req.source.data) },
              consentAudio: { mimeType: req.consent.mimeType, data: b64(req.consent.data) },
            },
          };
    const { data, requestId } = await http<VoiceCreateBody>({
      provider: 'vertex',
      model: req.model,
      url: `${GLOBAL_HOST}/v1beta1/projects/${encodeURIComponent(projectId)}/locations/global/voices`,
      headers,
      body: { store: true, voice },
      signal: req.signal,
      classify,
      retryHint,
      requestIdHeader: 'x-goog-request-id',
    });
    const voiceId = data.id ?? data.name?.split('/').pop();
    if (!voiceId) {
      throw new GatewayError('invalid_output', 'Vertex AI created no voice ID', {
        provider: 'vertex',
        model: req.model,
      });
    }
    const sample = data.sampleAudio?.data
      ? {
          mimeType: data.sampleAudio.mimeType ?? 'audio/l16; rate=24000',
          data: new Uint8Array(Buffer.from(data.sampleAudio.data, 'base64')),
        }
      : null;
    return { voiceId, sample, finish: 'stop', servedModel: req.model, usage: voiceUsage(data), requestId };
  },

  async transcribe(conn, req: TranscribeRequest): Promise<TranscribeResult> {
    if (req.audio.byteLength > MAX_INLINE_AUDIO_BYTES) {
      throw new GatewayError('bad_request', 'audio over 14 MB is too large to transcribe inline on Vertex AI', {
        provider: 'vertex',
        model: req.model,
      });
    }
    const prompt = req.language ? `${TRANSCRIBE_PROMPT} The language is ${req.language}.` : TRANSCRIBE_PROMPT;
    const body = {
      contents: [
        {
          role: 'user',
          parts: [
            { text: prompt },
            { inlineData: { mimeType: req.mimeType, data: Buffer.from(req.audio).toString('base64') } },
          ],
        },
      ],
    };
    const { data, requestId } = await generateContent(conn, req.model, body, req.signal);
    const { text, finish } = interpret(data, 'vertex', req.model, requestId);
    if (finish !== 'stop') {
      throw new GatewayError(
        finish === 'length' ? 'truncated' : 'filtered',
        `vertex transcription ended with ${finish}`,
        {
          provider: 'vertex',
          model: req.model,
          requestId,
        },
      );
    }
    return { text: text.trim(), servedModel: data.modelVersion ?? req.model, requestId, usage: usageFrom(data) };
  },
};
