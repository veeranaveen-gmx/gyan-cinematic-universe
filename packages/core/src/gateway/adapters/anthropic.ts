import Anthropic from '@anthropic-ai/sdk';
import { transformJSONSchema } from '@anthropic-ai/sdk/lib/transform-json-schema';
import type { Capability } from '@gcu/shared';
import { GatewayError, abortError, kindForStatus, parseRetryAfter } from '../errors.js';
import type {
  AdapterRequest,
  AdapterResult,
  DiscoveredModel,
  FinishReason,
  ProviderAdapter,
  ProviderConnection,
} from '../types.js';
import { ZERO_USAGE } from '../types.js';
import { guardedFetch } from '../net-guard.js';
import { requireKey } from './http.js';

/**
 * Server-side fallback: when the requested model declines for policy reasons, Anthropic retries on its
 * default substitute model. Models without fallback support ignore "default" and run alone.
 */
const FALLBACK_BETA = 'server-side-fallback-2026-07-01';

function client(conn: ProviderConnection, model: string): Anthropic {
  return new Anthropic({
    apiKey: requireKey('anthropic', model, conn.apiKey),
    // A custom address (proxy or gateway) is checked on every call, like the other adapters.
    ...(conn.baseUrl ? { baseURL: conn.baseUrl, fetch: guardedFetch } : {}),
    // The gateway owns retries and deadlines (through the abort signal).
    maxRetries: 0,
    timeout: 10 * 60 * 1000,
  });
}

/** Maps SDK errors onto gateway kinds. */
export function mapAnthropicError(e: unknown, signal: AbortSignal, model: string): GatewayError {
  if (e instanceof GatewayError) return e;
  if (e instanceof Anthropic.APIUserAbortError || signal.aborted) return abortError(signal, 'anthropic', model);
  if (e instanceof Anthropic.APIConnectionTimeoutError) {
    return new GatewayError('timeout', 'anthropic did not answer in time', { provider: 'anthropic', model, cause: e });
  }
  if (e instanceof Anthropic.APIConnectionError) {
    return new GatewayError('network', 'could not reach anthropic', { provider: 'anthropic', model, cause: e });
  }
  if (e instanceof Anthropic.APIError) {
    const status = typeof e.status === 'number' ? e.status : 500;
    // A billing problem arrives as a 400 invalid_request_error.
    const kind = /credit balance|billing/i.test(e.message) ? 'quota' : kindForStatus(status);
    return new GatewayError(kind, `anthropic returned ${status}: ${e.message}`, {
      provider: 'anthropic',
      model,
      status,
      retryAfterMs: parseRetryAfter(e.headers?.get('retry-after')),
      requestId: e.requestID ?? null,
      cause: e,
    });
  }
  return new GatewayError('server_error', 'unexpected error calling anthropic', {
    provider: 'anthropic',
    model,
    cause: e,
  });
}

function finishFor(stopReason: string | null): FinishReason {
  if (stopReason === 'refusal') return 'refusal';
  if (stopReason === 'max_tokens' || stopReason === 'model_context_window_exceeded') return 'length';
  return 'stop';
}

export const anthropicAdapter: ProviderAdapter = {
  provider: 'anthropic',

  async listModels(conn, signal) {
    const out: DiscoveredModel[] = [];
    try {
      for await (const m of client(conn, '*').models.list({ limit: 100 }, { signal })) {
        const capabilities: Capability[] = ['text'];
        if (m.capabilities?.structured_outputs?.supported) capabilities.push('json');
        out.push({
          modelId: m.id,
          displayName: m.display_name,
          capabilities,
          contextTokens: m.max_input_tokens ?? null,
          maxOutputTokens: m.max_tokens ?? null,
        });
      }
    } catch (e) {
      throw mapAnthropicError(e, signal, '*');
    }
    return out;
  },

  async generate(conn, req: AdapterRequest): Promise<AdapterResult> {
    const outputConfig = {
      ...(req.params.reasoningEffort ? { effort: req.params.reasoningEffort } : {}),
      ...(req.structured
        ? { format: { type: 'json_schema' as const, schema: transformJSONSchema(req.structured.schema) } }
        : {}),
    };
    // Proxies and gateways in front of the API may not know the beta, so it is only sent first-party.
    const firstParty = !conn.baseUrl;
    try {
      const stream = client(conn, req.model).beta.messages.stream(
        {
          model: req.model,
          // Thinking counts towards max_tokens on current models; callers size this with headroom.
          max_tokens: req.params.maxOutputTokens,
          system: [{ type: 'text', text: req.system, cache_control: { type: 'ephemeral' } }],
          messages: req.messages.map((m) => ({ role: m.role, content: m.content })),
          ...(Object.keys(outputConfig).length > 0 ? { output_config: outputConfig } : {}),
          ...(firstParty ? { fallbacks: 'default' as const, betas: [FALLBACK_BETA] } : {}),
          // Temperature is not sent: current Claude models reject it.
        },
        { signal: req.signal },
      );
      const msg = await stream.finalMessage();
      let text = '';
      for (const block of msg.content) if (block.type === 'text') text += block.text;
      const u = msg.usage;
      const cacheRead = u.cache_read_input_tokens ?? 0;
      return {
        text,
        finish: finishFor(msg.stop_reason),
        servedModel: msg.model,
        requestId: stream.request_id ?? null,
        usage: {
          ...ZERO_USAGE,
          inputTokens: u.input_tokens + cacheRead + (u.cache_creation_input_tokens ?? 0),
          cachedInputTokens: cacheRead,
          outputTokens: u.output_tokens,
          reasoningTokens: u.output_tokens_details?.thinking_tokens ?? 0,
        },
      };
    } catch (e) {
      throw mapAnthropicError(e, req.signal, req.model);
    }
  },
};
