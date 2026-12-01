import {
  LOOK_UPLOAD_MAX_BYTES,
  LOOK_UPLOAD_TYPES,
  type BoardReview,
  type BoardView,
  type KeyframeView,
  type LibraryItemView,
  type LookImageView,
  type LookQuality,
  type LookView,
  type PanelReview,
  type ProjectView,
} from '@gcu/shared';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { newIdempotencyKey } from '../../api/client';
import { lookApi, projectsApi } from '../../api/endpoints';
import { describeError } from '../../api/problem';
import { subscribeProjectEvents } from '../../api/sse';
import { Icon, Typing } from '../../components/Icon';
import { useOverlays } from '../../components/Overlays';
import { EmptyState, ErrorState, LoadingState } from '../../components/States';
import { money } from '../../lib/format';
import { navigate, paths } from '../../router';
import { isLocked } from '../../state/stages';
import { useResource } from '../../state/useResource';
import { BackHome } from '../common';
import { useProjectHeader } from '../ProjectRoutes';
import { AnimaticButton } from '../animatic/AnimaticPlayer';
import { NextStepCard, nextTrack } from '../../components/NextStep';
import { DownloadButton, ImagePreviewProvider, usePreview } from '../../components/ImagePreview';
import { useApp } from '../../state/AppContext';
import { useSession } from '../../state/session';
import '../../styles/look.css';

type Tab = 'library' | 'boards' | 'finals' | 'export';

const VERDICT: Record<PanelReview['verdict'], { label: string; tone: string }> = {
  approve: { label: 'Approve', tone: 'ok' },
  check: { label: 'Approve, check', tone: 'warn' },
  fix: { label: 'Fix', tone: 'bad' },
};

function statusChip(img: LookImageView | null): { label: string; tone: string } {
  if (!img) return { label: 'Not started', tone: '' };
  switch (img.status) {
    case 'queued':
      return { label: 'Waiting to draw', tone: 'info' };
    case 'generating':
      return { label: 'Drawing', tone: 'info' };
    case 'ready':
      return { label: 'Ready for review', tone: 'accent' };
    case 'approved':
      return { label: 'Approved', tone: 'ok' };
    case 'failed':
      return { label: 'Needs you', tone: 'bad' };
    case 'superseded':
      return { label: 'Replaced', tone: '' };
  }
}

const drawing = (img: LookImageView | null) => img?.status === 'queued' || img?.status === 'generating';

/** Writes go through one helper: a fresh idempotency key, the answer replaces the view, errors become a toast. */
function useLookActions(projectId: string, apply: (v: LookView) => void) {
  const { toast } = useOverlays();
  const [busy, setBusy] = useState<string | null>(null);
  const run = useCallback(
    async (key: string, call: (o: { idempotencyKey: string }) => Promise<LookView>, done?: string) => {
      setBusy(key);
      try {
        apply(await call({ idempotencyKey: newIdempotencyKey() }));
        if (done) toast(done);
      } catch (e) {
        toast(describeError(e));
      } finally {
        setBusy(null);
      }
    },
    [apply, toast],
  );
  return { busy, run, projectId };
}

