import type { EntryPath, ProjectActivity, ProjectStage, ProjectSummary } from '@gcu/shared';

export const STEPS = [
  { id: 'input', label: 'Input' },
  { id: 'story', label: 'Story' },
  { id: 'intent', label: 'Intent' },
  { id: 'plan', label: 'Shot plan' },
  { id: 'export', label: 'Export' },
  { id: 'look', label: 'Look' },
  { id: 'voice', label: 'Voice' },
] as const;

export type StepId = (typeof STEPS)[number]['id'];

/** Every step has a screen. Kept as a set so a step can be switched off while its screen is unavailable. */
export const AVAILABLE_STEPS: ReadonlySet<StepId> = new Set<StepId>([
  'input',
  'story',
  'intent',
  'plan',
  'export',
  'look',
  'voice',
]);

/** Steps after the plan is locked (Track 02 onwards): open once the plan is locked, done by their own progress. */
const AFTER_LOCK: ReadonlySet<StepId> = new Set<StepId>(['look', 'voice']);

export function isStepId(s: string): s is StepId {
  return STEPS.some((step) => step.id === s);
}

/** The furthest step a project has reached; every step before it is done. */
export function reachedStep(stage: ProjectStage, approvedStoryVersion: number | null = null): number {
  switch (stage) {
    case 'INTAKE':
    case 'STORY_CHAT':
    case 'STORY_REVIEW':
      return 1;
    // The story is settled once extraction starts; the Intent step shows its progress.
    case 'EXTRACTING':
    case 'INTENT_CHAT':
    case 'INTENT_REVIEW':
      return 2;
    case 'PLANNING':
    case 'WRITING_SHOTS':
    case 'VALIDATING':
    case 'PLAN_REVIEW':
      return 3;
    case 'LOCKED':
    case 'RENDERING':
    case 'COMPLETED':
      return 4;
    case 'NEEDS_PERSON':
      // The stage alone doesn't say which step stalled; an approved story means the story step is behind us.
      return approvedStoryVersion != null ? 2 : 1;
  }
}

export type StepStatus = 'done' | 'current' | '';

export interface StepView {
  id: StepId;
  label: string;
  index: number;
  status: StepStatus;
  /** Finished, whether or not it is the screen being viewed (the current step still shows its tick). */
  complete: boolean;
  disabled: boolean;
  /** Why a step can't be opened, for its tooltip. */
  reason: string | null;
}

/**
 * The header stepper. `current` is the screen being viewed; `done` comes from the project's stage.
 * With no project yet (the new-project form) only Input can be open.
 */
export function stepViews(
  project: (Pick<ProjectSummary, 'stage'> & { approvedStoryVersion?: number | null }) | null,
  screen: StepId,
  tracks: { look: boolean; voice: boolean } = { look: true, voice: true },
  trackDone: Partial<Record<'look' | 'voice', boolean>> = {},
): StepView[] {
  const reached = project ? reachedStep(project.stage, project.approvedStoryVersion ?? null) : 0;
  const completed = project?.stage === 'COMPLETED';
  // A bonus step switched off for this deployment is left out of the stepper; it sits after every core step.
  const shown = STEPS.filter((s) => (s.id === 'look' ? tracks.look : s.id === 'voice' ? tracks.voice : true));
  return shown.map((s, index) => {
    const afterLock = AFTER_LOCK.has(s.id);
    const done =
      project !== null &&
      (afterLock
        ? isLocked(project.stage) && trackDone[s.id as 'look' | 'voice'] === true
        : index < reached || (completed && index === reached));
    const status: StepStatus = s.id === screen ? 'current' : done ? 'done' : '';
    let reason: string | null = null;
    if (!AVAILABLE_STEPS.has(s.id)) reason = 'Not available yet';
    else if (!project && s.id !== 'input') reason = 'Start the project first';
    else if (afterLock && project && !isLocked(project.stage)) reason = 'Approve the shot plan first';
    else if (!afterLock && index > reached) reason = 'Finish the earlier steps first';
    return {
      id: s.id,
      label: s.label,
      index,
      status,
      complete: done,
      disabled: reason !== null && status !== 'current',
      reason,
    };
  });
}

/** The screen a project opens on: the furthest step reached that this release can show. */
export function homeStep(stage: ProjectStage, approvedStoryVersion: number | null = null): StepId {
  for (let i = reachedStep(stage, approvedStoryVersion); i >= 0; i--) {
    const id = STEPS[i]?.id;
    if (id && AVAILABLE_STEPS.has(id)) return id;
  }
  return 'story';
}

export type ChipTone = 'accent' | 'info' | 'ok' | 'warn' | 'bad' | '';

/** Dashboard stage chips, worded like the mock ("Co-writing story", "Answering questions", "Locked · exported"). */
export function stageChip(
  stage: ProjectStage,
  entryPath: EntryPath,
  activity: ProjectActivity | null,
): { label: string; tone: ChipTone } {
  switch (stage) {
    case 'INTAKE':
      return activity === 'drafting' || entryPath === 'idea'
        ? { label: 'Drafting story', tone: 'info' }
        : { label: 'Reading story', tone: 'info' };
    case 'STORY_CHAT':
      return { label: 'Co-writing story', tone: 'info' };
    case 'STORY_REVIEW':
      return { label: 'Story ready to approve', tone: 'info' };
    case 'EXTRACTING':
      return { label: 'Reading story', tone: 'info' };
    case 'INTENT_CHAT':
      return { label: 'Answering questions', tone: 'accent' };
    case 'INTENT_REVIEW':
      return { label: 'Brief ready to approve', tone: 'accent' };
    case 'PLANNING':
    case 'WRITING_SHOTS':
    case 'VALIDATING':
      return { label: 'Building shot plan', tone: 'accent' };
    case 'PLAN_REVIEW':
      return { label: 'Plan ready to review', tone: 'warn' };
    case 'LOCKED':
      return { label: 'Locked', tone: 'ok' };
    case 'RENDERING':
      return { label: 'Locked · exporting', tone: 'ok' };
    case 'COMPLETED':
      return { label: 'Locked · exported', tone: 'ok' };
    case 'NEEDS_PERSON':
      return { label: 'Needs you', tone: 'bad' };
  }
}

const LOCKED_STAGES: ReadonlySet<ProjectStage> = new Set(['LOCKED', 'RENDERING', 'COMPLETED']);
const PLAN_STAGES: ReadonlySet<ProjectStage> = new Set(['PLAN_REVIEW', 'LOCKED', 'RENDERING', 'COMPLETED']);

export const isLocked = (stage: ProjectStage) => LOCKED_STAGES.has(stage);
/** A shot plan exists, so a story edit would mark it for rebuild. */
export const hasPlan = (stage: ProjectStage) => PLAN_STAGES.has(stage);
