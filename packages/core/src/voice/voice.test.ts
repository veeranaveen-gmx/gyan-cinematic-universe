import { describe, expect, it } from 'vitest';
import { lineDirection, normaliseWords, sameWords } from './index.js';

describe('exact words', () => {
  it('ignores punctuation, case and curly quotes, but never a missing, extra or changed word', () => {
    expect(sameWords('Wolf! Please, this time it’s real!', "wolf please this time it's real")).toBe(true);
    expect(sameWords("Hold on, boy, we're coming!", "Hold on boy, we're coming.")).toBe(true);
    expect(sameWords('Wolf! Wolf! Help!', 'Wolf! Help!')).toBe(false);
    expect(sameWords('Not again. Back to work.', 'Not again, back to the work.')).toBe(false);
    expect(sameWords("That's the last time, Theo.", 'That is the last time, Theo.')).toBe(false);
    expect(normaliseWords('“Got you!” — there’s no wolf')).toEqual(['got', 'you', "there's", 'no', 'wolf']);
  });
});

describe('line direction', () => {
  it('spells out voice, delivery, feeling and length, and adds the creator’s note last', () => {
    const d = lineDirection({
      voiceNotes: "A ten-year-old boy's voice: light, quick and cheeky.",
      delivery: 'panicked, desperate, voice cracking',
      emotion: 'Panic, desperation',
      shotSec: 4,
      comment: 'more breath before "real"',
    });
    expect(d).toBe(
      'A ten-year-old boy\'s voice: light, quick and cheeky. Delivery: panicked, desperate, voice cracking. Feeling: Panic, desperation. Keep it within 4 seconds, natural pace. Director\'s note for this take: more breath before "real"',
    );
  });
});
