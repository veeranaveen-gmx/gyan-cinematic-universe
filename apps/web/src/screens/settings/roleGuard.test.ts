import type { AgentRole } from '@gcu/shared';
import { describe, expect, it } from 'vitest';
import type { ModelView } from '../../api/settings-types';
import { applyPreset, roleProblems, type RolePick } from './roleGuard';

function model(id: string, p: Partial<ModelView>): ModelView {
  return {
    id,
    provider: 'openai',
    modelId: id,
    capabilities: ['text', 'json'],
    contextTokens: null,
    maxOutputTokens: null,
    priceInPerMTok: null,
    priceCachedInPerMTok: null,
    priceOutPerMTok: null,
    gpuSecondPrice: null,
    priceImageOutPerMTok: null,
    enabled: true,
    unpriced: true,
    scope: 'workspace',
    providerStatus: 'connected',
    ...p,
  };
}

const big = model('big', { priceInPerMTok: 5, priceOutPerMTok: 15 });
const small = model('small', { priceInPerMTok: 0.2, priceOutPerMTok: 0.8 });
const claude = model('claude', { provider: 'anthropic', priceInPerMTok: 3, priceOutPerMTok: 15 });
const ear = model('ear', { capabilities: ['audio'], priceInPerMTok: 1, priceOutPerMTok: 1 });
const all = [big, small, claude, ear];
const byId = new Map(all.map((m) => [m.id, m]));

const none: RolePick = { primary: null, backup: null };
const empty: Record<AgentRole, RolePick> = {
  story_partner: none,
  story_editor: none,
  interviewer: none,
  planner: none,
  extractor: none,
  transcriber: none,
  storyboarder: none,
  illustrator: none,
  vision_reviewer: none,
  voice_actor: none,
  audio_reviewer: none,
};

describe('roleProblems', () => {
  it('accepts a capable pair from different models', () => {
    expect(roleProblems('planner', { primary: 'big', backup: 'claude' }, byId)).toEqual([]);
  });

  it('explains a missing capability in the server’s words', () => {
    expect(roleProblems('transcriber', { primary: 'big', backup: null }, byId)).toEqual([
      "Main model big can't do audio input",
    ]);
  });

  it('flags a backup equal to the main model, and paused or disconnected providers', () => {
    expect(roleProblems('planner', { primary: 'big', backup: 'big' }, byId)).toEqual([
      'The backup must differ from the main model',
    ]);
    const paused = new Map([['x', model('x', { providerStatus: 'paused' })]]);
    expect(roleProblems('planner', { primary: 'x', backup: null }, paused)).toEqual(['OpenAI is paused']);
    expect(roleProblems('planner', none, byId)).toEqual(['Choose a main model']);
  });
});

describe('applyPreset', () => {
  it('builds “OpenAI only” from the OpenAI models that can do each job', () => {
    const r = applyPreset('openai', all, empty);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.picks.planner).toEqual({ primary: 'big', backup: null });
    expect(r.picks.transcriber).toEqual({ primary: 'ear', backup: null });
  });

  it('builds “Lowest cost” with a backup from another provider', () => {
    const r = applyPreset('cost', all, empty);
    if (!r.ok) throw new Error(r.message);
    expect(r.picks.story_partner).toEqual({ primary: 'small', backup: 'claude' });
  });

  it('asks to connect a provider the preset needs', () => {
    expect(applyPreset('local', all, empty)).toEqual({ ok: false, message: 'Connect Ollama first' });
  });
});
