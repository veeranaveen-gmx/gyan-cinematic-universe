import type { Capability } from '@gcu/shared';
import type { GatewayErrorKind } from '../errors.js';
import { forDialect } from '../json-schema.js';
import type { AdapterRequest, AdapterResult, DiscoveredModel, ProviderAdapter, ProviderConnection } from '../types.js';
import { ZERO_USAGE } from '../types.js';
import { http, trimSlash } from './http.js';

const DEFAULT_BASE_URL = 'http://127.0.0.1:11434';
const SHOW_CONCURRENCY = 4;

function classify(status: number): GatewayErrorKind | undefined {
  // Ollama answers 503 while a model is loading or its queue is full.
  if (status === 503) return 'overloaded';
  return undefined;
}

function base(conn: ProviderConnection): string {
  return trimSlash(conn.baseUrl ?? DEFAULT_BASE_URL);
}

/** A key is optional: plain local Ollama has none, Ollama cloud and auth proxies do. */
function headers(conn: ProviderConnection): Record<string, string> {
  return conn.apiKey ? { authorization: `Bearer ${conn.apiKey}` } : {};
}

interface ChatBody {
  model?: string;
  message?: { content?: string };
  done_reason?: string;
  prompt_eval_count?: number;
  prompt_eval_cached_count?: number;
  eval_count?: number;
  total_duration?: number;
}

interface ShowBody {
  capabilities?: string[];
  model_info?: Record<string, unknown>;
}

/** Ollama reports capabilities per model. Audio input is not reliable across models, so it is never offered. */
export function ollamaCapabilities(show: ShowBody): Capability[] | null {
  const caps = show.capabilities ?? ['completion'];
  return caps.includes('completion') ? ['text', 'json'] : null;
}

function contextLength(info: Record<string, unknown> | undefined): number | null {
  for (const [key, value] of Object.entries(info ?? {})) {
    if (key.endsWith('.context_length') && typeof value === 'number') return value;
  }
  return null;
}

export const ollamaAdapter: ProviderAdapter = {
  provider: 'ollama',

  async listModels(conn, signal) {
    const { data } = await http<{ models?: Array<{ name: string; model?: string }> }>({
      provider: 'ollama',
      model: '*',
      url: `${base(conn)}/api/tags`,
      headers: headers(conn),
      signal,
      classify,
    });
    const names = (data.models ?? []).map((m) => m.model ?? m.name);
    const out: DiscoveredModel[] = [];
    // /api/show per model, a few at a time so a large local library does not stall the server.
    for (let i = 0; i < names.length; i += SHOW_CONCURRENCY) {
      const batch = names.slice(i, i + SHOW_CONCURRENCY);
      const shows = await Promise.all(
        batch.map((name) =>
          http<ShowBody>({
            provider: 'ollama',
            model: name,
            url: `${base(conn)}/api/show`,
            headers: headers(conn),
            body: { model: name },
            signal,
            classify,
          }).then((r) => r.data),
        ),
      );
      batch.forEach((name, j) => {
        const show = shows[j] ?? {};
        const capabilities = ollamaCapabilities(show);
        if (capabilities) {
          out.push({
            modelId: name,
            displayName: name,
            capabilities,
            contextTokens: contextLength(show.model_info),
            maxOutputTokens: null,
          });
        }
      });
    }
    return out.sort((a, b) => a.modelId.localeCompare(b.modelId));
  },

  async generate(conn, req: AdapterRequest): Promise<AdapterResult> {
    const body = {
      model: req.model,
      stream: false,
      messages: [
        { role: 'system', content: req.system },
        ...req.messages.map((m) => ({ role: m.role, content: m.content })),
      ],
      ...(req.structured ? { format: forDialect(req.structured.schema, 'ollama') } : {}),
      options: {
        num_predict: req.params.maxOutputTokens,
        ...(req.params.temperature !== undefined ? { temperature: req.params.temperature } : {}),
      },
      // `think` is left to each model's default: sending it to a model without thinking is an error.
    };
    const { data, requestId } = await http<ChatBody>({
      provider: 'ollama',
      model: req.model,
      url: `${base(conn)}/api/chat`,
      headers: headers(conn),
      body,
      signal: req.signal,
      classify,
    });
    const input = data.prompt_eval_count ?? 0;
    return {
      text: data.message?.content ?? '',
      finish: data.done_reason === 'length' ? 'length' : 'stop',
      servedModel: data.model ?? req.model,
      requestId,
      usage: {
        ...ZERO_USAGE,
        inputTokens: input,
        cachedInputTokens: Math.min(input, data.prompt_eval_cached_count ?? 0),
        outputTokens: data.eval_count ?? 0,
        gpuSeconds: (data.total_duration ?? 0) / 1e9,
      },
    };
  },
};
