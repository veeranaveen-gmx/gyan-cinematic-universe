import { ProposeEditRequest, type AcceptEditResponse, type ProjectView, type StoryView } from '@gcu/shared';
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { newIdempotencyKey } from '../../api/client';
import { storyApi } from '../../api/endpoints';
import { ApiError, isAbortError } from '../../api/problem';
import type { TextSelection } from '../../lib/selection';
import { useApp } from '../../state/AppContext';
import { hasPlan } from '../../state/stages';
import type { Workspace } from '../../state/useProjectWorkspace';
import { AiEditBox, type AiEditState } from './AiEditBox';

/**
 * The inline "Edit with AI" flow: propose (paragraph or selection), try again, refine, accept, discard.
 * Proposals are reads with their own idempotency key (reused only when retrying the same request after a failure);
 * Accept is a change, so it goes through the autosave queue.
 */
export function useInlineEdit({
  projectId,
  project,
  story,
  ws,
  blocked,
  onAccepted,
}: {
  projectId: string;
  project: ProjectView;
  story: StoryView;
  ws: Workspace;
  /** A chat write or the server's typing is in progress; don't start an edit. */
  blocked: boolean;
  onAccepted: (res: AcceptEditResponse) => void;
}): {
  edit: AiEditState | null;
  open: (paraId: string, sceneNo: number, sel: TextSelection | null) => void;
  close: () => void;
  box: ReactNode;
  busy: boolean;
} {
  const { queue } = useApp();
  const [edit, setEdit] = useState<AiEditState | null>(null);
  const ctl = useRef<AbortController | null>(null);
  const key = useRef('');

  useEffect(() => () => ctl.current?.abort(), []);

  const approved = project.approvedStoryVersion != null && project.approvedStoryVersion === story.latestVersion;

  const close = useCallback(() => {
    ctl.current?.abort();
    setEdit((current) => {
      const proposal = current?.proposal;
      if (proposal && current.phase !== 'accepting') {
        // Discarding records nothing and costs nothing, so a failure here is safe to ignore.
        storyApi
          .discardEdit(projectId, proposal.proposalId, { idempotencyKey: newIdempotencyKey() })
          .catch(() => undefined);
      }
      return current?.phase === 'accepting' ? current : null;
    });
  }, [projectId]);

  const open = (paraId: string, sceneNo: number, selection: TextSelection | null) => {
    if (blocked || edit?.phase === 'thinking' || edit?.phase === 'accepting') return;
    if (edit && edit.paraId === paraId && (!selection || edit.phase !== 'ask')) return;
    if (edit?.proposal) close();
    setEdit({
      paraId,
      sceneNo,
      selection,
      phase: 'ask',
      instruction: '',
      attempt: 0,
      refineOf: null,
      proposal: null,
      error: null,
    });
  };

  const propose = async (instruction: string, attempt: number, refineOf: string | null, sameRequest = false) => {
    if (!edit) return;
    const { paraId, selection } = edit;
    const body = ProposeEditRequest.safeParse({
      baseVersion: story.version,
      paraId,
      ...(selection ? { selection } : {}),
      instruction,
      attempt,
      ...(refineOf ? { refineOf } : {}),
    });
    if (!body.success) {
      setEdit({
        ...edit,
        phase: 'error',
        instruction: '',
        error: new ApiError({
          status: 422,
          code: 'validation_failed',
          title: body.error.issues[0]?.message ?? 'Describe the change in a few words.',
        }),
      });
      return;
    }
    ctl.current?.abort();
    const c = new AbortController();
    ctl.current = c;
    // A retry after a failure is the same logical request; anything else is a new one.
    if (!sameRequest || !key.current) key.current = newIdempotencyKey();
    setEdit({ ...edit, phase: 'thinking', instruction, attempt, refineOf, error: null });
    try {
      const proposal = await storyApi.proposeEdit(projectId, body.data, {
        idempotencyKey: key.current,
        signal: c.signal,
      });
      setEdit((cur) => (cur && cur.paraId === paraId ? { ...cur, phase: 'review', proposal } : cur));
    } catch (e) {
      if (isAbortError(e) || c.signal.aborted) return;
      let error = e;
      if (e instanceof ApiError && e.conflict && e.code !== 'models_not_ready') {
        ws.refresh();
        key.current = '';
        error = new ApiError({
          status: 409,
          code: e.code,
          title: 'The story changed since you opened this. We loaded the latest version; ask again.',
        });
      }
      setEdit((cur) => (cur && cur.paraId === paraId ? { ...cur, phase: 'error', error } : cur));
    }
  };

  const accept = async () => {
    const proposal = edit?.proposal;
    if (!edit || !proposal) return;
    setEdit({ ...edit, phase: 'accepting' });
    try {
      const res = await queue.enqueue({
        label: 'your story edit',
        run: ({ idempotencyKey, signal }) =>
          storyApi.acceptEdit(projectId, proposal.proposalId, { idempotencyKey, signal }),
      });
      ws.apply({
        story: res.story,
        project: res.project,
        ...(ws.flow === 'story' ? { conversation: res.conversation } : {}),
      });
      setEdit(null);
      onAccepted(res);
    } catch (e) {
      if (isAbortError(e)) return;
      if (e instanceof ApiError && e.conflict) ws.refresh();
      setEdit((cur) => (cur ? { ...cur, phase: 'error', error: e } : cur));
    }
  };

  const box = edit ? (
    <AiEditBox
      state={edit}
      impact={{ planWillRebuild: hasPlan(project.stage), reopensApproval: approved }}
      onAsk={(instruction) => void propose(instruction, 0, null)}
      onTryAgain={() =>
        edit.phase === 'error' && !edit.proposal
          ? void propose(edit.instruction, edit.attempt, edit.refineOf, true)
          : void propose(edit.instruction, Math.min(10, edit.attempt + 1), edit.refineOf)
      }
      onRefine={(instruction) => edit.proposal && void propose(instruction, 0, edit.proposal.proposalId)}
      onAccept={() => void accept()}
      onClose={close}
    />
  ) : null;

  return { edit, open, close, box, busy: edit?.phase === 'accepting' };
}
