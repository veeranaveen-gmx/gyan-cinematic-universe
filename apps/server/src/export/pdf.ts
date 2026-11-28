import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import type { PlanView, Shot } from '@gcu/shared';
import pdfmake from 'pdfmake';
import type { Content, TableCell, TDocumentDefinitions } from 'pdfmake/interfaces.js';

/** Bumped whenever the layout changes; part of the document's content hash, so a layout change re-renders. */
export const TEMPLATE_VERSION = 'shot-planner-pdf@2';

const require = createRequire(import.meta.url);
const fontDir = join(dirname(require.resolve('pdfmake/package.json')), 'fonts', 'Roboto');

pdfmake.setFonts({
  Roboto: {
    normal: join(fontDir, 'Roboto-Regular.ttf'),
    bold: join(fontDir, 'Roboto-Medium.ttf'),
    italics: join(fontDir, 'Roboto-Italic.ttf'),
    bolditalics: join(fontDir, 'Roboto-MediumItalic.ttf'),
  },
});
// The renderer may read only its own fonts and never fetches URLs: plan text cannot pull in outside files.
pdfmake.setLocalAccessPolicy((path) => path.startsWith(fontDir));
pdfmake.setUrlAccessPolicy(() => false);

const C = { accent: '#c4553a', ink: '#1d1d1f', muted: '#6e6e73', rule: '#d2d2d7', strong: '#1d1d1f' };

export interface PdfOptions {
  paper: 'A4 landscape' | 'US Letter landscape';
  approvedFooter: boolean;
}

