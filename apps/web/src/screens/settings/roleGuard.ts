import { AgentRole, missingCapabilities, type Capability, type Provider } from '@gcu/shared';
import type { CallParamsView, ModelView } from '../../api/settings-types';
import { PROVIDER_SHORT } from './providerMeta';

export interface RolePick {
  primary: string | null;
  backup: string | null;
}

const CAPABILITY_NAMES: Record<Capability, string> = {
  text: 'text',
  json: 'structured output',
  audio: 'audio input',
  image: 'image generation',
  vision: 'image input',
  tts: 'speech generation',
};

/**
 * A preview of the server's capability guard (apps/server/src/settings/guard.ts), in the same words, so a row
 * shows its problem before Save. The server stays the authority: its 422 replaces these on save.
 */
export function roleProblems(
  role: AgentRole,
  pick: RolePick,
  models: ReadonlyMap<string, ModelView>,
  params: CallParamsView = {},
): string[] {
  const problems: string[] = [];
  const primary = pick.primary ? models.get(pick.primary) : undefined;
  if (!primary) return ['Choose a main model'];
  const check = (m: ModelView, label: string) => {
    const name = `${label} ${m.modelId}`;
    if (!m.enabled) problems.push(`${name} is turned off`);
    const missing = missingCapabilities(role, m.capabilities);
    if (missing.length) problems.push(`${name} can't do ${missing.map((c) => CAPABILITY_NAMES[c]).join(' or ')}`);
    const provider = PROVIDER_SHORT[m.provider as Provider] ?? m.provider;
    if (m.providerStatus === 'not_connected') problems.push(`${provider} is not connected`);
    else if (m.providerStatus === 'paused') problems.push(`${provider} is paused`);
    if (params.maxOutputTokens && m.maxOutputTokens && params.maxOutputTokens > m.maxOutputTokens) {
      problems.push(`${name} allows at most ${m.maxOutputTokens} output tokens`);
    }
  };
  check(primary, 'Main model');
  if (pick.backup) {
    const backup = models.get(pick.backup);
    if (!backup) problems.push('Choose a backup model from the list');
    else if (backup.provider === primary.provider && backup.modelId === primary.modelId) {
      problems.push('The backup must differ from the main model');
    } else check(backup, 'Backup');
  }
  return [...new Set(problems)];
}

export type PresetId = 'openai' | 'quality' | 'cost' | 'local';

export const PRESETS: Record<PresetId, { label: string; providers: Provider[] | null }> = {
  openai: { label: 'OpenAI only', providers: ['openai'] },
  quality: { label: 'Best quality', providers: null },
  cost: { label: 'Lowest cost', providers: null },
  local: { label: 'Self-hosted (Ollama)', providers: ['ollama'] },
};

const usable = (m: ModelView) => m.enabled && (m.providerStatus === 'connected' || m.providerStatus === 'error');
const price = (m: ModelView) =>
  m.priceInPerMTok == null || m.priceOutPerMTok == null ? null : m.priceInPerMTok + m.priceOutPerMTok;

export type PresetResult = { ok: true; picks: Record<AgentRole, RolePick> } | { ok: false; message: string };

/**
 * Presets are worked out from the models this workspace actually has, never from a hard-coded list:
 * "Best quality" uses the priciest capable model as a proxy for the strongest, "Lowest cost" the cheapest priced
 * one, and each backup comes from a different provider where one exists.
 */
export function applyPreset(
  id: PresetId,
  models: readonly ModelView[],
  current: Readonly<Record<AgentRole, RolePick>>,
): PresetResult {
  const preset = PRESETS[id];
  const pool = models.filter(
    (m) => usable(m) && (!preset.providers || preset.providers.includes(m.provider as Provider)),
  );
  if (pool.length === 0) {
    const names = preset.providers?.map((p) => PROVIDER_SHORT[p]).join(' and ');
    return { ok: false, message: names ? `Connect ${names} first` : 'Connect a provider first' };
  }
  if ((id === 'cost' || id === 'quality') && !pool.some((m) => price(m) !== null)) {
    return { ok: false, message: 'Add model prices first, so we can compare them' };
  }

  const rank = (list: ModelView[]): ModelView[] => {
    const priced = (m: ModelView) => price(m) ?? (id === 'cost' ? Number.POSITIVE_INFINITY : -1);
    return [...list].sort((a, b) =>
      id === 'cost'
        ? priced(a) - priced(b) || a.modelId.localeCompare(b.modelId)
        : priced(b) - priced(a) || a.modelId.localeCompare(b.modelId),
    );
  };

  const picks = {} as Record<AgentRole, RolePick>;
  for (const role of AgentRole.options) {
    const capable = pool.filter((m) => missingCapabilities(role, m.capabilities).length === 0);
    if (capable.length === 0) {
      // Keep whatever is there; the row shows why it can't run.
      picks[role] = { ...current[role] };
      continue;
    }
    const kept = id === 'openai' || id === 'local' ? capable.find((m) => m.id === current[role].primary) : undefined;
    const primary = kept ?? rank(capable)[0]!;
    const backup =
      id === 'quality' || id === 'cost'
        ? (rank(capable.filter((m) => m.provider !== primary.provider))[0] ?? null)
        : null;
    picks[role] = { primary: primary.id, backup: backup?.id ?? null };
  }
  return { ok: true, picks };
}
