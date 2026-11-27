import { AgentRole, type Provider } from '@gcu/shared';
import { useEffect, useMemo, useState } from 'react';
import { newIdempotencyKey } from '../../api/client';
import { settingsApi } from '../../api/endpoints';
import { ApiError } from '../../api/problem';
import type { ModelView, RoleView, RolesTestResponse } from '../../api/settings-types';
import { Icon, Typing } from '../../components/Icon';
import { useOverlays } from '../../components/Overlays';
import { ErrorState, InlineError, LoadingState } from '../../components/States';
import { useResource } from '../../state/useResource';
import { useSaveAction } from '../../state/useSaveAction';
import { PROVIDER_META, PROVIDER_ORDER, ROLE_META } from './providerMeta';
import { applyPreset, PRESETS, roleProblems, type PresetId, type RolePick } from './roleGuard';

type Picks = Record<AgentRole, RolePick>;

const picksOf = (roles: RoleView[]): Picks =>
  Object.fromEntries(roles.map((r) => [r.role, { primary: r.primaryModelId, backup: r.backupModelId }])) as Picks;

export function RolesTab() {
  const roles = useResource((signal) => settingsApi.roles({ signal }), []);
  const models = useResource((signal) => settingsApi.models({ signal }), []);
  const error = (roles.error && !roles.data && roles.error) || (models.error && !models.data && models.error);
  if (error) {
    return (
      <ErrorState
        error={error}
        onRetry={() => {
          roles.reload();
          models.reload();
        }}
      />
    );
  }
  if (!roles.data || !models.data) return <LoadingState label="Loading the model for each job…" />;
  return <RolesEditor roles={roles.data.roles} models={models.data.models} onSaved={(r) => roles.set({ roles: r })} />;
}

