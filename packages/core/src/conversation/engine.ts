import { CHIP_LABEL_MAX, type ChipView, type Flow, type IssueFlag, type ModelTurnOutput } from '@gcu/shared';

export type SlotStatus = 'open' | 'answered' | 'covered_by_edit' | 'skipped';

/** A thing worth deciding in a flow. Registered once (in the flow's first system turn) and never edited. */
export interface SlotDef {
  slotKey: string;
  topic: string;
  hint: string;
  paraIds: string[];
  sceneNos: number[];
  /** Filled before the chat starts, e.g. from a voice note ("What I already know"). */
  initialValue?: string | null;
  /** Brief row label, e.g. "The wolf". Defaults to the topic. */
  label?: string;
  /** Set for issue slots raised by the issue scan; the creator decides each one. */
  issue?: { kind: IssueFlag; quote: string | null; proposal: string };
}

export interface SlotRecord extends SlotDef {
  ord: number;
  status: SlotStatus;
  value: string | null;
  updatedTurnId: string | null;
}

/** The parts of stored turns that change slot state. Turns are replayed in `seq` order; superseded ones are ignored. */
export type SlotEvent =
  | { kind: 'register'; turnId: string; slots: SlotDef[] }
  | { kind: 'answer'; turnId: string; slotKey: string; value: string }
  | { kind: 'skip'; turnId: string; slotKey: string; status: 'covered_by_edit' | 'skipped' }
  | {
      kind: 'edit';
      turnId: string;
      covered: string[];
      filled: Array<{ slotKey: string; value: string }>;
    };

/** The reserved slot of the closing turn that offers the checkpoint action. */
export const FINAL_SLOT = 'final';

/** Keys with a meaning in code; an agent may never create a follow-up under them. */
const RESERVED_SLOTS = new Set([FINAL_SLOT, 'format']);

/**
 * Rebuilds slot state from the conversation's turns. Conversation state lives in rows, not memory, so any
 * process can serve the next turn, and a rewind is "mark later turns superseded, then replay".
 */
export function replaySlots(events: readonly SlotEvent[]): SlotRecord[] {
  const slots = new Map<string, SlotRecord>();
  for (const e of events) {
    if (e.kind === 'register') {
      for (const def of e.slots) {
        if (slots.has(def.slotKey)) continue;
        const prefilled = def.initialValue != null && def.initialValue !== '';
        slots.set(def.slotKey, {
          ...def,
          ord: slots.size,
          status: prefilled ? 'answered' : 'open',
          value: prefilled ? (def.initialValue ?? null) : null,
          updatedTurnId: e.turnId,
        });
      }
    } else if (e.kind === 'answer') {
      const s = slots.get(e.slotKey);
      if (s) Object.assign(s, { status: 'answered', value: e.value, updatedTurnId: e.turnId });
    } else if (e.kind === 'skip') {
      const s = slots.get(e.slotKey);
      if (s) Object.assign(s, { status: e.status, updatedTurnId: e.turnId });
    } else {
      for (const key of e.covered) {
        const s = slots.get(key);
        if (s?.status === 'open') Object.assign(s, { status: 'covered_by_edit', updatedTurnId: e.turnId });
      }
      for (const f of e.filled) {
        const s = slots.get(f.slotKey);
        if (s) Object.assign(s, { status: 'answered', value: f.value, updatedTurnId: e.turnId });
      }
    }
  }
  return [...slots.values()];
}

export function openSlots(slots: readonly SlotRecord[]): SlotRecord[] {
  return slots.filter((s) => s.status === 'open').sort((a, b) => a.ord - b.ord);
}

export interface StopInput {
  slots: readonly SlotRecord[];
  /** Questions already answered in this flow (not superseded). */
  asked: number;
  maxTurns: number;
  /** The model said nothing left changes the film. */
  modelDone?: boolean;
}

/** The stop rule (KICKOFF.md section 4): the model says done, no open slot is left, or the question cap is reached. */
export function shouldStop(input: StopInput): boolean {
  return Boolean(input.modelDone) || openSlots(input.slots).length === 0 || input.asked >= input.maxTurns;
}

