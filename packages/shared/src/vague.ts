// Quality gate 5 (KICKOFF.md section 9): required fields must hold concrete values.
export const BANNED_VAGUE_TERMS = [
  'some',
  'various',
  'etc',
  'several',
  'a few',
  'many',
  'stuff',
  'things',
  'something',
  'somewhere',
  'kind of',
  'sort of',
] as const;

const escape = (term: string) => term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const PATTERN = new RegExp(`\\b(${BANNED_VAGUE_TERMS.map(escape).join('|')})\\b`, 'gi');

/** Returns the banned vague terms found in `text`, lower-cased, de-duplicated, in order of first appearance. */
export function findVagueTerms(text: string): string[] {
  const found: string[] = [];
  for (const match of text.matchAll(PATTERN)) {
    const term = match[1]!.toLowerCase();
    if (!found.includes(term)) found.push(term);
  }
  return found;
}
