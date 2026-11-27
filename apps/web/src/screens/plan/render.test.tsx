import type { PlanView } from '@gcu/shared';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { PaperPreview, paperPages } from '../export/PaperPreview';
import { PlanBody, SceneBlock } from './PlanScreen';

/** A plan in the contract's shape, small enough to read; it only feeds these render checks. */
export const planFixture: PlanView = {
  version: 2,
  latestVersion: 2,
  status: 'draft',
  storyVersion: 1,
  title: 'The Boy Who Cried Wolf',
  logline: 'A bored shepherd boy fools his village twice.',
  intentSummary: ['A warm, hand-painted look.', 'The ending is gentle.'],
  format: { label: '16:9 · 24 fps', aspectRatio: '16:9', fps: 24 },
  characters: [
    {
      characterId: 'theo',
      name: 'Theo',
      role: 'The shepherd boy, 10',
      look: 'Freckles',
      personalityAndVoice: 'Cheeky',
    },
    { characterId: 'mara', name: 'Mara', role: 'The village elder', look: 'Silver hair', personalityAndVoice: 'Kind' },
  ],
  locations: [{ locationId: 'pasture', name: 'Hillside pasture', description: 'A green hillside.' }],
  scenes: [
    {
      sceneNo: 1,
      version: 2,
      status: 'valid',
      title: 'The first cry',
      timeOfDay: 'morning',
      locationIds: ['pasture'],
      problems: [],
      attempts: 1,
      scene: {
        sceneId: 'S01',
        title: 'The first cry',
        locationIds: ['pasture'],
        timeOfDay: 'morning',
        shots: [
          {
            shotId: 'S01_SH01',
            order: 1,
            durationSec: 5,
            framing: 'Wide',
            camera: 'Static',
            characterIds: ['theo'],
            locationId: 'pasture',
            whatWeSee: 'Morning on the hill.',
            dialogue: [],
            emotion: 'Bored',
            sound: 'Birdsong',
          },
          {
            shotId: 'S01_SH02',
            order: 2,
            durationSec: 4,
            framing: 'Close-up',
            camera: 'Static',
            characterIds: ['mara'],
            locationId: 'pasture',
            whatWeSee: 'Mara looks over her spectacles.',
            dialogue: [{ lineIds: ['L05', 'L06'], speakerId: 'mara', delivery: 'firm, quiet' }],
            emotion: 'Disappointment',
            sound: 'Wind',
          },
        ],
      },
    },
    {
      sceneNo: 2,
      version: 1,
      status: 'needs_person',
      title: 'The second trick',
      timeOfDay: 'afternoon',
      locationIds: ['pasture'],
      problems: ['S02_SH03 is 9 s; shots run 3–6 s.'],
      attempts: 2,
      scene: null,
    },
  ],
  dialogue: {
    L05: { speakerId: 'mara', text: 'Lies cost us all, Theo,' },
    L06: { speakerId: 'mara', text: 'Don’t do it again.' },
  },
  stats: { scenes: 2, shots: 2, dialogueLines: 1, runningTimeSec: 9 },
  gates: [
    { id: 'schema', label: 'Every shot complete', passed: true, detail: null },
    { id: 'duration', label: 'Every shot 3–6 s', passed: false, detail: 'S02_SH03 is 9 s' },
    { id: 'approved', label: 'Approved by the creator', passed: false, detail: null },
  ],
  continuity: [{ shotIds: ['S01_SH02'], problem: 'Mara’s shawl changes colour.', suggestion: 'Keep it deep blue.' }],
  editedShotIds: ['S01_SH02'],
  building: null,
  needsRebuild: false,
  approvedAt: null,
  lockedAt: null,
  createdAt: '2026-11-28T10:00:00Z',
};

describe('shot plan rendering', () => {
  it('renders stats, gates, raised issues and the shot rows', () => {
    const html = renderToStaticMarkup(
      <PlanBody
        plan={planFixture}
        latestVersion={2}
        tab="shots"
        setTab={() => undefined}
        editable
        locked={false}
        flash={null}
        projectId="p"
        onEdit={() => undefined}
        onViewVersion={() => undefined}
      />,
    );
    expect(html).toContain('<b>9 s</b><small>Running time</small>');
    expect(html).toContain('class="gate bad"');
    expect(html).toContain('Every shot 3–6 s: S02_SH03 is 9 s');
    expect(html).toContain('class="gate pending"');
    expect(html).toContain('Mara’s shawl changes colour.');
    expect(html).toContain('Keep it deep blue.');
  });

  it('shows the Edited badge, joined dialogue, “None” and a scene that needs a person', () => {
    const [s1, s2] = planFixture.scenes;
    const one = renderToStaticMarkup(
      <SceneBlock plan={planFixture} scene={s1!} editable locked={false} flash={null} onEdit={() => undefined} />,
    );
    expect(one.match(/Edited/g)).toHaveLength(1);
    expect(one).toContain(
      '<span class="spk">MARA</span> <q class="line">Lies cost us all, Theo. Don’t do it again.</q>',
    );
    expect(one).toContain('<span class="delivery">firm, quiet</span>');
    expect(one).toContain('<span class="muted">None</span>');
    const two = renderToStaticMarkup(
      <SceneBlock plan={planFixture} scene={s2!} editable={false} locked flash={null} onEdit={() => undefined} />,
    );
    expect(two).toContain('This scene needs you.');
    expect(two).toContain('Needs you');
    expect(two).not.toContain('shot-headrow');
    const lockedOne = renderToStaticMarkup(
      <SceneBlock plan={planFixture} scene={s1!} editable={false} locked flash={null} onEdit={() => undefined} />,
    );
    expect(lockedOne).toContain('shots is-locked');
    expect(lockedOne).toContain('aria-label="S01_SH01 is read-only"');
  });

  it('lays the PDF preview out as a cover plus one page per scene', () => {
    expect(paperPages(planFixture).map((p) => p.kind)).toEqual(['cover', 'scene', 'scene']);
    const html = renderToStaticMarkup(<PaperPreview plan={planFixture} />);
    expect(html).toContain('SHOT PLANNER · APPROVED');
    expect(html).toContain('aria-label="Page 3"');
  });
});
