import type { ChipView, ConversationView, Flow, IssueFlag, TurnView } from '@gcu/shared';
import { Fragment, useEffect, useLayoutEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { ErrorText } from '../../components/States';
import { Icon, Typing, type IconName } from '../../components/Icon';
import type { ChatItem } from './chatModel';

const FLAGS: Record<IssueFlag, { label: string; tone: 'warn' | 'info' | 'bad' }> = {
  tone: { label: 'Tone', tone: 'warn' },
  missing: { label: 'Missing info', tone: 'info' },
  continuity: { label: 'Continuity', tone: 'bad' },
};

export interface PendingAnswer {
  text: string;
  /** The write is queued after a transient failure and waits for Retry. */
  stalled: boolean;
}

function AiTurn({ children }: { children: ReactNode }) {
  return (
    <div className="turn">
      <div className="ava">
        <Icon name="sparkle" size={13} />
      </div>
      <div className="ai-msg">{children}</div>
    </div>
  );
}

function QuestionTurn({ turn }: { turn: TurnView }) {
  const flag = turn.flag ? FLAGS[turn.flag] : null;
  const paragraphs = (turn.question ?? turn.text ?? '').split(/\n+/).filter(Boolean);
  return (
    <AiTurn>
      {flag && (
        <span className={`flag ${flag.tone}`}>
          <Icon name="alert" size={11} />
          {flag.label}
        </span>
      )}
      {paragraphs.map((p, i) => (
        <p key={i}>{p}</p>
      ))}
      {turn.proposal && (
        <div className="proposal">
          <small>Suggested fix</small>
          {turn.proposal}
        </div>
      )}
      {turn.why && (
        <div className="why">
          <Icon name="info" size={13} />
          <span>{turn.why}</span>
        </div>
      )}
    </AiTurn>
  );
}

export function ChatPanel({
  conversation,
  items,
  openTurn,
  approved,
  typing,
  pending,
  busy,
  error,
  onChip,
  onSubmit,
  onRewind,
  onView,
  onRetryPending,
  onApprove,
  flow,
  title,
  avatar,
  approvedNote,
  approveLabel,
  finalPlaceholder,
  intro,
}: {
  flow: Flow;
  /** "Story partner" or "Intent interview". */
  title: string;
  avatar: IconName;
  /** The closing line once the checkpoint is approved (the mock's `.cp-done`). */
  approvedNote: ReactNode;
  /** The checkpoint chip when the chat is done but has no open closing turn. */
  approveLabel: string;
  finalPlaceholder: string;
  /** Shown inside the opening system turn, after its first paragraph (the intent chat's "What I already know"). */
  intro?: ReactNode;
  conversation: ConversationView;
  items: ChatItem[];
  openTurn: TurnView | null;
  approved: boolean;
  typing: boolean;
  pending: PendingAnswer | null;
  /** A write is in flight; chips and the input wait. */
  busy: boolean;
  error: unknown;
  onChip: (index: number, chip: ChipView) => void;
  onSubmit: (text: string) => void;
  onRewind: (turn: TurnView) => void;
  /** Story: scroll to a paragraph (null for the top). Intent: show the brief, highlighting a slot. */
  onView: (target: string | null) => void;
  onRetryPending: () => void;
  onApprove: () => void;
}) {
  const [text, setText] = useState('');
  const body = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    const el = body.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [items.length, typing, pending]);

  // Re-measure once fonts and layout settle, as the mock does.
  useEffect(() => {
    const id = requestAnimationFrame(() => {
      if (body.current) body.current.scrollTop = body.current.scrollHeight;
    });
    return () => cancelAnimationFrame(id);
  }, [items.length]);

  const answered = conversation.turns.filter((t) => t.kind === 'answer').length;
  const left = conversation.questionsLeft;
  const finished = conversation.done || !!openTurn?.done;
  const status = approved
    ? 'Approved'
    : finished
      ? 'All questions answered'
      : `About ${left} question${left === 1 ? '' : 's'} left`;
  const progress = approved || finished ? 100 : (answered / Math.max(1, answered + left)) * 100;
  const canRewind = !approved && !busy;
  const chips = openTurn?.chips ?? [];
  const firstSystem = items.find((i) => i.type === 'system')?.turn.id;

  const submit = (e: FormEvent) => {
    e.preventDefault();
    const v = text.trim();
    if (!v || busy || !openTurn) return;
    setText('');
    onSubmit(v);
  };

  return (
    <div className="card chat-panel" data-flow={flow}>
      <div className="cp-head">
        <div className="cp-avatar">
          <Icon name={avatar} />
        </div>
        <div>
          <b>{title}</b>
          <span className="cp-status">{status}</span>
        </div>
        <div
          className="cp-progress"
          role="progressbar"
          aria-label={`${title}: questions answered`}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={Math.round(progress)}
        >
          <i style={{ width: `${progress}%` }} />
        </div>
      </div>
      <div className="cp-body" ref={body} aria-live="polite" aria-relevant="additions">
        {items.map((item) => {
          switch (item.type) {
            case 'question':
              return <QuestionTurn key={item.turn.id} turn={item.turn} />;
            case 'system': {
              const paragraphs = (item.turn.text ?? '').split(/\n+/).filter(Boolean);
              return (
                <AiTurn key={item.turn.id}>
                  {paragraphs.map((p, i) => (
                    <Fragment key={i}>
                      <p>{p}</p>
                      {i === 0 && item.turn.id === firstSystem && intro}
                    </Fragment>
                  ))}
                </AiTurn>
              );
            }
            case 'brief-note':
              return (
                <button type="button" className="sys-note" key={item.key} onClick={() => onView(item.slotKey)}>
                  <Icon name="check" size={12} />
                  Added to your brief
                </button>
              );
            case 'answer':
              return (
                <div className="user-msg" key={item.turn.id}>
                  <div className="bub">{item.turn.answer?.text ?? item.turn.text}</div>
                  {canRewind && (
                    <button type="button" className="chg" onClick={() => onRewind(item.turn)}>
                      Change answer
                    </button>
                  )}
                </div>
              );
            case 'story-note':
              return item.changed ? (
                <button type="button" className="sys-note" key={item.key} onClick={() => onView(item.paraId)}>
                  <Icon name="check" size={12} />
                  {item.sceneNo ? `Scene ${item.sceneNo} updated · View` : 'Story updated · View'}
                </button>
              ) : (
                <button type="button" className="sys-note quiet" key={item.key} onClick={() => onView(null)}>
                  No change to the story
                </button>
              );
            case 'edit':
              return (
                <div key={item.turn.id} className="stack gap-16">
                  <div className="user-msg">
                    <span className="edit-tag">
                      <Icon name="edit" size={11} />
                      {item.sceneNo ? `You edited scene ${item.sceneNo}` : 'You edited the story'}
                    </span>
                    <div className="bub">{item.instruction}</div>
                    {canRewind && (
                      <button type="button" className="chg" onClick={() => onRewind(item.turn)}>
                        Undo edit
                      </button>
                    )}
                  </div>
                  <AiTurn>
                    {item.reaction.map((p) => (
                      <p key={p}>{p}</p>
                    ))}
                    <button
                      type="button"
                      className="sys-note"
                      style={{ marginTop: 6 }}
                      onClick={() => onView(item.paraId)}
                    >
                      <Icon name="check" size={12} />
                      View the change
                    </button>
                  </AiTurn>
                </div>
              );
            case 'skip':
              return (
                <div className="sys-note quiet" style={{ alignSelf: 'center', marginTop: 0 }} key={item.turn.id}>
                  {item.turn.skipReason === 'covered_by_edit'
                    ? `Skipped my question about ${item.turn.topic ?? 'that'}: your edit already covers it`
                    : (item.turn.text ?? `No longer needed: ${item.turn.topic ?? 'that question'}`)}
                </div>
              );
          }
        })}
        {pending && (
          <div className="user-msg pending-answer">
            <div className="bub">{pending.text}</div>
          </div>
        )}
        {pending?.stalled && (
          <div className="turn-error" role="alert">
            <Icon name="alert" size={13} />
            Not sent yet.
            <button type="button" className="btn btn-sm" onClick={onRetryPending}>
              Retry
            </button>
          </div>
        )}
        {(typing || (pending && !pending.stalled)) && (
          <div className="turn" aria-label={`${title} is writing`}>
            <div className="ava">
              <Icon name="sparkle" size={13} />
            </div>
            <div className="ai-msg">
              <Typing />
            </div>
          </div>
        )}
      </div>
      <div className="cp-foot">
        {error ? (
          <div className="ae-warn" role="alert" style={{ marginBottom: 10 }}>
            <Icon name="alert" size={13} />
            <span>
              <ErrorText error={error} />
            </span>
          </div>
        ) : null}
        {approved ? (
          approvedNote
        ) : typing || pending ? null : chips.length > 0 ? (
          <>
            <div className="chips-label" id="chips-label">
              {finished ? 'Next step' : 'Suggested answers · or type your own'}
            </div>
            <div className="chips" role="group" aria-labelledby="chips-label">
              {chips.map((chip, k) => (
                <button
                  key={`${openTurn?.id}-${k}`}
                  type="button"
                  className={`chip-btn ${chip.action ? 'primary' : chip.suggested ? 'is-sugg' : ''}`}
                  disabled={busy}
                  aria-keyshortcuts={k < 9 ? String(k + 1) : undefined}
                  onClick={() => onChip(k, chip)}
                >
                  {chip.suggested && !chip.action && <Icon name="sparkle" size={13} />}
                  {chip.label}
                </button>
              ))}
            </div>
          </>
        ) : finished ? (
          <>
            <div className="chips-label">Next step</div>
            <div className="chips">
              <button type="button" className="chip-btn primary" disabled={busy} onClick={onApprove}>
                {approveLabel}
              </button>
            </div>
          </>
        ) : null}
        {!approved && (
          <form className="cp-input" onSubmit={submit}>
            <input
              type="text"
              aria-label="Your answer"
              value={text}
              maxLength={1000}
              disabled={!openTurn}
              placeholder={
                !openTurn ? 'Waiting for the next question…' : finished ? finalPlaceholder : 'Or type your own answer…'
              }
              onChange={(e) => setText(e.target.value)}
            />
            <button
              className="btn btn-primary"
              type="submit"
              aria-label="Send"
              disabled={busy || !openTurn || !text.trim()}
            >
              <Icon name="send" size={16} />
            </button>
          </form>
        )}
      </div>
    </div>
  );
}
