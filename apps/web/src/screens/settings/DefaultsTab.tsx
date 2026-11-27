import { FORMATS, WorkspaceDefaults } from '@gcu/shared';
import { useEffect, useState } from 'react';
import { settingsApi } from '../../api/endpoints';
import { ApiError } from '../../api/problem';
import { Icon } from '../../components/Icon';
import { useOverlays } from '../../components/Overlays';
import { ErrorState, InlineError, LoadingState } from '../../components/States';
import { useResource } from '../../state/useResource';
import { useSaveAction } from '../../state/useSaveAction';
import { Switch } from './ProvidersTab';

const LANGUAGES = ['English', 'Hindi', 'Tamil', 'Spanish', 'French'];

/** Number fields are edited as text, so a half-typed value never turns into NaN mid-edit. */
interface Draft extends Omit<WorkspaceDefaults, 'shotMinSec' | 'shotMaxSec' | 'storyTurns' | 'intentTurns'> {
  shotMinSec: string;
  shotMaxSec: string;
  storyTurns: string;
  intentTurns: string;
}

const toDraft = (d: WorkspaceDefaults): Draft => ({
  ...d,
  shotMinSec: String(d.shotMinSec),
  shotMaxSec: String(d.shotMaxSec),
  storyTurns: String(d.storyTurns),
  intentTurns: String(d.intentTurns),
});

const num = (s: string) => (s.trim() === '' ? Number.NaN : Number(s));
const fromDraft = (d: Draft) => ({
  ...d,
  shotMinSec: num(d.shotMinSec),
  shotMaxSec: num(d.shotMaxSec),
  storyTurns: num(d.storyTurns),
  intentTurns: num(d.intentTurns),
});

/** The mock's plain-language checks; the shared schema enforces the same bounds on the server. */
export function defaultsProblems(d: Draft): string[] {
  const p: string[] = [];
  const min = num(d.shotMinSec);
  const max = num(d.shotMaxSec);
  const int = (n: number) => Number.isInteger(n);
  if (!(int(min) && min >= 1 && min <= 15)) p.push('Shortest shot must be 1–15 seconds.');
  if (!(int(max) && max >= 2 && max <= 20)) p.push('Longest shot must be 2–20 seconds.');
  if (min >= max) p.push('Shortest shot must be shorter than the longest.');
  const st = num(d.storyTurns);
  const it = num(d.intentTurns);
  if (!(int(st) && st >= 1 && st <= 12)) p.push('Story chat questions must be 1–12.');
  if (!(int(it) && it >= 1 && it <= 15)) p.push('Intent chat questions must be 1–15.');
  return p;
}

export function DefaultsTab() {
  const res = useResource((signal) => settingsApi.defaults({ signal }), []);
  if (res.error && !res.data) return <ErrorState error={res.error} onRetry={res.reload} />;
  if (!res.data) return <LoadingState label="Loading defaults…" />;
  return <DefaultsEditor saved={res.data.defaults} recommended={res.data.recommended} onSaved={res.set} />;
}