export function LookScreen({ projectId }: { projectId: string }) {
  const project = useResource((signal) => projectsApi.get(projectId, { signal }), [projectId]);
  const look = useResource((signal) => lookApi.get(projectId, { signal }), [projectId]);
  const [override, setOverride] = useState<LookView | null>(null);
  useProjectHeader(project.data, 'look');

  // Images are drawn in the background; every change arrives as a `look.updated` event and the view is refetched.
  const reloadLook = look.reload;
  const timer = useRef<ReturnType<typeof setTimeout>>();
  useEffect(() => {
    const close = subscribeProjectEvents(projectId, {
      onEvent: (e) => {
        if (e.type !== 'look.updated' && e.type !== 'budget.alert') return;
        clearTimeout(timer.current);
        timer.current = setTimeout(() => {
          setOverride(null);
          reloadLook();
        }, 400);
      },
      onOpen: () => reloadLook(),
    });
    return () => {
      clearTimeout(timer.current);
      close();
    };
  }, [projectId, reloadLook]);

  const view = override ?? look.data;
  const apply = useCallback((v: LookView) => setOverride(v), []);

  if (project.error && !project.data) {
    return <ErrorState error={project.error} onRetry={project.reload} actions={<BackHome />} />;
  }
  if (!project.data) return <LoadingState label="Opening the look…" />;
  if (!isLocked(project.data.stage)) {
    return (
      <section id="screen-look">
        <EmptyState
          icon="lock"
          title="Lock your shot plan first"
          actions={
            <button
              type="button"
              className="btn btn-primary"
              onClick={() => navigate(paths.project(projectId, 'plan'))}
            >
              Go to shot plan
            </button>
          }
        >
          Characters, locations and shot images are drawn from the approved plan, so they always match what you signed
          off.
        </EmptyState>
      </section>
    );
  }
  if (look.error && !view) return <ErrorState error={look.error} onRetry={look.reload} actions={<BackHome />} />;
  if (!view) return <LoadingState label="Opening the look…" />;
  if (view.blockedBy) {
    return (
      <section id="screen-look">
        <EmptyState icon="lock" title="Not ready yet">
          {view.blockedBy}
        </EmptyState>
      </section>
    );
  }
  return <LookReady projectId={projectId} project={project.data} view={view} apply={apply} />;
}

function LookReady({
  projectId,
  project,
  view,
  apply,
}: {
  projectId: string;
  project: ProjectView;
  view: LookView;
  apply: (v: LookView) => void;
}) {
  const actions = useLookActions(projectId, apply);
  useTrackCompletion(projectId, 'look', view.phase === 'done');
  const defaultTab: Tab =
    view.phase === 'boards' ? 'boards' : view.phase === 'keyframes' || view.phase === 'done' ? 'finals' : 'library';
  const [tab, setTab] = useState<Tab>(defaultTab);
  const lastPhase = useRef(view.phase);
  useEffect(() => {
    // Move forward with the creator when a phase completes, never backwards.
    if (view.phase !== lastPhase.current) {
      lastPhase.current = view.phase;
      setTab(defaultTab);
    }
  }, [view.phase, defaultTab]);

  const libDone = view.library.filter((i) => i.current?.status === 'approved').length;
  const boardsDone = view.boards.filter((b) => b.status === 'approved').length;
  const finalsDone = view.keyframes.filter((k) => k.current?.status === 'approved').length;

  if (view.phase === 'not_started') return <StartCard projectId={projectId} view={view} actions={actions} />;

  return (
    <ImagePreviewProvider>
      <section id="screen-look">
        <div className="page-head look-head">
          <div>
            <h1>Characters, locations and shot images</h1>
            <p>
              Drawn from locked shot plan v{view.planVersion} of <b>{project.title}</b>. Approve each reference, then
              each scene&rsquo;s storyboard, then each final image. To fix one, say what to change: only that image is
              redrawn.
            </p>
          </div>
          <div className="stack gap-8 look-head-side">
            <CostCard view={view} />
            <AnimaticButton projectId={projectId} />
          </div>
        </div>
        {view.phase === 'done' && <NextStepCard projectId={projectId} from="look" done />}
        <div className="tabs" role="tablist">
          <TabButton
            id="library"
            tab={tab}
            setTab={setTab}
            label="Library"
            count={`${libDone} of ${view.library.length}`}
          />
          <TabButton
            id="boards"
            tab={tab}
            setTab={setTab}
            label="Storyboards"
            count={`${boardsDone} of ${view.boards.length}`}
          />
          <TabButton
            id="finals"
            tab={tab}
            setTab={setTab}
            label="Final images"
            count={`${finalsDone} of ${view.keyframes.length}`}
          />
          <TabButton id="export" tab={tab} setTab={setTab} label="Export" />
        </div>
        {tab === 'library' && <LibraryTab view={view} actions={actions} />}
        {tab === 'boards' && <BoardsTab view={view} actions={actions} />}
        {tab === 'finals' && <FinalsTab view={view} actions={actions} />}
        {tab === 'export' && <ExportTab projectId={projectId} view={view} />}
      </section>
    </ImagePreviewProvider>
  );
}

