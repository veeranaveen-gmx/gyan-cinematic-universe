import { describe, expect, it, vi } from 'vitest';
import { createClient, onSessionLost } from './client';
import { ApiError, describeError } from './problem';

function json(status: number, body: unknown, type = 'application/json') {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': type } });
}

function setup(responses: Array<Response | Error>) {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const fetchMock = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init: init ?? {} });
    const next = responses.shift();
    if (!next) throw new Error('no more responses');
    if (next instanceof Error) throw next;
    return next;
  });
  const sleeps: number[] = [];
  const api = createClient({
    fetch: fetchMock as unknown as typeof fetch,
    sleep: async (ms) => void sleeps.push(ms),
  });
  return { api, calls, sleeps };
}

describe('API client', () => {
  it('returns parsed JSON and sends the idempotency key on writes', async () => {
    const { api, calls } = setup([json(201, { id: 'p1' })]);
    const res = await api.request<{ id: string }>('/v1/projects', {
      method: 'POST',
      body: { title: 'x' },
      idempotencyKey: 'k-1',
    });
    expect(res).toEqual({ id: 'p1' });
    const headers = calls[0]!.init.headers as Record<string, string>;
    expect(headers['Idempotency-Key']).toBe('k-1');
    expect(headers['Content-Type']).toBe('application/json');
    expect(calls[0]!.init.body).toBe('{"title":"x"}');
  });

  it('returns undefined for 204', async () => {
    const { api } = setup([new Response(null, { status: 204 })]);
    await expect(api.request('/v1/x', { method: 'DELETE', idempotencyKey: 'k' })).resolves.toBeUndefined();
  });

  it('turns problem+json into an ApiError with field errors', async () => {
    const { api } = setup([
      json(
        422,
        {
          type: 'https://errors.gcu.app/validation_failed',
          status: 422,
          code: 'validation_failed',
          title: 'Some values are not valid',
          errors: [{ path: 'displayName', message: 'Too small' }],
        },
        'application/problem+json',
      ),
    ]);
    const err = (await api
      .request('/v1/me', { method: 'PATCH', body: {}, idempotencyKey: 'k' })
      .catch((e) => e)) as ApiError;
    expect(err).toBeInstanceOf(ApiError);
    expect(err).toMatchObject({ status: 422, code: 'validation_failed', title: 'Some values are not valid' });
    expect(err.fieldMessage('displayName')).toBe('Too small');
    expect(err.transient).toBe(false);
    expect(describeError(err)).toBe('Some values are not valid · Too small');
  });

  it('reads per-role problems from the capability guard', async () => {
    const { api } = setup([
      json(422, {
        status: 422,
        code: 'capability_guard',
        title: 'Some jobs cannot run on the chosen models',
        errors: [{ role: 'transcriber', problems: ['Main model gpt-x can’t do audio input'] }],
      }),
    ]);
    const err = (await api
      .request('/v1/settings/roles', { method: 'PUT', idempotencyKey: 'k' })
      .catch((e) => e)) as ApiError;
    expect(err.roleErrors).toEqual([{ role: 'transcriber', problems: ['Main model gpt-x can’t do audio input'] }]);
    expect(err.fieldErrors).toEqual([]);
  });

  it('keeps the current state from a 409 so the caller can refresh', async () => {
    const current = { code: 'stale_version', title: 'The story moved on', status: 409, story: { version: 4 } };
    const { api } = setup([json(409, current)]);
    const err = (await api
      .request('/v1/p/story/edits', { method: 'POST', idempotencyKey: 'k' })
      .catch((e) => e)) as ApiError;
    expect(err.conflict).toBe(true);
    expect(err.body).toEqual(current);
  });

  it('falls back to a plain message for non-JSON error pages', async () => {
    const { api } = setup([
      new Response('<html>Bad gateway</html>', { status: 404, headers: { 'content-type': 'text/html' } }),
    ]);
    const err = (await api.request('/v1/projects', { retries: 0 }).catch((e) => e)) as ApiError;
    expect(err).toMatchObject({ status: 404, code: 'http_404', title: 'Not found' });
  });

  it('retries transient failures on reads with back-off, then succeeds', async () => {
    const { api, calls, sleeps } = setup([
      new TypeError('Failed to fetch'),
      json(503, { code: 'unavailable', title: 'Busy' }),
      json(200, { ok: true }),
    ]);
    await expect(api.request('/v1/projects')).resolves.toEqual({ ok: true });
    expect(calls).toHaveLength(3);
    expect(sleeps).toHaveLength(2);
  });

  it('does not retry writes by itself and reports network failures as status 0', async () => {
    const { api, calls } = setup([new TypeError('Failed to fetch')]);
    const err = (await api
      .request('/v1/projects', { method: 'POST', idempotencyKey: 'k' })
      .catch((e) => e)) as ApiError;
    expect(calls).toHaveLength(1);
    expect(err).toMatchObject({ status: 0, code: 'network_error' });
    expect(err.transient).toBe(true);
  });

  it('does not retry permanent server answers such as storage_not_configured', async () => {
    const { api, calls } = setup([
      json(503, { code: 'storage_not_configured', title: 'Uploads are not set up', status: 503 }),
    ]);
    const err = (await api.request('/v1/uploads').catch((e) => e)) as ApiError;
    expect(calls).toHaveLength(1);
    expect(err.code).toBe('storage_not_configured');
  });

  it('lets a caller cancel without turning it into an ApiError', async () => {
    const controller = new AbortController();
    const reason = new DOMException('cancelled', 'AbortError');
    const { api } = setup([reason]);
    controller.abort(reason);
    const err = await api.request('/v1/projects', { signal: controller.signal }).catch((e) => e);
    expect(err).not.toBeInstanceOf(ApiError);
    expect((err as DOMException).name).toBe('AbortError');
  });
});

describe('ApiError classification', () => {
  it('treats "still in progress" as a wait-and-resend, not a conflict', () => {
    const inProgress = new ApiError({
      status: 409,
      code: 'request_in_progress',
      title: 'The same request is still being processed',
    });
    expect(inProgress.transient).toBe(true);
    expect(inProgress.conflict).toBe(false);
    const stale = new ApiError({ status: 409, code: 'stale_turn', title: 'This question was already answered' });
    expect(stale.transient).toBe(false);
    expect(stale.conflict).toBe(true);
  });

  it('tells the session state when a call finds the session gone, but not for the sign-in calls themselves', async () => {
    const lost = vi.fn();
    const off = onSessionLost(lost);
    const { api } = setup([
      json(401, { status: 401, code: 'unauthenticated', title: 'Sign in to continue' }, 'application/problem+json'),
      json(401, { status: 401, code: 'invalid_credentials', title: 'No' }, 'application/problem+json'),
      json(401, { status: 401, code: 'unauthenticated', title: 'Sign in' }, 'application/problem+json'),
    ]);
    await expect(api.request('/v1/projects')).rejects.toBeInstanceOf(ApiError);
    await expect(api.request('/v1/auth/login', { method: 'POST', body: {} })).rejects.toBeInstanceOf(ApiError);
    await expect(api.request('/v1/auth/session')).rejects.toBeInstanceOf(ApiError);
    expect(lost).toHaveBeenCalledTimes(1);
    off();
  });
});
