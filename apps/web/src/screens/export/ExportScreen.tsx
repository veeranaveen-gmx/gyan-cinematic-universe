import type { DocumentView, PlanView, ProjectView, UsageReport } from '@gcu/shared';
import { useEffect, useRef, useState } from 'react';
import { exportApi } from '../../api/endpoints';
import { describeError } from '../../api/problem';
import { Icon, Typing } from '../../components/Icon';
import { useOverlays } from '../../components/Overlays';
import { EmptyState, ErrorState, LoadingState } from '../../components/States';
import { formatBytes, money } from '../../lib/format';
import { navigate, paths } from '../../router';
import { useApp } from '../../state/AppContext';
import { reachedStep } from '../../state/stages';
import { useProjectWorkspace, type Workspace } from '../../state/useProjectWorkspace';
import { BackHome, ProblemCallout } from '../common';
import { usageFooter } from '../plan/planModel';
import { useProjectHeader } from '../ProjectRoutes';
import { PaperPreview } from './PaperPreview';
import { NextStepCard } from '../../components/NextStep';

/** Presigned links last 15 minutes; refetch a little early so a click never hands out an expired one. */
const LINK_FRESH_MS = 10 * 60_000;

export function ExportScreen({ projectId }: { projectId: string }) {
  const ws = useProjectWorkspace(projectId, 'export');
  const { budget } = useApp();
  const { toast } = useOverlays();
  const project = ws.project.data;
  useProjectHeader(project, 'export');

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
  if (!project) return <LoadingState label="Opening your export…" />;

  if (reachedStep(project.stage, project.approvedStoryVersion) < 4) {
    return (
      <section id="screen-export">
        <EmptyState
          icon="lock"
          title="Lock your plan to export"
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
          Approve the shot plan first. Approval locks it, so the PDF always matches what you signed off.
        </EmptyState>
      </section>
    );
  }

  const plan = ws.plan.data;
  if (ws.plan.error && plan === undefined) {
    return <ErrorState error={ws.plan.error} onRetry={() => ws.refresh(['plan'])} actions={<BackHome />} />;
  }
  if (plan === undefined) return <LoadingState label="Opening your export…" />;
  if (plan === null) {
    return (
      <ErrorState
        error={null}
        title="We couldn’t find the locked plan"
        onRetry={() => ws.refresh(['plan'])}
        actions={<BackHome />}
      />
    );
  }
  return <ExportReady projectId={projectId} project={project} plan={plan} ws={ws} />;
}

function ExportReady({
  projectId,
  project,
  plan,
  ws,
}: {
  projectId: string;
  project: ProjectView;
  plan: PlanView;
  ws: Workspace;
}) {
  const doc = ws.document.data;
  const usage = ws.usage.data;

  return (
    <section id="screen-export">
      <ProblemCallout project={project} ws={ws} />
      <div className="page-head">
        <div>
          <h1>Export</h1>
          <p>
            {doc ? (
              <>
                Your Shot Planner is ready. It matches locked version <b>{doc.planVersion}</b> exactly.
              </>
            ) : (
              <>
                Your PDF is being made from locked version <b>{plan.version}</b>.
              </>
            )}
          </p>
        </div>
      </div>
      <NextStepCard projectId={projectId} from="export" done={!!doc} />
      <div className="export-layout">
        <div>
          <PaperPreview plan={plan} />
        </div>
        <aside className="sticky-side">
          <DocumentCard projectId={projectId} project={project} doc={doc} error={ws.document.error} ws={ws} />
          <CostCard usage={usage} error={ws.usage.error} onRetry={() => ws.refresh(['usage'])} />
        </aside>
      </div>
      <UsageLog projectId={projectId} usage={usage} error={ws.usage.error} onRetry={() => ws.refresh(['usage'])} />
    </section>
  );
}

