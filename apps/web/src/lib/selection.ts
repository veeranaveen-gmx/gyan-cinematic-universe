export interface TextSelection {
  start: number;
  end: number;
  text: string;
}

/**
 * The selected words inside `el`, as character offsets into its text. Returns null when nothing (or only
 * whitespace) is selected, or when the selection runs outside the element.
 */
export function selectionWithin(el: HTMLElement): TextSelection | null {
  const sel = window.getSelection();
  if (!sel || sel.isCollapsed || sel.rangeCount === 0) return null;
  const range = sel.getRangeAt(0);
  if (!el.contains(range.startContainer) || !el.contains(range.endContainer)) return null;
  const before = document.createRange();
  before.selectNodeContents(el);
  before.setEnd(range.startContainer, range.startOffset);
  const raw = range.toString();
  const lead = raw.length - raw.trimStart().length;
  const text = raw.trim();
  if (!text) return null;
  const start = before.toString().length + lead;
  return { start, end: start + text.length, text };
}
