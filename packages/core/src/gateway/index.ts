export * from './types.js';
export * from './errors.js';
export * from './json-schema.js';
export * from './cost.js';
export * from './retry.js';
export * from './breaker.js';
export * from './limiter.js';
export * from './gateway.js';
export * from './net-guard.js';
export { openAiAdapter, openAiCapabilities, OPENAI_MAX_AUDIO_BYTES } from './adapters/openai.js';
export { anthropicAdapter } from './adapters/anthropic.js';
export { geminiAdapter, geminiCapabilities } from './adapters/gemini.js';
export { ollamaAdapter, ollamaCapabilities } from './adapters/ollama.js';
export {
  vertexAdapter,
  parseServiceAccountKey,
  parseVertexCredential,
  vertexKeyLabel,
  vertexEndpoint,
  clearVertexTokens,
  type ServiceAccountKey,
  type VertexCredential,
} from './adapters/vertex.js';
export { googleCapabilities } from './adapters/google.js';

import type { Provider } from '@gcu/shared';
import { anthropicAdapter } from './adapters/anthropic.js';
import { geminiAdapter } from './adapters/gemini.js';
import { ollamaAdapter } from './adapters/ollama.js';
import { vertexAdapter } from './adapters/vertex.js';
import { openAiAdapter } from './adapters/openai.js';
import type { ProviderAdapter } from './types.js';

export const ALL_ADAPTERS: Record<Provider, ProviderAdapter> = {
  openai: openAiAdapter,
  anthropic: anthropicAdapter,
  gemini: geminiAdapter,
  ollama: ollamaAdapter,
  vertex: vertexAdapter,
};