function DefaultsEditor({
  saved,
  recommended,
  onSaved,
}: {
  saved: WorkspaceDefaults;
  recommended: WorkspaceDefaults;
  onSaved: (r: { defaults: WorkspaceDefaults; recommended: WorkspaceDefaults }) => void;
}) {
  const { toast } = useOverlays();
  const [draft, setDraft] = useState<Draft>(() => toDraft(saved));
  const save = useSaveAction();
  useEffect(() => {
    setDraft(toDraft(saved));
  }, [saved]);

  const problems = defaultsProblems(draft);
  const parsed = WorkspaceDefaults.safeParse(fromDraft(draft));
  const dirty = JSON.stringify(fromDraft(draft)) !== JSON.stringify(saved);
  const update = (patch: Partial<Draft>) => {
    save.forget();
    setDraft((d) => ({ ...d, ...patch }));
  };

  const submit = async () => {
    if (!parsed.success) return;
    const r = await save.run((key) => settingsApi.saveDefaults(parsed.data, { idempotencyKey: key }));
    if (r) {
      onSaved(r);
      toast('Defaults saved. New projects start with them.');
    }
  };

  const serverFields = save.error instanceof ApiError ? save.error.fieldErrors.map((f) => f.message) : [];
  const allProblems = [...problems, ...serverFields];
  const languages = LANGUAGES.includes(draft.language) ? LANGUAGES : [draft.language, ...LANGUAGES];

  const numInput = (key: 'shotMinSec' | 'shotMaxSec' | 'storyTurns' | 'intentTurns', label: string) => (
    <input
      className="input"
      id={`def-${key}`}
      type="number"
      inputMode="numeric"
      value={draft[key]}
      aria-label={label}
      onChange={(e) => update({ [key]: e.target.value })}
    />
  );

  return (
    <>
      <p className="hint" style={{ margin: '-4px 0 16px' }}>
        These apply to new projects. A creator can still change format and detail on the input screen.
      </p>
      <div className="def-grid">
        <div className="card pad stack gap-12">
          <h3>Film</h3>
          <div className="field">
            <label htmlFor="def-format">Default format</label>
            <select
              className="select"
              id="def-format"
              value={draft.format}
              onChange={(e) => update({ format: e.target.value as Draft['format'] })}
            >
              {FORMATS.map((f) => (
                <option key={f}>{f}</option>
              ))}
            </select>
          </div>
          <div className="field">
            <span className="label" id="def-detail-label">
              Detail per shot
            </span>
            <div className="seg" role="group" aria-labelledby="def-detail-label">
              {(['core', 'extended'] as const).map((v) => (
                <button key={v} type="button" aria-pressed={draft.detail === v} onClick={() => update({ detail: v })}>
                  {v === 'core' ? 'Standard' : 'Extended frame detail'}
                </button>
              ))}
            </div>
            <span className="hint">
              {draft.detail === 'core'
                ? 'The 10 fields later tracks need. Lowest cost per shot.'
                : 'Adds lens, light, sky and set detail. About 3× the cost per shot.'}
            </span>
          </div>
          <div className="field">
            <span className="label">Shot length (seconds)</span>
            <div className="row">
              {numInput('shotMinSec', 'Shortest shot')}
              <span className="hint">to</span>
              {numInput('shotMaxSec', 'Longest shot')}
            </div>
            <span className="hint">Short shots (3–6 s) are easier for image and video tracks.</span>
          </div>
          <div className="field">
            <label htmlFor="def-language">Language of the plan</label>
            <select
              className="select"
              id="def-language"
              value={draft.language}
              onChange={(e) => update({ language: e.target.value })}
            >
              {languages.map((l) => (
                <option key={l}>{l}</option>
              ))}
            </select>
          </div>
        </div>
        <div className="card pad stack gap-12">
          <h3>Chat</h3>
          <div className="field">
            <span className="label">Most questions in the story chat</span>
            {numInput('storyTurns', 'Most questions in the story chat')}
            <span className="hint">The chat can finish sooner; it never asks more than this.</span>
          </div>
          <div className="field">
            <span className="label">Most questions in the intent chat</span>
            {numInput('intentTurns', 'Most questions in the intent chat')}
            <span className="hint">Flagged problems count toward this limit.</span>
          </div>
          <div className="field">
            <span className="label" id="def-chips-label">
              Suggested answers per question
            </span>
            <div className="seg" role="group" aria-labelledby="def-chips-label">
              {([2, 3] as const).map((v) => (
                <button
                  key={v}
                  type="button"
                  aria-pressed={draft.chipsPerQuestion === v}
                  onClick={() => update({ chipsPerQuestion: v })}
                >
                  {v}
                </button>
              ))}
            </div>
          </div>
          <div className="field">
            <label htmlFor="def-retries">Automatic retries before asking a person</label>
            <select
              className="select"
              id="def-retries"
              value={draft.autoRetries}
              onChange={(e) => update({ autoRetries: Number(e.target.value) })}
            >
              {[0, 1, 2].map((n) => (
                <option key={n} value={n}>
                  {n}
                </option>
              ))}
            </select>
            <span className="hint">The brief caps this at 2.</span>
          </div>
        </div>
        <div className="card pad stack gap-12">
          <h3>PDF</h3>
          <div className="field">
            <label htmlFor="def-paper">Paper</label>
            <select
              className="select"
              id="def-paper"
              value={draft.paper}
              onChange={(e) => update({ paper: e.target.value as Draft['paper'] })}
            >
              <option>A4 landscape</option>
              <option>US Letter landscape</option>
            </select>
          </div>
          <div className="row" style={{ gap: 12 }}>
            <Switch
              checked={draft.extendedAppendix}
              label="Add the extended frame detail appendix when available"
              onChange={(v) => update({ extendedAppendix: v })}
            />
            <span>Add the extended frame detail appendix when available</span>
          </div>
          <div className="row" style={{ gap: 12 }}>
            <Switch
              checked={draft.approvedFooter}
              label="Show “Approved by the creator” in the footer"
              onChange={(v) => update({ approvedFooter: v })}
            />
            <span>Show “Approved by the creator” in the footer</span>
          </div>
        </div>
      </div>
      {allProblems.length > 0 && (
        <div className="callout warn mt-16" role="alert">
          <Icon name="alert" size={16} />
          <span>{allProblems.join(' ')}</span>
        </div>
      )}
      {save.error && serverFields.length === 0 ? (
        <div className="mt-16">
          <InlineError error={save.error} />
        </div>
      ) : null}
      <div className="row mt-16">
        <button
          type="button"
          className="btn btn-ghost"
          onClick={() => {
            update(toDraft(recommended));
            toast('Back to the recommended defaults. Save to keep them.');
          }}
        >
          Reset to recommended
        </button>
        <button
          type="button"
          className="btn btn-primary"
          style={{ marginLeft: 'auto' }}
          disabled={problems.length > 0 || !parsed.success || !dirty || save.saving}
          onClick={() => void submit()}
        >
          {save.saving ? 'Saving…' : 'Save defaults'}
        </button>
      </div>
    </>
  );
}
