import type { BriefView } from '@gcu/shared';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { BriefDoc, knownFactsHeading } from './BriefDoc';
import { buildPlanConfirmText, estimateLine } from './estimate';

const brief: BriefView = {
  intentParagraphs: ['A warm, hand-painted animated look.'],
  knownFacts: [
    { label: 'Look', value: 'Warm, hand-painted', source: 'voice_note' },
    { label: 'Ending', value: 'Gentle', source: 'story' },
  ],
  fromChat: [
    { slotKey: 'format', label: 'Format', value: '16:9 · 24 fps', status: 'answered' },
    { slotKey: 'wolf', label: 'The wolf', value: null, status: 'coming_up' },
    { slotKey: 'audience', label: 'Audience', value: null, status: 'open' },
  ],
  decisions: [
    {
      slotKey: 'issue-1',
      label: 'Wolf and the sheep',
      value: null,
      status: 'skipped',
      flag: 'tone',
      quote: null,
      proposal: 'The wolf only stalks the flock.',
    },
  ],
  notes: [],
  format: '16:9 · 24 fps',
  lastChangedSlotKey: 'format',
  approvedAt: null,
  estimate: { shots: 17, runningTimeSec: 74, usd: 0.07, seconds: 30 },
};

describe('film brief', () => {
  it('shows answered and coming-up rows, hides open ones, and highlights the last change', () => {
    const html = renderToStaticMarkup(<BriefDoc brief={brief} />);
    expect(html).toContain('From your voice note and story');
    expect(html).toContain('class="brow fresh" id="brief-row-format"');
    expect(html).toContain('<span class="v">Coming up in the chat</span>');
    expect(html).not.toContain('Audience');
    expect(html).toContain('class="brow soon" id="brief-row-issue-1"');
  });

  it('words the known-facts heading from the sources present', () => {
    expect(knownFactsHeading(['story'])).toBe('From your story');
    expect(knownFactsHeading(['note', 'idea', 'voice_note'])).toBe('From your voice note, idea and notes');
  });
});

describe('plan estimate', () => {
  it('summarises shots, cost and time', () => {
    expect(estimateLine(brief.estimate)).toBe('about 17 shots · about $0.07 · about 30 s');
  });

  it('says why there is no cost when the planner model has no price', () => {
    expect(buildPlanConfirmText({ ...brief.estimate, usd: null })).toBe(
      'This is the expensive step: about 17 shots · about 30 s. The cost can’t be estimated until the planner model has a price in Settings. You can edit every shot afterwards.',
    );
  });
});