function DocumentCard({
  projectId,
  project,
  doc,
  error,
  ws,
}: {
  projectId: string;
  project: ProjectView;
  doc: DocumentView | null | undefined;
  error: unknown;
  ws: Workspace;
}) {
  const { toast } = useOverlays();
  const fetchedAt = useRef(0);
  const [busy, setBusy] = useState<'download' | 'copy' | null>(null);
  useEffect(() => {
    if (doc) fetchedAt.current = Date.now();
  }, [doc]);

  /** The current link, refetched when it is close to expiring. */
  const freshUrl = async (force: boolean): Promise<string> => {
    if (doc && !force && Date.now() - fetchedAt.current < LINK_FRESH_MS) return doc.url;
    const next = await exportApi.document(projectId);
    ws.apply({ document: next });
    fetchedAt.current = Date.now();
    return next.url;
  };

  const download = async () => {
    // Open the tab now, inside the click, so a popup blocker doesn't stop it after the await.
    const tab = window.open('', '_blank');
    setBusy('download');
    try {
      const url = await freshUrl(false);
      if (tab) {
        tab.opener = null;
        tab.location.href = url;
      } else window.location.assign(url);
    } catch (e) {
      tab?.close();
      toast(describeError(e));
    } finally {
      setBusy(null);
    }
  };

  const copy = async () => {
    setBusy('copy');
    try {
      const url = await freshUrl(true);
      await navigator.clipboard.writeText(url);
      toast('Share link copied. It expires in 15 minutes.');
    } catch (e) {
      toast(
        e instanceof Error && e.name === 'NotAllowedError'
          ? 'Your browser blocked copying. Try again.'
          : describeError(e),
      );
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className="card pad">
      {doc ? (
        <div className="file">
          <div className="fi pdf">
            <Icon name="file" />
          </div>
          <div className="grow">
            <b>{doc.fileName}</b>
            <span>
              {doc.pageCount} pages · {doc.paper} · {formatBytes(doc.sizeBytes)}
            </span>
          </div>
        </div>
      ) : error ? (
        <p className="hint bad" role="alert">
          {describeError(error)}
        </p>
      ) : (
        <div className="file" role="status">
          <div className="fi pdf">
            <Icon name="file" />
          </div>
          <div className="grow">
            <b>Making your PDF…</b>
            <span className="row" style={{ gap: 8 }}>
              <Typing />
              {project.stage === 'RENDERING' ? 'Laying out the pages' : 'Waiting to start'}
            </span>
          </div>
        </div>
      )}
      <button
        type="button"
        className="btn btn-primary btn-lg mt-12"
        style={{ width: '100%' }}
        disabled={!doc || busy !== null}
        onClick={() => void download()}
      >
        <Icon name="download" />
        {busy === 'download' ? 'Preparing…' : 'Download PDF'}
      </button>
      <div className="row mt-8">
        <button
          type="button"
          className="btn btn-sm"
          style={{ flex: 1 }}
          disabled={!doc || busy !== null}
          onClick={() => void copy()}
        >
          <Icon name="link" size={14} />
          Copy share link
        </button>
        <a className="btn btn-sm" style={{ flex: 1 }} href={exportApi.usageCsvUrl(projectId)} download>
          <Icon name="download" size={14} />
          Usage CSV
        </a>
      </div>
      <a
        className="btn btn-sm btn-ghost mt-8"
        style={{ width: '100%' }}
        href={exportApi.perShotCsvUrl(projectId)}
        download
      >
        <Icon name="download" size={14} />
        Cost per shot (CSV)
      </a>
    </div>
  );
}

function CostCard({ usage, error, onRetry }: { usage: UsageReport | undefined; error: unknown; onRetry: () => void }) {
  if (!usage) {
    return (
      <div className="card pad">
        <h3>Cost of this plan</h3>
        {error ? (
          <p className="hint bad mt-8" role="alert">
            {describeError(error)}{' '}
            <button type="button" className="link-btn" onClick={onRetry}>
              Try again
            </button>
          </p>
        ) : (
          <p className="hint mt-8">Loading the usage log…</p>
        )}
      </div>
    );
  }
  const f = usageFooter(usage);
  const k = (n: number) => `${(n / 1000).toFixed(1)}k`;
  return (
    <div className="card pad">
      <div className="row between">
        <h3>Cost of this plan</h3>
        {usage.totals.unpriced && (
          <button
            type="button"
            className="chip warn"
            style={{ cursor: 'pointer' }}
            title="Some model calls had no price set, so the total is a lower bound. Set prices in Settings."
            onClick={() => navigate(paths.settings('providers'))}
          >
            <Icon name="alert" size={11} />
            Some calls unpriced
          </button>
        )}
      </div>
      <div className="big-num mt-8">{money(f.costUsd, 3)}</div>
      <p className="hint">for the whole story, all steps included</p>
      <div className="cost-grid mt-12">
        <div className="c">
          <small>Per shot</small>
          <b>{f.costPerShot == null ? '—' : money(f.costPerShot, 4)}</b>
        </div>
        <div className="c">
          <small>Model calls</small>
          <b>{f.calls}</b>
        </div>
        <div className="c">
          <small>Tokens in / out</small>
          <b>
            {k(f.inputTokens)} / {k(f.outputTokens)}
          </b>
        </div>
        <div className="c">
          <small>Steps at $0 (code)</small>
          <b>{f.codeSteps}</b>
        </div>
      </div>
    </div>
  );
}

function UsageLog({
  projectId,
  usage,
  error,
  onRetry,
}: {
  projectId: string;
  usage: UsageReport | undefined;
  error: unknown;
  onRetry: () => void;
}) {
  const f = usage ? usageFooter(usage) : null;
  return (
    <div className="card mt-24" style={{ overflow: 'hidden' }}>
      <div className="row between pad" style={{ paddingBottom: 12 }}>
        <div>
          <h3>Usage log</h3>
          <p className="hint">Every model call, tagged with the shot it was for. Same columns as the judges’ CSV.</p>
        </div>
        <a className="btn btn-sm" href={exportApi.usageCsvUrl(projectId)} download>
          <Icon name="download" size={14} />
          CSV
        </a>
      </div>
      {!usage || !f ? (
        error ? (
          <p className="pad hint bad" role="alert">
            {describeError(error)}{' '}
            <button type="button" className="link-btn" onClick={onRetry}>
              Try again
            </button>
          </p>
        ) : (
          <p className="pad hint">Loading the usage log…</p>
        )
      ) : (
        <div className="table-wrap">
          <table className="usage-table">
            <thead>
              <tr>
                <th>Time</th>
                <th>Shot ID</th>
                <th>Step</th>
                <th>Model</th>
                <th className="num">Input tokens</th>
                <th className="num">Output tokens</th>
                <th className="num">Images</th>
                <th className="num">GPU s</th>
                <th className="num">Cost (USD)</th>
                <th>Note</th>
              </tr>
            </thead>
            <tbody>
              {usage.rows.length === 0 ? (
                <tr>
                  <td colSpan={10} className="muted">
                    No model calls yet.
                  </td>
                </tr>
              ) : (
                usage.rows.map((r, i) => (
                  <tr key={i} className={r.code ? 'code' : undefined}>
                    <td>{r.time}</td>
                    <td className="mono">{r.shotId ?? '—'}</td>
                    <td>{r.step}</td>
                    <td>{r.model}</td>
                    <td className="num">{r.inputTokens.toLocaleString()}</td>
                    <td className="num">{r.outputTokens.toLocaleString()}</td>
                    <td className="num">{r.images}</td>
                    <td className="num">{r.gpuSeconds}</td>
                    <td className="num">{r.costUsd.toFixed(3)}</td>
                    <td className="muted">{r.code ? 'no model, $0' : r.note}</td>
                  </tr>
                ))
              )}
            </tbody>
            <tfoot>
              <tr>
                <td colSpan={4}>
                  Total · {f.shots} shots
                  {f.costPerShot == null ? '' : ` · ${money(f.costPerShot, 4)} per shot`}
                </td>
                <td className="num">{f.inputTokens.toLocaleString()}</td>
                <td className="num">{f.outputTokens.toLocaleString()}</td>
                <td className="num">{f.images}</td>
                <td className="num">{f.gpuSeconds}</td>
                <td className="num">{f.costUsd.toFixed(3)}</td>
                <td />
              </tr>
            </tfoot>
          </table>
        </div>
      )}
    </div>
  );
}
