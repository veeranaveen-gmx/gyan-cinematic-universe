import { useEffect, useMemo, useRef, useState } from 'react';
import { meApi } from '../../api/endpoints';
import { ApiError } from '../../api/problem';
import type { MePatch, MeView } from '../../api/settings-types';
import { Icon } from '../../components/Icon';
import { useOverlays } from '../../components/Overlays';
import { InlineError } from '../../components/States';
import { initials } from '../../lib/format';
import { useSaveAction } from '../../state/useSaveAction';

const AVATAR_COLORS = ['#355ea6', '#2c7a57', '#c4552a', '#7a4b9e', '#8a6d1f'];
const COMMON_ZONES = [
  'Asia/Kolkata',
  'UTC',
  'Europe/London',
  'America/New_York',
  'America/Los_Angeles',
  'Asia/Singapore',
];
const ROLE_LABEL = { owner: 'Owner', admin: 'Admin', editor: 'Editor', viewer: 'Viewer' } as const;

function zoneLabel(zone: string): string {
  try {
    const part = new Intl.DateTimeFormat('en', { timeZone: zone, timeZoneName: 'short' })
      .formatToParts(new Date())
      .find((p) => p.type === 'timeZoneName')?.value;
    return part && part !== zone ? `${zone} (${part})` : zone;
  } catch {
    return zone;
  }
}

function allZones(): string[] {
  const fn = (Intl as { supportedValuesOf?: (key: string) => string[] }).supportedValuesOf;
  try {
    return fn ? fn('timeZone') : COMMON_ZONES;
  } catch {
    return COMMON_ZONES;
  }
}

interface Draft {
  displayName: string;
  jobTitle: string;
  avatarColor: string;
  timeZone: string;
  workspace: string;
}

const draftOf = (me: MeView): Draft => ({
  displayName: me.displayName,
  jobTitle: me.jobTitle,
  avatarColor: me.avatarColor,
  timeZone: me.timeZone,
  workspace: me.workspace.name,
});

