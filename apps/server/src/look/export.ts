import type { Prisma } from '@gcu/db';
import { BoardReview, USAGE_CSV_COLUMNS, type PlanView } from '@gcu/shared';
import { zipSync, type Zippable } from 'fflate';
import { renderReviewPdf } from './review-pdf.js';

/**
 * The Look pack: what Track 02 delivers, in the sample pack's folder layout. Only approved images are included
 * (a board whose review is done is included even before approval, so its notes travel with it).
 *
 *   library/characters/theo.png, library/locations/hillside-pasture.png
 *   storyboards/S03_storyboard.png, storyboards/S03_storyboard_review.pdf
 *   keyframes/S03_SH03.png, keyframes/settings.json
 *   usage-log.csv (the brief's columns, a TOTAL row and the cost per approved final image)
 */

type LookRow = Prisma.LookImageGetPayload<object>;
type UsageRow = Prisma.UsageEventGetPayload<object>;

export interface ExportInput {
  plan: PlanView;
  rows: LookRow[];
  events: UsageRow[];
  timeZone: string;
  read: (key: string) => Promise<Uint8Array>;
}

function latestApproved(rows: LookRow[], kind: string): Map<string, LookRow> {
  const out = new Map<string, LookRow>();
  for (const r of rows) {
    if (r.kind !== kind || r.status !== 'approved' || !r.storageKey) continue;
    const cur = out.get(r.subject);
    if (!cur || r.version > cur.version) out.set(r.subject, r);
  }
  return out;
}

/** CSV cell: quoted when needed; cells that would start a spreadsheet formula are neutralised. */
function cell(v: string | number | null): string {
  let s = v === null ? '' : String(v);
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

function time(at: Date, timeZone: string): string {
  return new Intl.DateTimeFormat('en-GB', { timeZone, hour: '2-digit', minute: '2-digit', hour12: false }).format(at);
}

export function lookUsageCsv(events: UsageRow[], approvedFinals: number, timeZone: string): string {
  const lines = [USAGE_CSV_COLUMNS.join(',')];
  let total = 0;
  let images = 0;
  for (const e of events) {
    const cost = e.costUsd.toNumber();
    total += cost;
    images += e.images;
    lines.push(
      [
        time(e.createdAt, timeZone),
        e.shotId,
        e.step,
        e.modelId,
        e.inputTokens,
        e.outputTokens,
        e.images,
        e.gpuSeconds.toNumber(),
        cost.toFixed(6),
        e.note,
      ]
        .map(cell)
        .join(','),
    );
  }
  lines.push(
    ['', 'TOTAL', '', '', '', '', images, 0, total.toFixed(6), `${events.length} model calls`].map(cell).join(','),
  );
  lines.push(
    [
      '',
      'PER APPROVED FINAL IMAGE',
      '',
      '',
      '',
      '',
      '',
      '',
      approvedFinals ? (total / approvedFinals).toFixed(6) : '',
      `${approvedFinals} approved final images, retries included`,
    ]
      .map(cell)
      .join(','),
  );
  return `${lines.join('\n')}\n`;
}

export async function exportZip(input: ExportInput): Promise<{ bytes: Uint8Array; files: number }> {
  const { plan, rows } = input;
  const files: Zippable = {};
  let count = 0;
  const add = async (path: string, row: LookRow) => {
    // PNGs are already compressed: store them as they are.
    files[path] = [await input.read(row.storageKey!), { level: 0 }];
    count++;
  };

  for (const [subject, row] of latestApproved(rows, 'character')) await add(`library/characters/${subject}.png`, row);
  for (const [subject, row] of latestApproved(rows, 'location')) await add(`library/locations/${subject}.png`, row);

  for (const s of plan.scenes) {
    const sceneId = s.scene?.sceneId;
    if (!sceneId) continue;
    const board = rows
      .filter(
        (r) =>
          r.kind === 'board' &&
          r.subject === sceneId &&
          r.storageKey &&
          (r.status === 'approved' || r.status === 'ready'),
      )
      .sort((a, b) => b.version - a.version)[0];
    if (!board) continue;
    await add(`storyboards/${sceneId}_storyboard.png`, board);
    const review = BoardReview.safeParse(board.review);
    if (review.success) {
      const pdf = await renderReviewPdf({
        sceneNo: s.sceneNo,
        sceneTitle: s.scene!.title,
        review: review.data,
        approval: board.approvedAt
          ? `Approved by the creator on ${board.approvedAt.toISOString().slice(0, 10)}.`
          : null,
      });
      files[`storyboards/${sceneId}_storyboard_review.pdf`] = new Uint8Array(pdf);
      count++;
    }
  }

  const keyframes = latestApproved(rows, 'keyframe');
  const settings: Record<string, unknown> = {};
  for (const [shotId, row] of keyframes) {
    await add(`keyframes/${shotId}.png`, row);
    const [promptVersion, ...prompt] = row.prompt.split('\n\n');
    settings[shotId] = {
      version: row.version,
      model: row.modelId,
      promptVersion,
      prompt: prompt.join('\n\n'),
      references: row.refs,
      width: row.width,
      height: row.height,
      comment: row.comment,
      approvedAt: row.approvedAt?.toISOString() ?? null,
    };
  }
  if (keyframes.size)
    files['keyframes/settings.json'] = new TextEncoder().encode(`${JSON.stringify(settings, null, 2)}\n`);
  if (count > 0) {
    files['usage-log.csv'] = new TextEncoder().encode(lookUsageCsv(input.events, keyframes.size, input.timeZone));
  }
  return { bytes: zipSync(files, { level: 6 }), files: count };
}
