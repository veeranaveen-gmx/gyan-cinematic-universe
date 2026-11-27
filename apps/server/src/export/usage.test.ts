import { describe, expect, it } from 'vitest';
import { fixtureView } from './pdf.test.js';
import { formatTime, perShotCsv, usageCsv, usageReport, type UsageEventRow } from './usage.js';

const at = new Date('2026-11-28T04:30:00.000Z');
const event = (over: Partial<UsageEventRow>): UsageEventRow => ({
  createdAt: at,
  shotId: null,
  step: 'story_turn',
  modelId: 'gpt-6.2-sol',
  inputTokens: 100,
  outputTokens: 50,
  images: 0,
  gpuSeconds: 0,
  costUsd: 0,
  note: '',
  ...over,
});

describe('usage report', () => {
  const plan = fixtureView();
  const report = usageReport(
    [
      event({ costUsd: 1.7 }), // project-level: shared by all 17 shots
      event({ step: 'write_scene', shotId: 'S01_SH01-S01_SH07', costUsd: 0.7 }), // scene 1: 7 shots
      event({ step: 'edit_shot', shotId: 'S02_SH01', costUsd: 0.05 }),
    ],
    [{ at: new Date(at.getTime() + 1000), step: 'render_pdf', note: 'rendered in code' }],
    plan,
    'Asia/Kolkata',
  );

  it('allocates direct, scene-level and project-level costs to shots, summing to the total', () => {
    const byShot = Object.fromEntries(report.perShot.map((s) => [s.shotId, s.costUsd]));
    expect(byShot.S01_SH01).toBeCloseTo(0.1 + 0.1);
    expect(byShot.S02_SH01).toBeCloseTo(0.1 + 0.05);
    expect(byShot.S03_SH01).toBeCloseTo(0.1);
    expect(report.perShot.reduce((n, s) => n + s.costUsd, 0)).toBeCloseTo(report.totals.costUsd);
    expect(report.totals).toMatchObject({ shots: 17, calls: 3, costPerShot: 0.144118 });
  });

  it('lists code steps at zero cost and uses the creator time zone', () => {
    expect(report.rows.at(-1)).toMatchObject({
      step: 'render_pdf',
      model: 'code',
      costUsd: 0,
      code: true,
      time: '2026-11-28 10:00:01',
    });
    expect(formatTime(at, 'UTC')).toBe('2026-11-28 04:30:00');
  });

  it("writes the brief's CSV columns, a total row and safe cells", () => {
    const csv = usageCsv({
      ...report,
      rows: [...report.rows, { ...report.rows[0]!, note: '=HYPERLINK("x"), "quoted"' }],
    });
    const lines = csv.trim().split('\r\n');
    expect(lines[0]).toBe('time,shot_id,step,model,input_tokens,output_tokens,images,gpu_seconds,cost_usd,note');
    expect(lines.at(-2)).toContain(`"'=HYPERLINK(""x""), ""quoted"""`);
    expect(lines.at(-1)).toMatch(/^,,TOTAL,,300,150,0,0,2\.450000,17 shots · \$0\.144118 per shot$/);
    expect(perShotCsv(report).trim().split('\r\n').at(-1)).toBe('TOTAL,2.450000');
  });
});
