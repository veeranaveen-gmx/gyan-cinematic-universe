import type { GateView, PlanView, Shot, UsageReport } from '@gcu/shared';
import { describe, expect, it } from 'vitest';
import { blockingGates, diffPlans, isEdited, joinDialogue, sceneChip, shotDialogue, usageFooter } from './planModel';

const shot = (p: Partial<Shot> = {}): Shot => ({
  shotId: 'S01_SH01',
  order: 1,
  durationSec: 4,
  framing: 'Medium',
  camera: 'Static',
  characterIds: ['theo'],
  locationId: 'pasture',
  whatWeSee: 'Theo on the wall.',
  dialogue: [],
  emotion: 'Bored',
  sound: 'Sheep',
  ...p,
});

function plan(shots: Shot[], p: Partial<PlanView> = {}): PlanView {
  return {
    version: 1,
    latestVersion: 1,
    status: 'draft',
    storyVersion: 1,
    title: 'Wolf',
    logline: 'x',
    intentSummary: [],
    format: { label: '16:9 · 24 fps', aspectRatio: '16:9', fps: 24 },
    characters: [
      { characterId: 'theo', name: 'Theo', role: 'boy', look: 'x', personalityAndVoice: 'x' },
      { characterId: 'mara', name: 'Mara', role: 'elder', look: 'x', personalityAndVoice: 'x' },
    ],
    locations: [
      { locationId: 'pasture', name: 'Hillside pasture', description: 'x' },
      { locationId: 'square', name: 'Village square', description: 'x' },
    ],
    scenes: [
      {
        sceneNo: 1,
        version: 1,
        status: 'valid',
        title: 'The first cry',
        timeOfDay: 'morning',
        locationIds: ['pasture'],
        scene: { sceneId: 'S01', title: 'The first cry', locationIds: ['pasture'], timeOfDay: 'morning', shots },
        problems: [],
        attempts: 1,
      },
    ],
    dialogue: {
      L05: { speakerId: 'mara', text: '“Lies cost us all, Theo,”' },
      L06: { speakerId: 'mara', text: '“Don’t do it again.”' },
    },
    stats: { scenes: 1, shots: shots.length, dialogueLines: 0, runningTimeSec: 0 },
    gates: [],
    continuity: [],
    editedShotIds: [],
    building: null,
    needsRebuild: false,
    approvedAt: null,
    lockedAt: null,
    createdAt: '2026-11-28T10:00:00Z',
    ...p,
  };
}

describe('dialogue joining', () => {
  it('turns a trailing comma into a full stop at the end of the line', () => {
    expect(joinDialogue(['Lies cost us all, Theo,'])).toBe('Lies cost us all, Theo.');
  });

  it('turns it into a full stop before a new sentence, even inside quotes', () => {
    expect(joinDialogue(['“Lies cost us all, Theo,”'.replace('”', ''), 'Don’t do it again.'])).toBe(
      '“Lies cost us all, Theo. Don’t do it again.',
    );
    expect(joinDialogue(['Nobody believes a liar,', '“Even when he tells the truth.”'])).toBe(
      'Nobody believes a liar. “Even when he tells the truth.”',
    );
  });

  it('keeps the comma when the sentence carries on in lower case', () => {
    expect(joinDialogue(['Nobody believes a liar,', 'even when he tells the truth.'])).toBe(
      'Nobody believes a liar, even when he tells the truth.',
    );
  });

  it('reads the text from the ledger and names the speaker', () => {
    const s = shot({ dialogue: [{ lineIds: ['L05', 'L06'], speakerId: 'mara', delivery: 'firm, quiet' }] });
    const p = plan([s]);
    p.dialogue.L05!.text = 'Lies cost us all, Theo,';
    p.dialogue.L06!.text = 'Don’t do it again.';
    expect(shotDialogue(p, s)).toEqual([
      {
        speaker: 'Mara',
        text: 'Lies cost us all, Theo. Don’t do it again.',
        delivery: 'firm, quiet',
        lineIds: ['L05', 'L06'],
      },
    ]);
  });
});

describe('gates and badges', () => {
  const gate = (id: GateView['id'], passed: boolean): GateView => ({ id, label: id, passed, detail: null });

  it('never lets the "approved" gate block approval', () => {
    expect(blockingGates([gate('schema', true), gate('approved', false)])).toEqual([]);
    expect(blockingGates([gate('duration', false), gate('approved', false)]).map((g) => g.id)).toEqual(['duration']);
  });

  it('marks edited shots and words scene statuses like the mock', () => {
    const p = plan([shot()], { editedShotIds: ['S01_SH01'] });
    expect(isEdited(p, 'S01_SH01')).toBe(true);
    expect(isEdited(p, 'S01_SH02')).toBe(false);
    expect(sceneChip('valid')).toEqual({ label: 'Checked', tone: 'ok' });
    expect(sceneChip('needs_person').tone).toBe('bad');
  });

  it('lists what changed between versions, field by field', () => {
    const v1 = plan([shot()]);
    const v2 = plan([shot({ durationSec: 5, characterIds: ['theo', 'mara'], locationId: 'square' })], { version: 2 });
    expect(diffPlans(v1, v2)).toEqual([
      {
        shotId: 'S01_SH01',
        fields: [
          { label: 'Duration', from: '4 s', to: '5 s' },
          { label: 'Characters', from: 'Theo', to: 'Theo, Mara' },
          { label: 'Location', from: 'Hillside pasture', to: 'Village square' },
        ],
      },
    ]);
  });
});

describe('usage footer', () => {
  const row = (p: Partial<UsageReport['rows'][number]>): UsageReport['rows'][number] => ({
    time: '10:00',
    shotId: null,
    step: 'x',
    model: 'm',
    inputTokens: 0,
    outputTokens: 0,
    images: 0,
    gpuSeconds: 0,
    costUsd: 0,
    note: '',
    code: false,
    ...p,
  });

  it('sums the rows, counts code steps and divides by the shots', () => {
    const report: UsageReport = {
      rows: [
        row({ step: 'read story PDF', code: true }),
        row({ inputTokens: 1850, outputTokens: 1120, costUsd: 0.1 }),
        row({ inputTokens: 2100, outputTokens: 640, costUsd: 0.2 }),
        row({ step: 'render PDF', code: true }),
      ],
      totals: {
        costUsd: 0.3,
        inputTokens: 3950,
        outputTokens: 1760,
        calls: 2,
        shots: 4,
        costPerShot: 0.075,
        unpriced: false,
      },
      perShot: [],
    };
    expect(usageFooter(report)).toEqual({
      inputTokens: 3950,
      outputTokens: 1760,
      images: 0,
      gpuSeconds: 0,
      costUsd: 0.3,
      shots: 4,
      costPerShot: 0.075,
      codeSteps: 2,
      calls: 2,
    });
  });

  it('has no per-shot cost before there are shots', () => {
    const empty: UsageReport = {
      rows: [],
      totals: { costUsd: 0, inputTokens: 0, outputTokens: 0, calls: 0, shots: 0, costPerShot: null, unpriced: false },
      perShot: [],
    };
    expect(usageFooter(empty).costPerShot).toBeNull();
  });
});
