import type { BriefView, ChipView, ConversationView, ProjectView } from '@gcu/shared';
import { useEffect, useMemo, useState } from 'react';
import { intentApi } from '../../api/endpoints';
import { Icon } from '../../components/Icon';
import { useOverlays } from '../../components/Overlays';
import { EmptyState, ErrorState, LoadingState } from '../../components/States';
import { navigate, paths } from '../../router';
import { useApp } from '../../state/AppContext';
import { reachedStep } from '../../state/stages';
import { useProjectWorkspace, type Workspace } from '../../state/useProjectWorkspace';
import { ChatPanel } from '../chat/ChatPanel';
import { buildChat, openQuestion } from '../chat/chatModel';
import { useChat, useChipKeys } from '../chat/useChat';
import { BackHome, PageHead, ProblemCallout } from '../common';
import { useProjectHeader } from '../ProjectRoutes';
import { GenerationCard } from '../story/GenerationCard';
import { BriefDoc, briefRowId, KnownList } from './BriefDoc';
import { buildPlanConfirmText } from './estimate';

const PHONE_MAX = 900;
const isPhone = () => window.innerWidth < PHONE_MAX;

const INTENT_TEXT =
  'A short chat about how the film should feel. Each question depends on your last answer, and the brief on the left fills in as you go.';

export function IntentScreen({ projectId }: { projectId: string }) {
  const ws = useProjectWorkspace(projectId, 'intent');
  const { budget } = useApp();
  const { toast } = useOverlays();
  const project = ws.project.data;
  useProjectHeader(project, 'intent');

  const { onBudgetAlert } = ws;
  const reloadBudget = budget.reload;
  useEffect(() => {
    onBudgetAlert((e) => {
      reloadBudget();
      toast(typeof e.data.message === 'string' ? e.data.message : 'Your team is close to its budget limit.');
    });
  }, [onBudgetAlert, reloadBudget, toast]);

  if (ws.project.error && !project) {
    return <ErrorState error={ws.project.error} onRetry={() => ws.refresh(['project'])} actions={<BackHome />} />;
  }
  if (!project) return <LoadingState label="Opening the intent interview…" />;

  const head = <PageHead title="Capture your intent" text={INTENT_TEXT} />;

  // Before extraction starts there is nothing to ask yet: the story comes first.
  if (reachedStep(project.stage, project.approvedStoryVersion) < 2) {
    return (
      <section id="screen-intent">
        {head}
        <EmptyState
          icon="chat"
          title={project.entryPath === 'idea' ? 'Approve your story first' : 'We’re still reading your story'}
          actions={
            <button
              type="button"
              className="btn btn-primary"
              onClick={() => navigate(paths.project(projectId, 'story'))}
            >
              Go to your story
            </button>
          }
        >
          {project.entryPath === 'idea'
            ? 'The intent interview starts once your story is approved, so every question is about the final story.'
            : 'The intent interview starts as soon as we’ve read your story.'}
        </EmptyState>
      </section>
    );
  }

  const conversation = ws.conversation.data;
  const brief = ws.brief.data;
  const preparing = project.stage === 'EXTRACTING' && !(conversation && conversation.turns.length > 0);

  if (preparing) {
    const a = project.activity;
    return (
      <section id="screen-intent">
        {head}
        <ProblemCallout project={project} ws={ws} />
        {!project.problem && (
          <GenerationCard
            title="Getting your questions ready"
            hint="Usually under a minute. You can leave this page; the chat will be waiting when you come back."
            steps={[
              { label: 'Finding characters, places and dialogue', state: a === 'extracting' ? 'active' : 'done' },
              {
                label: 'Working out what your story and notes already tell us',
                state: a === 'extracting' ? 'pending' : a === 'preparing_intent' ? 'active' : 'done',
              },
              { label: 'Preparing the first question', state: a ? 'pending' : 'active' },
            ]}
            live={ws.stream === 'open'}
          />
        )}
      </section>
    );
  }

  const loadError = (ws.conversation.error && !conversation) || (ws.brief.error && !brief);
  if (loadError) {
    return (
      <section id="screen-intent">
        {head}
        <ErrorState
          error={ws.conversation.error ?? ws.brief.error}
          onRetry={() => ws.refresh(['brief', 'conversation'])}
          actions={<BackHome />}
        />
      </section>
    );
  }
  if (!conversation || !brief) return <LoadingState label="Opening the intent interview…" />;

  return <Interview projectId={projectId} project={project} brief={brief} conversation={conversation} ws={ws} />;
}