function TabButton(props: { id: Tab; tab: Tab; setTab: (t: Tab) => void; label: string; count?: string }) {
  return (
    <button
      type="button"
      role="tab"
      className="tab"
      aria-selected={props.tab === props.id}
      onClick={() => props.setTab(props.id)}
    >
      {props.label}
      {props.count && <span className="chip">{props.count}</span>}
    </button>
  );
}

function CostCard({ view }: { view: LookView }) {
  const c = view.cost;
  return (
    <div className="card pad look-cost" aria-label="Cost of this step">
      <span className="muted">Spent on this step</span>
      <b className="look-cost-big">{money(c.totalUsd)}</b>
      <div className="look-cost-row">
        <span>Images drawn, retries included</span>
        <b>{c.images}</b>
      </div>
      <div className="look-cost-row">
        <span>Approved final images</span>
        <b>
          {c.approvedFinals} of {view.keyframes.length}
        </b>
      </div>
      <div className="look-cost-row">
        <span>Cost per approved final image</span>
        <b>{c.perApprovedFinal === null ? '—' : money(c.perApprovedFinal)}</b>
      </div>
      {c.unpriced && <p className="hint warn">A model in use has no price in Settings, so this is a lower bound.</p>}
    </div>
  );
}

function estimate(usd: number | null): string {
  return usd === null ? 'Set the image model prices in Settings to see an estimate.' : `About ${money(usd)}.`;
}

type Actions = ReturnType<typeof useLookActions>;

function StartCard({ projectId, view, actions }: { projectId: string; view: LookView; actions: Actions }) {
  const [style, setStyle] = useState(view.style);
  return (
    <section id="screen-look">
      <div className="page-head">
        <div>
          <h1>Characters, locations and shot images</h1>
          <p>
            Give every character and place a fixed look, then draw every shot. First, one reference for each of the{' '}
            {view.library.filter((i) => i.kind === 'character').length} characters and{' '}
            {view.library.filter((i) => i.kind === 'location').length} locations in the plan.
          </p>
        </div>
      </div>
      <div className="card pad look-start">
        <label className="field">
          <span className="label">Art direction for every image</span>
          <textarea
            className="textarea"
            rows={3}
            value={style}
            maxLength={800}
            onChange={(e) => setStyle(e.target.value)}
          />
        </label>
        <p className="hint">
          Taken from your film brief. Change it now or later; it applies to images drawn from then on.
        </p>
        <div className="row mt-12 wrap">
          <button
            type="button"
            className="btn btn-primary btn-lg"
            disabled={actions.busy !== null || !style.trim()}
            onClick={() => void actions.run('start', (o) => lookApi.start(projectId, { style: style.trim() }, o))}
          >
            <Icon name="wand" />
            {actions.busy === 'start' ? 'Starting…' : 'Draw the library'}
          </button>
          <span className="muted">{estimate(view.estimates.library)}</span>
        </div>
      </div>
    </section>
  );
}

/** A readable file name for a downloaded image: kind, subject and version, e.g. keyframe_S01_SH02_v3.png. */
function fileName(img: LookImageView): string {
  return `${img.kind}_${img.subject}_v${img.version}.png`.replace(/[^\w.-]+/g, '-');
}

