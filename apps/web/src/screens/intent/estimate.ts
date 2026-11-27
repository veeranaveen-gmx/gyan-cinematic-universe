import type { PlanEstimate } from '@gcu/shared';

function usd(n: number): string {
  return `$${n < 0.01 ? n.toFixed(3) : n.toFixed(2)}`;
}

/** "about 17 shots · about $0.07 · about 30 s", the one-line summary of what building the plan will take. */
export function estimateLine(e: PlanEstimate): string {
  return [
    `about ${e.shots} shot${e.shots === 1 ? '' : 's'}`,
    e.usd == null ? null : `about ${usd(e.usd)}`,
    `about ${Math.max(1, Math.round(e.seconds))} s`,
  ]
    .filter(Boolean)
    .join(' · ');
}

/** The confirm dialog's text before the expensive step, worded like the mock. */
export function buildPlanConfirmText(e: PlanEstimate): string {
  const price = e.usd == null ? ' The cost can’t be estimated until the planner model has a price in Settings.' : '';
  return `This is the expensive step: ${estimateLine(e)}.${price} You can edit every shot afterwards.`;
}
