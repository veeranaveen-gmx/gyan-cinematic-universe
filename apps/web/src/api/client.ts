import { ApiError, fallbackTitle, isAbortError, problemFromBody } from './problem';

export type HttpMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

export interface RequestOptions {
  method?: HttpMethod;
  body?: unknown;
  /** Required on writes so a retry of the same logical change is applied once. */
  idempotencyKey?: string;
  signal?: AbortSignal;
  /** Model-backed calls take 5–30 s on the server; give them room. */
  timeoutMs?: number;
  /** Automatic retries for transient failures. Only reads retry by default; writes retry through the write queue. */
  retries?: number;
}

export interface ClientConfig {
  baseUrl: string;
  fetch: typeof fetch;
  /** Waits between retries; replaced in tests. */
  sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  defaultTimeoutMs: number;
}

const DEFAULT_TIMEOUT_MS = 30_000;
const MAX_BACKOFF_MS = 8_000;

function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener(
      'abort',
      () => {
        clearTimeout(timer);
        reject(signal.reason);
      },
      { once: true },
    );
  });
}

/**
 * Problems that mean the session ended or changed underneath the page (signed out elsewhere, expired, blocked,
 * still waiting for approval). The session state listens and shows the sign-in or waiting page.
 */
const SESSION_CODES = new Set(['unauthenticated', 'account_pending', 'account_blocked']);
const sessionListeners = new Set<() => void>();
export function onSessionLost(fn: () => void): () => void {
  sessionListeners.add(fn);
  return () => sessionListeners.delete(fn);
}

export function newIdempotencyKey(): string {
  return crypto.randomUUID();
}

/** Exponential back-off with full jitter, so many clients recovering at once don't stampede the API. */
export function backoffDelay(attempt: number, baseMs = 300, maxMs = MAX_BACKOFF_MS): number {
  const ceiling = Math.min(maxMs, baseMs * 2 ** attempt);
  return Math.round(ceiling / 2 + Math.random() * (ceiling / 2));
}

function isJson(contentType: string | null): boolean {
  return !!contentType && /\bjson\b/i.test(contentType);
}

export function createClient(overrides: Partial<ClientConfig> = {}) {
  const config: ClientConfig = {
    baseUrl: '',
    fetch: (...args) => globalThis.fetch(...args),
    sleep: abortableSleep,
    defaultTimeoutMs: DEFAULT_TIMEOUT_MS,
    ...overrides,
  };

  async function once<T>(path: string, options: RequestOptions): Promise<T> {
    const method = options.method ?? 'GET';
    const headers: Record<string, string> = { Accept: 'application/json, application/problem+json' };
    if (options.body !== undefined) headers['Content-Type'] = 'application/json';
    if (options.idempotencyKey) headers['Idempotency-Key'] = options.idempotencyKey;

    const timeout = AbortSignal.timeout(options.timeoutMs ?? config.defaultTimeoutMs);
    const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;

    let res: Response;
    try {
      res = await config.fetch(`${config.baseUrl}${path}`, {
        method,
        headers,
        body: options.body === undefined ? undefined : JSON.stringify(options.body),
        signal,
        credentials: 'same-origin',
      });
    } catch (e) {
      // The caller cancelled: let it propagate so the caller can ignore it.
      if (options.signal?.aborted) throw options.signal.reason ?? e;
      if (timeout.aborted || (isAbortError(e) && !options.signal?.aborted)) {
        throw new ApiError({ status: 408, code: 'timeout', title: fallbackTitle(408) });
      }
      throw new ApiError({ status: 0, code: 'network_error', title: fallbackTitle(0) });
    }

    if (res.status === 204 || res.status === 205) return undefined as T;
    const contentType = res.headers.get('content-type');
    let body: unknown = undefined;
    if (isJson(contentType)) {
      try {
        body = await res.json();
      } catch {
        if (res.ok) throw new ApiError({ status: 502, code: 'bad_response', title: fallbackTitle(502) });
      }
    } else if (!res.ok) {
      // An HTML or text error page from a proxy: read and drop it, then report by status alone.
      await res.text().catch(() => undefined);
    }
    if (!res.ok) {
      const problem = problemFromBody(res.status, body);
      if (SESSION_CODES.has(problem.code) && !path.startsWith('/v1/auth/')) sessionListeners.forEach((l) => l());
      throw problem;
    }
    if (body === undefined && res.status !== 200 && res.status !== 201) return undefined as T;
    if (body === undefined) throw new ApiError({ status: 502, code: 'bad_response', title: fallbackTitle(502) });
    return body as T;
  }

  async function request<T>(path: string, options: RequestOptions = {}): Promise<T> {
    const method = options.method ?? 'GET';
    const retries = options.retries ?? (method === 'GET' ? 2 : 0);
    for (let attempt = 0; ; attempt++) {
      try {
        return await once<T>(path, options);
      } catch (e) {
        const retryable = e instanceof ApiError && e.transient && attempt < retries;
        if (!retryable) throw e;
        await config.sleep(backoffDelay(attempt), options.signal);
      }
    }
  }

  return { request, config };
}

export type ApiClient = ReturnType<typeof createClient>;

/** The app-wide client. All API calls go through it so errors, timeouts and idempotency behave the same everywhere. */
export const client = createClient();