function Img({ img, wide, alt }: { img: LookImageView | null; wide?: boolean; alt: string }) {
  const preview = usePreview();
  const url = img?.url ?? null;
  return (
    <div
      className={`look-img${wide ? ' wide' : ''}${url && preview ? ' can-preview' : ''}`}
      data-preview-url={url ?? undefined}
      data-preview-name={img && url ? fileName(img) : undefined}
      data-preview-caption={url ? `${alt} · v${img!.version}` : undefined}
      onClick={url && preview ? () => preview(url) : undefined}
      onKeyDown={
        url && preview
          ? (e) => {
              if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                preview(url);
              }
            }
          : undefined
      }
      role={url && preview ? 'button' : undefined}
      tabIndex={url && preview ? 0 : undefined}
      aria-label={url && preview ? `Preview ${alt}` : undefined}
    >
      {url && <img src={url} alt={alt} loading="lazy" />}
      {url && img && (
        <span className="img-actions">
          <DownloadButton url={url} name={fileName(img)} />
        </span>
      )}
      {img && (
        <span className="look-ver">
          v{img.version}
          {img.source === 'uploaded' ? ' · uploaded' : ''}
        </span>
      )}
      {drawing(img) && (
        <div className="look-drawing" role="status">
          <Typing />
          {img?.status === 'queued' ? 'Waiting to draw' : 'Drawing'}
        </div>
      )}
      {img?.status === 'failed' && (
        <div className="look-drawing bad" role="alert">
          <Icon name="alert" />
          {img.error ?? 'This image could not be drawn'}
        </div>
      )}
    </div>
  );
}

/** Approve, fix with a comment, or retry, for one image. */
function ImageActions({ img, actions, fixLabel }: { img: LookImageView | null; actions: Actions; fixLabel: string }) {
  const { ask } = useOverlays();
  if (!img) return null;
  const busy = actions.busy !== null;
  const fix = async () => {
    const comment = await ask({
      title: fixLabel,
      text: 'Say what to change. Only this image is redrawn, with everything else kept.',
      ok: 'Redraw',
      icon: 'wand',
      comment: { placeholder: 'e.g. Make the tunic mustard yellow, not orange', label: 'What should change?' },
    });
    if (comment) {
      await actions.run(img.id, (o) => lookApi.decide(actions.projectId, img.id, { decision: 'reject', comment }, o));
    }
  };
  return (
    <div className="row wrap look-acts">
      {img.status === 'ready' && img.kind !== 'panel' && (
        <button
          type="button"
          className="btn btn-sm btn-ok"
          disabled={busy}
          onClick={() =>
            void actions.run(img.id, (o) => lookApi.decide(actions.projectId, img.id, { decision: 'approve' }, o))
          }
        >
          <Icon name="check" size={14} />
          Approve
        </button>
      )}
      {(img.status === 'ready' || img.status === 'approved') && (
        <button type="button" className="btn btn-sm" disabled={busy} onClick={() => void fix()}>
          <Icon name="edit" size={14} />
          Fix
        </button>
      )}
      {img.status === 'failed' && (
        <button
          type="button"
          className="btn btn-sm"
          disabled={busy}
          onClick={() => void actions.run(img.id, (o) => lookApi.retry(actions.projectId, img.id, o))}
        >
          <Icon name="undo" size={14} />
          Try again
        </button>
      )}
    </div>
  );
}

function LibraryTab({ view, actions }: { view: LookView; actions: Actions }) {
  const ready = view.library.filter((i) => i.current?.status === 'ready');
  const approveAll = async () => {
    for (const i of ready) {
      await actions.run(i.current!.id, (o) =>
        lookApi.decide(actions.projectId, i.current!.id, { decision: 'approve' }, o),
      );
    }
  };
  return (
    <div>
      <StyleBar view={view} actions={actions} />
      {ready.length > 1 && (
        <div className="row mt-8 wrap">
          <button
            type="button"
            className="btn btn-ok"
            disabled={actions.busy !== null}
            onClick={() => void approveAll()}
          >
            <Icon name="check" />
            Approve all {ready.length} ready
          </button>
        </div>
      )}
      <h2 className="look-h2">Characters</h2>
      <p className="muted">
        One full-body sheet each, on a plain background with no text. Attached to every later image.
      </p>
      <div className="look-grid lib">
        {view.library
          .filter((i) => i.kind === 'character')
          .map((i) => (
            <LibraryCard key={i.subject} item={i} actions={actions} />
          ))}
      </div>
      <h2 className="look-h2">Locations</h2>
      <p className="muted">One plate each, in the light of the scene it first appears in.</p>
      <div className="look-grid loc">
        {view.library
          .filter((i) => i.kind === 'location')
          .map((i) => (
            <LibraryCard key={i.subject} item={i} actions={actions} />
          ))}
      </div>
    </div>
  );
}

