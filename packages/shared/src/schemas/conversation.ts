import { z } from 'zod';
import { IsoDate, NonEmpty, Slug, Uuid } from './common.js';
import { ParaId } from './story.js';

export const Flow = z.enum(['story', 'intent']);
export type Flow = z.infer<typeof Flow>;

export const CHIP_LABEL_MAX = 25;
export const MAX_CHIPS = 3;

export const Chip = z.object({
  label: NonEmpty.max(CHIP_LABEL_MAX, `chip labels are at most ${CHIP_LABEL_MAX} characters`),
  value: z.string(),
  suggested: z.boolean(),
});
export type Chip = z.infer<typeof Chip>;

/** At most 3 chips and exactly one marked as suggested (KICKOFF.md section 9, conversation checks). */
export const Chips = z
  .array(Chip)
  .min(1)
  .max(MAX_CHIPS, `at most ${MAX_CHIPS} chips`)
  .refine((chips) => chips.filter((c) => c.suggested).length === 1, 'exactly one chip must be marked suggested');

export const IssueFlag = z.enum(['tone', 'missing', 'continuity']);
export type IssueFlag = z.infer<typeof IssueFlag>;

export const Targets = z.object({
  paraIds: z.array(ParaId).default([]),
  sceneNos: z.array(z.number().int().min(1)).default([]),
});
export type Targets = z.infer<typeof Targets>;

/**
 * What the model returns for one chat turn; validated in code before it reaches the creator.
 * Every field is required (nullable instead of optional) because strict structured output needs that.
 */
export const ModelTurnOutput = z.object({
  slotKey: Slug,
  question: NonEmpty,
  why: NonEmpty,
  chips: Chips,
  proposal: NonEmpty.nullable(),
  flag: IssueFlag.nullable(),
  /** Open decisions that earlier answers made pointless (e.g. phone framing once a wide format is chosen). */
  irrelevant: z.array(Slug).max(10),
  /** A follow-up decision the agent adds after a vague or opening answer; the turn then asks about it. */
  newSlot: z
    .object({
      slotKey: Slug.max(40),
      topic: NonEmpty.max(200),
      label: NonEmpty.max(120),
      hint: NonEmpty.max(1000),
      sceneNos: z.array(z.number().int().min(1)).max(8),
    })
    .nullable(),
  /** The agent's own closing message, when it finishes (`done`). */
  closing: z.string().max(2000).nullable(),
  done: z.boolean(),
});
export type ModelTurnOutput = z.infer<typeof ModelTurnOutput>;

const TurnBase = z.object({
  turnId: Uuid,
  projectId: Uuid,
  flow: Flow,
  seq: z.number().int().min(0),
  createdAt: IsoDate.optional(),
  supersededAt: IsoDate.nullable().optional(),
});

export const QuestionTurn = TurnBase.extend({
  kind: z.literal('question'),
  slotKey: Slug,
  question: NonEmpty,
  why: NonEmpty,
  chips: Chips,
  proposal: NonEmpty.optional(),
  flag: IssueFlag.optional(),
  targets: Targets.optional(),
  done: z.boolean(),
});

export const AnswerTurn = TurnBase.extend({
  kind: z.literal('answer'),
  replyTo: Uuid,
  slotKey: Slug,
  answer: z.object({
    chipIndex: z
      .number()
      .int()
      .min(0)
      .max(MAX_CHIPS - 1)
      .optional(),
    text: NonEmpty,
  }),
});

export const EditTurn = TurnBase.extend({
  kind: z.literal('edit'),
  editId: Uuid,
  paraId: ParaId,
  instruction: NonEmpty,
  targets: Targets.optional(),
});

export const SkipTurn = TurnBase.extend({
  kind: z.literal('skip'),
  slotKey: Slug,
  causedBy: Uuid.nullable(),
});

export const SystemTurn = TurnBase.extend({
  kind: z.literal('system'),
  text: NonEmpty,
});

export const Turn = z.discriminatedUnion('kind', [QuestionTurn, AnswerTurn, EditTurn, SkipTurn, SystemTurn]);
export type Turn = z.infer<typeof Turn>;

export const SlotStatus = z.enum(['open', 'answered', 'covered_by_edit', 'skipped']);
export const SlotState = z.object({
  flow: Flow,
  slotKey: Slug,
  value: z.string().optional(),
  status: SlotStatus,
  dependsOn: Targets.prefault({}),
});
export type SlotState = z.infer<typeof SlotState>;

export const EditProposal = z.object({
  proposalId: Uuid,
  projectId: Uuid,
  baseVersion: z.number().int().min(1),
  paraId: ParaId,
  selection: z
    .object({ start: z.number().int().min(0), end: z.number().int().min(1), text: NonEmpty })
    .refine((s) => s.end > s.start, 'selection end must be after its start')
    .optional(),
  instruction: NonEmpty,
  attempt: z.number().int().min(0),
  proposedText: z.string(),
  warnings: z.array(z.string()).default([]),
});
export type EditProposal = z.infer<typeof EditProposal>;

export const KnownFactSource = z.enum(['voice_note', 'story', 'idea', 'note']);
export const Brief = z.object({
  knownFacts: z.array(z.object({ label: NonEmpty, value: NonEmpty, source: KnownFactSource })),
  slotValues: z.record(Slug, z.string()),
  decisions: z.record(Slug, z.string()),
  intentParagraphs: z.array(NonEmpty),
});
export type Brief = z.infer<typeof Brief>;