/** Shot dialogue as the sample prints it: the ledger spans joined, a tag-split comma closed as a sentence. */
export function joinLines(parts: string[]): string {
  return parts
    .map((p, i) => {
      const last = i === parts.length - 1;
      // A span cut before a dialogue tag ends in a comma; quoted on its own it ends the sentence.
      if (/,$/.test(p) && (last || /^[A-Z“"']/.test(parts[i + 1] ?? ''))) return p.replace(/,$/, '.');
      return p;
    })
    .join(' ');
}

function label(text: string): Content {
  return { text: text.toUpperCase(), fontSize: 6.5, color: C.muted, characterSpacing: 1.2, margin: [0, 0, 0, 2] };
}

const MARGIN = 40;
/** Landscape content width in points: A4 is 841.89 pt wide, US Letter 792 pt. */
let contentWidth = 841.89 - 2 * MARGIN;

function rule(top = 10, bottom = 8, width = 1): Content {
  return {
    canvas: [
      {
        type: 'line',
        x1: 0,
        y1: 0,
        x2: contentWidth,
        y2: 0,
        lineWidth: width,
        lineColor: width > 0.6 ? C.ink : C.rule,
      },
    ],
    margin: [0, top, 0, bottom],
  };
}

const rowLayout = {
  hLineWidth: (i: number) => (i === 1 ? 0.8 : i === 0 ? 0 : 0.4),
  hLineColor: (i: number) => (i === 1 ? C.ink : C.rule),
  vLineWidth: () => 0,
  paddingLeft: (i: number) => (i === 0 ? 0 : 4),
  paddingRight: () => 4,
  paddingTop: () => 4,
  paddingBottom: () => 4,
};

/** The document definition for a locked plan, laid out like `Sample-input-output/output/…pdf`. */
export function planDocument(plan: PlanView, opts: PdfOptions): TDocumentDefinitions {
  contentWidth = (opts.paper === 'US Letter landscape' ? 792 : 841.89) - 2 * MARGIN;
  const names = new Map(plan.characters.map((c) => [c.characterId, c.name]));
  const places = new Map(plan.locations.map((l) => [l.locationId, l.name]));
  const who = (id: string) => names.get(id) ?? id;
  const scenes = plan.scenes.flatMap((s) => (s.scene ? [s.scene] : []));
  const half = Math.ceil(plan.intentSummary.length / 2);

  const front: Content[] = [
    { text: 'SHOT PLANNER · APPROVED', fontSize: 7.5, color: C.accent, bold: true, characterSpacing: 1.8 },
    { text: plan.title, fontSize: 22, bold: true, color: C.strong, margin: [0, 8, 0, 3] },
    { text: plan.logline, fontSize: 11, color: C.muted },
    rule(8, 5, 0.4),
    {
      columns: [
        [String(plan.stats.scenes), 'Scenes'],
        [String(plan.stats.shots), 'Shots'],
        [String(plan.stats.dialogueLines), 'Dialogue lines'],
        [`${plan.stats.runningTimeSec} s`, 'Running time'],
        [plan.format.label, 'Format'],
      ].map(([value, name]) => ({
        stack: [{ text: value!, fontSize: 14, bold: true, color: C.accent }, label(name!)],
      })),
    },
    rule(5, 8, 0.4),
    rule(0, 6, 0.8),
    { text: 'Creator’s intent', fontSize: 12, bold: true, margin: [0, 0, 0, 6] },
    {
      columns: [plan.intentSummary.slice(0, half), plan.intentSummary.slice(half)].map((ps) => ({
        stack: ps.map((p) => ({ text: p, fontSize: 8.5, lineHeight: 1.25, margin: [0, 0, 0, 4] })),
      })),
      columnGap: 24,
    },
    rule(6, 6, 0.8),
    { text: 'Characters', fontSize: 12, bold: true, margin: [0, 0, 0, 6] },
    {
      table: {
        headerRows: 1,
        widths: [90, 130, '*', 220],
        body: [
          ['Name', 'Role', 'Look', 'Personality and voice'].map((h) => label(h)),
          ...plan.characters.map((c) => [
            { text: c.name, bold: true, fontSize: 8 },
            { text: c.role, fontSize: 8 },
            { text: c.look, fontSize: 8 },
            { text: c.personalityAndVoice, fontSize: 8 },
          ]),
        ],
      },
      layout: rowLayout,
    },
    rule(8, 6, 0.8),
    { text: 'Locations', fontSize: 12, bold: true, margin: [0, 0, 0, 6] },
    {
      table: {
        headerRows: 1,
        widths: [140, '*'],
        body: [
          ['Location', 'Description'].map((h) => label(h)),
          ...plan.locations.map((l) => [
            { text: l.name, bold: true, fontSize: 8 },
            { text: l.description, fontSize: 8 },
          ]),
        ],
      },
      layout: rowLayout,
    },
  ];

  const dialogueCell = (shot: Shot): TableCell => {
    if (!shot.dialogue.length) return { text: 'None', color: C.muted, fontSize: 8 };
    return {
      stack: shot.dialogue.map((d) => ({
        stack: [
          {
            text: [
              { text: `${who(d.speakerId).toUpperCase()} `, bold: true, fontSize: 7, characterSpacing: 0.6 },
              {
                text: `“${joinLines(d.lineIds.map((id) => plan.dialogue[id]?.text ?? id))}”`,
                italics: true,
                fontSize: 8.5,
              },
            ],
          },
          { text: d.delivery, color: C.muted, fontSize: 7.5, margin: [0, 1, 0, 3] },
        ],
      })),
    };
  };

  const scenePages: Content[] = scenes.map((scene) => ({
    stack: [
      rule(0, 8, 0.8),
      {
        text: [
          { text: `${scene.sceneId} · ${scene.title}`, fontSize: 13, bold: true },
          {
            text: `   ${scene.locationIds
              .map((id, i) => {
                const name = places.get(id) ?? id;
                return i === 0 ? name : name.charAt(0).toLowerCase() + name.slice(1);
              })
              .join(' and ')} · ${scene.timeOfDay}`,
            fontSize: 9,
            color: C.muted,
          },
        ],
        margin: [0, 0, 0, 10],
      },
      {
        table: {
          headerRows: 1,
          dontBreakRows: true,
          widths: [52, 20, 72, 76, '*', 138, 68, 60],
          body: [
            [
              'Shot',
              'Sec',
              'Framing · camera',
              'Characters · location',
              'What we see',
              'Dialogue',
              'Emotion',
              'Sound',
            ].map((h) => label(h)),
            ...scene.shots.map((shot): TableCell[] => [
              { text: shot.shotId, bold: true, fontSize: 7.5 },
              { text: String(shot.durationSec), fontSize: 8.5 },
              {
                stack: [
                  { text: shot.framing, fontSize: 8.5 },
                  { text: shot.camera, fontSize: 7.5, color: C.muted },
                ],
              },
              {
                stack: [
                  { text: shot.characterIds.map(who).join(', ') || '—', fontSize: 8.5 },
                  { text: places.get(shot.locationId) ?? shot.locationId, fontSize: 7.5, color: C.muted },
                ],
              },
              { text: shot.whatWeSee, fontSize: 8.5, lineHeight: 1.2 },
              dialogueCell(shot),
              { text: shot.emotion, fontSize: 8.5 },
              { text: shot.sound, fontSize: 8, color: C.muted },
            ]),
          ],
        },
        layout: rowLayout,
      },
    ],
    pageBreak: 'before',
  }));

  const approved = plan.lockedAt ? new Date(plan.lockedAt) : new Date(plan.createdAt);
  return {
    pageSize: opts.paper === 'US Letter landscape' ? 'LETTER' : 'A4',
    pageOrientation: 'landscape',
    pageMargins: [MARGIN, 36, MARGIN, 40],
    defaultStyle: { font: 'Roboto', fontSize: 9, color: C.ink, lineHeight: 1.15 },
    // A fixed creation date keeps the bytes identical for identical inputs.
    info: {
      title: `Shot Planner: ${plan.title}`,
      author: 'GMX Cinematic Universe',
      creator: 'GMX Cinematic Universe',
      creationDate: approved,
    } as TDocumentDefinitions['info'],
    footer: (page: number, pages: number): Content => ({
      columns: [
        opts.approvedFooter
          ? { text: `Approved by the creator · version ${plan.version}`, fontSize: 7, color: C.muted }
          : { text: '' },
        { text: `GMX Cinematic Universe · ${page} / ${pages}`, fontSize: 7, color: C.muted, alignment: 'right' },
      ],
      margin: [40, 12, 40, 0],
    }),
    content: [...front, ...scenePages],
  };
}

export async function renderPlanPdf(plan: PlanView, opts: PdfOptions): Promise<Buffer> {
  return pdfmake.createPdf(planDocument(plan, opts)).getBuffer();
}
