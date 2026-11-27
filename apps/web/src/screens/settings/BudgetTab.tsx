import { Budget } from '@gcu/shared';
import { useEffect, useState } from 'react';
import { settingsApi } from '../../api/endpoints';
import { ApiError } from '../../api/problem';
import type { BudgetResponse } from '../../api/settings-types';
import { useOverlays } from '../../components/Overlays';
import { ErrorState, InlineError, LoadingState } from '../../components/States';
import { money, moneyShort } from '../../lib/format';
import { useApp } from '../../state/AppContext';
import { useSaveAction } from '../../state/useSaveAction';

interface Draft {
  monthlyUsd: string;
  alertPercent: string;
  perProjectUsd: string;
}

const toDraft = (b: Budget): Draft => ({
  monthlyUsd: String(b.monthlyUsd),
  alertPercent: String(b.alertPercent),
  perProjectUsd: String(b.perProjectUsd),
});

const num = (s: string) => (s.trim() === '' ? Number.NaN : Number(s));

function problemsOf(d: Draft): Partial<Record<keyof Draft, string>> {
  const p: Partial<Record<keyof Draft, string>> = {};
  const monthly = num(d.monthlyUsd);
  const alert = num(d.alertPercent);
  const perProject = num(d.perProjectUsd);
  if (!(monthly > 0)) p.monthlyUsd = 'Enter a limit above $0.';
  if (!(Number.isInteger(alert) && alert >= 1 && alert <= 100)) p.alertPercent = 'Enter a whole number from 1 to 100.';
  if (!(perProject > 0)) p.perProjectUsd = 'Enter a limit above $0.';
  else if (monthly > 0 && perProject > monthly)
    p.perProjectUsd = 'The per-project limit can’t be above the monthly limit.';
  return p;
}

/** Uses the app-wide budget, so a save updates the sidebar's budget card at once. */
export function BudgetTab() {
  const { budget } = useApp();
  if (budget.error && !budget.data) return <ErrorState error={budget.error} onRetry={budget.reload} />;
  if (!budget.data) return <LoadingState label="Loading the budget…" />;
  return <BudgetEditor data={budget.data} onSaved={budget.set} />;
}

function BudgetEditor({ data, onSaved }: { data: BudgetResponse; onSaved: (b: BudgetResponse) => void }) {
  const { toast } = useOverlays();
  const [draft, setDraft] = useState<Draft>(() => toDraft(data.budget));
  const save = useSaveAction();
  useEffect(() => {
    setDraft(toDraft(data.budget));
  }, [data.budget]);

  const local = problemsOf(draft);
  const server = (path: keyof Draft) => (save.error instanceof ApiError ? save.error.fieldMessage(path) : undefined);
  const value = {
    monthlyUsd: num(draft.monthlyUsd),
    alertPercent: num(draft.alertPercent),
    perProjectUsd: num(draft.perProjectUsd),
  };
  const parsed = Budget.safeParse(value);
  const dirty = JSON.stringify(value) !== JSON.stringify(data.budget);
  const spent = data.spend.monthUsd;
  const limit = data.budget.monthlyUsd;

  const update = (patch: Partial<Draft>) => {
    save.forget();
    setDraft((d) => ({ ...d, ...patch }));
  };

  const submit = async () => {
    if (!parsed.success) return;
    const r = await save.run((key) => settingsApi.saveBudget(parsed.data, { idempotencyKey: key }));
    if (r) {
      onSaved(r);
      toast('Budget saved');
    }
  };

  const field = (key: keyof Draft, label: string, hint: string, mode: 'decimal' | 'numeric') => {
    const err = local[key] ?? server(key);
    return (
      <div className="card pad field">
        <label htmlFor={`b-${key}`}>{label}</label>
        <input
          className={`input${err ? ' invalid' : ''}`}
          id={`b-${key}`}
          inputMode={mode}
          value={draft[key]}
          aria-invalid={!!err}
          aria-describedby={`b-${key}-hint`}
          onChange={(e) => update({ [key]: e.target.value.replace(mode === 'numeric' ? /[^0-9]/g : /[^0-9.]/g, '') })}
        />
        <span className={`hint${err ? ' bad' : ''}`} id={`b-${key}-hint`}>
          {err ?? hint}
        </span>
      </div>
    );
  };

  return (
    <>
      <div className="card pad">
        <div className="row between wrap">
          <div>
            <h3>This month</h3>
            <p className="hint">Across all providers and projects</p>
          </div>
          <div className="big-num">
            {money(spent)}{' '}
            <span className="hint" style={{ fontSize: 14, fontWeight: 500 }}>
              of {moneyShort(limit)}
            </span>
          </div>
        </div>
        <div
          className="meter"
          style={{ height: 8, marginTop: 12 }}
          role="progressbar"
          aria-label="Share of the monthly budget used"
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={Math.round(Math.min(100, (spent / (limit || 1)) * 100))}
        >
          <i style={{ width: `${Math.min(100, (spent / (limit || 1)) * 100)}%` }} />
        </div>
      </div>
      <div className="budget-grid mt-16">
        {field(
          'monthlyUsd',
          'Monthly limit (USD)',
          'Model calls stop at this limit. Nothing switches to a cheaper model on its own.',
          'decimal',
        )}
        {field('alertPercent', 'Warn me at (%)', 'Owners get an alert at this share of the limit.', 'numeric')}
        {field(
          'perProjectUsd',
          'Limit per project (USD)',
          'A project that hits this pauses and asks before spending more.',
          'decimal',
        )}
      </div>
      {save.error && !(save.error instanceof ApiError && save.error.fieldErrors.length > 0) ? (
        <div className="mt-16">
          <InlineError error={save.error} />
        </div>
      ) : null}
      <div className="row mt-16">
        <button
          type="button"
          className="btn btn-primary"
          style={{ marginLeft: 'auto' }}
          disabled={!parsed.success || Object.keys(local).length > 0 || !dirty || save.saving}
          onClick={() => void submit()}
        >
          {save.saving ? 'Saving…' : 'Save budget'}
        </button>
      </div>
    </>
  );
}
