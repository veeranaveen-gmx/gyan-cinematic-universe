import { AnswerRequest, type ChipView, type Flow, type TurnView } from '@gcu/shared';
import { useCallback, useEffect, useRef, useState } from 'react';
import { conversationsApi } from '../../api/endpoints';
import { ApiError, isAbortError } from '../../api/problem';
import { useOverlays } from '../../components/Overlays';
import { useApp, useSaveStatus } from '../../state/AppContext';
import type { Part, Workspace } from '../../state/useProjectWorkspace';
import type { WriteContext } from '../../state/writeQueue';
import type { PendingAnswer } from './ChatPanel';

/**
 * Chat writes shared by the story and intent screens: answers, rewinds and checkpoint decisions, all through the
 * autosave queue. A 409 means another tab moved on: refresh, never overwrite.
 */
export function useChat(projectId: string, flow: Flow, ws: Workspace, open: TurnView | null) {
  const { queue } = useApp();
  const save = useSaveStatus();
  const { toast } = useOverlays();
  const [pendingText, setPendingText] = useState<string | null>(null);
  const [writing, setWriting] = useState(false);
  const [error, setError] = useState<unknown>(null);
  /** What else changes when this flow's conversation does. */
  const related: Part[] = flow === 'intent' ? ['project', 'brief'] : ['project'];

  const failed = useCallback(
    (e: unknown) => {
      if (isAbortError(e)) return;
      // A 409 carries the server's reason (another tab moved on, chat not finished, models not set up):
      // show it, and reload so the screen matches the server instead of overwriting it.
      if (e instanceof ApiError && e.conflict) ws.refresh();
      setError(e);
    },
    [ws],
  );

  /** A queued write that blocks the chat while it runs; resolves to undefined when it failed (shown inline). */
  const run = useCallback(
    async <T>(label: string, write: (ctx: WriteContext) => Promise<T>): Promise<T | undefined> => {
      setError(null);
      setWriting(true);
      try {
        return await queue.enqueue({ label, run: write });
      } catch (e) {
        failed(e);
        return undefined;
      } finally {
        setWriting(false);
      }
    },
    [queue, failed],
  );

  const answer = useCallback(
    async (body: { chipIndex?: number; text?: string }, label: string) => {
      if (!open || writing) return undefined;
      const request = AnswerRequest.safeParse({ turnId: open.id, ...body });
      if (!request.success) {
        setError(new ApiError({ status: 422, code: 'validation_failed', title: 'Pick an answer or type one.' }));
        return undefined;
      }
      setPendingText(label);
      try {
        const res = await run('your answer', ({ idempotencyKey, signal }) =>
          conversationsApi.answer(projectId, flow, request.data, { idempotencyKey, signal }),
        );
        if (res) {
          ws.apply({ conversation: res.conversation, ...(res.story ? { story: res.story } : {}) });
          ws.refresh(related);
        }
        return res;
      } finally {
        setPendingText(null);
      }
    },
    [open, writing, run, projectId, flow, ws],
  );

  const rewind = useCallback(
    async (turn: TurnView) => {
      if (writing) return;
      const res = await run(turn.kind === 'edit' ? 'undoing your edit' : 'your change', ({ idempotencyKey, signal }) =>
        conversationsApi.rewind(projectId, flow, { turnId: turn.id }, { idempotencyKey, signal }),
      );
      if (!res) return;
      ws.apply({ conversation: res.conversation, ...(res.story ? { story: res.story } : {}) });
      ws.refresh(related);
      toast(turn.kind === 'edit' ? 'Edit undone.' : 'Back to that question. Later answers were cleared.');
    },
    [writing, run, projectId, flow, ws, toast],
  );

  const pending: PendingAnswer | null = pendingText
    ? { text: pendingText, stalled: writing && save.state === 'error' }
    : null;

  return { pending, writing, error, setError, answer, rewind, run, retry: () => queue.retry() };
}

/** Number keys 1–9 pick a suggested answer, as in the mock, unless the user is typing or a dialog is open. */
export function useChipKeys(chips: ChipView[], pick: (index: number, chip: ChipView) => void): void {
  const latest = useRef({ chips, pick });
  latest.current = { chips, pick };
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const el = document.activeElement;
      const typingInField =
        el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement || el instanceof HTMLSelectElement;
      if (typingInField || e.metaKey || e.ctrlKey || e.altKey || document.querySelector('.modal.open')) return;
      if (!/^[1-9]$/.test(e.key)) return;
      const k = Number(e.key) - 1;
      const chip = latest.current.chips[k];
      if (!chip) return;
      e.preventDefault();
      latest.current.pick(k, chip);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);
}