function StyleBar({ view, actions }: { view: LookView; actions: Actions }) {
  const [style, setStyle] = useState(view.style);
  useEffect(() => setStyle(view.style), [view.style]);
  const changed = style.trim() !== view.style && style.trim().length > 0;
  return (
    <div className="card pad look-style">
      <label className="field grow">
        <span className="label">Art direction</span>
        <input className="input" value={style} maxLength={800} onChange={(e) => setStyle(e.target.value)} />
      </label>
      <button
        type="button"
        className="btn"
        disabled={!changed || actions.busy !== null}
        onClick={() =>
          void actions.run(
            'style',
            (o) => lookApi.setStyle(actions.projectId, style.trim(), o),
            'Saved. New images use it.',
          )
        }
      >
        Save
      </button>
    </div>
  );
}

function LibraryCard({ item, actions }: { item: LibraryItemView; actions: Actions }) {
  const chip = statusChip(item.current);
  const { toast } = useOverlays();
  const input = useRef<HTMLInputElement>(null);
  const [uploading, setUploading] = useState(false);

  const upload = async (file: File) => {
    if (!(LOOK_UPLOAD_TYPES as readonly string[]).includes(file.type))
      return toast('Choose a PNG, JPEG or WebP image.');
    if (file.size > LOOK_UPLOAD_MAX_BYTES) return toast('That image is larger than 15 MB.');
    setUploading(true);
    try {
      const ticket = await lookApi.uploadTicket(
        actions.projectId,
        {
          kind: item.kind,
          subject: item.subject,
          contentType: file.type as (typeof LOOK_UPLOAD_TYPES)[number],
          sizeBytes: file.size,
        },
        { idempotencyKey: newIdempotencyKey() },
      );
      const put = await fetch(ticket.url, { method: 'PUT', headers: ticket.headers, body: file });
      if (!put.ok) throw new Error('The upload did not finish. Try again.');
      await actions.run(
        'upload',
        (o) => lookApi.confirmUpload(actions.projectId, ticket.token, o),
        'Your image is ready to approve.',
      );
    } catch (e) {
      toast(describeError(e));
    } finally {
      setUploading(false);
    }
  };

  return (
    <article className="card look-card">
      <Img img={item.current} wide={item.kind === 'location'} alt={`${item.name} reference`} />
      <div className="look-meta">
        <div className="look-title">
          <b>{item.name}</b>
          <span className={`chip ${chip.tone}`}>{chip.label}</span>
        </div>
        <p className="look-desc">{item.description}</p>
        {item.current?.comment && <p className="hint">Last change: {item.current.comment}</p>}
        <ImageActions img={item.current} actions={actions} fixLabel={`Fix ${item.name}`} />
        <button
          type="button"
          className="btn btn-sm btn-ghost"
          disabled={uploading || drawing(item.current)}
          onClick={() => input.current?.click()}
        >
          <Icon name="upload" size={14} />
          {uploading ? 'Uploading…' : 'Use my own image'}
        </button>
        <input
          ref={input}
          type="file"
          hidden
          accept={LOOK_UPLOAD_TYPES.join(',')}
          onChange={(e) => {
            const f = e.target.files?.[0];
            e.target.value = '';
            if (f) void upload(f);
          }}
        />
      </div>
    </article>
  );
}

function BoardsTab({ view, actions }: { view: LookView; actions: Actions }) {
  const [sceneId, setSceneId] = useState(
    () => view.boards.find((b) => b.status !== 'approved')?.sceneId ?? view.boards[0]?.sceneId ?? '',
  );
  const board = view.boards.find((b) => b.sceneId === sceneId) ?? view.boards[0];
  if (!board) return null;
  return (
    <div className="look-scenes">
      <div className="look-slist" role="list">
        {view.boards.map((b) => {
          const chip = boardChip(b);
          return (
            <button
              key={b.sceneId}
              type="button"
              role="listitem"
              className={b.sceneId === board.sceneId ? 'on' : ''}
              onClick={() => setSceneId(b.sceneId)}
            >
              <b>
                {b.sceneId} · {b.title}
              </b>
              <small>
                {b.panels.length} panels · {b.timeOfDay}
              </small>
              <span className={`chip ${chip.tone}`}>{chip.label}</span>
            </button>
          );
        })}
      </div>
      <Board view={view} board={board} actions={actions} />
    </div>
  );
}

