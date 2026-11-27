import type { DiffOp } from '@gcu/shared';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { DiffText, hasChanges, mergeOps, resultText } from './DiffText';

const ops: DiffOp[] = [
  { op: 'equal', text: 'Theo’s heart ' },
  { op: 'delete', text: 'hammered' },
  { op: 'insert', text: 'raced' },
  { op: 'equal', text: '. He ' },
  { op: 'delete', text: 'screamed' },
  { op: 'delete', text: ' loudly' },
  { op: 'insert', text: 'called' },
  { op: 'equal', text: ' towards the village.' },
];

describe('DiffText', () => {
  it('strikes through removals and highlights insertions in order', () => {
    const html = renderToStaticMarkup(<DiffText ops={ops} />);
    expect(html).toBe(
      '<span>Theo’s heart </span><del aria-label="removed: hammered">hammered</del>' +
        '<ins aria-label="added: raced">raced</ins><span>. He </span>' +
        '<del aria-label="removed: screamed loudly">screamed loudly</del><ins aria-label="added: called">called</ins>' +
        '<span> towards the village.</span>',
    );
  });

  it('escapes model text instead of rendering it as markup', () => {
    const html = renderToStaticMarkup(<DiffText ops={[{ op: 'insert', text: '<img src=x onerror=alert(1)>' }]} />);
    expect(html).not.toContain('<img');
    expect(html).toContain('&lt;img');
  });

  it('merges neighbouring ops of the same kind and drops empty ones', () => {
    expect(
      mergeOps([
        { op: 'delete', text: 'a' },
        { op: 'delete', text: ' b' },
        { op: 'equal', text: '' },
        { op: 'insert', text: 'c' },
      ]),
    ).toEqual([
      { op: 'delete', text: 'a b' },
      { op: 'insert', text: 'c' },
    ]);
  });

  it('knows when a proposal changes nothing', () => {
    expect(hasChanges(ops)).toBe(true);
    expect(hasChanges([{ op: 'equal', text: 'same' }])).toBe(false);
    expect(
      hasChanges([
        { op: 'equal', text: 'same' },
        { op: 'insert', text: ' ' },
      ]),
    ).toBe(false);
  });

  it('reads back the proposed text', () => {
    expect(resultText(ops)).toBe('Theo’s heart raced. He called towards the village.');
  });

  it('renders a non-breaking space for an empty diff so the paragraph keeps its height', () => {
    expect(renderToStaticMarkup(<DiffText ops={[]} />)).toBe(' ');
  });
});