function RolesEditor({
  roles,
  models,
  onSaved,
}: {
  roles: RoleView[];
  models: ModelView[];
  onSaved: (roles: RoleView[]) => void;
}) {
  const { toast } = useOverlays();
  const [picks, setPicks] = useState<Picks>(() => picksOf(roles));
  const [serverProblems, setServerProblems] = useState<Partial<Record<AgentRole, string[]>>>({});
  const [tests, setTests] = useState<RolesTestResponse | null>(null);
  const [testing, setTesting] = useState(false);
  const [testError, setTestError] = useState<unknown>(null);
  const save = useSaveAction();

  useEffect(() => {
    setPicks(picksOf(roles));
  }, [roles]);

  const byId = useMemo(() => new Map(models.map((m) => [m.id, m])), [models]);
  const saved = picksOf(roles);
  const params = Object.fromEntries(roles.map((r) => [r.role, r.params]));
  const dirty = AgentRole.options.some(
    (r) => picks[r]?.primary !== saved[r]?.primary || picks[r]?.backup !== saved[r]?.backup,
  );
  const problemsOf = (role: AgentRole) =>
    serverProblems[role] ?? roleProblems(role, picks[role] ?? { primary: null, backup: null }, byId, params[role]);
  const problemCount = AgentRole.options.filter((r) => problemsOf(r).length > 0).length;

  // Selectable models: enabled ones from providers that are connected, grouped by provider.
  const selectable = PROVIDER_ORDER.map((p) => ({
    provider: p,
    models: models.filter(
      (m) => m.provider === p && m.enabled && m.providerStatus !== 'not_connected' && m.providerStatus !== 'paused',
    ),
  })).filter((g) => g.models.length > 0);

  const choose = (role: AgentRole, slot: 'primary' | 'backup', id: string) => {
    save.forget();
    setTests(null);
    setServerProblems(({ [role]: _dropped, ...rest }) => rest as Partial<Record<AgentRole, string[]>>);
    setPicks((p) => ({ ...p, [role]: { ...p[role], [slot]: id || null } }));
  };

  const preset = (id: PresetId) => {
    const res = applyPreset(id, models, picks);
    if (!res.ok) {
      toast(res.message);
      return;
    }
    save.forget();
    setTests(null);
    setServerProblems({});
    setPicks(res.picks);
    toast(`${PRESETS[id].label} applied. Check the status column, then save.`);
  };

  const submit = async () => {
    const body = AgentRole.options.map((role) => ({
      role,
      primaryModelId: picks[role]!.primary!,
      backupModelId: picks[role]!.backup,
      params: params[role] ?? {},
    }));
    const res = await save.run((key) => settingsApi.saveRoles(body, { idempotencyKey: key }));
    if (res) {
      setServerProblems({});
      onSaved(res.roles);
      toast('Saved. New projects use these models; running projects keep theirs.');
    }
  };

  // A 422 from the capability guard names the problems per role; show them on each row.
  useEffect(() => {
    if (save.error instanceof ApiError && save.error.roleErrors.length > 0) {
      setServerProblems(Object.fromEntries(save.error.roleErrors.map((e) => [e.role, e.problems])));
    }
  }, [save.error]);

  const testAll = async () => {
    setTesting(true);
    setTestError(null);
    toast('Testing every job with a tiny request…');
    try {
      setTests(await settingsApi.testRoles({ idempotencyKey: newIdempotencyKey() }));
    } catch (e) {
      setTestError(e);
    } finally {
      setTesting(false);
    }
  };

  const options = (selected: string | null, allowNone: boolean) => (
    <>
      {allowNone && <option value="">None</option>}
      {!allowNone && !selected && (
        <option value="" disabled>
          Choose a model
        </option>
      )}
      {selectable.map((g) => (
        <optgroup key={g.provider} label={PROVIDER_META[g.provider as Provider].name}>
          {g.models.map((m) => (
            <option key={m.id} value={m.id}>
              {m.modelId}
            </option>
          ))}
        </optgroup>
      ))}
      {selected && !selectable.some((g) => g.models.some((m) => m.id === selected)) && (
        <option value={selected}>{byId.get(selected)?.modelId ?? 'Unknown model'} (not available)</option>
      )}
    </>
  );

  const generalError = save.error instanceof ApiError && save.error.roleErrors.length > 0 ? null : save.error;

  return (
    <>
      <div className="presets">
        <span className="hint">Start from a preset:</span>
        {(Object.keys(PRESETS) as PresetId[]).map((id) => (
          <button key={id} type="button" className="chip-btn" onClick={() => preset(id)}>
            {PRESETS[id].label}
          </button>
        ))}
      </div>
      <div className="card" style={{ overflow: 'hidden' }}>
        <div className="table-wrap">
          <table className="set-table">
            <thead>
              <tr>
                <th>Job</th>
                <th>Main model</th>
                <th>Backup if it fails</th>
                <th>Status</th>
              </tr>
            </thead>
            <tbody>
              {AgentRole.options.map((role) => {
                const meta = ROLE_META[role];
                const pick = picks[role] ?? { primary: null, backup: null };
                const problems = problemsOf(role);
                const test = tests?.roles.find((r) => r.role === role);
                const latency = test?.checks[0]?.latencyMs;
                const failure =
                  test && !test.ok ? (test.error?.message ?? test.checks.find((c) => !c.ok)?.error?.message) : null;
                return (
                  <tr key={role}>
                    <td data-label="Job" className="role-name">
                      <b>{meta.name}</b>
                      <span>{meta.desc}</span>
                    </td>
                    <td data-label="Main model">
                      <select
                        className={`select${problems.length ? ' invalid' : ''}`}
                        aria-label={`${meta.name} main model`}
                        value={pick.primary ?? ''}
                        onChange={(e) => choose(role, 'primary', e.target.value)}
                      >
                        {options(pick.primary, false)}
                      </select>
                    </td>
                    <td data-label="Backup if it fails">
                      <select
                        className="select"
                        aria-label={`${meta.name} backup model`}
                        value={pick.backup ?? ''}
                        onChange={(e) => choose(role, 'backup', e.target.value)}
                      >
                        {options(pick.backup, true)}
                      </select>
                    </td>
                    <td data-label="Status" aria-live="polite">
                      {problems.length > 0 ? (
                        <span className="role-bad">
                          <Icon name="alert" size={13} />
                          {problems.join('. ')}
                        </span>
                      ) : testing ? (
                        <span className="role-ok" style={{ color: 'var(--ink-3)' }}>
                          <Typing /> Testing
                        </span>
                      ) : failure ? (
                        <span className="role-bad">
                          <Icon name="alert" size={13} />
                          {failure}
                        </span>
                      ) : (
                        <span className="role-ok">
                          <Icon name="check-circle" size={14} />
                          {latency != null ? `Ready · ${(latency / 1000).toFixed(1)} s` : 'Ready'}
                        </span>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
        <div className="set-foot">
          <span className="hint">
            {problemCount
              ? `${problemCount} job${problemCount > 1 ? 's' : ''} need${problemCount > 1 ? '' : 's'} a different model before you can save.`
              : dirty
                ? 'You have unsaved changes.'
                : 'Backups are used only when the main model is down or overloaded; we never switch to a weaker model silently.'}
          </span>
          <button
            type="button"
            className="btn"
            style={{ marginLeft: 'auto' }}
            disabled={problemCount > 0 || dirty || testing}
            title={dirty ? 'Save first, then test' : undefined}
            onClick={() => void testAll()}
          >
            <Icon name="check-circle" size={16} />
            {testing ? 'Testing…' : 'Test all'}
          </button>
          <button
            type="button"
            className="btn btn-primary"
            disabled={problemCount > 0 || !dirty || save.saving}
            onClick={() => void submit()}
          >
            {save.saving ? 'Saving…' : 'Save'}
          </button>
        </div>
      </div>
      {generalError || testError ? (
        <div className="mt-16">
          <InlineError error={generalError ?? testError} />
        </div>
      ) : null}
      {tests && !tests.ok && !testError && (
        <p className="hint bad mt-8">Some jobs failed their test. See the status column.</p>
      )}
    </>
  );
}
