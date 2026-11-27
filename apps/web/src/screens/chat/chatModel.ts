import type { ConversationView, Flow, StoryView, TurnView } from '@gcu/shared';

export type ChatItem =
  | { type: 'question'; turn: TurnView }
  | { type: 'answer'; turn: TurnView }
  /** Story chat: after an answer to a question that targets the story, did the story change? */
  | { type: 'story-note'; key: string; changed: boolean; sceneNo: number | null; paraId: string | null }
  /** Intent chat: every answer lands in the film brief. */
  | { type: 'brief-note'; key: string; slotKey: string | null }
  | {
      type: 'edit';
      turn: TurnView;
      sceneNo: number | null;
      paraId: string | null;
      instruction: string;
      reaction: string[];
    }
  | { type: 'skip'; turn: TurnView }
  | { type: 'system'; turn: TurnView };

export function sceneOfPara(story: StoryView | null | undefined, paraId: string | null): number | null {
  if (!story || !paraId) return null;
  return story.scenes.find((s) => s.paragraphs.some((p) => p.paraId === paraId))?.sceneNo ?? null;
}

function listTopics(topics: string[]): string {
  if (topics.length <= 1) return topics[0] ?? '';
  return `${topics.slice(0, -1).join(', ')} and ${topics[topics.length - 1]}`;
}

/**
 * The effects part of an edit turn's text. The server writes the whole transcript line, e.g.
 * `Edited scene 1: “make it gentler”. That settles the tone.`; the instruction itself comes from `instruction`,
 * so only the leading "Edited scene N: “…”." summary is dropped here.
 */
export function editEffects(text: string | null): string {
  return (text ?? '').replace(/^Edited scene \d+:\s*“[\s\S]*?”\.?\s*/, '').trim();
}

/** The AI's reply to an accepted edit, worded like the mock, with the effects the server recorded. */
export function editReaction(skipTopics: string[], effects: string): string[] {
  const out = ['Got it. That’s in the story now.'];
  const covered = [...new Set(skipTopics)];
  if (covered.length) {
    out.push(
      `Your edit already covers ${listTopics(covered)}, so I won’t ask about ${covered.length > 1 ? 'those' : 'it'}.`,
    );
  }
  if (effects) out.push(effects);
  return out;
}

const firstPara = (t: TurnView) => t.changedParaIds[0] ?? t.targets.paraIds[0] ?? null;

/** Turns in display order, with the notes the mock shows between them. */
export function buildChat(conversation: ConversationView, flow: Flow, story?: StoryView | null): ChatItem[] {
  const turns = [...conversation.turns].sort((a, b) => a.seq - b.seq);
  const items: ChatItem[] = [];
  let lastQuestion: TurnView | null = null;

  for (const turn of turns) {
    switch (turn.kind) {
      case 'question':
        lastQuestion = turn;
        items.push({ type: 'question', turn });
        break;
      case 'answer': {
        items.push({ type: 'answer', turn });
        if (flow === 'intent') {
          items.push({
            type: 'brief-note',
            key: `note-${turn.id}`,
            slotKey: turn.slotKey ?? lastQuestion?.slotKey ?? null,
          });
          lastQuestion = null;
          break;
        }
        const asked = lastQuestion?.targets.paraIds.length ?? 0;
        if (turn.changedParaIds.length > 0 || asked > 0) {
          const paraId = turn.changedParaIds[0] ?? lastQuestion?.targets.paraIds[0] ?? null;
          items.push({
            type: 'story-note',
            key: `note-${turn.id}`,
            changed: turn.changedParaIds.length > 0,
            sceneNo:
              turn.targets.sceneNos[0] ?? sceneOfPara(story, paraId) ?? lastQuestion?.targets.sceneNos[0] ?? null,
            paraId,
          });
        }
        lastQuestion = null;
        break;
      }
      case 'edit': {
        const paraId = firstPara(turn);
        const skips = turns
          .filter((t) => t.kind === 'skip' && t.causedBy === turn.id)
          .map((t) => t.topic)
          .filter((t): t is string => !!t);
        items.push({
          type: 'edit',
          turn,
          paraId,
          sceneNo: turn.targets.sceneNos[0] ?? sceneOfPara(story, paraId),
          instruction: turn.instruction ?? '',
          reaction: editReaction(skips, editEffects(turn.text)),
        });
        break;
      }
      case 'skip':
        // Skips caused by an edit are told in that edit's reply.
        if (turn.causedBy == null) items.push({ type: 'skip', turn });
        break;
      case 'system':
        items.push({ type: 'system', turn });
        break;
    }
  }
  return items;
}

/** The newest turn that changed the story, for highlighting what the last answer or edit did. */
export function lastChangedParaIds(conversation: ConversationView | null | undefined): string[] {
  if (!conversation) return [];
  const turns = [...conversation.turns].sort((a, b) => b.seq - a.seq);
  return (
    turns.find((t) => (t.kind === 'answer' || t.kind === 'edit') && t.changedParaIds.length > 0)?.changedParaIds ?? []
  );
}

/** Paragraphs the creator rewrote with an inline edit (drawn with the mock's blue edge). */
export function editedParaIds(conversation: ConversationView | null | undefined): Set<string> {
  const ids = new Set<string>();
  for (const t of conversation?.turns ?? []) {
    if (t.kind === 'edit') [...t.changedParaIds, ...t.targets.paraIds].forEach((id) => ids.add(id));
  }
  return ids;
}

export function openQuestion(conversation: ConversationView | null | undefined): TurnView | null {
  if (!conversation?.openTurnId) return null;
  return conversation.turns.find((t) => t.id === conversation.openTurnId && t.kind === 'question') ?? null;
}

export function answeredCount(conversation: ConversationView): number {
  return conversation.turns.filter((t) => t.kind === 'answer').length;
}