function boardChip(b: BoardView): { label: string; tone: string } {
  switch (b.status) {
    case 'locked':
      return { label: 'Waiting', tone: '' };
    case 'not_started':
      return { label: 'Not started', tone: '' };
    case 'drawing':
      return { label: 'Drawing', tone: 'info' };
    case 'reviewing':
      return { label: 'AI review', tone: 'info' };
    case 'ready':
      return { label: 'Ready for review', tone: 'accent' };
    case 'approved':
      return { label: 'Approved', tone: 'ok' };
    case 'failed':
      return { label: 'Needs you', tone: 'bad' };
  }
}

function Board({ view, board, actions }: { view: LookView; board: BoardView; actions: Actions }) {
  const [quality, setQuality] = useState<LookQuality>(view.draftQuality);
  const { ask } = useOverlays();
  const review = board.board?.review as BoardReview | null;
  const busy = actions.busy !== null;

  const fixPanel = async (shotId: string, img: LookImageView) => {
    const comment = await ask({
      title: `Fix ${shotId}`,
      text: 'Only this panel is redrawn; then the board is put together and reviewed again.',
      ok: 'Redraw this panel',
      icon: 'wand',
      comment: {
        placeholder: 'e.g. Lower camera angle; Theo holds the crook in his left hand',
        label: 'What should change?',
      },
    });
    if (comment)
      await actions.run(img.id, (o) => lookApi.decide(actions.projectId, img.id, { decision: 'reject', comment }, o));
  };

  return (
    <div className="card pad look-board">
      <div className="row wrap look-board-head">
        <div className="grow">
          <h2>
            {board.sceneId} · {board.title}
          </h2>
          <span className="muted">
            {board.panels.length} panels, {board.timeOfDay}. Drawn at draft quality and checked by the AI reviewer
            against the plan and the references.
          </span>
        </div>
        {board.status === 'not_started' && (
          <>
            <div className="seg" role="group" aria-label="Quality">
              {(['draft', 'final'] as const).map((q) => (
                <button key={q} type="button" aria-pressed={quality === q} onClick={() => setQuality(q)}>
                  {q === 'draft' ? 'Draft' : 'Final'}
                </button>
              ))}
            </div>
            <button
              type="button"
              className="btn btn-primary"
              disabled={busy}
              onClick={() =>
                void actions.run('boards', (o) =>
                  lookApi.boards(actions.projectId, { sceneIds: [board.sceneId], quality }, o),
                )
              }
            >
              <Icon name="wand" />
              Draw storyboard
            </button>
          </>
        )}
        {board.status === 'failed' && (
          <button
            type="button"
            className="btn btn-primary"
            disabled={busy}
            onClick={() => {
              void (async () => {
                // Each failed panel (and a failed board review) is queued again; the board is put together once all are ready.
                const failed = board.panels.map((p) => p.current).filter((c) => c?.status === 'failed');
                if (board.board?.status === 'failed') failed.push(board.board);
                for (const img of failed)
                  await actions.run(img!.id, (o) => lookApi.retry(actions.projectId, img!.id, o));
              })();
            }}
          >
            <Icon name="undo" />
            Try again failed panels
          </button>
        )}
        {board.status === 'ready' && board.board && (
          <button
            type="button"
            className="btn btn-ok"
            disabled={busy}
            onClick={() =>
              void actions.run(
                'approve-board',
                (o) => lookApi.decide(actions.projectId, board.board!.id, { decision: 'approve' }, o),
                `${board.sceneId} approved. Its final images can now be drawn.`,
              )
            }
          >
            <Icon name="check" />
            Approve board
          </button>
        )}
        {board.board?.url && (
          <a className="btn btn-sm btn-ghost" href={board.board.url} target="_blank" rel="noreferrer noopener">
            <Icon name="link" size={14} />
            Open full board
          </a>
        )}
      </div>
      {board.blockedBy && <p className="hint">{board.blockedBy}</p>}
      {board.status === 'not_started' && !board.blockedBy && (
        <p className="hint">{estimate(view.estimates.boardPerScene)}</p>
      )}
      {board.status === 'reviewing' && (
        <p className="hint" role="status">
          <Typing /> Putting the board together and running the AI review…
        </p>
      )}
      {board.status === 'ready' && (
        <p className="hint">Click Fix on a panel to redraw it alone with a one-line comment.</p>
      )}
      <div className="look-grid panels">
        {board.panels.map((p) => {
          const r = p.current?.review as PanelReview | null;
          return (
            <article key={p.shotId} className="look-panel">
              <Img img={p.current} wide alt={`Storyboard panel ${p.shotId}`} />
              <div className="look-cap">
                <div>
                  <b className="mono">{p.shotId}</b> {p.caption.framing} · {p.caption.action}
                </div>
                <div className="look-line">{p.caption.dialogue ?? '(No dialogue)'}</div>
                {r && (
                  <div className="look-rv">
                    <span className={`chip ${VERDICT[r.verdict].tone}`}>{VERDICT[r.verdict].label}</span> {r.note}
                  </div>
                )}
                {p.current &&
                  board.status !== 'approved' &&
                  (p.current.status === 'ready' || p.current.status === 'failed') && (
                    <div className="row wrap look-acts">
                      {p.current.status === 'ready' && (
                        <button
                          type="button"
                          className="btn btn-sm"
                          disabled={busy}
                          onClick={() => void fixPanel(p.shotId, p.current!)}
                        >
                          <Icon name="edit" size={14} />
                          Fix this panel
                        </button>
                      )}
                      {p.current.status === 'failed' && <ImageActions img={p.current} actions={actions} fixLabel="" />}
                    </div>
                  )}
              </div>
            </article>
          );
        })}
      </div>
      {review && (
        <div className="look-across">
          <div className="look-box">
            <h3>Across the board</h3>
            <ul>
              {review.across.map((a) => (
                <li key={a}>{a}</li>
              ))}
            </ul>
          </div>
          <div className="look-box">
            <h3>Result</h3>
            <p>{board.status === 'approved' ? `Approved by you. ${review.result}` : review.result}</p>
          </div>
        </div>
      )}
    </div>
  );
}

