import { computePlanStats, Plan, type PlanView } from '@gcu/shared';
import { boyWhoCriedWolfLedger, boyWhoCriedWolfPlan } from '@gcu/shared/fixtures';
import { getDocumentProxy, extractText } from 'unpdf';
import { describe, expect, it } from 'vitest';
import { joinLines, renderPlanPdf } from './pdf.js';

export function fixtureView(): PlanView {
  const plan = Plan.parse(boyWhoCriedWolfPlan);
  return {
    version: 2,
    latestVersion: 2,
    status: 'locked',
    storyVersion: 1,
    title: plan.title,
    logline: plan.logline,
    intentSummary: plan.intentSummary,
    format: { label: '16:9 · 24 fps', aspectRatio: '16:9', fps: 24 },
    characters: plan.characters,
    locations: plan.locations,
    scenes: plan.scenes.map((scene, i) => ({
      sceneNo: i + 1,
      version: 1,
      status: 'valid',
      title: scene.title,
      timeOfDay: scene.timeOfDay,
      locationIds: scene.locationIds,
      scene,
      problems: [],
      attempts: 1,
    })),
    dialogue: Object.fromEntries(
      boyWhoCriedWolfLedger.map((l) => [l.lineId, { speakerId: l.speakerId, text: l.text }]),
    ),
    stats: computePlanStats(plan),
    gates: [],
    continuity: [],
    editedShotIds: [],
    building: null,
    needsRebuild: false,
    approvedAt: '2026-11-28T10:00:00.000Z',
    lockedAt: '2026-11-28T10:00:00.000Z',
    createdAt: '2026-11-28T09:00:00.000Z',
  };
}

describe('plan PDF', () => {
  it('renders the front page and one page per scene, with dialogue from the ledger', async () => {
    const bytes = await renderPlanPdf(fixtureView(), { paper: 'A4 landscape', approvedFooter: true });
    const pdf = await getDocumentProxy(new Uint8Array(bytes));
    expect(pdf.numPages).toBe(4);
    const { text } = await extractText(pdf, { mergePages: false });
    expect(text[0]!.replace(/ /g, '')).toContain('SHOTPLANNER·APPROVED');
    expect(text[0]).toContain('The Boy Who Cried Wolf');
    expect(text[1]).toContain('S01 · The first cry');
    expect(text[1]!.replace(/\s+/g, ' ')).toContain("Lies cost us all, Theo. Don't do it again.");
    expect(text[3]).toContain('Approved by the creator');
  });

  it('is byte-for-byte deterministic for the same plan', async () => {
    const a = await renderPlanPdf(fixtureView(), { paper: 'A4 landscape', approvedFooter: true });
    const b = await renderPlanPdf(fixtureView(), { paper: 'A4 landscape', approvedFooter: true });
    expect(Buffer.compare(a, b)).toBe(0);
  });

  it('joins split dialogue like the sample', () => {
    expect(joinLines(['Lies cost us all, Theo,', 'Don’t do it again.'])).toBe(
      'Lies cost us all, Theo. Don’t do it again.',
    );
    expect(joinLines(['Wolf!', 'Help!'])).toBe('Wolf! Help!');
    expect(joinLines(['Nothing ever happens up here,'])).toBe('Nothing ever happens up here.');
  });
});