function Interview({
  projectId,
  project,
  brief,
  conversation,
  ws,
}: {
  projectId: string;
  project: ProjectView;
  brief: BriefView;
  conversation: ConversationView;
  ws: Workspace;
}) {
  const { toast, confirm } = useOverlays();
  const [pane, setPane] = useState<'chat' | 'doc'>('chat');
  const open = openQuestion(conversation);
  const chat = useChat(projectId, 'intent', ws, open);
  const typing = ws.remoteTyping;
  const approved = !!brief.approvedAt || reachedStep(project.stage, project.approvedStoryVersion) >= 3;
  const items = useMemo(() => buildChat(conversation, 'intent'), [conversation]);
  const finished = conversation.done || !!open?.done;
  const busy = chat.writing;

  /** Shows the brief: on phones by switching panes, then scrolls to the row an answer filled. */
  const showBrief = (slotKey: string | null) => {
    if (isPhone()) setPane('doc');
    requestAnimationFrame(() => {
      const el = (slotKey && document.getElementById(briefRowId(slotKey))) || document.getElementById('brief-body');
      el?.scrollIntoView({ behavior: 'smooth', block: slotKey ? 'center' : 'start' });
    });
  };

  const approve = async () => {
    if (busy || approved || !finished) return;
    const ok = await confirm({
      title: 'Build the shot plan?',
      text: buildPlanConfirmText(brief.estimate),
      ok: 'Build shot plan',
      icon: 'sparkle',
    });
    if (!ok) return;
    const next = await chat.run('your approval', ({ idempotencyKey, signal }) =>
      intentApi.decide(projectId, { decision: 'approve' }, { idempotencyKey, signal }),
    );
    if (!next) return;
    ws.apply({ project: next });
    toast('Building your shot plan');
    navigate(paths.project(projectId, 'plan'));
  };

  const onChip = (index: number, chip: ChipView) => {
    if (chip.action === 'approve_intent') void approve();
    else if (chip.action === 'show_brief') showBrief(null);
    else if (!chip.action) void chat.answer({ chipIndex: index }, chip.label);
  };
  useChipKeys(open?.chips ?? [], onChip);

  return (
    <section id="screen-intent">
      <PageHead
        title="Capture your intent"
        text={INTENT_TEXT}
        actions={
          <div className="row">
            <button
              type="button"
              className="btn btn-primary"
              disabled={!finished || approved || busy}
              title={finished ? undefined : 'Finish the chat first'}
              onClick={() => void approve()}
            >
              {approved ? 'Intent approved' : 'Approve & build shot plan'}
            </button>
          </div>
        }
      />
      <ProblemCallout project={project} ws={ws} />
      <div className="seg pane-switch" role="group" aria-label="Show">
        <button type="button" aria-pressed={pane === 'chat'} onClick={() => setPane('chat')}>
          Chat
        </button>
        <button type="button" aria-pressed={pane === 'doc'} onClick={() => setPane('doc')}>
          Brief
        </button>
      </div>
      <div className="canvas" id="intent-canvas" data-pane={pane}>
        <div className="card doc-card">
          <div className="doc-card-head">
            <b>Film brief</b>
            <span className="meta">Front page of your PDF · updates live</span>
          </div>
          <div className="doc-scroll">
            <BriefDoc brief={brief} />
          </div>
        </div>
        <ChatPanel
          flow="intent"
          title="Intent interview"
          avatar="film"
          approveLabel="Build the shot plan"
          finalPlaceholder="Add anything else for the brief…"
          intro={<KnownList facts={brief.knownFacts} />}
          approvedNote={
            <div className="cp-done">
              <span className="tick">
                <Icon name="check" size={13} />
              </span>
              Intent approved.
              <button
                type="button"
                className="btn btn-primary btn-sm"
                style={{ marginLeft: 'auto' }}
                onClick={() => navigate(paths.project(projectId, 'plan'))}
              >
                See shot plan <Icon name="arrow-right" size={14} />
              </button>
            </div>
          }
          conversation={conversation}
          items={items}
          openTurn={open}
          approved={approved}
          typing={typing}
          pending={chat.pending}
          busy={busy || typing}
          error={chat.error}
          onChip={onChip}
          onSubmit={(text) => void chat.answer({ text }, text)}
          onRewind={(t) => void chat.rewind(t)}
          onView={showBrief}
          onRetryPending={chat.retry}
          onApprove={() => void approve()}
        />
      </div>
    </section>
  );
}
