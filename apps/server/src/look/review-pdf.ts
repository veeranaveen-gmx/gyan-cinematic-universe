import type { BoardReview, PanelVerdict } from '@gcu/shared';
import pdfmake from 'pdfmake';
import type { Content, TDocumentDefinitions } from 'pdfmake/interfaces.js';
// Importing the plan PDF module registers the bundled fonts and the no-outside-files policy once per process.
import '../export/pdf.js';

/** The storyboard review notes, laid out like the Track 02 sample (`S03_storyboard_review.pdf`). Rendered in code. */

const C = { accent: '#b07a1c', ink: '#1d1d1f', muted: '#6e6e73', rule: '#d2d2d7', check: '#a66a00', fix: '#b3261e' };

const VERDICT: Record<PanelVerdict, { label: string; color: string }> = {
  approve: { label: 'APPROVE', color: '#2f7a4f' },
  check: { label: 'APPROVE, CHECK', color: C.check },
  fix: { label: 'FIX', color: C.fix },
};

export interface ReviewPdfInput {
  sceneNo: number;
  sceneTitle: string;
  review: BoardReview;
  /** e.g. "Board approved by the creator on 29 Nov 2026." or null while it waits. */
  approval: string | null;
}

export function reviewDocument(input: ReviewPdfInput): TDocumentDefinitions {
  const rows = input.review.panels.map((p) => [
    { text: p.shotId, bold: true, fontSize: 9, font: 'Roboto' },
    { text: VERDICT[p.verdict].label, color: VERDICT[p.verdict].color, fontSize: 8, bold: true },
    { text: p.note, fontSize: 9.5, color: C.ink },
  ]);
  const content: Content[] = [
    {
      text: 'TRACK 02 · AI REVIEW',
      fontSize: 7.5,
      color: C.accent,
      characterSpacing: 1.5,
      margin: [0, 0, 0, 8],
    },
    { text: `Storyboard review: Scene ${input.sceneNo}`, fontSize: 24, bold: true, color: C.ink },
    {
      text: `${input.sceneTitle}. Notes from the vision review, checked panel by panel against the Shot Planner and the character references.`,
      fontSize: 11,
      color: C.muted,
      margin: [0, 6, 0, 16],
    },
    {
      table: {
        headerRows: 1,
        widths: [70, 88, '*'],
        body: [
          [
            { text: 'PANEL', fontSize: 7, color: C.muted, characterSpacing: 1 },
            { text: 'VERDICT', fontSize: 7, color: C.muted, characterSpacing: 1 },
            { text: 'NOTES', fontSize: 7, color: C.muted, characterSpacing: 1 },
          ],
          ...rows,
        ],
      },
      layout: {
        hLineWidth: (i: number) => (i === 1 ? 0.8 : i === 0 ? 0 : 0.4),
        hLineColor: (i: number) => (i === 1 ? C.ink : C.rule),
        vLineWidth: () => 0,
        paddingTop: () => 6,
        paddingBottom: () => 6,
        paddingLeft: (i: number) => (i === 0 ? 0 : 6),
      },
    },
    ...(input.review.across.length
      ? [
          { text: 'Across the board', fontSize: 13, bold: true, color: C.ink, margin: [0, 20, 0, 6] } as Content,
          {
            ul: input.review.across.map((a) => ({ text: a, fontSize: 10, color: C.ink })),
            margin: [0, 0, 0, 10],
          } as Content,
        ]
      : []),
    {
      table: {
        widths: ['*'],
        body: [
          [
            {
              text: [{ text: 'Result: ', bold: true }, input.review.result, input.approval ? ` ${input.approval}` : ''],
              fontSize: 10,
              color: C.ink,
              fillColor: '#f6f1e9',
              margin: [8, 8, 8, 8],
            },
          ],
        ],
      },
      layout: 'noBorders',
      margin: [0, 10, 0, 0],
    },
  ];
  return {
    pageSize: 'A4',
    pageMargins: [48, 48, 48, 56],
    defaultStyle: { font: 'Roboto', fontSize: 10, lineHeight: 1.25 },
    info: { title: `Storyboard review: Scene ${input.sceneNo}`, creator: 'GMX Cinematic Universe' },
    content,
    footer: () => ({
      columns: [
        { text: 'GMX Cinematic Universe · Characters, Locations & Shot Images', fontSize: 7, color: C.muted },
        { text: `Scene ${input.sceneNo} storyboard review`, alignment: 'right', fontSize: 7, color: C.muted },
      ],
      margin: [48, 16, 48, 0],
    }),
  };
}

export async function renderReviewPdf(input: ReviewPdfInput): Promise<Buffer> {
  return pdfmake.createPdf(reviewDocument(input)).getBuffer();
}
