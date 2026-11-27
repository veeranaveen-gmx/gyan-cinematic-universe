import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { newNames, wordDiff } from './diff.js';
import {
  classifyText,
  countDialogueLines,
  newParaId,
  parseStoryText,
  reflow,
  storyForPrompt,
  withParaIds,
} from './text.js';

const fixture = (name: string) => readFileSync(new URL(`../test/fixtures/${name}`, import.meta.url), 'utf8');

describe('parseStoryText', () => {
  it('rebuilds the sample PDF into its title, three scenes and whole paragraphs', () => {
    const parsed = parseStoryText(fixture('full-story.pdf.txt'));
    expect(parsed.title).toBe('The Boy Who Cried Wolf');
    expect(parsed.preamble[0]).toMatch(/^A bored shepherd boy/);
    expect(parsed.scenes.map((s) => s.title)).toEqual(['The first cry', 'The second trick', 'The real wolf']);
    const first = parsed.scenes[0]!.paragraphs;
    expect(first[0]).toMatch(/^Above the stone village.*every stone in the old wall\.$/);
    expect(first.some((p) => p.includes("“Lies cost us all, Theo,” she said. “Don't do it again.”"))).toBe(true);
    expect(parsed.scenes.flatMap((s) => s.paragraphs).every((p) => !p.includes('\n'))).toBe(true);
  });

  it('splits blank-line paragraphs and headed scenes', () => {
    const parsed = parseStoryText('Scene 1: Dawn\n\nThe sun rose.\n\n"Up!" said Ana.\n\nScene 2 - Dusk\n\nIt set.');
    expect(parsed.title).toBeNull();
    expect(parsed.scenes).toEqual([
      { title: 'Dawn', paragraphs: ['The sun rose.', '"Up!" said Ana.'] },
      { title: 'Dusk', paragraphs: ['It set.'] },
    ]);
  });

  it('keeps a story without headings as one scene', () => {
    expect(parseStoryText('One.\n\nTwo.').scenes).toEqual([{ title: 'Scene 1', paragraphs: ['One.', 'Two.'] }]);
  });

  it('joins hyphenated wraps without a space', () => {
    const lines = [
      'They arrived red-',
      'faced and panting, and the long line goes on and on until it is full.',
      'Short end.',
    ];
    expect(reflow([...lines, ...lines, ...lines, ...lines]).filter(Boolean)[0]).toMatch(/red-faced/);
  });
});

describe('classifyText', () => {
  it('tells an idea from a finished story', () => {
    expect(classifyText(fixture('one-line-idea.txt'))).toBe('idea');
    expect(classifyText(fixture('full-story.pdf.txt'))).toBe('story');
  });
});

describe('helpers', () => {
  it('makes valid, distinct paragraph IDs', () => {
    const ids = new Set(Array.from({ length: 500 }, newParaId));
    expect(ids.size).toBe(500);
    for (const id of ids) expect(id).toMatch(/^p_[a-z0-9]{10}$/);
  });

  it('counts spoken passages', () => {
    expect(countDialogueLines('“Lies cost us all, Theo,” she said. “Don’t do it again.” "Fine."')).toBe(3);
  });

  it('labels paragraphs for prompts', () => {
    const scenes = withParaIds([{ title: 'Dawn', paragraphs: ['A.'] }]);
    expect(storyForPrompt({ title: 'T', scenes })).toBe(
      `Title: T\n\nScene 1 · Dawn\n[${scenes[0]!.paragraphs[0]!.paraId}] A.`,
    );
  });
});

describe('wordDiff', () => {
  const join = (ops: ReturnType<typeof wordDiff>, keep: 'insert' | 'delete') =>
    ops
      .filter((o) => o.op === 'equal' || o.op === keep)
      .map((o) => o.text)
      .join('');

  it('shows only the changed words', () => {
    const ops = wordDiff(
      'Theo was rolling in the grass, laughing at them.',
      'Theo was rolling in the grass, giggling.',
    );
    expect(ops).toEqual([
      { op: 'equal', text: 'Theo was rolling in the grass, ' },
      { op: 'delete', text: 'laughing at them.' },
      { op: 'insert', text: 'giggling.' },
    ]);
  });

  it('reproduces both texts exactly', () => {
    const a = 'The wolf seized a lamb and was gone into the trees.  Nobody came.';
    const b = 'The wolf circled the lamb, then slipped back into the trees. Nobody came.';
    const ops = wordDiff(a, b);
    expect(join(ops, 'delete')).toBe(a);
    expect(join(ops, 'insert')).toBe(b);
  });

  it('handles identical and empty text', () => {
    expect(wordDiff('same', 'same')).toEqual([{ op: 'equal', text: 'same' }]);
    expect(wordDiff('', 'new')).toEqual([{ op: 'insert', text: 'new' }]);
  });
});

describe('newNames', () => {
  const story = 'Theo watched the sheep above Larkhill. Mara came.';
  it('flags capitalised words the story and instruction never use', () => {
    expect(newNames('Theo and his friend Pip ran to Larkhill.', story, 'make it lively')).toEqual(['Pip']);
  });
  it('allows names the instruction asks for and sentence starts', () => {
    expect(newNames('Theo met Pip. Then they ran.', story, 'add a friend called Pip')).toEqual([]);
  });
});
