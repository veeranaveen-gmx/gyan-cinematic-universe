import type { DiffOp } from '@gcu/shared';

/** Beyond this many token pairs the LCS table is skipped and the change is shown as a whole replacement. */
const MAX_CELLS = 4_000_000;

function tokens(text: string): string[] {
  return text.match(/\s+|[^\s]+/g) ?? [];
}

function push(out: DiffOp[], op: DiffOp['op'], text: string): void {
  if (!text) return;
  const last = out[out.length - 1];
  if (last && last.op === op) last.text += text;
  else out.push({ op, text });
}

/**
 * Word-level diff by longest common subsequence (KICKOFF.md: "the diff is computed in code, never by the model").
 * Whitespace is its own token, so joining the equal and insert ops reproduces `after` exactly, and equal and delete ops `before`.
 */
export function wordDiff(before: string, after: string): DiffOp[] {
  const a = tokens(before);
  const b = tokens(after);
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA--;
    endB--;
  }

  const out: DiffOp[] = [];
  push(out, 'equal', a.slice(0, start).join(''));
  const midA = a.slice(start, endA);
  const midB = b.slice(start, endB);

  if (midA.length * midB.length > MAX_CELLS) {
    push(out, 'delete', midA.join(''));
    push(out, 'insert', midB.join(''));
  } else {
    const n = midA.length;
    const m = midB.length;
    // lcs[i][j] = LCS length of midA[i:] and midB[j:], in one flat array.
    const lcs = new Uint32Array((n + 1) * (m + 1));
    for (let i = n - 1; i >= 0; i--) {
      for (let j = m - 1; j >= 0; j--) {
        lcs[i * (m + 1) + j] =
          midA[i] === midB[j]
            ? lcs[(i + 1) * (m + 1) + j + 1]! + 1
            : Math.max(lcs[(i + 1) * (m + 1) + j]!, lcs[i * (m + 1) + j + 1]!);
      }
    }
    let i = 0;
    let j = 0;
    while (i < n && j < m) {
      if (midA[i] === midB[j]) {
        push(out, 'equal', midA[i]!);
        i++;
        j++;
      } else if (lcs[(i + 1) * (m + 1) + j]! >= lcs[i * (m + 1) + j + 1]!) {
        push(out, 'delete', midA[i]!);
        i++;
      } else {
        push(out, 'insert', midB[j]!);
        j++;
      }
    }
    while (i < n) push(out, 'delete', midA[i++]!);
    while (j < m) push(out, 'insert', midB[j++]!);
  }
  push(out, 'equal', a.slice(endA).join(''));
  return out;
}

const NAME = /(?<![.!?]\s|^|["“‘'(\n]\s?)\b[A-Z][a-z]{2,}\b/g;

/**
 * Capitalised words in `proposed` that appear nowhere in the story or the instruction: likely new character
 * or place names, which an inline edit must not invent unless asked (KICKOFF.md section 4).
 */
export function newNames(proposed: string, story: string, instruction: string): string[] {
  const known = `${story}\n${instruction}`;
  const found = new Set<string>();
  for (const match of proposed.matchAll(NAME)) {
    const word = match[0];
    if (!new RegExp(`\\b${word}\\b`).test(known)) found.add(word);
  }
  return [...found];
}
