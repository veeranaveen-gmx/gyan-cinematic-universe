import {
  ShotPatchRequest,
  type GateView,
  type PlanSceneView,
  type PlanView,
  type ProjectView,
  type Shot,
} from '@gcu/shared';
import { useEffect, useMemo, useRef, useState } from 'react';
import { planApi } from '../../api/endpoints';
import { ApiError, isAbortError } from '../../api/problem';
import { Icon } from '../../components/Icon';
import { useOverlays } from '../../components/Overlays';
import { EmptyState, ErrorState, InlineError, LoadingState } from '../../components/States';
import { navigate, paths } from '../../router';
import { useApp } from '../../state/AppContext';
import { isLocked, reachedStep } from '../../state/stages';
import { useProjectWorkspace, type Workspace } from '../../state/useProjectWorkspace';
import { useResource } from '../../state/useResource';
import { BackHome, ProblemCallout } from '../common';
import { useProjectHeader } from '../ProjectRoutes';
import { BuildCard } from './BuildCard';
import {
  blockingGates,
  diffPlans,
  isEdited,
  locationName,
  nameOf,
  sceneChip,
  sceneSeconds,
  shotCounts,
  shotDialogue,
} from './planModel';
import { ShotEditor } from './ShotEditor';

const BUILDING = new Set(['PLANNING', 'WRITING_SHOTS', 'VALIDATING']);
/** Decorative character faces, as in the mock. */
const FACE_COLORS = ['#d39a2b', '#3d5f9e', '#7a4b32', '#6d7378', '#2c7a57', '#7a4b9e', '#8a6d1f'];
const FLASH_MS = 1_600;

const sceneId = (n: number) => `S${String(n).padStart(2, '0')}`;

export function PlanScreen({ projectId }: { projectId: string }) {
  const ws = useProjectWorkspace(projectId, 'plan');
  const { budget } = useApp();
  const { toast } = useOverlays();
  const project = ws.project.data;
  useProjectHeader(project, 'plan');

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
  if (!project) return <LoadingState label="Opening your shot plan…" />;

  if (reachedStep(project.stage, project.approvedStoryVersion) < 3) {
    return (
      <section id="screen-plan">
        <EmptyState
          icon="film"
          title="Your shot plan appears here"
          actions={
            <button
              type="button"
              className="btn btn-primary"
              onClick={() => navigate(paths.project(projectId, 'intent'))}
            >
              Go to intent
            </button>
          }
        >
          Approve your intent first. Building the plan is the expensive step, so it only starts when you say so.
        </EmptyState>
      </section>
    );
  }

  const plan = ws.plan.data;
  if (ws.plan.error && plan === undefined) {
    return <ErrorState error={ws.plan.error} onRetry={() => ws.refresh(['plan'])} actions={<BackHome />} />;
  }
  if (plan === undefined) return <LoadingState label="Opening your shot plan…" />;

  const building = BUILDING.has(project.stage) || !!plan?.building;
  if (building || !plan) {
    return (
      <section id="screen-plan">
        <ProblemCallout project={project} ws={ws} />
        {building && !project.problem ? (
          <BuildCard stage={project.stage} plan={plan} progress={ws.progress} live={ws.stream === 'open'} />
        ) : !project.problem ? (
          <EmptyState icon="film" title="Your shot plan isn’t ready yet">
            This page updates on its own when the plan is ready.
          </EmptyState>
        ) : null}
      </section>
    );
  }

  return <PlanReady projectId={projectId} project={project} plan={plan} ws={ws} />;
}

type Tab = 'shots' | 'chars' | 'locs' | 'versions';

/** The 409 `gates_failing` body lists the gates still blocking approval. */
function gateErrors(e: unknown): Array<{ label: string; detail: string | null }> {
  if (!(e instanceof ApiError) || e.code !== 'gates_failing') return [];
  const errors = (e.body as { errors?: unknown })?.errors;
  return Array.isArray(errors)
    ? errors
        .filter((x): x is { label: string; detail?: string } => typeof (x as { label?: unknown })?.label === 'string')
        .map((x) => ({ label: x.label, detail: x.detail ?? null }))
    : [];
}

