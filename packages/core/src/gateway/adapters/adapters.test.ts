import { afterEach, describe, expect, it, vi } from 'vitest';
import { fetchStub, json } from '../../test/fakes.js';
import type { AdapterRequest, ProviderConnection } from '../types.js';
import { anthropicAdapter } from './anthropic.js';
import { geminiAdapter } from './gemini.js';
import { ollamaAdapter } from './ollama.js';
import { openAiAdapter, openAiCapabilities } from './openai.js';

const conn: ProviderConnection = { apiKey: 'sk-test-0000', baseUrl: null };
const schema = {
  type: 'object',
  properties: { a: { type: 'integer' }, note: { type: 'string', minLength: 1 } },
  required: ['a'],
};

function request(over: Partial<AdapterRequest> = {}): AdapterRequest {
  return {
    model: 'm',
    system: 'sys',
    messages: [{ role: 'user', content: 'hi' }],
    params: { maxOutputTokens: 256, reasoningEffort: 'low' },
    signal: AbortSignal.timeout(5000),
    ...over,
  };
}

function stub(responses: Array<Response | Error>): ReturnType<typeof fetchStub> {
  const s = fetchStub(responses);
  vi.stubGlobal('fetch', s.fn);
  return s;
}

function sentBody(s: ReturnType<typeof fetchStub>, i = 0): Record<string, unknown> {
  return JSON.parse(String(s.calls[i]?.init.body)) as Record<string, unknown>;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('openai', () => {
  it('sends a Responses API call with a strict schema and reads text and usage', async () => {
    const s = stub([
      json(
        {
          model: 'gpt-6.2-sol-2026-10-01',
          status: 'completed',
          output: [
            { type: 'reasoning' },
            {
              type: 'message',
              content: [
                { type: 'output_text', text: '{"a":' },
                { type: 'output_text', text: '1}' },
              ],
            },
          ],
          usage: {
            input_tokens: 100,
            input_tokens_details: { cached_tokens: 40 },
            output_tokens: 30,
            output_tokens_details: { reasoning_tokens: 12 },
          },
        },
        200,
        { 'x-request-id': 'req_abc' },
      ),
    ]);
    const out = await openAiAdapter.generate(
      conn,
      request({ model: 'gpt-6.2-sol', structured: { name: 'turn', schema } }),
    );

    expect(s.calls[0]?.url).toBe('https://api.openai.com/v1/responses');
    expect((s.calls[0]?.init.headers as Record<string, string>).authorization).toBe('Bearer sk-test-0000');
    const body = sentBody(s);
    expect(body).toMatchObject({ store: false, max_output_tokens: 256, reasoning: { effort: 'low' } });
    expect((body.input as unknown[])[0]).toEqual({ role: 'developer', content: 'sys' });
    expect(body.text).toEqual({
      format: {
        type: 'json_schema',
        name: 'turn',
        strict: true,
        schema: {
          type: 'object',
          properties: { a: { type: 'integer' }, note: { anyOf: [{ type: 'string' }, { type: 'null' }] } },
          required: ['a', 'note'],
          additionalProperties: false,
        },
      },
    });
    expect(out).toMatchObject({
      text: '{"a":1}',
      finish: 'stop',
      servedModel: 'gpt-6.2-sol-2026-10-01',
      requestId: 'req_abc',
      usage: { inputTokens: 100, cachedInputTokens: 40, outputTokens: 30, reasoningTokens: 12 },
    });
  });

  it('reports refusals and truncation', async () => {
    stub([
      json({ status: 'completed', output: [{ type: 'message', content: [{ type: 'refusal', refusal: 'no' }] }] }),
      json({ status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' }, output: [] }),
      json({ status: 'incomplete', incomplete_details: { reason: 'content_filter' }, output: [] }),
    ]);
    expect((await openAiAdapter.generate(conn, request())).finish).toBe('refusal');
    expect((await openAiAdapter.generate(conn, request())).finish).toBe('length');
    expect((await openAiAdapter.generate(conn, request())).finish).toBe('filtered');
  });

  it('treats a spent quota as non-retryable and honours retry-after on overload', async () => {
    stub([
      json({ error: { message: 'You exceeded your current quota', code: 'insufficient_quota' } }, 429),
      json({ error: { message: 'busy', code: 'server_is_overloaded' } }, 503, { 'retry-after': '2' }),
    ]);
    await expect(openAiAdapter.generate(conn, request())).rejects.toMatchObject({ kind: 'quota', retryable: false });
    await expect(openAiAdapter.generate(conn, request())).rejects.toMatchObject({
      kind: 'overloaded',
      retryAfterMs: 2000,
    });
  });

  it('does not leak the key from an auth error', async () => {
    stub([json({ error: { message: 'Incorrect API key provided: sk-test-0000.' } }, 401)]);
    const err = await openAiAdapter.generate(conn, request()).then(
      () => new Error('expected a failure'),
      (e: unknown) => e as Error,
    );
    expect(err).toMatchObject({ kind: 'auth' });
    expect(err.message).not.toContain('0000');
  });

  it('needs a key', async () => {
    await expect(openAiAdapter.generate({ apiKey: null, baseUrl: null }, request())).rejects.toMatchObject({
      kind: 'not_configured',
    });
  });

  it('transcribes with multipart and reads duration usage', async () => {
    const s = stub([json({ text: 'Theo ran.', usage: { type: 'duration', seconds: 42 } })]);
    const out = await openAiAdapter.transcribe!(conn, {
      model: 'gpt-transcribe',
      audio: new Uint8Array([1, 2, 3]),
      mimeType: 'audio/mpeg',
      fileName: 'note.mp3',
      signal: AbortSignal.timeout(5000),
    });
    expect(s.calls[0]?.url).toBe('https://api.openai.com/v1/audio/transcriptions');
    const form = s.calls[0]?.init.body as FormData;
    expect(form.get('model')).toBe('gpt-transcribe');
    expect((form.get('file') as File).name).toBe('note.mp3');
    expect(out).toMatchObject({ text: 'Theo ran.', usage: { audioSeconds: 42 } });
  });

  it('reads capabilities from model IDs', () => {
    expect(openAiCapabilities('gpt-6.2-sol')).toEqual(['text', 'json']);
    expect(openAiCapabilities('gpt-transcribe')).toEqual(['audio']);
    expect(openAiCapabilities('text-embedding-3-large')).toBeNull();
    expect(openAiCapabilities('gpt-image-2')).toBeNull();
  });
});

describe('gemini', () => {
  it('sends generateContent with the key in a header and skips thought parts', async () => {
    const s = stub([
      json({
        modelVersion: 'gemini-4-neon-001',
        candidates: [
          { finishReason: 'STOP', content: { parts: [{ text: 'thinking…', thought: true }, { text: '{"a":2}' }] } },
        ],
        usageMetadata: {
          promptTokenCount: 50,
          cachedContentTokenCount: 10,
          candidatesTokenCount: 7,
          thoughtsTokenCount: 20,
        },
      }),
    ]);
    const out = await geminiAdapter.generate(
      conn,
      request({ model: 'gemini-4-neon', structured: { name: 't', schema } }),
    );
    expect(s.calls[0]?.url).toBe(
      'https://generativelanguage.googleapis.com/v1beta/models/gemini-4-neon:generateContent',
    );
    expect(s.calls[0]?.url).not.toContain('key=');
    expect((s.calls[0]?.init.headers as Record<string, string>)['x-goog-api-key']).toBe('sk-test-0000');
    expect(sentBody(s).generationConfig).toEqual({
      maxOutputTokens: 256,
      thinkingConfig: { thinkingLevel: 'low', includeThoughts: false },
      responseMimeType: 'application/json',
      responseJsonSchema: {
        type: 'object',
        properties: { a: { type: 'integer' }, note: { type: 'string' } },
        required: ['a'],
      },
    });
    expect(out).toMatchObject({
      text: '{"a":2}',
      finish: 'stop',
      servedModel: 'gemini-4-neon-001',
      usage: { inputTokens: 50, cachedInputTokens: 10, outputTokens: 27, reasoningTokens: 20 },
    });
  });

  it('maps blocked prompts, safety stops and rate limits', async () => {
    stub([
      json({ promptFeedback: { blockReason: 'SAFETY' } }),
      json({ candidates: [{ finishReason: 'MAX_TOKENS', content: { parts: [{ text: '{"a"' }] } }] }),
      json(
        {
          error: {
            code: 429,
            status: 'RESOURCE_EXHAUSTED',
            message: 'quota',
            details: [{ '@type': 'type.googleapis.com/google.rpc.RetryInfo', retryDelay: '7s' }],
          },
        },
        429,
      ),
    ]);
    expect((await geminiAdapter.generate(conn, request())).finish).toBe('filtered');
    expect((await geminiAdapter.generate(conn, request())).finish).toBe('length');
    await expect(geminiAdapter.generate(conn, request())).rejects.toMatchObject({
      kind: 'rate_limited',
      retryAfterMs: 7000,
    });
  });

  it('transcribes small audio inline', async () => {
    const s = stub([json({ candidates: [{ finishReason: 'STOP', content: { parts: [{ text: ' Theo ran. ' }] } }] })]);
    const out = await geminiAdapter.transcribe!(conn, {
      model: 'gemini-3.5-transcribe',
      audio: new Uint8Array([1, 2, 3]),
      mimeType: 'audio/mp3',
      fileName: 'a.mp3',
      signal: AbortSignal.timeout(5000),
    });
    const parts = (sentBody(s).contents as Array<{ parts: Array<Record<string, unknown>> }>)[0]?.parts;
    expect(parts?.[1]).toEqual({ inlineData: { mimeType: 'audio/mp3', data: 'AQID' } });
    expect(out.text).toBe('Theo ran.');
  });
});

describe('ollama', () => {
  it('calls /api/chat with a format schema and meters GPU seconds', async () => {
    const s = stub([
      json({
        model: 'qwen3:8b',
        message: { content: '{"a":3}' },
        done_reason: 'stop',
        prompt_eval_count: 40,
        eval_count: 9,
        total_duration: 2_500_000_000,
      }),
    ]);
    const out = await ollamaAdapter.generate(
      { apiKey: null, baseUrl: 'http://10.0.0.5:11434/' },
      request({ model: 'qwen3:8b', structured: { name: 't', schema } }),
    );
    expect(s.calls[0]?.url).toBe('http://10.0.0.5:11434/api/chat');
    expect((s.calls[0]?.init.headers as Record<string, string>).authorization).toBeUndefined();
    const body = sentBody(s);
    expect(body).toMatchObject({ stream: false, options: { num_predict: 256 }, format: schema });
    expect(body).not.toHaveProperty('think');
    expect(out).toMatchObject({
      text: '{"a":3}',
      finish: 'stop',
      usage: { inputTokens: 40, outputTokens: 9, gpuSeconds: 2.5 },
    });
  });

  it('lists local models with their context length', async () => {
    stub([
      json({
        models: [
          { name: 'qwen3:8b', model: 'qwen3:8b' },
          { name: 'nomic-embed', model: 'nomic-embed' },
        ],
      }),
      json({ capabilities: ['completion', 'thinking'], model_info: { 'qwen3.context_length': 40960 } }),
      json({ capabilities: ['embedding'] }),
    ]);
    expect(await ollamaAdapter.listModels({ apiKey: null, baseUrl: null }, AbortSignal.timeout(5000))).toEqual([
      {
        modelId: 'qwen3:8b',
        displayName: 'qwen3:8b',
        capabilities: ['text', 'json'],
        contextTokens: 40960,
        maxOutputTokens: null,
      },
    ]);
  });

  it('reports an unreachable server as a network error', async () => {
    stub([new TypeError('fetch failed')]);
    await expect(ollamaAdapter.generate({ apiKey: null, baseUrl: null }, request())).rejects.toMatchObject({
      kind: 'network',
      retryable: true,
    });
  });
});

function sse(events: Array<Record<string, unknown>>, headers: Record<string, string> = {}): Response {
  const text = events.map((e) => `event: ${String(e.type)}\ndata: ${JSON.stringify(e)}\n\n`).join('');
  return new Response(text, { status: 200, headers: { 'content-type': 'text/event-stream', ...headers } });
}

function claudeStream(stopReason: string, text: string): Response {
  return sse(
    [
      {
        type: 'message_start',
        message: {
          id: 'msg_1',
          type: 'message',
          role: 'assistant',
          model: 'claude-sonnet-5-5',
          content: [],
          stop_reason: null,
          stop_sequence: null,
          usage: { input_tokens: 10, output_tokens: 1, cache_read_input_tokens: 90, cache_creation_input_tokens: 5 },
        },
      },
      { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } },
      { type: 'content_block_stop', index: 0 },
      { type: 'message_delta', delta: { stop_reason: stopReason, stop_sequence: null }, usage: { output_tokens: 25 } },
      { type: 'message_stop' },
    ],
    { 'request-id': 'req_claude' },
  );
}

describe('anthropic', () => {
  it('streams a structured answer with cached system prompt, effort and server-side fallback', async () => {
    const s = stub([claudeStream('end_turn', '{"a":4}')]);
    const out = await anthropicAdapter.generate(
      conn,
      request({ model: 'claude-sonnet-5-5', structured: { name: 't', schema } }),
    );

    expect(s.calls[0]?.url).toContain('https://api.anthropic.com/v1/messages');
    const body = sentBody(s);
    expect(body).toMatchObject({
      model: 'claude-sonnet-5-5',
      max_tokens: 256,
      stream: true,
      fallbacks: 'default',
      system: [{ type: 'text', text: 'sys', cache_control: { type: 'ephemeral' } }],
      output_config: { effort: 'low', format: { type: 'json_schema' } },
    });
    expect(body).not.toHaveProperty('temperature');
    const headers = new Headers(s.calls[0]?.init.headers);
    expect(headers.get('anthropic-beta')).toContain('server-side-fallback-2026-07-01');
    expect(out).toMatchObject({
      text: '{"a":4}',
      finish: 'stop',
      servedModel: 'claude-sonnet-5-5',
      requestId: 'req_claude',
      usage: { inputTokens: 105, cachedInputTokens: 90, outputTokens: 25 },
    });
  });

  it('reports a refusal from the stop reason', async () => {
    stub([claudeStream('refusal', '')]);
    expect((await anthropicAdapter.generate(conn, request())).finish).toBe('refusal');
  });

  it('leaves the beta off behind a custom base URL', async () => {
    const s = stub([claudeStream('end_turn', 'x')]);
    await anthropicAdapter.generate({ apiKey: 'k', baseUrl: 'https://10.0.0.6' }, request());
    expect(sentBody(s)).not.toHaveProperty('fallbacks');
  });

  it('maps an overloaded API to a retryable error', async () => {
    stub([json({ type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } }, 529)]);
    await expect(anthropicAdapter.generate(conn, request())).rejects.toMatchObject({
      kind: 'overloaded',
      retryable: true,
    });
  });
});