function FinalsTab({ view, actions }: { view: LookView; actions: Actions }) {
  const ready = view.keyframes.filter((k) => k.current?.status === 'ready');
  const scenes = useMemo(() => [...new Set(view.keyframes.map((k) => k.sceneId))], [view.keyframes]);
  const approveAll = async () => {
    for (const k of ready) {
      await actions.run(k.current!.id, (o) =>
        lookApi.decide(actions.projectId, k.current!.id, { decision: 'approve' }, o),
      );
    }
  };
  return (
    <div>
      <div className="row wrap">
        {view.canStartKeyframes && (
          <button
            type="button"
            className="btn btn-primary"
            disabled={actions.busy !== null}
            onClick={() => void actions.run('keyframes', (o) => lookApi.keyframes(actions.projectId, {}, o))}
          >
            <Icon name="wand" />
            Draw final images for approved storyboards
          </button>
        )}
        {view.canStartKeyframes && (
          <span className="muted">{estimate(view.estimates.keyframes)} for every shot at 2K.</span>
        )}
        {ready.length > 1 && (
          <button
            type="button"
            className="btn btn-ok"
            disabled={actions.busy !== null}
            onClick={() => void approveAll()}
          >
            <Icon name="check" />
            Approve all {ready.length} ready
          </button>
        )}
      </div>
      {!view.canStartKeyframes && !view.keyframes.some((k) => k.current) && (
        <p className="hint mt-12">Approve a storyboard first: each final image follows its approved panel.</p>
      )}
      {scenes.map((sceneId) => (
        <div key={sceneId}>
          <h2 className="look-h2">{sceneId}</h2>
          <div className="look-grid finals">
            {view.keyframes
              .filter((k) => k.sceneId === sceneId)
              .map((k) => (
                <FinalCard key={k.shotId} k={k} actions={actions} />
              ))}
          </div>
        </div>
      ))}
    </div>
  );
}

