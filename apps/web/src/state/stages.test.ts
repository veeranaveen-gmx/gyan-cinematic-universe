import { PROJECT_STAGES } from '@gcu/shared';
import { describe, expect, it } from 'vitest';
import { homeStep, reachedStep, stageChip, stepViews } from './stages';

const statuses = (views: ReturnType<typeof stepViews>) => views.map((v) => v.status);
const disabled = (views: ReturnType<typeof stepViews>) => views.filter((v) => v.disabled).map((v) => v.id);

describe('stage to stepper mapping', () => {
  it('maps every stage to a step', () => {
    for (const stage of PROJECT_STAGES) {
      const reached = reachedStep(stage);
      expect(reached).toBeGreaterThanOrEqual(1);
      expect(reached).toBeLessThanOrEqual(4);
    }
  });

  it('shows only Input, current, for a project that does not exist yet', () => {
    const views = stepViews(null, 'input');
    expect(statuses(views)).toEqual(['current', '', '', '', '', '', '']);
    expect(disabled(views)).toEqual(['story', 'intent', 'plan', 'export', 'look', 'voice']);
    expect(views[1]!.reason).toBe('Start the project first');
  });

  it('marks Input done and Story current while co-writing', () => {
    const views = stepViews({ stage: 'STORY_CHAT' }, 'story');
    expect(statuses(views)).toEqual(['done', 'current', '', '', '', '', '']);
    expect(disabled(views)).toEqual(['intent', 'plan', 'export', 'look', 'voice']);
    expect(views[2]!.reason).toBe('Finish the earlier steps first');
  });

  it('marks the story done and opens Intent once extraction starts', () => {
    const extracting = stepViews({ stage: 'EXTRACTING' }, 'intent');
    expect(statuses(extracting)).toEqual(['done', 'done', 'current', '', '', '', '']);
    expect(disabled(extracting)).toEqual(['plan', 'export', 'look', 'voice']);
    expect(statuses(stepViews({ stage: 'INTENT_CHAT' }, 'input'))).toEqual(['current', 'done', '', '', '', '', '']);
  });

  it('opens Shot plan from PLANNING and Export only once the plan is locked', () => {
    const planning = stepViews({ stage: 'PLANNING' }, 'plan');
    expect(statuses(planning)).toEqual(['done', 'done', 'done', 'current', '', '', '']);
    expect(disabled(planning)).toEqual(['export', 'look', 'voice']);
    expect(planning[4]!.reason).toBe('Finish the earlier steps first');
    expect(planning[5]!.reason).toBe('Approve the shot plan first');
    expect(disabled(stepViews({ stage: 'PLAN_REVIEW' }, 'story'))).toEqual(['export', 'look', 'voice']);
    expect(disabled(stepViews({ stage: 'LOCKED' }, 'export'))).toEqual([]);
  });

  it('marks every step done for a completed project', () => {
    expect(statuses(stepViews({ stage: 'COMPLETED' }, 'input'))).toEqual([
      'current',
      'done',
      'done',
      'done',
      'done',
      '',
      '',
    ]);
  });

  it('opens Look once the plan is locked, without ever marking it done from the stage', () => {
    const locked = stepViews({ stage: 'LOCKED' }, 'look');
    expect(locked[5]).toMatchObject({ id: 'look', status: 'current', disabled: false });
    expect(stepViews({ stage: 'COMPLETED' }, 'export')[5]).toMatchObject({ status: '', disabled: false });
    expect(homeStep('COMPLETED')).toBe('export');
  });

  it('leaves switched-off bonus steps out of the stepper', () => {
    const ids = (t: { look: boolean; voice: boolean }) => stepViews({ stage: 'LOCKED' }, 'plan', t).map((v) => v.id);
    expect(ids({ look: false, voice: false })).toEqual(['input', 'story', 'intent', 'plan', 'export']);
    expect(ids({ look: true, voice: false })).toEqual(['input', 'story', 'intent', 'plan', 'export', 'look']);
    expect(ids({ look: false, voice: true })).toEqual(['input', 'story', 'intent', 'plan', 'export', 'voice']);
  });

  it('places NEEDS_PERSON by whether the story was approved', () => {
    expect(reachedStep('EXTRACTING')).toBe(2);
    expect(reachedStep('NEEDS_PERSON', null)).toBe(1);
    expect(reachedStep('NEEDS_PERSON', 3)).toBe(2);
  });

  it('opens a project on the furthest screen this release can show', () => {
    expect(homeStep('INTAKE')).toBe('story');
    expect(homeStep('STORY_CHAT')).toBe('story');
    expect(homeStep('EXTRACTING')).toBe('intent');
    expect(homeStep('PLANNING')).toBe('plan');
    expect(homeStep('LOCKED')).toBe('export');
    expect(homeStep('COMPLETED')).toBe('export');
  });

  it('words dashboard chips like the mock', () => {
    expect(stageChip('STORY_CHAT', 'idea', null)).toEqual({ label: 'Co-writing story', tone: 'info' });
    expect(stageChip('INTENT_CHAT', 'idea', null)).toEqual({ label: 'Answering questions', tone: 'accent' });
    expect(stageChip('COMPLETED', 'story', null)).toEqual({ label: 'Locked · exported', tone: 'ok' });
    expect(stageChip('INTAKE', 'story', 'ingesting')).toEqual({ label: 'Reading story', tone: 'info' });
  });
});
