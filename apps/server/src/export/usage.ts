import { USAGE_CSV_COLUMNS, type PlanView, type UsageReport, type UsageRowView } from '@gcu/shared';

export interface UsageEventRow {
  createdAt: Date;
  shotId: string | null;
  step: string;
  modelId: string;
  inputTokens: number;
  outputTokens: number;
  images: number;
  gpuSeconds: number;
  costUsd: number;
  note: string;
}

export interface CodeStep {
  at: Date;
  step: string;
  note: string;
}

const round = (n: number) => Math.round(n * 1e6) / 1e6;

/** "2026-11-28 10:02:03" in the creator's time zone (KICKOFF.md section 6: times in the usage log use it). */
export function formatTime(at: Date, timeZone: string): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(at);
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? '';
  return `${get('year')}-${get('month')}-${get('day')} ${get('hour')}:${get('minute')}:${get('second')}`;
}

/**
 * The usage log with cost per shot (KICKOFF.md section 7): a shot's direct cost plus an even share of its scene's
 * scene-level calls (shot ranges like S01_SH01-S01_SH07) and of the project-level calls (no shot).
 */
export function usageReport(
  events: UsageEventRow[],
  codeSteps: CodeStep[],
  plan: PlanView | null,
  timeZone: string,
): UsageReport {
  const modelRows: Array<UsageRowView & { at: number }> = events.map((e) => ({
    at: e.createdAt.getTime(),
    time: formatTime(e.createdAt, timeZone),
    shotId: e.shotId,
    step: e.step,
    model: e.modelId,
    inputTokens: e.inputTokens,
    outputTokens: e.outputTokens,
    images: e.images,
    gpuSeconds: e.gpuSeconds,
    costUsd: round(e.costUsd),
    note: e.note,
    code: false,
  }));
  const codeRows = codeSteps.map((c) => ({
    at: c.at.getTime(),
    time: formatTime(c.at, timeZone),
    shotId: null,
    step: c.step,
    model: 'code',
    inputTokens: 0,
    outputTokens: 0,
    images: 0,
    gpuSeconds: 0,
    costUsd: 0,
    note: c.note,
    code: true,
  }));
  const rows = [...modelRows, ...codeRows].sort((a, b) => a.at - b.at).map(({ at: _at, ...r }) => r);

  const shots = (plan?.scenes ?? []).flatMap((s) => s.scene?.shots.map((sh) => sh.shotId) ?? []);
  const shotSet = new Set(shots);
  const perShot = new Map(shots.map((id) => [id, 0]));
  let projectLevel = 0;
  for (const e of modelRows) {
    if (e.shotId && shotSet.has(e.shotId)) {
      perShot.set(e.shotId, (perShot.get(e.shotId) ?? 0) + e.costUsd);
      continue;
    }
    const scene = e.shotId ? /^(S\d{2})_SH\d{2}/.exec(e.shotId)?.[1] : null;
    const sceneShots = scene ? shots.filter((id) => id.startsWith(`${scene}_`)) : [];
    if (sceneShots.length) {
      for (const id of sceneShots) perShot.set(id, (perShot.get(id) ?? 0) + e.costUsd / sceneShots.length);
    } else {
      projectLevel += e.costUsd;
    }
  }
  if (shots.length) for (const id of shots) perShot.set(id, (perShot.get(id) ?? 0) + projectLevel / shots.length);

  const total = modelRows.reduce((n, r) => n + r.costUsd, 0);
  return {
    rows,
    totals: {
      costUsd: round(total),
      inputTokens: modelRows.reduce((n, r) => n + r.inputTokens, 0),
      outputTokens: modelRows.reduce((n, r) => n + r.outputTokens, 0),
      calls: modelRows.length,
      shots: shots.length,
      costPerShot: shots.length ? round(total / shots.length) : null,
      unpriced: modelRows.some((r) => r.note.includes('unpriced')),
    },
    perShot: shots.map((shotId) => ({ shotId, costUsd: round(perShot.get(shotId) ?? 0) })),
  };
}

function cell(value: string | number | null): string {
  const s = value === null ? '' : String(value);
  // Quote fields with separators, quotes or a leading formula character (CSV injection in spreadsheets).
  const safe = /^[=+\-@\t\r]/.test(s) ? `'${s}` : s;
  return /[",\r\n]/.test(safe) || safe !== s ? `"${safe.replace(/"/g, '""')}"` : safe;
}

/** The brief's CSV columns, in order, then a total row. */
export function usageCsv(report: UsageReport): string {
  const lines = [USAGE_CSV_COLUMNS.join(',')];
  for (const r of report.rows) {
    lines.push(
      [
        r.time,
        r.shotId,
        r.step,
        r.model,
        r.inputTokens,
        r.outputTokens,
        r.images,
        r.gpuSeconds,
        r.costUsd.toFixed(6),
        r.note,
      ]
        .map(cell)
        .join(','),
    );
  }
  const t = report.totals;
  const perShot = t.costPerShot === null ? 'no shots yet' : `${t.shots} shots · $${t.costPerShot.toFixed(6)} per shot`;
  lines.push(
    [
      '',
      '',
      'TOTAL',
      '',
      t.inputTokens,
      t.outputTokens,
      report.rows.reduce((n, r) => n + r.images, 0),
      report.rows.reduce((n, r) => n + r.gpuSeconds, 0),
      t.costUsd.toFixed(6),
      `${perShot}${t.unpriced ? ' · some calls unpriced' : ''}`,
    ]
      .map(cell)
      .join(','),
  );
  return `${lines.join('\r\n')}\r\n`;
}

export function perShotCsv(report: UsageReport): string {
  const lines = ['shot_id,cost_usd', ...report.perShot.map((s) => `${s.shotId},${s.costUsd.toFixed(6)}`)];
  lines.push(`TOTAL,${report.totals.costUsd.toFixed(6)}`);
  return `${lines.join('\r\n')}\r\n`;
}