function PlanReady({
  projectId,
  project,
  plan: latest,
  ws,
}: {
  projectId: string;
  project: ProjectView;
  plan: PlanView;
  ws: Workspace;
}) {
  const { queue } = useApp();
  const { toast, confirm, ask } = useOverlays();
  const [tab, setTab] = useState<Tab>('shots');
  const [viewing, setViewing] = useState<number | null>(null);
  const [editing, setEditing] = useState<string | null>(null);
  const [editError, setEditError] = useState<unknown>(null);
  const [writing, setWriting] = useState(false);
  const [decisionError, setDecisionError] = useState<unknown>(null);
  const [flash, setFlash] = useState<string | null>(null);
  const flashTimer = useRef<ReturnType<typeof setTimeout>>();
  useEffect(() => () => clearTimeout(flashTimer.current), []);

  // An older version is read-only; it is fetched only when picked.
  const old = useResource(
    viewing && viewing !== latest.version ? (signal) => planApi.version(projectId, viewing, { signal }) : null,
    [projectId, viewing, latest.version],
  );
  const plan = viewing && viewing !== latest.version ? old.data : latest;
  const viewingOld = viewing !== null && viewing !== latest.version;

  const locked = latest.status === 'locked' || isLocked(project.stage);
  const editable = !locked && !viewingOld && project.stage === 'PLAN_REVIEW' && latest.status === 'draft';
  const blockers = blockingGates(latest.gates);
  const failing = gateErrors(decisionError);

  const shotById = useMemo(() => {
    const m = new Map<string, { shot: Shot; scene: PlanSceneView }>();
    for (const sc of latest.scenes) for (const s of sc.scene?.shots ?? []) m.set(s.shotId, { shot: s, scene: sc });
    return m;
  }, [latest]);
  const current = editing ? shotById.get(editing) : undefined;

  const run = async <T,>(label: string, write: Parameters<typeof queue.enqueue<T>>[0]['run']) => {
    setWriting(true);
    try {
      return await queue.enqueue({ label, run: write });
    } finally {
      setWriting(false);
    }
  };

  const saveShot = async (shotId: string, changes: ShotPatchRequest['changes']) => {
    if (Object.keys(changes).length === 0) {
      setEditing(null);
      toast('No changes to save');
      return;
    }
    const body = ShotPatchRequest.safeParse({ planVersion: latest.version, changes });
    if (!body.success) {
      setEditError(
        new ApiError({
          status: 422,
          code: 'validation_failed',
          title: body.error.issues[0]?.message ?? 'Check the fields.',
        }),
      );
      return;
    }
    setEditError(null);
    try {
      const next = await run('your shot edit', ({ idempotencyKey, signal }) =>
        planApi.patchShot(projectId, shotId, body.data, { idempotencyKey, signal }),
      );
      ws.apply({ plan: next });
      ws.refresh(['project']);
      setEditing(null);
      setViewing(null);
      setFlash(shotId);
      clearTimeout(flashTimer.current);
      flashTimer.current = setTimeout(() => setFlash(null), FLASH_MS);
      requestAnimationFrame(() =>
        document.querySelector(`[data-shot="${shotId}"]`)?.scrollIntoView({ block: 'center', behavior: 'smooth' }),
      );
      const bad = blockingGates(next.gates)[0];
      toast(
        bad
          ? `Saved as version ${next.version}, but ${bad.label.toLowerCase()} now fails${bad.detail ? `: ${bad.detail}` : ''}`
          : `Saved as version ${next.version} · no AI cost`,
      );
    } catch (e) {
      if (isAbortError(e)) return;
      if (e instanceof ApiError && e.code === 'plan_locked') {
        ws.refresh();
        setEditing(null);
        toast('This plan is locked, so its shots can’t be changed.');
        return;
      }
      if (e instanceof ApiError && e.conflict) {
        ws.refresh(['plan']);
        setEditError(
          new ApiError({
            status: 409,
            code: e.code,
            title:
              'The plan changed since you opened this shot. We loaded the latest version; save again to keep your edit.',
          }),
        );
        return;
      }
      setEditError(e);
    }
  };

  const approve = async () => {
    const ok = await confirm({
      title: 'Approve and lock the plan?',
      text: `You’re approving all ${latest.stats.shots} shots in version ${latest.version}. Locking keeps the PDF identical to what you approved.`,
      ok: 'Approve & lock',
      icon: 'lock',
    });
    if (!ok) return;
    setDecisionError(null);
    try {
      const next = await run('your approval', ({ idempotencyKey, signal }) =>
        planApi.decide(projectId, { decision: 'approve', version: latest.version }, { idempotencyKey, signal }),
      );
      ws.apply({ project: next });
      ws.refresh();
      toast('Plan locked. Your PDF is being made.');
    } catch (e) {
      if (isAbortError(e)) return;
      if (e instanceof ApiError && e.conflict) ws.refresh();
      setDecisionError(e);
    }
  };

  const reject = async () => {
    const comment = await ask({
      title: 'Request changes to the plan',
      text: 'Say what to change. Only the affected scenes are rewritten; everything else stays as it is.',
      ok: 'Send',
      icon: 'chat',
      comment: {
        placeholder: 'e.g. Scene 3 should start with a wide shot of the sunset',
        label: 'What should change',
      },
    });
    if (!comment) return;
    setDecisionError(null);
    try {
      const next = await run('your change request', ({ idempotencyKey, signal }) =>
        planApi.decide(projectId, { decision: 'reject', version: latest.version, comment }, { idempotencyKey, signal }),
      );
      ws.apply({ project: next });
      ws.refresh();
      toast('Rewriting only the affected scenes with your note');
    } catch (e) {
      if (isAbortError(e)) return;
      if (e instanceof ApiError && e.conflict) ws.refresh();
      setDecisionError(e);
    }
  };

  const approveTitle = blockers.length
    ? `Fix first: ${blockers.map((g) => g.label).join(', ')}`
    : latest.needsRebuild
      ? 'The story or brief changed; request changes to rebuild the plan first'
      : undefined;

  return (
    <section id="screen-plan">
      <ProblemCallout project={project} ws={ws} />
      {locked && (
        <div className="locked-banner">
          <Icon name="lock" size={20} />
          <div>
            <b>Plan locked.</b> You approved version {latest.version}
            {latest.approvedAt
              ? ` on ${new Date(latest.approvedAt).toLocaleDateString(undefined, { dateStyle: 'medium' })}`
              : ''}
            .
          </div>
          <button
            type="button"
            className="btn btn-primary btn-sm"
            style={{ marginLeft: 'auto' }}
            onClick={() => navigate(paths.project(projectId, 'export'))}
          >
            Export PDF
          </button>
        </div>
      )}
      <div className="page-head" style={{ marginBottom: 14 }}>
        <div>
          <h1>Shot plan</h1>
          <p>Check every shot. Click any row to edit it. When you’re happy, approve to lock the plan.</p>
        </div>
        {!locked && (
          <div className="row">
            <button type="button" className="btn" disabled={writing || viewingOld} onClick={() => void reject()}>
              Request changes
            </button>
            <button
              type="button"
              className="btn btn-primary"
              disabled={
                writing || viewingOld || blockers.length > 0 || latest.needsRebuild || project.stage !== 'PLAN_REVIEW'
              }
              title={approveTitle}
              onClick={() => void approve()}
            >
              <Icon name="lock" size={16} />
              Approve &amp; lock
            </button>
          </div>
        )}
      </div>

      {latest.needsRebuild && (
        <div className="callout warn mt-8" role="alert">
          <Icon name="alert" size={16} />
          <span>
            Your story or brief changed after this plan was built, so it needs rebuilding. Use Request changes to
            rewrite the affected scenes.
          </span>
        </div>
      )}
      {failing.length > 0 ? (
        <div className="callout warn mt-8" role="alert">
          <Icon name="alert" size={16} />
          <span>
            <b>These checks must pass before you can approve:</b>{' '}
            {failing.map((g) => (g.detail ? `${g.label}: ${g.detail}` : g.label)).join(' · ')}
          </span>
        </div>
      ) : decisionError ? (
        <div className="mt-8">
          <InlineError error={decisionError} />
        </div>
      ) : null}
      {viewingOld && (
        <div className="callout mt-8">
          <Icon name="history" size={16} />
          <span style={{ flex: 1 }}>You’re viewing version {viewing}. Older versions are read-only.</span>
          <button type="button" className="btn btn-sm" onClick={() => setViewing(null)}>
            Back to version {latest.version}
          </button>
        </div>
      )}

      {!plan ? (
        old.error ? (
          <ErrorState error={old.error} onRetry={old.reload} />
        ) : (
          <LoadingState label={`Opening version ${viewing}…`} />
        )
      ) : (
        <PlanBody
          plan={plan}
          latestVersion={latest.latestVersion}
          tab={tab}
          setTab={setTab}
          editable={editable}
          locked={locked}
          flash={flash}
          projectId={projectId}
          onEdit={(id) => {
            setEditError(null);
            setEditing(id);
          }}
          onViewVersion={(v) => {
            setViewing(v === latest.version ? null : v);
            setTab('shots');
          }}
        />
      )}

      {editing && current && (
        <ShotEditor
          key={editing}
          plan={latest}
          shot={current.shot}
          sceneLabel={`${sceneId(current.scene.sceneNo)} · ${current.scene.title}`}
          range={{ min: project.config.shotMinSec, max: project.config.shotMaxSec }}
          saving={writing}
          error={editError}
          onSave={(changes) => void saveShot(editing, changes)}
          onClose={() => setEditing(null)}
        />
      )}
    </section>
  );
}

