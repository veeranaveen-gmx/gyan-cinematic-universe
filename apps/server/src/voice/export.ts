import type { Prisma } from '@gcu/db';
import { LineReview, USAGE_CSV_COLUMNS, type VoiceView } from '@gcu/shared';
import { zipSync, type Zippable } from 'fflate';
import pdfmake from 'pdfmake';
import type { Content, TDocumentDefinitions } from 'pdfmake/interfaces.js';
import '../export/pdf.js';

/**
 * The Voice pack (Track 03 deliverable):
 *
 *   lines/S03_SH03_L01.mp3        one approved take per line, named by shot and place in the shot
 *   voice-review.pdf              file, character, line, direction, emotion heard, words and length, verdict, takes
 *   cast.json                     each character's voice (preset or provider voice), notes, approval
 *   usage-log.csv                 the brief's columns, a TOTAL row and the cost per approved line
 */

type TakeRow = Prisma.VoiceTakeGetPayload<object>;
type UsageRow = Prisma.UsageEventGetPayload<object>;

export interface VoiceExportInput {
  title: string;
  view: VoiceView;
  rows: TakeRow[];
  events: UsageRow[];
  timeZone: string;
  read: (key: string) => Promise<Uint8Array>;
}

function cell(v: string | number | null): string {
  let s = v === null ? '' : String(v);
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

function time(at: Date, timeZone: string): string {
  return new Intl.DateTimeFormat('en-GB', { timeZone, hour: '2-digit', minute: '2-digit', hour12: false }).format(at);
}

export function voiceUsageCsv(events: UsageRow[], approvedLines: number, timeZone: string): string {
  const lines = [USAGE_CSV_COLUMNS.join(',')];
  let total = 0;
  for (const e of events) {
    const cost = e.costUsd.toNumber();
    total += cost;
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
  lines.push(['', 'TOTAL', '', '', '', '', 0, 0, total.toFixed(6), `${events.length} model calls`].map(cell).join(','));
  lines.push(
    [
      '',
      'PER APPROVED LINE',
      '',
      '',
      '',
      '',
      '',
      '',
      approvedLines ? (total / approvedLines).toFixed(6) : '',
      `${approvedLines} approved lines, retakes included`,
    ]
      .map(cell)
      .join(','),
  );
  return `${lines.join('\n')}\n`;
}

const C = {
  accent: '#b07a1c',
  ink: '#1d1d1f',
  muted: '#6e6e73',
  rule: '#d2d2d7',
  ok: '#2f7a4f',
  check: '#a66a00',
  fix: '#b3261e',
};
const VERDICT = {
  approve: { label: 'APPROVE', color: C.ok },
  check: { label: 'CHECK', color: C.check },
  retake: { label: 'RETAKE', color: C.fix },
};

export interface ReviewLine {
  file: string;
  speaker: string;
  text: string;
  direction: string;
  emotionHeard: string;
  words: string;
  length: string;
  verdict: keyof typeof VERDICT | null;
  note: string;
  takes: number;
  approvedAt: string | null;
}

export function voiceReviewDocument(title: string, lines: ReviewLine[]): TDocumentDefinitions {
  const h = (t: string) => ({ text: t, fontSize: 7, color: C.muted, characterSpacing: 1 });
  const body = lines.map((l) => [
    { text: [{ text: l.file, bold: true }, `\n${l.speaker}`], fontSize: 8.5 },
    {
      text: [
        { text: `“${l.text}”`, color: C.ink },
        { text: `\n${l.direction}`, color: C.muted, fontSize: 7.5 },
      ],
      fontSize: 9,
    },
    { text: [`${l.emotionHeard}`, { text: `\n${l.note}`, color: C.muted, fontSize: 7.5 }], fontSize: 9 },
    { text: `${l.words}\n${l.length}`, fontSize: 8.5 },
    {
      text: [
        l.verdict ? { text: VERDICT[l.verdict].label, color: VERDICT[l.verdict].color, bold: true } : { text: '—' },
        `\n${l.takes} take${l.takes === 1 ? '' : 's'}`,
        l.approvedAt ? `\nApproved ${l.approvedAt.slice(0, 10)}` : '',
      ],
      fontSize: 8,
    },
  ]);
  const content: Content[] = [
    { text: 'TRACK 03 · VOICE REVIEW', fontSize: 7.5, color: C.accent, characterSpacing: 1.5, margin: [0, 0, 0, 8] },
    { text: `Voice review: ${title}`, fontSize: 22, bold: true, color: C.ink },
    {
      text: 'Every approved line: words checked against the script by transcription, length against its shot, emotion and voice heard by the audio reviewer, and approved by the creator.',
      fontSize: 10.5,
      color: C.muted,
      margin: [0, 6, 0, 14],
    },
    {
      table: {
        headerRows: 1,
        widths: [78, '*', 120, 70, 62],
        body: [[h('FILE'), h('LINE AND DIRECTION'), h('EMOTION HEARD'), h('WORDS, LENGTH'), h('VERDICT')], ...body],
      },
      layout: {
        hLineWidth: (i: number) => (i === 1 ? 0.8 : i === 0 ? 0 : 0.4),
        hLineColor: (i: number) => (i === 1 ? C.ink : C.rule),
        vLineWidth: () => 0,
        paddingTop: () => 5,
        paddingBottom: () => 5,
      },
    },
  ];
  return {
    pageSize: 'A4',
    pageOrientation: 'landscape',
    pageMargins: [40, 40, 40, 50],
    defaultStyle: { font: 'Roboto', fontSize: 9, lineHeight: 1.2 },
    info: { title: `Voice review: ${title}`, creator: 'GMX Cinematic Universe' },
    content,
    footer: (page: number, pages: number) => ({
      columns: [
        { text: 'GMX Cinematic Universe · Voice', fontSize: 7, color: C.muted },
        { text: `${page} / ${pages}`, alignment: 'right', fontSize: 7, color: C.muted },
      ],
      margin: [40, 16, 40, 0],
    }),
  };
}

export async function voiceExportZip(input: VoiceExportInput): Promise<{ bytes: Uint8Array; files: number }> {
  const files: Zippable = {};
  const review: ReviewLine[] = [];
  let count = 0;
  for (const line of input.view.lines) {
    const take = input.rows
      .filter((r) => r.kind === 'line' && r.subject === line.lineKey && r.status === 'approved' && r.storageKey)
      .sort((a, b) => b.version - a.version)[0];
    if (!take) continue;
    const file = `${line.lineKey}.mp3`;
    files[`lines/${file}`] = [await input.read(take.storageKey!), { level: 0 }];
    count++;
    const rv = LineReview.safeParse(take.review);
    const takes = input.rows.filter(
      (r) => r.kind === 'line' && r.subject === line.lineKey && r.status !== 'queued',
    ).length;
    const dur = take.durationSec?.toNumber() ?? 0;
    review.push({
      file,
      speaker: line.speakerName,
      text: line.text,
      direction: take.direction,
      emotionHeard: rv.success ? rv.data.emotionHeard : 'Not reviewed',
      note: rv.success ? rv.data.note : '',
      words: take.wordsExact ? 'Exact' : 'Differs, approved by the creator',
      length: `${dur.toFixed(1)} s of ${line.shotSec} s${take.fitted ? ' (fitted)' : ''}`,
      verdict: rv.success ? rv.data.verdict : null,
      takes,
      approvedAt: take.approvedAt?.toISOString() ?? null,
    });
  }
  if (!count) return { bytes: new Uint8Array(), files: 0 };
  files['voice-review.pdf'] = new Uint8Array(
    await pdfmake.createPdf(voiceReviewDocument(input.title, review)).getBuffer(),
  );
  files['cast.json'] = new TextEncoder().encode(
    `${JSON.stringify(
      input.view.cast.map((c) => ({
        characterId: c.characterId,
        name: c.name,
        mode: c.mode,
        preset: c.preset,
        approvedAt: c.approvedAt,
      })),
      null,
      2,
    )}\n`,
  );
  files['usage-log.csv'] = new TextEncoder().encode(voiceUsageCsv(input.events, count, input.timeZone));
  return { bytes: zipSync(files, { level: 6 }), files: count };
}
