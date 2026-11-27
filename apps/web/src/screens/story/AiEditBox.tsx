import type { EditProposalView } from '@gcu/shared';
import { useEffect, useRef, useState, type FormEvent, type KeyboardEvent } from 'react';
import { hasChanges } from '../../components/DiffText';
import { Icon, Typing } from '../../components/Icon';
import { ErrorText } from '../../components/States';
import type { TextSelection } from '../../lib/selection';

export const QUICK_EDITS = ['Make it gentler', 'Shorter', 'More vivid', 'Add a line of dialogue', 'Remove it'];

export type AiEditPhase = 'ask' | 'thinking' | 'review' | 'accepting' | 'error';

export interface AiEditState {
  paraId: string;
  sceneNo: number | null;
  selection: TextSelection | null;
  phase: AiEditPhase;
  instruction: string;
  attempt: number;
  /** The proposal this request refines ("Refine"), kept for "Try again" on a refinement. */
  refineOf: string | null;
  proposal: EditProposalView | null;
  error: unknown;
}

export interface ImpactHint {
  planWillRebuild: boolean;
  reopensApproval: boolean;
}

function ImpactWarning({ impact }: { impact: ImpactHint }) {
  if (impact.planWillRebuild) {
    return (
      <div className="ae-warn">
        <Icon name="alert" size={13} />
        <span>Your shot plan is already built. Changing the story means rebuilding it.</span>
      </div>
    );
  }
  if (impact.reopensApproval) {
    return (
      <div className="ae-warn">
        <Icon name="info" size={13} />
        <span>You’ll approve the story again after this change.</span>
      </div>
    );
  }
  return null;
}

function PromptForm({
  placeholder,
  label,
  submitLabel,
  onSubmit,
}: {
  placeholder: string;
  label: string;
  submitLabel: string;
  onSubmit: (text: string) => void;
}) {
  const [value, setValue] = useState('');
  const ref = useRef<HTMLInputElement>(null);
  useEffect(() => ref.current?.focus({ preventScroll: true }), []);
  const submit = (e: FormEvent) => {
    e.preventDefault();
    const v = value.trim();
    if (v) onSubmit(v);
  };
  return (
    <form className="ae-form" onSubmit={submit}>
      <input
        ref={ref}
        value={value}
        maxLength={500}
        placeholder={placeholder}
        autoComplete="off"
        aria-label={label}
        onChange={(e) => setValue(e.target.value)}
      />
      <button className="btn btn-primary" type="submit" aria-label={submitLabel} disabled={!value.trim()}>
        <Icon name="send" size={14} />
      </button>
    </form>
  );
}

/** The mock's inline "Edit with AI" box, shown right under the paragraph being edited. */
export function AiEditBox({
  state,
  impact,
  onAsk,
  onTryAgain,
  onRefine,
  onAccept,
  onClose,
}: {
  state: AiEditState;
  /** From the project before a proposal exists; from the proposal afterwards. */
  impact: ImpactHint;
  onAsk: (instruction: string) => void;
  onTryAgain: () => void;
  onRefine: (instruction: string) => void;
  onAccept: () => void;
  onClose: () => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => ref.current?.scrollIntoView({ block: 'nearest', behavior: 'smooth' }), [state.phase]);

  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key === 'Escape') {
      e.stopPropagation();
      onClose();
    }
  };

  const head = (
    <div className="ae-head">
      <span className="ae-ic">
        <Icon name="sparkle" size={13} />
      </span>
      <b id="ae-title">Edit with AI</b>
      <span className="hint">
        {state.sceneNo ? `Scene ${state.sceneNo} · ` : ''}
        {state.selection ? 'selected words' : 'this paragraph'}
      </span>
      <button type="button" className="icon-btn ae-x" aria-label="Close" onClick={onClose}>
        <Icon name="x" size={15} />
      </button>
    </div>
  );

  let body;
  if (state.phase === 'thinking' || state.phase === 'accepting') {
    body = (
      <div className="ae-thinking" role="status" aria-live="polite">
        <Typing />
        {state.phase === 'accepting' ? 'Saving your change…' : `Rewriting: “${state.instruction}”`}
      </div>
    );
  } else if (state.phase === 'review' && state.proposal) {
    const p = state.proposal;
    const same = !hasChanges(p.diff);
    body = (
      <>
        <p className="ae-msg" role="status">
          {same ? (
            'I couldn’t find a change for that. Try different words.'
          ) : (
            <>
              Here’s a version for <b>“{p.instruction}”</b>. Struck-through words go, green words come in.
            </>
          )}
        </p>
        {p.warnings.map((w) => (
          <div className="ae-warn" key={w}>
            <Icon name="alert" size={13} />
            <span>{w}</span>
          </div>
        ))}
        <ImpactWarning impact={p.impact} />
        <div className="ae-actions">
          <button type="button" className="btn btn-primary btn-sm" disabled={same} onClick={onAccept}>
            <Icon name="check" size={14} />
            Accept
          </button>
          <button type="button" className="btn btn-sm" onClick={onTryAgain}>
            <Icon name="undo" size={14} />
            Try again
          </button>
          <button type="button" className="btn btn-ghost btn-sm" onClick={onClose}>
            Discard
          </button>
        </div>
        <PromptForm
          key={p.proposalId}
          placeholder="Or refine it, e.g. even shorter"
          label="Refine the change"
          submitLabel="Refine"
          onSubmit={onRefine}
        />
      </>
    );
  } else if (state.phase === 'error') {
    body = (
      <>
        <div className="ae-warn" role="alert">
          <Icon name="alert" size={13} />
          <span>
            <ErrorText error={state.error} />
          </span>
        </div>
        <div className="ae-actions">
          {state.instruction && (
            <button type="button" className="btn btn-primary btn-sm" onClick={onTryAgain}>
              <Icon name="undo" size={14} />
              Try again
            </button>
          )}
          <button type="button" className="btn btn-ghost btn-sm" onClick={onClose}>
            Discard
          </button>
        </div>
        <PromptForm
          placeholder="Tell AI what to change…"
          label="What should change"
          submitLabel="Rewrite"
          onSubmit={onAsk}
        />
      </>
    );
  } else {
    body = (
      <>
        {state.selection && <div className="ae-quote">“{state.selection.text}”</div>}
        <PromptForm
          placeholder="Tell AI what to change…"
          label="What should change"
          submitLabel="Rewrite"
          onSubmit={onAsk}
        />
        <div className="ae-chips">
          {QUICK_EDITS.map((q) => (
            <button key={q} type="button" className="chip-btn" onClick={() => onAsk(q)}>
              {q}
            </button>
          ))}
        </div>
        <ImpactWarning impact={impact} />
      </>
    );
  }

  return (
    <div className="ai-edit" ref={ref} role="group" aria-labelledby="ae-title" onKeyDown={onKeyDown}>
      {head}
      {body}
    </div>
  );
}