/** "About N questions left", predicted without a model: open slots, capped by the questions still allowed. */
export function questionsLeft(input: StopInput): number {
  return Math.max(0, Math.min(openSlots(input.slots).length, input.maxTurns - input.asked));
}

/**
 * Deterministic checks on a model-written turn before the creator sees it. An empty list means it is usable.
 * Zod has already checked the shape (at most 3 chips, exactly one suggested, label length).
 */
export function checkTurn(
  turn: ModelTurnOutput,
  slots: readonly SlotRecord[],
  chipsPerQuestion: number,
  followUpsAllowed = false,
): string[] {
  const problems: string[] = [];
  if (turn.newSlot) {
    if (!followUpsAllowed) problems.push('do not add a follow-up decision now; ask about an open one');
    else if (RESERVED_SLOTS.has(turn.newSlot.slotKey))
      problems.push(`"${turn.newSlot.slotKey}" is reserved; choose another key`);
    else if (slots.some((s) => s.slotKey === turn.newSlot!.slotKey))
      problems.push(`newSlot.slotKey "${turn.newSlot.slotKey}" already exists`);
    else if (turn.slotKey !== turn.newSlot.slotKey)
      problems.push('a turn that adds newSlot must ask about it (slotKey = newSlot.slotKey)');
    if (problems.length) return problems;
    slots = [...slots, followUpSlot(turn.newSlot, slots.length)];
  }
  const slot = slots.find((s) => s.slotKey === turn.slotKey);
  if (!slot) problems.push(`slotKey "${turn.slotKey}" is not one of the open slots`);
  else if (slot.status !== 'open') problems.push(`slot "${turn.slotKey}" is already ${slot.status.replace(/_/g, ' ')}`);
  if (turn.chips.length > chipsPerQuestion) problems.push(`use at most ${chipsPerQuestion} chips`);
  const labels = turn.chips.map((c) => c.label.trim().toLowerCase());
  if (new Set(labels).size !== labels.length) problems.push('chip labels must differ');
  if (turn.chips.some((c) => c.label.length > CHIP_LABEL_MAX))
    problems.push(`chip labels are at most ${CHIP_LABEL_MAX} characters`);
  if (turn.flag && !turn.proposal) problems.push('a flagged issue needs a proposed fix');
  return problems;
}

/** The definition of a follow-up the agent adds mid-chat. */
export function followUpDef(def: NonNullable<ModelTurnOutput['newSlot']>): SlotDef {
  return {
    slotKey: def.slotKey,
    topic: def.topic,
    label: def.label,
    hint: def.hint,
    paraIds: [],
    sceneNos: def.sceneNos,
  };
}

/** A newly registered, still open slot. */
export function openSlot(def: SlotDef, ord: number): SlotRecord {
  return { ...def, ord, status: 'open', value: null, updatedTurnId: null };
}

/** The slot record for a follow-up the agent adds mid-chat. */
export function followUpSlot(def: NonNullable<ModelTurnOutput['newSlot']>, ord: number): SlotRecord {
  return openSlot(followUpDef(def), ord);
}

/** The template question used when the model's turn fails its checks twice. */
export function fallbackTurn(slot: SlotRecord): ModelTurnOutput {
  if (slot.issue) {
    return {
      slotKey: slot.slotKey,
      question: slot.issue.quote
        ? `About “${slot.issue.quote}”: ${slot.hint} I suggest: ${slot.issue.proposal}`
        : `${slot.hint} I suggest: ${slot.issue.proposal}`,
      why: 'You decide every issue; nothing changes unless you say so.',
      chips: [
        { label: 'Use that', value: '@proposal', suggested: true },
        { label: 'Keep it as written', value: 'Keep as written', suggested: false },
      ],
      proposal: slot.issue.proposal,
      flag: slot.issue.kind,
      irrelevant: [],
      newSlot: null,
      closing: null,
      done: false,
    };
  }
  return {
    slotKey: slot.slotKey,
    question: `What would you like for ${slot.topic}?`,
    why: slot.hint || 'It shapes how the film plays.',
    chips: [{ label: 'Keep it as written', value: 'keep', suggested: true }],
    proposal: null,
    flag: null,
    irrelevant: [],
    newSlot: null,
    closing: null,
    done: false,
  };
}