export function ProfileTab({ me, onSaved }: { me: MeView; onSaved: (me: MeView) => void }) {
  const { toast } = useOverlays();
  const [draft, setDraft] = useState<Draft>(() => draftOf(me));
  const saveMe = useSaveAction();
  const saveWs = useSaveAction();
  const saved = draftOf(me);
  const changed = (Object.keys(saved) as Array<keyof Draft>).some((k) => draft[k] !== saved[k]);
  const nameOk = draft.displayName.trim().length > 0;
  const wsOk = draft.workspace.trim().length > 0;
  const isOwner = me.role === 'owner';
  const zones = useMemo(() => {
    const all = allZones();
    const rest = all.filter((z) => !COMMON_ZONES.includes(z));
    return {
      common: COMMON_ZONES,
      rest: rest.includes(draft.timeZone) || COMMON_ZONES.includes(draft.timeZone) ? rest : [draft.timeZone, ...rest],
    };
  }, [draft.timeZone]);
  const colors = AVATAR_COLORS.includes(draft.avatarColor) ? AVATAR_COLORS : [draft.avatarColor, ...AVATAR_COLORS];

  // A profile saved elsewhere (another tab) replaces an untouched draft.
  const changedRef = useRef(changed);
  changedRef.current = changed;
  useEffect(() => {
    if (!changedRef.current) setDraft(draftOf(me));
  }, [me]);

  const update = (patch: Partial<Draft>) => {
    saveMe.forget();
    saveWs.forget();
    setDraft((d) => ({ ...d, ...patch }));
  };

  const save = async () => {
    const patch: MePatch = {};
    if (draft.displayName.trim() !== me.displayName) patch.displayName = draft.displayName.trim();
    if (draft.jobTitle.trim() !== me.jobTitle) patch.jobTitle = draft.jobTitle.trim();
    if (draft.avatarColor !== me.avatarColor) patch.avatarColor = draft.avatarColor;
    if (draft.timeZone !== me.timeZone) patch.timeZone = draft.timeZone;
    let next = me;
    if (Object.keys(patch).length > 0) {
      const res = await saveMe.run((key) => meApi.update(patch, { idempotencyKey: key }));
      if (!res) return;
      next = res;
      onSaved(res);
    }
    const ws = draft.workspace.trim();
    if (isOwner && ws !== me.workspace.name) {
      const res = await saveWs.run((key) => meApi.updateWorkspace(ws, { idempotencyKey: key }));
      if (!res) return;
      next = { ...next, workspace: res };
      onSaved(next);
    }
    setDraft(draftOf(next));
    toast('Profile saved');
  };

  const err = saveMe.error ?? saveWs.error;
  const field = (path: string) => (err instanceof ApiError ? err.fieldMessage(path) : undefined);
  const nameError = !nameOk ? 'Your name can’t be empty.' : field('displayName');
  const wsError = !wsOk
    ? 'The workspace needs a name.'
    : saveWs.error instanceof ApiError
      ? saveWs.error.fieldMessage('name')
      : undefined;
  const saving = saveMe.saving || saveWs.saving;
  const generalError = err instanceof ApiError && err.fieldErrors.length > 0 ? null : err;

  return (
    <>
      <div className="profile-grid">
        <div className="card pad stack gap-16">
          <div className="row gap-16">
            <div className="avatar avatar-lg" style={{ background: draft.avatarColor }} aria-hidden="true">
              {initials(draft.displayName)}
            </div>
            <div>
              <b style={{ fontSize: 16 }}>{draft.displayName || 'Your name'}</b>
              <p className="hint">
                {draft.jobTitle ? `${draft.jobTitle} · ` : ''}
                {ROLE_LABEL[me.role] ?? me.role} · {draft.workspace || 'Workspace'}
              </p>
            </div>
          </div>
          <div className="field">
            <label htmlFor="u-name">Full name</label>
            <input
              className={`input${nameError ? ' invalid' : ''}`}
              id="u-name"
              value={draft.displayName}
              maxLength={80}
              autoComplete="name"
              aria-invalid={!!nameError}
              onChange={(e) => update({ displayName: e.target.value })}
            />
            {nameError && <span className="hint bad">{nameError}</span>}
          </div>
          <div className="field">
            <label htmlFor="u-title">
              Job title{' '}
              <span className="muted" style={{ fontWeight: 500 }}>
                (optional)
              </span>
            </label>
            <input
              className="input"
              id="u-title"
              value={draft.jobTitle}
              maxLength={80}
              placeholder="e.g. Director, Writer, Producer"
              onChange={(e) => update({ jobTitle: e.target.value })}
            />
            {field('jobTitle') && <span className="hint bad">{field('jobTitle')}</span>}
          </div>
          <div className="field">
            <label htmlFor="u-email">Email</label>
            <input className="input" id="u-email" value={me.email} readOnly />
            <span className="hint">From your sign-in account. Change it with your company’s sign-in provider.</span>
          </div>
          <div className="field">
            <span className="label" id="u-color-label">
              Avatar colour
            </span>
            <div className="swatches" role="group" aria-labelledby="u-color-label">
              {colors.map((c) => (
                <button
                  key={c}
                  type="button"
                  className="swatch"
                  style={{ background: c }}
                  aria-label={`Avatar colour ${c}`}
                  aria-pressed={c === draft.avatarColor}
                  onClick={() => update({ avatarColor: c })}
                >
                  {c === draft.avatarColor && <Icon name="check" size={14} />}
                </button>
              ))}
            </div>
          </div>
        </div>
        <div className="card pad stack gap-16">
          <h3>Workspace</h3>
          <div className="field">
            <label htmlFor="u-ws">Workspace name</label>
            <input
              className={`input${wsError ? ' invalid' : ''}`}
              id="u-ws"
              value={draft.workspace}
              maxLength={80}
              readOnly={!isOwner}
              aria-invalid={!!wsError}
              onChange={(e) => update({ workspace: e.target.value })}
            />
            {wsError ? (
              <span className="hint bad">{wsError}</span>
            ) : (
              <span className="hint">Shown to everyone in the workspace. Only owners can change it.</span>
            )}
          </div>
          <div className="field">
            <label htmlFor="u-role">Your role</label>
            <input className="input" id="u-role" value={ROLE_LABEL[me.role] ?? me.role} readOnly />
            <span className="hint">Owners and admins manage providers, models, defaults and budget.</span>
          </div>
          <div className="field">
            <label htmlFor="u-tz">Time zone</label>
            <select
              className="select"
              id="u-tz"
              value={draft.timeZone}
              onChange={(e) => update({ timeZone: e.target.value })}
            >
              <optgroup label="Common">
                {zones.common.map((z) => (
                  <option key={z} value={z}>
                    {zoneLabel(z)}
                  </option>
                ))}
              </optgroup>
              <optgroup label="All time zones">
                {zones.rest.map((z) => (
                  <option key={z} value={z}>
                    {z}
                  </option>
                ))}
              </optgroup>
            </select>
            {field('timeZone') ? (
              <span className="hint bad">{field('timeZone')}</span>
            ) : (
              <span className="hint">Used for times in the usage log and version history.</span>
            )}
          </div>
        </div>
      </div>
      {generalError ? (
        <div className="mt-16">
          <InlineError error={generalError} />
        </div>
      ) : null}
      <div className="row mt-16">
        <span className="hint" role="status">
          {changed ? 'You have unsaved changes.' : 'Your profile shows at the bottom of the sidebar.'}
        </span>
        <button
          type="button"
          className="btn btn-ghost"
          style={{ marginLeft: 'auto' }}
          disabled={!changed || saving}
          onClick={() => {
            saveMe.forget();
            saveWs.forget();
            setDraft(draftOf(me));
          }}
        >
          Discard
        </button>
        <button
          type="button"
          className="btn btn-primary"
          disabled={!changed || !nameOk || !wsOk || saving}
          onClick={() => void save()}
        >
          {saving ? 'Saving…' : 'Save profile'}
        </button>
      </div>
    </>
  );
}