function Gates({ gates }: { gates: GateView[] }) {
  return (
    <div className="gates">
      {gates.map((g) => {
        // "Approved" is open until the creator approves; it is a step to take, not a failure.
        const waiting = !g.passed && g.id === 'approved';
        return (
          <span
            key={g.id}
            className={`gate${g.passed ? '' : waiting ? ' pending' : ' bad'}`}
            title={g.detail ?? undefined}
          >
            <Icon name={g.passed ? 'shield' : waiting ? 'clock' : 'alert'} size={14} />
            {g.label}
            {!g.passed && !waiting && g.detail ? `: ${g.detail}` : ''}
          </span>
        );
      })}
    </div>
  );
}

export function PlanBody({
  plan,
  latestVersion,
  tab,
  setTab,
  editable,
  locked,
  flash,
  projectId,
  onEdit,
  onViewVersion,
}: {
  plan: PlanView;
  latestVersion: number;
  tab: Tab;
  setTab: (t: Tab) => void;
  editable: boolean;
  locked: boolean;
  flash: string | null;
  projectId: string;
  onEdit: (shotId: string) => void;
  onViewVersion: (v: number) => void;
}) {
  const counts = useMemo(() => shotCounts(plan), [plan]);
  const tabs: Array<[Tab, string, 'film' | 'users' | 'pin' | 'history', number]> = [
    ['shots', 'Shots', 'film', plan.stats.shots],
    ['chars', 'Characters', 'users', plan.characters.length],
    ['locs', 'Locations', 'pin', plan.locations.length],
    ['versions', 'Versions', 'history', latestVersion],
  ];
  return (
    <>
      <div className="card plan-stats">
        {(
          [
            [plan.stats.scenes, 'Scenes'],
            [plan.stats.shots, 'Shots'],
            [plan.stats.dialogueLines, 'Dialogue lines'],
            [`${plan.stats.runningTimeSec} s`, 'Running time'],
            [`${plan.format.aspectRatio} · ${plan.format.fps}`, 'Format · fps'],
          ] as const
        ).map(([b, s]) => (
          <div key={s}>
            <b>{b}</b>
            <small>{s}</small>
          </div>
        ))}
      </div>
      <Gates gates={plan.gates} />

      {plan.continuity.length > 0 && (
        <>
          <div className="section-title">
            <h2>Raised for you</h2>
            <span className="count">
              {plan.continuity.length} continuity issue{plan.continuity.length === 1 ? '' : 's'}
            </span>
          </div>
          <div className="stack gap-12">
            {plan.continuity.map((c, i) => (
              <div className="card issue" key={i}>
                <div className="issue-top">
                  <span className="flag bad" style={{ marginBottom: 0 }}>
                    <Icon name="alert" size={11} />
                    Continuity
                  </span>
                  {c.shotIds.map((id) => (
                    <span className="chip mono" key={id}>
                      {id}
                    </span>
                  ))}
                </div>
                <p className="detail">{c.problem}</p>
                <div className="fix">
                  <Icon name="wand" size={14} />
                  <span>{c.suggestion}</span>
                </div>
              </div>
            ))}
          </div>
        </>
      )}

      <div className="tabs mt-16" role="tablist" aria-label="Shot plan">
        {tabs.map(([id, label, icon, n]) => (
          <button
            key={id}
            type="button"
            className="tab"
            role="tab"
            aria-selected={tab === id}
            aria-controls={`ptab-${id}`}
            onClick={() => setTab(id)}
          >
            <Icon name={icon} size={16} />
            {label}
            <span className="chip">{n}</span>
          </button>
        ))}
      </div>

      {tab === 'shots' && (
        <div id="ptab-shots" role="tabpanel">
          <div className="plan-toolbar">
            <div className="scene-jump">
              {plan.scenes.map((s) => (
                <button
                  key={s.sceneNo}
                  type="button"
                  className="btn btn-sm"
                  onClick={() =>
                    document
                      .getElementById(`scene-${sceneId(s.sceneNo)}`)
                      ?.scrollIntoView({ behavior: 'smooth', block: 'start' })
                  }
                >
                  {sceneId(s.sceneNo)} · {s.title}
                </button>
              ))}
            </div>
            <span className="hint" style={{ marginLeft: 'auto' }}>
              Dialogue is locked to your story <Icon name="lock" size={12} />
            </span>
          </div>
          {plan.scenes.map((sc) => (
            <SceneBlock
              key={sc.sceneNo}
              plan={plan}
              scene={sc}
              editable={editable}
              locked={locked}
              flash={flash}
              onEdit={onEdit}
            />
          ))}
        </div>
      )}

      {tab === 'chars' && (
        <div id="ptab-chars" role="tabpanel" className="ent-cards mt-16">
          {plan.characters.map((c, i) => (
            <div className="card ent-card" key={c.characterId}>
              <div className="top">
                <div className="face" style={{ background: FACE_COLORS[i % FACE_COLORS.length] }} aria-hidden="true">
                  {c.name.replace(/^The /, '').charAt(0)}
                </div>
                <div>
                  <h3>{c.name}</h3>
                  <span className="hint">{c.role}</span>
                </div>
                <span className="chip" style={{ marginLeft: 'auto' }}>
                  {counts.characters.get(c.characterId) ?? 0} shots
                </span>
              </div>
              <dl>
                <dt>Look</dt>
                <dd>{c.look}</dd>
                <dt>Personality &amp; voice</dt>
                <dd>{c.personalityAndVoice}</dd>
              </dl>
            </div>
          ))}
        </div>
      )}

      {tab === 'locs' && (
        <div id="ptab-locs" role="tabpanel" className="ent-cards mt-16">
          {plan.locations.map((l) => (
            <div className="card ent-card" key={l.locationId}>
              <div className="top">
                <div className="face" style={{ background: '#5f9b72' }} aria-hidden="true">
                  <Icon name="pin" size={20} />
                </div>
                <div>
                  <h3>{l.name}</h3>
                </div>
                <span className="chip" style={{ marginLeft: 'auto' }}>
                  {counts.locations.get(l.locationId) ?? 0} shots
                </span>
              </div>
              <p style={{ fontSize: 13 }}>{l.description}</p>
            </div>
          ))}
        </div>
      )}

      {tab === 'versions' && (
        <Versions
          projectId={projectId}
          latestVersion={latestVersion}
          shown={plan.version}
          locked={locked}
          onView={onViewVersion}
        />
      )}
    </>
  );
}

