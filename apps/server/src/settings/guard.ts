import { ROLE_NEEDS, missingCapabilities, type AgentRole, type Capability, type Provider } from '@gcu/shared';
import { capabilitiesOf, type ConnectionRow, type ModelRow } from './catalog.js';

export const PROVIDER_NAMES: Record<Provider, string> = {
  openai: 'OpenAI',
  anthropic: 'Anthropic',
  gemini: 'Gemini',
  ollama: 'Ollama',
  vertex: 'Vertex AI',
};

const CAPABILITY_NAMES: Record<Capability, string> = {
  text: 'text',
  json: 'structured output',
  audio: 'audio input',
  image: 'image generation',
  vision: 'image input',
  tts: 'speech generation',
};

export interface RoleChoice {
  role: AgentRole;
  primary: ModelRow | null;
  backup: ModelRow | null;
  maxOutputTokens?: number;
}

/** The capability guard (KICKOFF.md section 6): every reason this role's models cannot run, in plain words. */
export function roleProblems(choice: RoleChoice, connections: ReadonlyMap<string, ConnectionRow>): string[] {
  const problems: string[] = [];
  if (!choice.primary) return ['Choose a main model'];
  const check = (row: ModelRow, label: string): void => {
    const name = `${label} ${row.modelId}`;
    if (!row.enabled) problems.push(`${name} is turned off`);
    const missing = missingCapabilities(choice.role, capabilitiesOf(row));
    if (missing.length > 0) problems.push(`${name} can't do ${missing.map((c) => CAPABILITY_NAMES[c]).join(' or ')}`);
    const conn = connections.get(row.provider);
    const provider = PROVIDER_NAMES[row.provider as Provider];
    if (!conn) problems.push(`${provider} is not connected`);
    else if (conn.status === 'paused') problems.push(`${provider} is paused`);
    if (choice.maxOutputTokens && row.maxOutputTokens && choice.maxOutputTokens > row.maxOutputTokens) {
      problems.push(`${name} allows at most ${row.maxOutputTokens} output tokens`);
    }
  };
  check(choice.primary, 'Main model');
  if (choice.backup) {
    if (choice.backup.provider === choice.primary.provider && choice.backup.modelId === choice.primary.modelId) {
      problems.push('The backup must differ from the main model');
    } else {
      check(choice.backup, 'Backup');
    }
  }
  return [...new Set(problems)];
}

export function roleNeeds(role: AgentRole): string[] {
  return ROLE_NEEDS[role].map((c) => CAPABILITY_NAMES[c]);
}
