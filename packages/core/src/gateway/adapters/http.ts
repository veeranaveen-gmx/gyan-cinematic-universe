import type { Provider } from '@gcu/shared';
import { GatewayError, abortError, kindForStatus, parseRetryAfter, type GatewayErrorKind } from '../errors.js';
import { guardedFetch } from '../net-guard.js';

const MAX_ERROR_BODY_CHARS = 2000;

export interface HttpRequest {
  provider: Provider;
  model: string;
  url: string;
  method?: 'GET' | 'POST' | 'DELETE';
  headers?: Record<string, string>;
  /** Objects are sent as JSON; FormData, strings and bytes are sent as they are. */
  body?: unknown;
  signal: AbortSignal;
  /** Provider-specific reading of an error body; return undefined to fall back to the status code. */
  classify?: (status: number, body: unknown) => GatewayErrorKind | undefined;
  /** Provider-specific retry hint from an error body, in ms. */
  retryHint?: (body: unknown) => number | undefined;
  requestIdHeader?: string;
}

export interface HttpResponse<T> {
  data: T;
  headers: Headers;
  requestId: string | null;
}

/** One HTTP call with uniform error mapping. No retries here: the gateway owns retry and failover. */
export async function http<T>(req: HttpRequest): Promise<HttpResponse<T>> {
  const headers: Record<string, string> = { accept: 'application/json', ...req.headers };
  let body: RequestInit['body'];
  if (req.body instanceof FormData || typeof req.body === 'string' || req.body instanceof Uint8Array) {
    body = req.body as RequestInit['body'];
  } else if (req.body !== undefined) {
    headers['content-type'] = 'application/json';
    body = JSON.stringify(req.body);
  }

  let res: Response;
  try {
    res = await guardedFetch(req.url, {
      method: req.method ?? (body ? 'POST' : 'GET'),
      headers,
      body,
      signal: req.signal,
    });
  } catch (e) {
    if (e instanceof GatewayError) throw e;
    if (req.signal.aborted) throw abortError(req.signal, req.provider, req.model);
    throw new GatewayError('network', `could not reach ${req.provider}`, {
      provider: req.provider,
      model: req.model,
      cause: e,
    });
  }

  const requestId = res.headers.get(req.requestIdHeader ?? 'x-request-id');
  let text: string;
  try {
    text = await res.text();
  } catch (e) {
    if (req.signal.aborted) throw abortError(req.signal, req.provider, req.model);
    throw new GatewayError('network', `${req.provider} closed the connection`, {
      provider: req.provider,
      model: req.model,
      requestId,
      cause: e,
    });
  }
  const parsed = parseJson(text);

  if (!res.ok) {
    const kind = req.classify?.(res.status, parsed) ?? kindForStatus(res.status);
    const retryAfterMs = parseRetryAfter(res.headers.get('retry-after')) ?? req.retryHint?.(parsed);
    throw new GatewayError(kind, `${req.provider} returned ${res.status}: ${errorMessage(parsed, text)}`, {
      provider: req.provider,
      model: req.model,
      status: res.status,
      retryAfterMs,
      requestId,
    });
  }
  if (parsed === undefined) {
    throw new GatewayError('server_error', `${req.provider} sent a response that is not JSON`, {
      provider: req.provider,
      model: req.model,
      status: res.status,
      requestId,
    });
  }
  return { data: parsed as T, headers: res.headers, requestId };
}

function parseJson(text: string): unknown {
  if (!text) return undefined;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

/** Pulls the human-readable message out of the usual `{error: {message}}` / `{error: "..."}` shapes. */
function errorMessage(parsed: unknown, raw: string): string {
  const err = (parsed as { error?: unknown } | undefined)?.error;
  if (typeof err === 'string') return truncate(err);
  if (err && typeof err === 'object' && typeof (err as { message?: unknown }).message === 'string') {
    return truncate((err as { message: string }).message);
  }
  return truncate(raw || 'no details');
}

function truncate(s: string): string {
  return s.length > MAX_ERROR_BODY_CHARS ? `${s.slice(0, MAX_ERROR_BODY_CHARS)}…` : s;
}

export function trimSlash(url: string): string {
  return url.replace(/\/+$/, '');
}

export function requireKey(provider: Provider, model: string, apiKey: string | null): string {
  if (!apiKey) throw new GatewayError('not_configured', `no API key is saved for ${provider}`, { provider, model });
  return apiKey;
}
