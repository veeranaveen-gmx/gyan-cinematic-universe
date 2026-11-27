import type { Provider } from '@gcu/shared';

export type GatewayErrorKind =
  // The provider may succeed if asked again.
  | 'rate_limited'
  | 'overloaded'
  | 'server_error'
  | 'timeout'
  | 'network'
  | 'invalid_output'
  // Skip this model without calling it.
  | 'circuit_open'
  // Asking again will not help.
  | 'auth'
  | 'permission'
  | 'bad_request'
  | 'not_found'
  | 'quota'
  | 'refusal'
  | 'truncated'
  | 'filtered'
  | 'budget_exceeded'
  | 'capability'
  | 'not_configured'
  | 'cancelled';

const RETRYABLE: ReadonlySet<GatewayErrorKind> = new Set([
  'rate_limited',
  'overloaded',
  'server_error',
  'timeout',
  'network',
  'invalid_output',
]);

/** Kinds where the backup model gets a turn. Refusals never fail over: another model must not be used to get round a policy decision. */
const FAILOVER: ReadonlySet<GatewayErrorKind> = new Set([...RETRYABLE, 'circuit_open', 'quota', 'auth', 'not_found']);

/** Kinds that say the provider itself is unhealthy, which is what the circuit breaker counts. */
const UNHEALTHY: ReadonlySet<GatewayErrorKind> = new Set(['overloaded', 'server_error', 'timeout', 'network']);

export interface GatewayErrorOptions {
  provider?: Provider;
  model?: string;
  status?: number;
  retryAfterMs?: number;
  requestId?: string | null;
  cause?: unknown;
}

export class GatewayError extends Error {
  override readonly name = 'GatewayError';
  readonly kind: GatewayErrorKind;
  readonly provider: Provider | undefined;
  readonly model: string | undefined;
  readonly status: number | undefined;
  readonly retryAfterMs: number | undefined;
  readonly requestId: string | null;

  constructor(kind: GatewayErrorKind, message: string, opts: GatewayErrorOptions = {}) {
    super(scrubSecrets(message), opts.cause === undefined ? undefined : { cause: opts.cause });
    this.kind = kind;
    this.provider = opts.provider;
    this.model = opts.model;
    this.status = opts.status;
    this.retryAfterMs = opts.retryAfterMs;
    this.requestId = opts.requestId ?? null;
  }

  get retryable(): boolean {
    return RETRYABLE.has(this.kind);
  }

  get failover(): boolean {
    return FAILOVER.has(this.kind);
  }

  get unhealthy(): boolean {
    return UNHEALTHY.has(this.kind);
  }
}

export function isGatewayError(e: unknown): e is GatewayError {
  return e instanceof GatewayError;
}

// Provider error messages sometimes echo part of the key ("Incorrect API key provided: sk-ab***yz").
const KEY_PATTERN = /\b(sk-ant-|sk-proj-|sk-|AIza)[A-Za-z0-9_*-]{4,}/g;

export function scrubSecrets(text: string): string {
  return text.replace(KEY_PATTERN, '$1[redacted]');
}

/** Status-code classification shared by the HTTP adapters. Provider-specific codes are handled before this. */
export function kindForStatus(status: number): GatewayErrorKind {
  if (status === 400 || status === 413 || status === 422) return 'bad_request';
  if (status === 401) return 'auth';
  if (status === 402) return 'quota';
  if (status === 403) return 'permission';
  if (status === 404) return 'not_found';
  if (status === 408) return 'timeout';
  if (status === 429) return 'rate_limited';
  if (status === 499) return 'cancelled';
  if (status === 503 || status === 529) return 'overloaded';
  if (status === 504) return 'timeout';
  if (status >= 500) return 'server_error';
  return 'bad_request';
}

/** Reads `retry-after` as seconds or an HTTP date. */
export function parseRetryAfter(value: string | null | undefined, now = Date.now()): number | undefined {
  if (!value) return undefined;
  const seconds = Number(value);
  if (Number.isFinite(seconds) && seconds >= 0) return Math.round(seconds * 1000);
  const at = Date.parse(value);
  return Number.isNaN(at) ? undefined : Math.max(0, at - now);
}

/** Turns an abort into the right kind: our own deadline is a timeout, anything else is the caller giving up. */
export function abortError(signal: AbortSignal, provider: Provider, model: string): GatewayError {
  const reason: unknown = signal.reason;
  const timedOut = reason instanceof Error && reason.name === 'TimeoutError';
  return timedOut
    ? new GatewayError('timeout', `${provider} did not answer in time`, { provider, model })
    : new GatewayError('cancelled', 'the call was cancelled', { provider, model });
}