function FinalCard({ k, actions }: { k: KeyframeView; actions: Actions }) {
  const chip = statusChip(k.current);
  return (
    <article className="card look-card">
      <Img img={k.current} wide alt={`Final image ${k.shotId}`} />
      <div className="look-meta">
        <div className="look-title">
          <b className="mono">{k.shotId}</b>
          <span className={`chip ${chip.tone}`}>
            {k.current ? chip.label : k.panel?.status === 'approved' ? 'Ready to draw' : 'Waits for its board'}
          </span>
        </div>
        <p className="look-desc">
          {k.caption.framing} · {k.caption.action}
        </p>
        <ImageActions img={k.current} actions={actions} fixLabel={`Fix ${k.shotId}`} />
      </div>
    </article>
  );
}

function ExportTab({ projectId, view }: { projectId: string; view: LookView }) {
  const { toast } = useOverlays();
  const [busy, setBusy] = useState(false);
  const approved = view.keyframes.filter((k) => k.current?.status === 'approved').length;
  const download = async () => {
    const tab = window.open('', '_blank');
    setBusy(true);
    try {
      const exp = await lookApi.export(projectId, { idempotencyKey: newIdempotencyKey() });
      if (tab) {
        tab.opener = null;
        tab.location.href = exp.url;
      } else window.location.assign(exp.url);
      toast(`${exp.files} files packed.`);
    } catch (e) {
      tab?.close();
      toast(describeError(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div>
      <div className="row wrap">
        <button type="button" className="btn btn-primary btn-lg" disabled={busy} onClick={() => void download()}>
          <Icon name="download" />
          {busy ? 'Packing…' : 'Download the Look pack (.zip)'}
        </button>
        <span className="muted">
          {approved} of {view.keyframes.length} final images approved. Only approved images are included.
        </span>
      </div>
      <pre className="look-tree mt-16">
        {`look-pack/
├─ library/characters/   ${view.library
          .filter((i) => i.kind === 'character')
          .map((i) => `${i.subject}.png`)
          .join(' · ')}
├─ library/locations/    ${view.library
          .filter((i) => i.kind === 'location')
          .map((i) => `${i.subject}.png`)
          .join(' · ')}
├─ storyboards/          S01_storyboard.png, S01_storyboard_review.pdf, …
├─ keyframes/            S01_SH01.png … (${approved} files) and settings.json
└─ usage-log.csv         every model call, the total and the cost per approved final image`}
      </pre>
    </div>
  );
}

/**
 * Ticks the step in the header, and when it finishes while the creator is here, says so and moves on to the next
 * track after a short beat (never on opening a step that was already finished).
 */
export function useTrackCompletion(projectId: string, track: 'look' | 'voice', done: boolean): void {
  const { reportTrack } = useApp();
  const { tracks } = useSession();
  const { toast } = useOverlays();
  const was = useRef(done);
  useEffect(() => reportTrack(projectId, track, done), [projectId, track, done, reportTrack]);
  useEffect(() => {
    if (done && !was.current) {
      const next = nextTrack(track, tracks);
      toast(
        next
          ? `${track === 'look' ? 'Look' : 'Voice'} is complete. On to ${next === 'voice' ? 'Voice' : 'Look'}…`
          : 'All done. Press play on your animatic.',
      );
      if (next) {
        const t = setTimeout(() => navigate(paths.project(projectId, next)), 2500);
        was.current = done;
        return () => clearTimeout(t);
      }
    }
    was.current = done;
  }, [done, projectId, track, tracks, toast]);
}
