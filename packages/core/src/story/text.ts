import type { StorySceneView } from '@gcu/shared';

const PARA_ALPHABET = 'abcdefghijklmnopqrstuvwxyz0123456789';

/** A new stable paragraph ID, e.g. `p_k3x9qa2m1z`. Edits keep it; only new paragraphs get one. */
export function newParaId(): string {
  const bytes = new Uint8Array(10);
  globalThis.crypto.getRandomValues(bytes);
  let id = 'p_';
  for (const b of bytes) id += PARA_ALPHABET[b % PARA_ALPHABET.length];
  return id;
}

export interface ParsedStory {
  title: string | null;
  /** Lines before the first scene heading (subtitle, logline, notes) when the text has scene headings. */
  preamble: string[];
  scenes: Array<{ title: string; paragraphs: string[] }>;
}

const SCENE_HEADING =
  /^(?:#{1,3}\s*)?(?:scene|chapter|part)\s+(?:\d+|[ivxlc]+|one|two|three|four|five|six|seven|eight|nine|ten)\b[\s:.\-–—·]*(.*)$/i;
const SLUGLINE = /^(?:INT|EXT|INT\.?\/EXT|I\/E)[.\s]/;
const SEPARATOR = /^\s*(?:(?:\*\s*){3,}|(?:-\s*){3,}|(?:#\s*){3,}|~{3,})\s*$/;

/** Letter-spaced banners such as "S A M P L E  I N P U T" that PDFs use as decoration. */
const BANNER = /^(?:\S\s){4,}\S?(?:\s.*)?$/;

function isHeading(line: string): boolean {
  return SCENE_HEADING.test(line) || SLUGLINE.test(line) || SEPARATOR.test(line);
}

/**
 * Text from a PDF has hard line wraps and no blank lines. Wrapped lines are joined back into paragraphs: a paragraph
 * ends at a line that finishes a sentence and is clearly shorter than a full line. Hyphenated wraps join without a space.
 */
export function reflow(lines: string[]): string[] {
  const body = lines.map((l) => l.trim()).filter((l) => l && !isHeading(l));
  const lengths = body.map((l) => l.length).sort((a, b) => a - b);
  const width = lengths[Math.floor(lengths.length * 0.9)] ?? 80;
  const out: string[] = [];
  let current = '';
  const flush = (): void => {
    if (current) out.push(current, '');
    current = '';
  };
  for (const raw of lines) {
    const line = raw.trim();
    if (!line) {
      flush();
      continue;
    }
    if (isHeading(line)) {
      flush();
      out.push(line, '');
      continue;
    }
    const endsSentence = /[.!?…]["”’)]*$/.test(line) || /["”]$/.test(line);
    // A short line with no sentence ending, starting a paragraph, is a title or subheading.
    if (!current && !endsSentence && !/[-,;:]$/.test(line) && line.length < width * 0.6) {
      out.push(line, '');
      continue;
    }
    current = !current ? line : /\w-$/.test(current) ? current + line : `${current} ${line}`;
    if (endsSentence && line.length < width * 0.85) flush();
  }
  flush();
  return out;
}

function normalise(text: string): string {
  return text
    .replace(/\r\n?/g, '\n')
    .replace(/\u00a0/g, ' ')
    .replace(/[ \t]+\n/g, '\n')
    .trim();
}

/**
 * Splits plain story text into scenes and paragraphs without a model. Scene breaks are headings
 * ("Scene 2 · The second trick", "Chapter 3"), screenplay sluglines or separator lines; paragraphs are
 * blank-line separated, or one per line when the text has no blank lines at all.
 */
export function parseStoryText(raw: string): ParsedStory {
  const text = normalise(raw);
  let lines = text.split('\n').filter((l) => !BANNER.test(l.trim()));
  while (lines.length && lines[0]!.trim() === '') lines.shift();
  // Long text without a single blank line is wrapped text (usually from a PDF): rebuild its paragraphs first.
  if (lines.length > 6 && !lines.some((l) => l.trim() === '')) lines = reflow(lines);
  const hasBlankLines = lines.some((l) => l.trim() === '');

  let title: string | null = null;
  const first = lines[0]?.trim() ?? '';
  if (
    lines.length > 2 &&
    first.length > 0 &&
    first.length <= 80 &&
    !/[.!?"”]$/.test(first) &&
    !SCENE_HEADING.test(first) &&
    (lines[1]?.trim() === '' || !hasBlankLines)
  ) {
    title = first.replace(/^#+\s*/, '');
    lines.shift();
  }

  const scenes: Array<{ title: string; paragraphs: string[]; implicit?: boolean }> = [];
  let current: { title: string; paragraphs: string[]; implicit?: boolean } | null = null;
  let buffer: string[] = [];

  const flush = (): void => {
    const para = buffer.join(' ').replace(/\s+/g, ' ').trim();
    buffer = [];
    if (!para) return;
    if (!current) {
      current = { title: '', paragraphs: [], implicit: true };
      scenes.push(current);
    }
    current.paragraphs.push(para);
  };
  const startScene = (heading: string): void => {
    flush();
    current = { title: heading, paragraphs: [] };
    scenes.push(current);
  };

  for (const line of lines) {
    const trimmed = line.trim();
    const heading = SCENE_HEADING.exec(trimmed);
    if (heading) {
      startScene((heading[1] ?? '').trim());
    } else if (SLUGLINE.test(trimmed)) {
      startScene(trimmed);
    } else if (SEPARATOR.test(trimmed)) {
      if (current) startScene('');
    } else if (trimmed === '') {
      flush();
    } else {
      buffer.push(trimmed);
      if (!hasBlankLines) flush();
    }
  }
  flush();

  // With real scene headings, text before the first one is front matter (logline, notes), not story.
  let preamble: string[] = [];
  if (scenes.length > 1 && scenes[0]?.implicit && scenes.some((s) => s.title !== '')) {
    preamble = scenes.shift()?.paragraphs ?? [];
  }
  const nonEmpty = scenes.filter((s) => s.paragraphs.length > 0);
  return {
    title,
    preamble,
    scenes: nonEmpty.map((s, i) => ({ title: s.title || `Scene ${i + 1}`, paragraphs: s.paragraphs })),
  };
}

/** Attaches fresh paragraph IDs to parsed or drafted scenes. */
export function withParaIds(scenes: Array<{ title: string; paragraphs: string[] }>): StorySceneView[] {
  return scenes.map((s, i) => ({
    sceneNo: i + 1,
    title: s.title,
    paragraphs: s.paragraphs.map((text) => ({ paraId: newParaId(), text })),
  }));
}

const QUOTE_SPANS = /“[^”]+”|"[^"\n]+"/g;

/** Spoken passages in the text (straight or curly double quotes). A dialogue tag splitting one utterance counts twice. */
export function countDialogueLines(text: string): number {
  return text.match(QUOTE_SPANS)?.length ?? 0;
}

export function countWords(text: string): number {
  return text.trim() ? text.trim().split(/\s+/).length : 0;
}

export type InputClass = 'idea' | 'story' | 'unclear';

/**
 * Deterministic first pass at "idea or finished story" (KICKOFF.md section 4, Intake). Only "unclear" ever
 * needs a model.
 */
export function classifyText(text: string): InputClass {
  const words = countWords(text);
  const parsed = parseStoryText(text);
  const paragraphs = parsed.scenes.reduce((n, s) => n + s.paragraphs.length, 0);
  const dialogue = countDialogueLines(text);
  if (words <= 120 && paragraphs <= 2 && dialogue === 0) return 'idea';
  if (words >= 400 || (words >= 150 && paragraphs >= 4 && dialogue >= 2) || parsed.scenes.length >= 2) return 'story';
  return 'unclear';
}

/** The story as numbered plain text for prompts: every paragraph carries its ID so the model can point at it. */
export function storyForPrompt(story: { title: string; scenes: StorySceneView[] }): string {
  const out = [`Title: ${story.title}`];
  for (const scene of story.scenes) {
    out.push('', `Scene ${scene.sceneNo} · ${scene.title}`);
    for (const p of scene.paragraphs) out.push(`[${p.paraId}] ${p.text}`);
  }
  return out.join('\n');
}

export function storyPlainText(story: { scenes: StorySceneView[] }): string {
  return story.scenes.map((s) => s.paragraphs.map((p) => p.text).join('\n\n')).join('\n\n');
}

export function findParagraph(
  scenes: StorySceneView[],
  paraId: string,
): { sceneNo: number; index: number; text: string } | null {
  for (const s of scenes) {
    const index = s.paragraphs.findIndex((p) => p.paraId === paraId);
    if (index >= 0) return { sceneNo: s.sceneNo, index, text: s.paragraphs[index]!.text };
  }
  return null;
}
