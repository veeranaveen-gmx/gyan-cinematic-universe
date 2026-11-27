import type { GateView, PlanSceneView, PlanView, Shot, UsageReport } from '@gcu/shared';

/**
 * Joins a shot's ledger spans into one spoken line, as the PDF does. A dialogue tag can split one sentence into
 * several spans ("Lies cost us all, Theo," … "Don't do it again."); a span ending in "," becomes "." when it is the
 * last span or the next one starts a new sentence (a capital letter).
 */
export function joinDialogue(parts: readonly string[]): string {
  return parts
    .map((raw, i) => {
      const part = raw.trim();
      const next = parts[i + 1]?.trim().replace(/^[“"'‘(]+/, '');
      const endsSentence = next === undefined || /^\p{Lu}/u.test(next);
      return part.endsWith(',') && endsSentence ? `${part.slice(0, -1)}.` : part;
    })
    .filter(Boolean)
    .join(' ');
}

export interface DialogueView {
  speaker: string;
  text: string;
  delivery: string;
  lineIds: string[];
}

export function nameOf(plan: Pick<PlanView, 'characters'>, characterId: string): string {
  return plan.characters.find((c) => c.characterId === characterId)?.name ?? characterId;
}

export function locationName(plan: Pick<PlanView, 'locations'>, locationId: string): string {
  return plan.locations.find((l) => l.locationId === locationId)?.name ?? locationId;
}

/** A shot's dialogue entries, with the text taken from the ledger (never retyped). */
export function shotDialogue(plan: Pick<PlanView, 'characters' | 'dialogue'>, shot: Shot): DialogueView[] {
  return shot.dialogue.map((d) => ({
    speaker: nameOf(plan, d.speakerId),
    text: joinDialogue(d.lineIds.map((id) => plan.dialogue[id]?.text ?? '')),
    delivery: d.delivery,
    lineIds: d.lineIds,
  }));
}

/** Gates that block approval. "Approved" is the result of approving, so it never blocks it. */
export function blockingGates(gates: readonly GateView[]): GateView[] {
  return gates.filter((g) => !g.passed && g.id !== 'approved');
}

export function isEdited(plan: Pick<PlanView, 'editedShotIds'>, shotId: string): boolean {
  return plan.editedShotIds.includes(shotId);
}

export type SceneChip = { label: string; tone: 'ok' | 'info' | 'warn' | 'bad' | '' };

export function sceneChip(status: PlanSceneView['status']): SceneChip {
  switch (status) {
    case 'valid':
      return { label: 'Checked', tone: 'ok' };
    case 'writing':
      return { label: 'Writing…', tone: 'info' };
    case 'pending':
      return { label: 'Queued', tone: '' };
    case 'invalid':
      return { label: 'Failed checks', tone: 'warn' };
    case 'needs_person':
      return { label: 'Needs you', tone: 'bad' };
  }
}

export function sceneSeconds(scene: PlanSceneView): number {
  return scene.scene?.shots.reduce((t, s) => t + s.durationSec, 0) ?? 0;
}

export function shotCounts(plan: PlanView): { characters: Map<string, number>; locations: Map<string, number> } {
  const characters = new Map<string, number>();
  const locations = new Map<string, number>();
  for (const s of plan.scenes.flatMap((sc) => sc.scene?.shots ?? [])) {
    s.characterIds.forEach((id) => characters.set(id, (characters.get(id) ?? 0) + 1));
    locations.set(s.locationId, (locations.get(s.locationId) ?? 0) + 1);
  }
  return { characters, locations };
}

export interface FieldChange {
  label: string;
  from: string;
  to: string;
}

/** What changed, field by field, between two versions of the plan (the mock's Versions tab). */
export function diffPlans(older: PlanView, newer: PlanView): Array<{ shotId: string; fields: FieldChange[] }> {
  const before = new Map(older.scenes.flatMap((sc) => sc.scene?.shots ?? []).map((s) => [s.shotId, s]));
  const out: Array<{ shotId: string; fields: FieldChange[] }> = [];
  for (const shot of newer.scenes.flatMap((sc) => sc.scene?.shots ?? [])) {
    const prev = before.get(shot.shotId);
    if (!prev) {
      out.push({ shotId: shot.shotId, fields: [{ label: 'Shot', from: '—', to: 'Added' }] });
      continue;
    }
    const names = (ids: string[]) => ids.map((id) => nameOf(newer, id)).join(', ');
    const fields: FieldChange[] = [];
    const add = (label: string, from: string, to: string) => from !== to && fields.push({ label, from, to });
    add('Duration', `${prev.durationSec} s`, `${shot.durationSec} s`);
    add('Framing', prev.framing, shot.framing);
    add('Camera', prev.camera, shot.camera);
    add('Characters', names(prev.characterIds), names(shot.characterIds));
    add('Location', locationName(older, prev.locationId), locationName(newer, shot.locationId));
    add('What we see', prev.whatWeSee, shot.whatWeSee);
    add('Emotion', prev.emotion, shot.emotion);
    add('Sound', prev.sound, shot.sound);
    shot.dialogue.forEach((d, i) => add('Delivery', prev.dialogue[i]?.delivery ?? '', d.delivery));
    if (fields.length) out.push({ shotId: shot.shotId, fields });
  }
  return out;
}

export interface UsageFooter {
  inputTokens: number;
  outputTokens: number;
  images: number;
  gpuSeconds: number;
  costUsd: number;
  shots: number;
  costPerShot: number | null;
  /** Rows done by code at $0 ("Steps at $0 (code)"). */
  codeSteps: number;
  calls: number;
}

/** The usage table's footer, summed from the rows shown, so the footer always matches the table. */
export function usageFooter(report: UsageReport): UsageFooter {
  const sum = (f: (r: UsageReport['rows'][number]) => number) => report.rows.reduce((t, r) => t + f(r), 0);
  const costUsd = round6(sum((r) => r.costUsd));
  const shots = report.totals.shots;
  return {
    inputTokens: sum((r) => r.inputTokens),
    outputTokens: sum((r) => r.outputTokens),
    images: sum((r) => r.images),
    gpuSeconds: round6(sum((r) => r.gpuSeconds)),
    costUsd,
    shots,
    costPerShot: shots > 0 ? costUsd / shots : null,
    codeSteps: report.rows.filter((r) => r.code).length,
    calls: report.rows.filter((r) => !r.code).length,
  };
}

/** Avoids float noise like 0.30000000000000004 in money sums. */
function round6(n: number): number {
  return Math.round(n * 1e6) / 1e6;
}
