import type { AgentRole, Capability, Provider } from '@gcu/shared';

/** How each provider is presented and connected. Models themselves are discovered, never listed here. */
export const PROVIDER_META: Record<Provider, { name: string; mono: string; kind: 'key' | 'url'; hint: string }> = {
  openai: { name: 'OpenAI', mono: 'Op', kind: 'key', hint: 'sk-…' },
  anthropic: { name: 'Anthropic (Claude)', mono: 'An', kind: 'key', hint: 'sk-ant-…' },
  gemini: { name: 'Google (Gemini)', mono: 'Ge', kind: 'key', hint: 'AIza…' },
  ollama: { name: 'Ollama (self-hosted)', mono: 'Ol', kind: 'url', hint: 'http://ollama.internal:11434' },
};

export const PROVIDER_ORDER: Provider[] = ['openai', 'anthropic', 'gemini', 'ollama'];

/** The guard's wording for providers, matching apps/server/src/settings/guard.ts. */
export const PROVIDER_SHORT: Record<Provider, string> = {
  openai: 'OpenAI',
  anthropic: 'Anthropic',
  gemini: 'Gemini',
  ollama: 'Ollama',
};

export const CAP_LABEL: Record<Capability, string> = { text: 'Text', json: 'JSON', audio: 'Audio' };

export const ROLE_META: Record<AgentRole, { name: string; desc: string }> = {
  story_partner: { name: 'Story partner', desc: 'First draft and the story chat' },
  story_editor: { name: 'Story editor', desc: 'Inline paragraph rewrites' },
  interviewer: { name: 'Intent interview', desc: 'Dynamic questions and flagged issues' },
  planner: { name: 'Shot planner', desc: 'Scene and shot breakdown' },
  extractor: { name: 'Extractor', desc: 'Reading the story, summaries, checks' },
  transcriber: { name: 'Transcriber', desc: 'Voice notes to text' },
};
