/** A field-level validation problem from a 422 (`errors: [{ path, message }]`). */
export interface FieldProblem {
  path: string;
  message: string;
}

/** A per-role capability-guard problem from PUT /v1/settings/roles (`errors: [{ role, problems[] }]`). */
export interface RoleProblem {
  role: string;
  problems: string[];
}

export interface ProblemInit {
  status: number;
  code: string;
  title: string;
  detail?: string;
  type?: string;
  errors?: unknown[];
  /** The full body for 409s, which carry the current state so the UI can refresh instead of overwriting. */
  body?: unknown;
}

/** Status codes worth retrying with the same Idempotency-Key: the write may not have happened, or may succeed later. */
const TRANSIENT_STATUSES = new Set([0, 408, 425, 429, 500, 502, 503, 504]);
/** 5xx codes that say "not set up yet" rather than "try again". */
const PERMANENT_CODES = new Set(['storage_not_configured', 'not_configured']);

/** An RFC 9457 problem (or a network failure, as status 0) from the API. */
export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly title: string;
  readonly detail: string | undefined;
  readonly type: string;
  readonly fieldErrors: FieldProblem[];
  readonly roleErrors: RoleProblem[];
  readonly body: unknown;

  constructor(init: ProblemInit) {
    super(init.detail ? `${init.title}: ${init.detail}` : init.title);
    this.name = 'ApiError';
    this.status = init.status;
    this.code = init.code;
    this.title = init.title;
    this.detail = init.detail;
    this.type = init.type ?? 'about:blank';
    this.body = init.body;
    const errors = Array.isArray(init.errors) ? init.errors : [];
    this.fieldErrors = errors.filter(isFieldProblem);
    this.roleErrors = errors.filter(isRoleProblem);
  }

  /** True when retrying the same request later may succeed. */
  get transient(): boolean {
    // The same write is still running on the server (same Idempotency-Key): wait and resend, never drop it.
    if (this.status === 409 && this.code === 'request_in_progress') return true;
    return TRANSIENT_STATUSES.has(this.status) && !PERMANENT_CODES.has(this.code);
  }

  /** True for 409: another tab or request moved on; refresh, never overwrite. */
  get conflict(): boolean {
    return this.status === 409 && this.code !== 'request_in_progress';
  }

  /** The first message for a field path, e.g. `displayName` or `inputs.0.text`. */
  fieldMessage(path: string): string | undefined {
    return this.fieldErrors.find((e) => e.path === path || e.path.startsWith(`${path}.`))?.message;
  }
}

function isFieldProblem(e: unknown): e is FieldProblem {
  return (
    typeof e === 'object' &&
    e !== null &&
    typeof (e as FieldProblem).path === 'string' &&
    typeof (e as FieldProblem).message === 'string'
  );
}

function isRoleProblem(e: unknown): e is RoleProblem {
  return (
    typeof e === 'object' &&
    e !== null &&
    typeof (e as RoleProblem).role === 'string' &&
    Array.isArray((e as RoleProblem).problems) &&
    (e as RoleProblem).problems.every((p) => typeof p === 'string')
  );
}

export function isApiError(e: unknown): e is ApiError {
  return e instanceof ApiError;
}

export function isAbortError(e: unknown): boolean {
  return typeof e === 'object' && e !== null && (e as { name?: string }).name === 'AbortError';
}

/** Plain-language fallbacks for responses that are not problem+json (proxies, gateways, HTML error pages). */
export function fallbackTitle(status: number): string {
  if (status === 0) return 'Can’t reach the server. Check your connection and try again.';
  if (status === 401) return 'Please sign in again.';
  if (status === 403) return 'You don’t have access to this.';
  if (status === 404) return 'Not found';
  if (status === 408 || status === 504) return 'The server took too long to answer.';
  if (status === 409) return 'This changed somewhere else. We loaded the latest version.';
  if (status === 413) return 'That is too large to send.';
  if (status === 429) return 'Too many requests. Wait a moment and try again.';
  if (status >= 500) return 'Something went wrong on our side.';
  return 'The request could not be completed.';
}

/** Builds an ApiError from any JSON body, tolerating bodies that only partly follow RFC 9457. */
export function problemFromBody(status: number, body: unknown): ApiError {
  const b = (typeof body === 'object' && body !== null ? body : {}) as Record<string, unknown>;
  const str = (v: unknown) => (typeof v === 'string' && v.length > 0 ? v : undefined);
  return new ApiError({
    status,
    code: str(b.code) ?? `http_${status}`,
    title: str(b.title) ?? fallbackTitle(status),
    detail: str(b.detail),
    type: str(b.type),
    errors: Array.isArray(b.errors) ? b.errors : undefined,
    body,
  });
}

/** One readable line for a toast or an inline error. */
export function describeError(e: unknown): string {
  if (isApiError(e)) {
    const fields = e.fieldErrors.map((f) => f.message).join(' ');
    return [e.title, e.detail, fields].filter(Boolean).join(' · ');
  }
  return fallbackTitle(500);
}

/** Codes meaning "no usable AI model is set up": from the API (409) or a failed background step's `problem`. */
const MODELS_NOT_READY = new Set(['models_not_ready', 'not_configured', 'capability']);

export function isModelsNotReady(e: unknown): boolean {
  return e instanceof ApiError && MODELS_NOT_READY.has(e.code);
}

export function isModelsNotReadyCode(code: string | null | undefined): boolean {
  return !!code && MODELS_NOT_READY.has(code);
}
