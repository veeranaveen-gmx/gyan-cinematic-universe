import { describe, expect, it } from 'vitest';
import { findVagueTerms } from './vague.js';

describe('findVagueTerms', () => {
  it('finds banned terms as whole words, in order, without duplicates', () => {
    expect(findVagueTerms('Some trees, various birds, some rocks, etc.')).toEqual(['some', 'various', 'etc']);
  });
  it('ignores words that merely contain a banned term', () => {
    expect(findVagueTerms('Someone handsome waves; the thingamajig glints.')).toEqual([]);
  });
  it('accepts concrete descriptions', () => {
    expect(findVagueTerms('Three oak trees, 12 m tall, left of frame.')).toEqual([]);
  });
});