/** Keeps only the irrelevant slots that are really open and not the one being asked. */
export function irrelevantSlots(turn: ModelTurnOutput, slots: readonly SlotRecord[]): SlotRecord[] {
  const keys = new Set(turn.irrelevant.filter((k) => k !== turn.slotKey));
  // Issues and the format are never dropped by the model: the creator decides every issue, and every plan needs a format.
  return slots.filter((s) => keys.has(s.slotKey) && s.status === 'open' && !s.issue && s.slotKey !== 'format');
}

/** The closing turn: offers the checkpoint action as its chip. Free text still asks for another change. */
export function finalTurn(
  flow: Flow,
  changed: boolean,
  closing: string | null = null,
): { question: string; why: string; chips: ChipView[] } {
  if (flow === 'story') {
    return {
      question: closing?.trim()
        ? closing.trim()
        : changed
          ? 'Done. The story on the left is up to date. Anything else, or ready to approve?'
          : 'That’s everything I’d change. Give it one last read: approve it, or tell me anything else you’d like to change.',
      why: 'Approving the story unlocks the questions about how the film should look and feel.',
      chips: [{ label: 'Approve story', value: 'approve', suggested: true, action: 'approve_story' }],
    };
  }
  return {
    question: closing?.trim()
      ? closing.trim()
      : changed
        ? 'Noted, I’ve added that to the brief. Ready to build the shot plan?'
        : 'That’s all I need. Your film brief is on the left. Shall I build the shot plan now?',
    why: 'The shot plan is the expensive step, so it waits for your go-ahead.',
    chips: [
      { label: 'Build the shot plan', value: 'approve', suggested: true, action: 'approve_intent' },
      { label: 'Check the brief first', value: 'brief', suggested: false, action: 'show_brief' },
    ],
  };
}

export interface EditImpactInput {
  paraId: string;
  sceneNo: number;
  storySlots: readonly SlotRecord[];
  intentSlots: readonly SlotRecord[];
  /** Slots the edit's instruction answers, as judged by the model and checked against the open slots here. */
  answers: ReadonlyArray<{ slotKey: string; value: string }>;
  storyApproved: boolean;
  planExists: boolean;
}

export interface EditImpact {
  covered: SlotRecord[];
  filled: Array<{ slot: SlotRecord; value: string }>;
  reopenApproval: boolean;
  /** Answered intent slots that depend on the edited scene or paragraph: rewind and ask again. */
  intentToReask: SlotRecord[];
  planRebuild: boolean;
}

/** The edit-impact rules (KICKOFF.md section 4), applied when an inline edit is accepted. */
export function editImpact(input: EditImpactInput): EditImpact {
  const open = openSlots(input.storySlots);
  const filled = input.answers
    .map((a) => ({ slot: open.find((s) => s.slotKey === a.slotKey), value: a.value.trim() }))
    .filter((f): f is { slot: SlotRecord; value: string } => f.slot !== undefined && f.value.length > 0);
  const filledKeys = new Set(filled.map((f) => f.slot.slotKey));
  const covered = open.filter((s) => !filledKeys.has(s.slotKey) && s.paraIds.includes(input.paraId));
  const intentToReask = input.intentSlots.filter(
    (s) =>
      s.status === 'answered' &&
      s.slotKey !== FINAL_SLOT &&
      s.slotKey !== 'format' &&
      (s.paraIds.includes(input.paraId) || s.sceneNos.includes(input.sceneNo)),
  );
  return {
    covered,
    filled,
    reopenApproval: input.storyApproved,
    intentToReask,
    planRebuild: input.planExists,
  };
}
