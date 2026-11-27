import type { DiffOp } from '@gcu/shared';

/** Joins neighbouring ops of the same kind so a run of removed words reads as one struck-through phrase. */
export function mergeOps(ops: readonly DiffOp[]): DiffOp[] {
  const out: DiffOp[] = [];
  for (const op of ops) {
    if (!op.text) continue;
    const last = out[out.length - 1];
    if (last && last.op === op.op) last.text += op.text;
    else out.push({ op: op.op, text: op.text });
  }
  return out;
}

export function hasChanges(ops: readonly DiffOp[]): boolean {
  return ops.some((o) => o.op !== 'equal' && o.text.trim().length > 0);
}

/** The text the proposal would leave behind (equal + inserted), for screen readers and copy. */
export function resultText(ops: readonly DiffOp[]): string {
  return ops
    .filter((o) => o.op !== 'delete')
    .map((o) => o.text)
    .join('');
}

/**
 * A word diff computed by the server: removed words struck through, added words highlighted.
 * React escapes every string, so model output can never inject markup here.
 */
export function DiffText({ ops }: { ops: readonly DiffOp[] }) {
  const merged = mergeOps(ops);
  if (merged.length === 0) return <>{' '}</>;
  return (
    <>
      {merged.map((o, i) =>
        o.op === 'equal' ? (
          <span key={i}>{o.text}</span>
        ) : o.op === 'delete' ? (
          <del key={i} aria-label={`removed: ${o.text.trim()}`}>
            {o.text}
          </del>
        ) : (
          <ins key={i} aria-label={`added: ${o.text.trim()}`}>
            {o.text}
          </ins>
        ),
      )}
    </>
  );
}
