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
} from '../types.js';
import {
  classify,
  googleCapabilities,
  imageBody,
  interpret,
  interpretImages,
  retryHint,
  textBody,
  usageFrom,
  type GenerateBody,
} from './google.js';
import { http, trimSlash } from './http.js';

/**
 * Gemini on Vertex AI, billed to the workspace's own Google Cloud project. The saved "key" is a service account's
 * JSON key (role: Vertex AI User only); it is exchanged for a short-lived access token, cached per process.
 * The base URL is optional: a regional endpoint (https://us-central1-aiplatform.googleapis.com) pins the region,
 * otherwise the global endpoint serves every model.
 */

const GLOBAL_HOST = 'https://aiplatform.googleapis.com';
/** Only Google's own token endpoint is trusted, whatever the pasted key file says. */
const TOKEN_URI = 'https://oauth2.googleapis.com/token';
const SCOPE = 'https://www.googleapis.com/auth/cloud-platform';
/** Tokens last an hour; refresh with five minutes to spare. */
const REFRESH_MARGIN_MS = 5 * 60_000;
const MAX_CACHED_TOKENS = 100;

export interface ServiceAccountKey {
  clientEmail: string;
  privateKey: string;
  privateKeyId: string;
  projectId: string;
}

const REGION_HOST = /^https:\/\/([a-z0-9-]+)-aiplatform\.googleapis\.com$/;

/** Reads a pasted service account key. Throws `auth` with a plain reason when it is not one. */
export function parseServiceAccountKey(text: string | null): ServiceAccountKey {
  if (!text)
    throw new GatewayError('not_configured', 'no service account key is saved for Vertex AI', { provider: 'vertex' });
  let json: Record<string, unknown>;
  try {
    json = JSON.parse(text) as Record<string, unknown>;
  } catch {
    throw new GatewayError('auth', 'the Vertex AI key must be a service account JSON key file', { provider: 'vertex' });
  }
  const str = (k: string) => (typeof json[k] === 'string' ? (json[k] as string) : '');
  if (json.type !== 'service_account' || !str('client_email') || !str('private_key') || !str('project_id')) {
    throw new GatewayError(
      'auth',
      'the Vertex AI key must be a service account JSON key (type, client_email, private_key and project_id)',
      { provider: 'vertex' },
    );
  }
  return {
    clientEmail: str('client_email'),
    privateKey: str('private_key'),
    privateKeyId: str('private_key_id'),
    projectId: str('project_id'),
  };
}

/** What Settings shows instead of the key: the last characters of the key's own ID, never part of the secret. */
export function vertexKeyLabel(text: string): string {
  const key = parseServiceAccountKey(text);
  const id = key.privateKeyId || createHash('sha256').update(key.clientEmail).digest('hex');
  return id.slice(-4);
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
}

const tokens = new Map<string, CachedToken>();
const pending = new Map<string, Promise<CachedToken>>();

function cacheKey(key: ServiceAccountKey): string {
  // The private key itself is hashed, so a replaced key never reuses the old key's token.
  return createHash('sha256').update(key.clientEmail).update('\0').update(key.privateKey).digest('hex');
}

/** Signs a JWT with the service account's key and trades it for an access token (RFC 7523). */
async function fetchToken(key: ServiceAccountKey, signal: AbortSignal): Promise<CachedToken> {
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
  const form = new URLSearchParams({
    grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
    assertion: `${header}.${claims}.${signature}`,
  });
  const { data } = await http<{ access_token?: string; expires_in?: number }>({
    provider: 'vertex',
    model: '*',
    url: TOKEN_URI,
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: form.toString(),
    signal,
    // Google answers a bad or revoked key with 400 invalid_grant; that is a key problem, not a bad request.
    classify: (status) => (status === 400 || status === 401 ? 'auth' : undefined),
  });
  if (!data.access_token) {
    throw new GatewayError('auth', 'Google did not issue an access token for this service account', {
      provider: 'vertex',
    });
  }
  return { token: data.access_token, expiresAt: Date.now() + (data.expires_in ?? 3600) * 1000 };
}

export async function vertexAccessToken(key: ServiceAccountKey, signal: AbortSignal): Promise<string> {
  const id = cacheKey(key);
  const cached = tokens.get(id);
  if (cached && cached.expiresAt - REFRESH_MARGIN_MS > Date.now()) return cached.token;
  let inflight = pending.get(id);
  if (!inflight) {
    // Concurrent calls share one token request.
    inflight = fetchToken(key, signal).finally(() => pending.delete(id));
    pending.set(id, inflight);
  }
  const fresh = await inflight;
  if (tokens.size >= MAX_CACHED_TOKENS) tokens.clear();
  tokens.set(id, fresh);
  return fresh.token;
}

/** Test hook: forget every cached token. */
export function clearVertexTokens(): void {
  tokens.clear();
  pending.clear();
}

async function authHeaders(
  conn: ProviderConnection,
  signal: AbortSignal,
): Promise<{ key: ServiceAccountKey; headers: Record<string, string> }> {
  const key = parseServiceAccountKey(conn.apiKey);
  const token = await vertexAccessToken(key, signal);
  // Bills quota and usage to the key's own project.
  return { key, headers: { authorization: `Bearer ${token}`, 'x-goog-user-project': key.projectId } };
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
  const { key, headers } = await authHeaders(conn, signal);
  return http<GenerateBody>({
    provider: 'vertex',
    model,
    url: `${host}/v1/projects/${encodeURIComponent(key.projectId)}/locations/${location}/publishers/google/models/${encodeURIComponent(modelName(model))}:generateContent`,
    headers,
    body,
    signal,
    classify,
    retryHint,
    requestIdHeader: 'x-goog-request-id',
  });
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
};
