import type { PlanView, ProjectStage } from '@gcu/shared';
import { Icon } from '../../components/Icon';

const STEPS = [
  'Planning scenes and timing',
  'Writing shots for every scene at the same time',
  'Checking every field and dialogue line',
  'Checking continuity across scenes',
];

/** Which build step is running, from the stage (the plan job's own phases). */
function activeStep(stage: ProjectStage): number {
  if (stage === 'PLANNING') return 0;
  if (stage === 'WRITING_SHOTS') return 1;
  if (stage === 'VALIDATING') return 2;
  return 4;
}

/** Overall progress: planning is the first tenth, writing scenes the bulk, checking the rest. */
export function buildPercent(stage: ProjectStage, progress: { done: number; total: number } | null): number {
  if (stage === 'PLANNING') return 5;
  if (stage === 'WRITING_SHOTS') {
    const share = progress && progress.total > 0 ? progress.done / progress.total : 0;
    return Math.round(10 + share * 70);
  }
  if (stage === 'VALIDATING') return 88;
  return 100;
}

/** The mock's "Building your shot plan" card, with real progress from the plan and SSE `scene.progress`. */
export function BuildCard({
  stage,
  plan,
  progress,
  live,
}: {
  stage: ProjectStage;
  plan: PlanView | null;
  progress: { done: number; total: number } | null;
  live: boolean;
}) {
  const at = activeStep(stage);
  const pct = buildPercent(stage, progress ?? plan?.building ?? null);
  return (
    <div className="card gen" role="status" aria-live="polite">
      <div className="row gap-12">
        <div
          className="ill"
          style={{
            width: 44,
            height: 44,
            borderRadius: 12,
            background: 'var(--accent-soft)',
            color: 'var(--accent-strong)',
            display: 'grid',
            placeItems: 'center',
            flex: 'none',
          }}
        >
          <Icon name="sparkle" />
        </div>
        <div>
          <h2>Building your shot plan</h2>
          <p className="hint">You can leave this page; your plan will be here when it’s ready.</p>
        </div>
      </div>
      <div
        className="progress"
        role="progressbar"
        aria-label="Shot plan progress"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={pct}
      >
        <i style={{ width: `${pct}%` }} />
      </div>
      <div className="gen-steps">
        {STEPS.map((label, k) => (
          <div key={label} className={`gen-step ${k < at ? 'done' : k === at ? 'active' : ''}`}>
            <span className="ind">{k < at && <Icon name="check" size={13} />}</span>
            {label}
          </div>
        ))}
      </div>
      {plan && plan.scenes.length > 0 && (
        <div className="scene-progress">
          {plan.scenes.map((s) => {
            const id = `S${String(s.sceneNo).padStart(2, '0')}`;
            const done = s.status === 'valid';
            const failed = s.status === 'invalid' || s.status === 'needs_person';
            const width = done ? 100 : s.status === 'writing' ? 50 : failed ? 100 : 0;
            const label = done
              ? `${s.scene?.shots.length ?? 0} shots ✓`
              : failed
                ? 'needs you'
                : s.status === 'writing'
                  ? 'writing…'
                  : 'queued';
            return (
              <div key={s.sceneNo} className={`sp${done ? ' ok' : failed ? ' bad' : ''}`}>
                <div className="row between">
                  <b>{id}</b>
                  <span className="hint">{label}</span>
                </div>
                <div className="bar">
                  <i style={{ width: `${width}%` }} />
                </div>
              </div>
            );
          })}
        </div>
      )}
      {!live && <p className="hint mt-16">Reconnecting to live updates… we’ll keep checking in the meantime.</p>}
    </div>
  );
}
