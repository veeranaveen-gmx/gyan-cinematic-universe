import type { ChipView, ConversationView, ProjectView, StoryView } from '@gcu/shared';
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { storyApi } from '../../api/endpoints';
import { Icon, Typing } from '../../components/Icon';
import { useOverlays } from '../../components/Overlays';
import { EmptyState, ErrorState, LoadingState } from '../../components/States';
import { navigate, paths } from '../../router';
import { useApp } from '../../state/AppContext';
import { reachedStep } from '../../state/stages';
import { useProjectWorkspace, type Workspace } from '../../state/useProjectWorkspace';
import { ChatPanel } from '../chat/ChatPanel';
import { buildChat, editedParaIds, lastChangedParaIds, openQuestion } from '../chat/chatModel';
import { useChat, useChipKeys } from '../chat/useChat';
import { BackHome, PageHead, ProblemCallout } from '../common';
import { useProjectHeader } from '../ProjectRoutes';
import { GenerationCard } from './GenerationCard';
import { StoryDoc, paraDomId } from './StoryDoc';
import { useInlineEdit } from './useInlineEdit';

const FLASH_MS = 1_900;
const PHONE_MAX = 900;
const isPhone = () => window.innerWidth < PHONE_MAX;

const COWRITE_TEXT =
  'Answer a few quick questions in the chat, or click any paragraph to change it with AI. Nothing changes without your OK.';

/** Brief highlight for paragraphs a write just changed; on wide screens the first one scrolls into view. */
function useFlash() {
  const [fresh, setFresh] = useState<ReadonlySet<string>>(new Set());
  const timer = useRef<ReturnType<typeof setTimeout>>();
  useEffect(() => () => clearTimeout(timer.current), []);
  const flash = useCallback((ids: string[], reveal: boolean) => {
    if (ids.length === 0) return;
    setFresh(new Set(ids));
    clearTimeout(timer.current);
    timer.current = setTimeout(() => setFresh(new Set()), FLASH_MS);
    if (reveal) {
      requestAnimationFrame(() =>
        document.getElementById(paraDomId(ids[0]!))?.scrollIntoView({ behavior: 'smooth', block: 'center' }),
      );
    }
  }, []);
  return { fresh, flash };
}

export function StoryScreen({ projectId }: { projectId: string }) {
  const ws = useProjectWorkspace(projectId, 'story');
  const { budget } = useApp();
  const { toast } = useOverlays();
  const project = ws.project.data;
  useProjectHeader(project, 'story');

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
  if (!project) return <LoadingState label="Opening your story…" />;
  if (project.entryPath === 'story') return <FinishedStory project={project} ws={ws} />;

  const story = ws.story.data;
  const conversation = ws.conversation.data;
  const drafting =
    project.stage === 'INTAKE' || ((project.activity === 'drafting' || project.activity === 'ingesting') && !story);

  if (drafting) {
    return (
      <section id="screen-story">
        <PageHead title="Shape your story" text={COWRITE_TEXT} />
        <ProblemCallout project={project} ws={ws} />
        {!project.problem && (
          <GenerationCard
            title="Drafting your story"
            hint="Usually under a minute. You can leave this page; your draft will be here when you come back."
            steps={[
              { label: 'Reading your idea and notes', state: project.activity === 'ingesting' ? 'active' : 'done' },
              {
                label: 'Drafting the scenes',
                state:
                  project.activity === 'ingesting' ? 'pending' : project.activity === 'drafting' ? 'active' : 'done',
              },
              { label: 'Preparing the first question', state: project.activity ? 'pending' : 'active' },
            ]}
            live={ws.stream === 'open'}
          />
        )}
      </section>
    );
  }

  const loadError = (ws.story.error && story === undefined) || (ws.conversation.error && !conversation);
  if (loadError) {
    return (
      <section id="screen-story">
        <PageHead title="Shape your story" text={COWRITE_TEXT} />
        <ErrorState
          error={ws.story.error ?? ws.conversation.error}
          onRetry={() => ws.refresh(['story', 'conversation'])}
          actions={<BackHome />}
        />
      </section>
    );
  }
  if (story === undefined || !conversation) return <LoadingState label="Opening your story…" />;
  if (story === null) {
    return (
      <section id="screen-story">
        <PageHead title="Shape your story" text={COWRITE_TEXT} />
        <ProblemCallout project={project} ws={ws} />
        <EmptyState
          icon="book"
          title="Your story isn’t ready yet"
          actions={
            <button type="button" className="btn btn-primary" onClick={() => ws.refresh()}>
              Check again
            </button>
          }
        >
          We haven’t finished the first draft. This page updates on its own when it’s ready.
        </EmptyState>
      </section>
    );
  }

  return <CoWrite projectId={projectId} project={project} story={story} conversation={conversation} ws={ws} />;
}

