/**
 * Opt-in checks against the real provider APIs. Each runs only when its key is in the environment
 * for that one command, e.g. `LIVE_OPENAI_API_KEY=... pnpm --filter @gcu/core test live`. Keys are never saved.
 */
import { z } from 'zod';
import { describe, expect, it } from 'vitest';
import type { Provider } from '@gcu/shared';
import { toJsonSchema } from '../json-schema.js';
import type { ProviderAdapter } from '../types.js';
import { anthropicAdapter } from './anthropic.js';
import { geminiAdapter } from './gemini.js';
import { ollamaAdapter } from './ollama.js';
import { openAiAdapter } from './openai.js';

const Turn = z.object({ question: z.string().min(1), done: z.boolean(), flag: z.enum(['tone', 'missing']).nullable() });

const cases: Array<{ provider: Provider; adapter: ProviderAdapter; key?: string; baseUrl?: string; model?: string }> = [
  {
    provider: 'openai',
    adapter: openAiAdapter,
    key: process.env.LIVE_OPENAI_API_KEY,
    model: process.env.LIVE_OPENAI_MODEL ?? 'gpt-6.2-sol',
  },
  {
    provider: 'anthropic',
    adapter: anthropicAdapter,
    key: process.env.LIVE_ANTHROPIC_API_KEY,
    model: process.env.LIVE_ANTHROPIC_MODEL ?? 'claude-haiku-5-5',
  },
  {
    provider: 'gemini',
    adapter: geminiAdapter,
    key: process.env.LIVE_GEMINI_API_KEY,
    model: process.env.LIVE_GEMINI_MODEL ?? 'gemini-4-carbon',
  },
  {
    provider: 'ollama',
    adapter: ollamaAdapter,
    baseUrl: process.env.LIVE_OLLAMA_BASE_URL,
    model: process.env.LIVE_OLLAMA_MODEL,
  },
];

for (const c of cases) {
  const enabled = c.provider === 'ollama' ? Boolean(c.baseUrl && c.model) : Boolean(c.key);
  describe.skipIf(!enabled)(`live ${c.provider}`, () => {
    const conn = { apiKey: c.key ?? null, baseUrl: c.baseUrl ?? null };

    it('lists models', async () => {
      const models = await c.adapter.listModels(conn, AbortSignal.timeout(30_000));
      expect(models.length).toBeGreaterThan(0);
    }, 40_000);

    it('returns schema-valid JSON', async () => {
      const out = await c.adapter.generate(conn, {
        model: c.model ?? '',
        system: 'You interview a film-maker. Reply only with the requested JSON.',
        messages: [{ role: 'user', content: 'Ask one short question about the mood of their film.' }],
        params: { maxOutputTokens: 2048, reasoningEffort: 'low' },
        structured: { name: 'turn', schema: toJsonSchema(Turn) },
        signal: AbortSignal.timeout(90_000),
      });
      expect(out.finish).toBe('stop');
      expect(Turn.safeParse(JSON.parse(out.text)).success).toBe(true);
      expect(out.usage.inputTokens).toBeGreaterThan(0);
    }, 100_000);
  });
}
