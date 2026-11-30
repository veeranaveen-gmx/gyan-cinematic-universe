import sharp from 'sharp';

/**
 * Storyboard boards are laid out in code, never drawn by a model: the panels in shot order on a grid, each captioned
 * with its shot ID, framing, action and exact dialogue (as in the Track 02 sample). Same inputs, same bytes.
 */

export interface BoardPanel {
  image: Uint8Array;
  shotId: string;
  /** "Wide · Dusk. Theo on the wall, bored" */
  caption: string;
  /** "THEO: “Nothing ever happens up here.”" or null for a shot without dialogue. */
  dialogue: string | null;
}

export interface BoardInput {
  /** "THE BOY WHO CRIED WOLF · SCENE 3 · THE REAL WOLF" */
  title: string;
  panels: BoardPanel[];
  /** Panel aspect ratio, width over height. */
  aspect: number;
}

const PANEL_W = 720;
const GAP = 28;
const MARGIN = 48;
const TITLE_H = 96;
const CAPTION_H = 92;
const BACKGROUND = '#f6f1e9';
const INK = '#26221d';
const QUIET = '#6b6259';
const FONT = 'DejaVu Sans';

/** Pango markup needs &, < and > escaped; model and plan text is never trusted as markup. */
export function escapeMarkup(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

async function textImage(markup: string, width: number, size: number, align: 'left' | 'centre' = 'left') {
  return sharp({
    text: {
      text: markup,
      font: `${FONT} ${size}`,
      width,
      align,
      wrap: 'word',
      rgba: true,
      dpi: 72,
    },
  })
    .png()
    .toBuffer({ resolveWithObject: true });
}

/** Columns for n panels: 3 across for most scenes, 2 for small ones, 4 for long ones. */
export function boardColumns(n: number): number {
  if (n <= 4) return 2;
  if (n <= 9) return 3;
  return 4;
}

export async function composeBoard(input: BoardInput): Promise<Buffer> {
  const n = input.panels.length;
  const cols = boardColumns(n);
  const rows = Math.ceil(n / cols);
  const panelH = Math.round(PANEL_W / input.aspect);
  const cellH = panelH + CAPTION_H;
  const width = MARGIN * 2 + cols * PANEL_W + (cols - 1) * GAP;
  const height = MARGIN + TITLE_H + rows * cellH + (rows - 1) * GAP + MARGIN;

  const layers: sharp.OverlayOptions[] = [];
  const title = await textImage(
    `<span foreground="${INK}" font_weight="bold" letter_spacing="2048">${escapeMarkup(input.title.toUpperCase())}</span>`,
    width - MARGIN * 2,
    26,
    'centre',
  );
  layers.push({
    input: title.data,
    left: Math.max(MARGIN, Math.round((width - title.info.width) / 2)),
    top: MARGIN + Math.max(0, Math.round((TITLE_H - 24 - title.info.height) / 2)),
  });

  for (const [i, p] of input.panels.entries()) {
    const col = i % cols;
    const row = Math.floor(i / cols);
    const left = MARGIN + col * (PANEL_W + GAP);
    const top = MARGIN + TITLE_H + row * (cellH + GAP);
    // Cover-crop to the panel's shape so a model's slightly different size never breaks the grid.
    const img = await sharp(p.image).resize(PANEL_W, panelH, { fit: 'cover', position: 'centre' }).png().toBuffer();
    const framed = await sharp({ create: { width: PANEL_W + 2, height: panelH + 2, channels: 4, background: INK } })
      .composite([{ input: img, left: 1, top: 1 }])
      .png()
      .toBuffer();
    layers.push({ input: framed, left: left - 1, top: top - 1 });

    const caption = await textImage(
      `<span foreground="${INK}"><b>${escapeMarkup(p.shotId)}</b>  ${escapeMarkup(p.caption)}</span>` +
        (p.dialogue
          ? `\n<span foreground="${QUIET}"><i>${escapeMarkup(p.dialogue)}</i></span>`
          : `\n<span foreground="${QUIET}"><i>(No dialogue)</i></span>`),
      PANEL_W,
      17,
    );
    // Captions longer than their box are cut at the box edge rather than overlapping the next row.
    const capH = Math.min(caption.info.height, CAPTION_H - 12);
    const capBuf =
      capH < caption.info.height
        ? await sharp(caption.data).extract({ left: 0, top: 0, width: caption.info.width, height: capH }).toBuffer()
        : caption.data;
    layers.push({ input: capBuf, left, top: top + panelH + 10 });
  }

  return sharp({ create: { width, height, channels: 3, background: BACKGROUND } })
    .composite(layers)
    .png({ compressionLevel: 9 })
    .toBuffer();
}

/** Width, height and a normalised PNG for any image a model or creator gives us. */
export async function normaliseImage(bytes: Uint8Array): Promise<{ png: Buffer; width: number; height: number }> {
  const img = sharp(bytes, { failOn: 'error' }).rotate();
  const png = await img.png().toBuffer({ resolveWithObject: true });
  return { png: png.data, width: png.info.width, height: png.info.height };
}

/** A smaller copy for the reviewer and for references, so requests stay well under provider limits. */
export async function downscale(bytes: Uint8Array, maxSide: number): Promise<Buffer> {
  return sharp(bytes).resize(maxSide, maxSide, { fit: 'inside', withoutEnlargement: true }).png().toBuffer();
}