function CoWrite({
  projectId,
  project,
  story,
  conversation,
  ws,
}: {
  projectId: string;
  project: ProjectView;
  story: StoryView;
  conversation: ConversationView;
  ws: Workspace;
}) {
  const { toast, confirm } = useOverlays();
  const [pane, setPane] = useState<'chat' | 'doc'>('chat');
  const { fresh, flash } = useFlash();
  const open = openQuestion(conversation);
  const chat = useChat(projectId, 'story', ws, open);
  const typing = ws.remoteTyping;
  const approved = project.approvedStoryVersion != null && project.approvedStoryVersion === story.latestVersion;
  const intentOpen = reachedStep(project.stage, project.approvedStoryVersion) >= 2;

  const inline = useInlineEdit({
    projectId,
    project,
    story,
    ws,
    blocked: chat.writing || typing,
    onAccepted: (res) => {
      flash(res.changedParaIds, false);
      if (isPhone()) setPane('chat');
    },
  });
  const busy = chat.writing || inline.busy;
  const items = useMemo(() => buildChat(conversation, 'story', story), [conversation, story]);

  const marks = useMemo(
    () => ({
      changed: new Set(lastChangedParaIds(conversation)),
      fresh,
      edited: editedParaIds(conversation),
      preview: new Set(!typing && !approved && !chat.pending ? (open?.targets.paraIds ?? []) : []),
    }),
    [conversation, fresh, typing, approved, chat.pending, open],
  );

  const onView = (paraId: string | null) => {
    if (isPhone()) setPane('doc');
    requestAnimationFrame(() => {
      const el = paraId ? document.getElementById(paraDomId(paraId)) : document.getElementById('doc-body');
      el?.scrollIntoView({ behavior: 'smooth', block: paraId ? 'center' : 'start' });
    });
    if (paraId) flash([paraId], false);
  };

  const answer = async (body: { chipIndex?: number; text?: string }, label: string) => {
    inline.close();
    const res = await chat.answer(body, label);
    if (res) flash(res.changedParaIds, !isPhone());
  };

  const approve = async () => {
    if (busy || approved) return;
    const ok = await confirm({
      title: 'Approve this story?',
      text: 'It becomes your final story. Every dialogue line in the shot plan will be copied from it word for word.',
      ok: 'Approve story',
      icon: 'check-circle',
    });
    if (!ok) return;
    inline.close();
    const next = await chat.run('your approval', ({ idempotencyKey, signal }) =>
      storyApi.decide(projectId, { decision: 'approve', version: story.version }, { idempotencyKey, signal }),
    );
    if (!next) return;
    ws.apply({ project: next });
    toast('Story approved');
    navigate(paths.project(projectId, 'intent'));
  };

  const onChip = (index: number, chip: ChipView) => {
    if (chip.action === 'approve_story') void approve();
    else if (!chip.action) void answer({ chipIndex: index }, chip.label);
  };
  useChipKeys(open?.chips ?? [], onChip);

  const changes = Math.max(0, story.version - 1);
  const meta = approved
    ? 'Approved · click any paragraph to change it'
    : `Draft v${story.version} · ${changes} change${changes === 1 ? '' : 's'} · click any paragraph to edit with AI`;
  const finished = conversation.done || !!open?.done;

  return (
    <section id="screen-story">
      <PageHead
        title="Shape your story"
        text={COWRITE_TEXT}
        actions={
          <div className="row">
            <button
              type="button"
              className="btn btn-primary"
              disabled={!finished || approved || busy}
              title={finished ? undefined : 'Answer the questions in the chat first'}
              onClick={() => void approve()}
            >
              {approved ? (
                <>
                  <Icon name="check" size={16} />
                  Approved
                </>
              ) : (
                'Approve story'
              )}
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
          Story
        </button>
      </div>
      <div className="canvas" id="story-canvas" data-pane={pane}>
        <div className="card doc-card">
          <div className="doc-card-head">
            <b>{story.title}</b>
            <span className="meta">{meta}</span>
          </div>
          <div className="doc-scroll">
            <StoryDoc
              story={story}
              marks={marks}
              activeParaId={inline.edit?.paraId ?? null}
              diff={inline.edit?.phase === 'review' && inline.edit.proposal ? inline.edit.proposal.diff : null}
              editBox={inline.box}
              canEdit={!busy}
              onOpenEdit={inline.open}
            />
          </div>
        </div>
        <ChatPanel
          flow="story"
          title="Story partner"
          avatar="sparkle"
          approveLabel="Approve story"
          finalPlaceholder="Ask for any other change…"
          approvedNote={
            <div className="cp-done">
              <span className="tick">
                <Icon name="check" size={13} />
              </span>
              Story approved.
              <button
                type="button"
                className="btn btn-primary btn-sm"
                style={{ marginLeft: 'auto' }}
                disabled={!intentOpen}
                title={intentOpen ? undefined : 'Opens once we have read your approved story'}
                onClick={() => navigate(paths.project(projectId, 'intent'))}
              >
                Continue to intent <Icon name="arrow-right" size={14} />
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
          onSubmit={(text) => void answer({ text }, text)}
          onRewind={(t) => {
            inline.close();
            void chat.rewind(t);
          }}
          onView={onView}
          onRetryPending={chat.retry}
          onApprove={() => void approve()}
        />
      </div>
    </section>
  );
}

/**
 * The finished-story path: "Check what we found". The story we read, as it will be used (inline edits allowed),
 * and what the background work is doing until the intent chat opens.
 */
function FinishedStory({ project, ws }: { project: ProjectView; ws: Workspace }) {
  const story = ws.story.data;
  const head = (
    <PageHead
      title="Check what we found"
      text="We read your story and listed its characters, places and every line of dialogue. Nothing in your story was changed."
    />
  );
  if (ws.story.error && story === undefined) {
    return (
      <section id="screen-story">
        {head}
        <ErrorState error={ws.story.error} onRetry={() => ws.refresh(['story'])} actions={<BackHome />} />
      </section>
    );
  }
  if (story === undefined) return <LoadingState label="Opening your story…" />;
  if (story === null) {
    return (
      <section id="screen-story">
        {head}
        <ProblemCallout project={project} ws={ws} />
        {!project.problem && (
          <GenerationCard
            title="Reading your story"
            hint="This takes a moment. You can leave this page; we keep going in the background."
            steps={[
              { label: 'Reading your files', state: 'active' },
              { label: 'Finding characters, places and dialogue', state: 'pending' },
              { label: 'Preparing your questions', state: 'pending' },
            ]}
            live={ws.stream === 'open'}
          />
        )}
      </section>
    );
  }
  return <FinishedStoryDoc project={project} story={story} ws={ws} head={head} />;
}

function FinishedStoryDoc({
  project,
  story,
  ws,
  head,
}: {
  project: ProjectView;
  story: StoryView;
  ws: Workspace;
  head: ReactNode;
}) {
  const { fresh, flash } = useFlash();
  const inline = useInlineEdit({
    projectId: project.id,
    project,
    story,
    ws,
    blocked: false,
    onAccepted: (res) => flash(res.changedParaIds, false),
  });
  const marks = useMemo(
    () => ({ changed: new Set<string>(), fresh, edited: new Set<string>(), preview: new Set<string>() }),
    [fresh],
  );
  // The intent chat is open (or further along): the story step is done.
  const ready = reachedStep(project.stage, project.approvedStoryVersion) >= 2 && project.stage !== 'EXTRACTING';

  return (
    <section id="screen-story">
      {head}
      <ProblemCallout project={project} ws={ws} />
      {ready ? (
        <div className="callout ok" style={{ marginBottom: 16 }}>
          <Icon name="check-circle" />
          <div style={{ flex: 1 }}>
            <b>We read your story.</b> Every dialogue line in the shot plan will be copied from it word for word.
          </div>
          <button
            type="button"
            className="btn btn-primary btn-sm"
            onClick={() => navigate(paths.project(project.id, 'intent'))}
          >
            Continue to questions <Icon name="arrow-right" size={14} />
          </button>
        </div>
      ) : !project.problem ? (
        <div className="callout" role="status" style={{ marginBottom: 16 }}>
          <Icon name="info" />
          <div className="row" style={{ gap: 10 }}>
            <Typing />
            {project.activity === 'preparing_intent'
              ? 'Working out what your story already tells us, and preparing a few questions…'
              : 'Finding the characters, places and every line of dialogue…'}
          </div>
        </div>
      ) : null}
      <div className="card doc-card">
        <div className="doc-card-head">
          <b>{story.title}</b>
          <span className="meta">Version {story.version} · click any paragraph to edit with AI</span>
        </div>
        <div className="doc-scroll">
          <StoryDoc
            story={story}
            marks={marks}
            activeParaId={inline.edit?.paraId ?? null}
            diff={inline.edit?.phase === 'review' && inline.edit.proposal ? inline.edit.proposal.diff : null}
            editBox={inline.box}
            canEdit={!inline.busy}
            onOpenEdit={inline.open}
          />
        </div>
      </div>
    </section>
  );
}