export function SceneBlock({
  plan,
  scene: sc,
  editable,
  locked,
  flash,
  onEdit,
}: {
  plan: PlanView;
  scene: PlanSceneView;
  editable: boolean;
  locked: boolean;
  flash: string | null;
  onEdit: (shotId: string) => void;
}) {
  const id = sceneId(sc.sceneNo);
  const chip = sceneChip(sc.status);
  const shots = sc.scene?.shots ?? [];
  const where = sc.locationIds.map((l) => locationName(plan, l)).join(' and ');
  return (
    <div className="card scene-block" id={`scene-${id}`}>
      <div className="scene-head">
        <h3>
          {id} · {sc.title}
        </h3>
        <span className="where">
          {where} · {sc.timeOfDay}
        </span>
        <div className="right">
          <span className="chip">
            {shots.length} shots · {sceneSeconds(sc)} s
          </span>
          <span className={`chip ${chip.tone}`}>
            {chip.tone === 'ok' && <Icon name="check" size={11} />}
            {chip.label}
          </span>
        </div>
      </div>
      {sc.problems.length > 0 && (
        <div className="callout warn" style={{ margin: '12px 18px' }} role="alert">
          <Icon name="alert" size={16} />
          <div>
            <b>{sc.status === 'needs_person' ? 'This scene needs you.' : 'Checks still failing.'}</b>{' '}
            {sc.problems.join(' ')}
          </div>
        </div>
      )}
      {shots.length > 0 && (
        <div className="shot-headrow" aria-hidden="true">
          <span>Shot</span>
          <span>Sec</span>
          <span>Framing · camera</span>
          <span>Characters · location</span>
          <span>What we see</span>
          <span>Dialogue</span>
          <span>Emotion</span>
          <span>Sound</span>
          <span />
        </div>
      )}
      {shots.length > 0 && (
        <div className={`shots${editable ? '' : ' is-locked'}`} role="table" aria-label={`${id} shots`}>
          {shots.map((sh) => {
            const lines = shotDialogue(plan, sh);
            return (
              <div
                key={sh.shotId}
                className={`shot${flash === sh.shotId ? ' flash' : ''}`}
                data-shot={sh.shotId}
                role="row"
                onClick={() => editable && !window.getSelection()?.toString() && onEdit(sh.shotId)}
              >
                <div className="c c-id" data-label="Shot" role="cell">
                  <span className="mono">{sh.shotId}</span>
                  {isEdited(plan, sh.shotId) && (
                    <span className="chip info badge">
                      <Icon name="edit" size={11} />
                      Edited
                    </span>
                  )}
                </div>
                <div className="c" data-label="Sec" role="cell">
                  {sh.durationSec}s
                </div>
                <div className="c" data-label="Framing · camera" role="cell">
                  <b style={{ fontWeight: 560 }}>{sh.framing}</b>
                  <span className="sub">{sh.camera}</span>
                </div>
                <div className="c" data-label="Characters · location" role="cell">
                  {sh.characterIds.map((c) => nameOf(plan, c)).join(', ')}
                  <span className="sub">{locationName(plan, sh.locationId)}</span>
                </div>
                <div className="c c-see" data-label="What we see" role="cell">
                  {sh.whatWeSee}
                </div>
                <div className="c c-dlg" data-label="Dialogue" role="cell">
                  {lines.length === 0 ? (
                    <span className="muted">None</span>
                  ) : (
                    lines.map((l) => (
                      <div key={l.lineIds.join()}>
                        <span className="spk">{l.speaker.toUpperCase()}</span> <q className="line">{l.text}</q>
                        <span className="delivery">{l.delivery}</span>
                      </div>
                    ))
                  )}
                </div>
                <div className="c" data-label="Emotion" role="cell">
                  {sh.emotion}
                </div>
                <div className="c" data-label="Sound" role="cell">
                  {sh.sound}
                </div>
                <div className="c c-act" role="cell">
                  <button
                    type="button"
                    className="icon-btn"
                    aria-label={editable ? `Edit ${sh.shotId}` : `${sh.shotId} is read-only`}
                    disabled={!editable}
                    onClick={(e) => {
                      e.stopPropagation();
                      onEdit(sh.shotId);
                    }}
                  >
                    <Icon name={locked || !editable ? 'lock' : 'edit'} size={16} />
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

/** The mock's Versions tab: pick a version to see what changed, field by field, and open it read-only. */
function Versions({
  projectId,
  latestVersion,
  shown,
  locked,
  onView,
}: {
  projectId: string;
  latestVersion: number;
  shown: number;
  locked: boolean;
  onView: (v: number) => void;
}) {
  const [selected, setSelected] = useState(shown);
  const pair = useResource(
    selected > 1
      ? (signal) =>
          Promise.all([
            planApi.version(projectId, selected - 1, { signal }),
            planApi.version(projectId, selected, { signal }),
          ])
      : null,
    [projectId, selected],
  );
  const changes = pair.data ? diffPlans(pair.data[0], pair.data[1]) : [];
  const versions = Array.from({ length: latestVersion }, (_, i) => latestVersion - i);

  return (
    <div id="ptab-versions" role="tabpanel" className="versions mt-16">
      <div className="card" style={{ overflow: 'hidden' }} role="listbox" aria-label="Plan versions">
        {versions.map((v) => (
          <button
            key={v}
            type="button"
            className="ver"
            role="option"
            aria-selected={v === selected}
            onClick={() => setSelected(v)}
          >
            <b>
              Version {v}
              {v === latestVersion ? ' · current' : ''}
              {locked && v === latestVersion ? ' · locked' : ''}
            </b>
            <span>{v === 1 ? 'Generated' : 'Your edit'}</span>
          </button>
        ))}
      </div>
      <div className="card">
        {selected === 1 ? (
          <div className="empty">
            <div className="ill">
              <Icon name="sparkle" size={26} />
            </div>
            <h3>Version 1 was generated</h3>
            <p>Built from your approved story and intent. Later versions show each change here, field by field.</p>
          </div>
        ) : pair.error ? (
          <ErrorState error={pair.error} onRetry={pair.reload} />
        ) : !pair.data ? (
          <LoadingState label={`Comparing version ${selected} with version ${selected - 1}…`} />
        ) : (
          <>
            <div className="pad" style={{ paddingBottom: 8 }}>
              <h3>What changed in version {selected}</h3>
              <p className="hint">Compared with version {selected - 1}</p>
            </div>
            {changes.length === 0 ? (
              <p className="pad hint">No shot fields changed in this version.</p>
            ) : (
              changes.map((c) => (
                <div className="diff-item" key={c.shotId}>
                  <span className="mono" style={{ fontWeight: 600 }}>
                    {c.shotId}
                  </span>
                  {c.fields.map((f, i) => (
                    <div className="diff-line" key={i}>
                      <span>{f.label}</span>
                      <span>
                        <del>{f.from}</del> <ins>{f.to}</ins>
                      </span>
                    </div>
                  ))}
                </div>
              ))
            )}
          </>
        )}
        <div className="pad" style={{ paddingTop: 8 }}>
          <button type="button" className="btn btn-sm" disabled={selected === shown} onClick={() => onView(selected)}>
            {selected === latestVersion ? 'Show the current version' : `View version ${selected} (read-only)`}
          </button>
        </div>
      </div>
    </div>
  );
}
