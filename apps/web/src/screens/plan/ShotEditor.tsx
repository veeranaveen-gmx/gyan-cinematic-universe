import { FRAMINGS, type PlanView, type Shot, type ShotPatchRequest } from '@gcu/shared';
import { useEffect, useRef, useState, type KeyboardEvent } from 'react';
import { ApiError } from '../../api/problem';
import { Icon } from '../../components/Icon';
import { InlineError } from '../../components/States';
import { shotDialogue } from './planModel';

type Changes = ShotPatchRequest['changes'];

interface Draft {
  durationSec: number;
  framing: Shot['framing'];
  camera: string;
  characterIds: string[];
  locationId: string;
  whatWeSee: string;
  emotion: string;
  sound: string;
  deliveries: string[];
}

const draftOf = (s: Shot): Draft => ({
  durationSec: s.durationSec,
  framing: s.framing,
  camera: s.camera,
  characterIds: [...s.characterIds],
  locationId: s.locationId,
  whatWeSee: s.whatWeSee,
  emotion: s.emotion,
  sound: s.sound,
  deliveries: s.dialogue.map((d) => d.delivery),
});

/** Only the fields that changed, trimmed, as the PATCH body's `changes`. */
export function shotChanges(shot: Shot, d: Draft): Changes {
  const c: Changes = {};
  if (d.durationSec !== shot.durationSec) c.durationSec = d.durationSec;
  if (d.framing !== shot.framing) c.framing = d.framing;
  if (d.camera.trim() !== shot.camera) c.camera = d.camera.trim();
  if (d.characterIds.join() !== shot.characterIds.join()) c.characterIds = d.characterIds;
  if (d.locationId !== shot.locationId) c.locationId = d.locationId;
  if (d.whatWeSee.trim() !== shot.whatWeSee) c.whatWeSee = d.whatWeSee.trim();
  if (d.emotion.trim() !== shot.emotion) c.emotion = d.emotion.trim();
  if (d.sound.trim() !== shot.sound) c.sound = d.sound.trim();
  const deliveries = d.deliveries
    .map((delivery, index) => ({ index, delivery: delivery.trim() }))
    .filter((x) => x.delivery !== shot.dialogue[x.index]?.delivery);
  if (deliveries.length) c.deliveries = deliveries;
  return c;
}

/** The mock's edit drawer. Dialogue words and speakers are locked to the story; only delivery can change. */
export function ShotEditor({
  plan,
  shot,
  sceneLabel,
  range,
  saving,
  error,
  onSave,
  onClose,
}: {
  plan: PlanView;
  shot: Shot;
  sceneLabel: string;
  /** The workspace's recommended shot length, for the hint; the server's duration gate enforces it. */
  range: { min: number; max: number };
  saving: boolean;
  error: unknown;
  onSave: (changes: Changes) => void;
  onClose: () => void;
}) {
  const [d, setD] = useState<Draft>(() => draftOf(shot));
  const ref = useRef<HTMLElement>(null);
  const first = useRef<HTMLSelectElement>(null);
  const dialogue = shotDialogue(plan, shot);
  const update = (patch: Partial<Draft>) => setD((prev) => ({ ...prev, ...patch }));
  const field = (path: string) => (error instanceof ApiError ? error.fieldMessage(`changes.${path}`) : undefined);

  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null;
    const t = setTimeout(() => first.current?.focus(), 250);
    return () => {
      clearTimeout(t);
      previous?.focus?.();
    };
  }, []);

  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key === 'Escape') {
      e.stopPropagation();
      onClose();
    }
  };

  const toggleCharacter = (id: string) =>
    update({
      characterIds: d.characterIds.includes(id) ? d.characterIds.filter((c) => c !== id) : [...d.characterIds, id],
    });

  return (
    <>
      <div className="scrim open" onClick={onClose} aria-hidden="true" />
      <aside
        ref={ref}
        className="drawer open"
        role="dialog"
        aria-modal="true"
        aria-labelledby="dr-id"
        onKeyDown={onKeyDown}
      >
        <div className="drawer-head">
          <span className="mono" id="dr-id" style={{ fontWeight: 600, fontSize: 14 }}>
            {shot.shotId}
          </span>
          <span className="chip">{sceneLabel}</span>
          <button
            type="button"
            className="icon-btn"
            style={{ marginLeft: 'auto' }}
            aria-label="Close"
            onClick={onClose}
          >
            <Icon name="x" />
          </button>
        </div>
        <div className="drawer-body">
          <div className="grid-2">
            <div className="field">
              <span className="label" id="ed-dur-label">
                Duration
              </span>
              <div className="dur" role="group" aria-labelledby="ed-dur-label">
                <button
                  type="button"
                  className="icon-btn"
                  style={{ borderColor: 'var(--line)' }}
                  aria-label="Shorter"
                  disabled={d.durationSec <= 1}
                  onClick={() => update({ durationSec: d.durationSec - 1 })}
                >
                  <Icon name="minus" size={16} />
                </button>
                <output aria-live="polite">{d.durationSec} s</output>
                <button
                  type="button"
                  className="icon-btn"
                  style={{ borderColor: 'var(--line)' }}
                  aria-label="Longer"
                  disabled={d.durationSec >= 30}
                  onClick={() => update({ durationSec: d.durationSec + 1 })}
                >
                  <Icon name="plus" size={16} />
                </button>
              </div>
              <span className={`hint${d.durationSec < range.min || d.durationSec > range.max ? ' bad' : ''}`}>
                Shots run {range.min}–{range.max} s, which is easier for later tracks.
              </span>
            </div>
            <div className="field">
              <label htmlFor="ed-framing">Framing</label>
              <select
                ref={first}
                className="select"
                id="ed-framing"
                value={d.framing}
                onChange={(e) => update({ framing: e.target.value as Draft['framing'] })}
              >
                {FRAMINGS.map((f) => (
                  <option key={f}>{f}</option>
                ))}
              </select>
            </div>
          </div>
          <div className="field">
            <label htmlFor="ed-camera">Camera</label>
            <input
              className={`input${field('camera') ? ' invalid' : ''}`}
              id="ed-camera"
              value={d.camera}
              maxLength={160}
              placeholder="e.g. Static, low angle"
              onChange={(e) => update({ camera: e.target.value })}
            />
          </div>
          <div className="field">
            <span className="label" id="ed-chars-label">
              Characters
            </span>
            <div className="char-toggle" role="group" aria-labelledby="ed-chars-label">
              {plan.characters.map((c) => {
                const on = d.characterIds.includes(c.characterId);
                return (
                  <button
                    key={c.characterId}
                    type="button"
                    className="opt"
                    aria-pressed={on}
                    onClick={() => toggleCharacter(c.characterId)}
                  >
                    {on && <Icon name="check" size={13} />}
                    {c.name}
                  </button>
                );
              })}
            </div>
            <span className="hint">
              Only characters from your approved story. A new character needs a story change first.
            </span>
          </div>
          <div className="field">
            <label htmlFor="ed-loc">Location</label>
            <select
              className="select"
              id="ed-loc"
              value={d.locationId}
              onChange={(e) => update({ locationId: e.target.value })}
            >
              {plan.locations.map((l) => (
                <option key={l.locationId} value={l.locationId}>
                  {l.name}
                </option>
              ))}
            </select>
          </div>
          <div className="field">
            <label htmlFor="ed-see">What we see</label>
            <textarea
              className={`textarea${field('whatWeSee') ? ' invalid' : ''}`}
              id="ed-see"
              rows={3}
              maxLength={700}
              value={d.whatWeSee}
              onChange={(e) => update({ whatWeSee: e.target.value })}
            />
          </div>
          <div className="field">
            <span className="label">Dialogue</span>
            {dialogue.length === 0 ? (
              <div className="verbatim muted">No dialogue in this shot.</div>
            ) : (
              dialogue.map((line, i) => (
                <div key={line.lineIds.join()} className="stack gap-8">
                  <div className="verbatim">
                    <span className="spk">{line.speaker.toUpperCase()}</span> <q className="line">{line.text}</q>
                    <div className="lock">
                      <Icon name="lock" size={12} />
                      Copied word for word from your approved story (line {line.lineIds.join(', ')}). To change the
                      words, edit the story.
                    </div>
                  </div>
                  <div className="field">
                    <label htmlFor={`ed-del-${i}`}>Delivery</label>
                    <input
                      className="input"
                      id={`ed-del-${i}`}
                      maxLength={200}
                      value={d.deliveries[i] ?? ''}
                      onChange={(e) =>
                        update({ deliveries: d.deliveries.map((v, k) => (k === i ? e.target.value : v)) })
                      }
                    />
                  </div>
                </div>
              ))
            )}
          </div>
          <div className="grid-2">
            <div className="field">
              <label htmlFor="ed-emo">Emotion</label>
              <input
                className="input"
                id="ed-emo"
                maxLength={160}
                value={d.emotion}
                onChange={(e) => update({ emotion: e.target.value })}
              />
            </div>
            <div className="field">
              <label htmlFor="ed-sound">Sound</label>
              <input
                className="input"
                id="ed-sound"
                maxLength={240}
                value={d.sound}
                onChange={(e) => update({ sound: e.target.value })}
              />
            </div>
          </div>
          {error ? <InlineError error={error} /> : null}
        </div>
        <div className="drawer-foot">
          <span className="hint" style={{ marginRight: 'auto' }}>
            Saving creates a new version
          </span>
          <button type="button" className="btn" onClick={onClose}>
            Cancel
          </button>
          <button
            type="button"
            className="btn btn-primary"
            disabled={saving}
            onClick={() => onSave(shotChanges(shot, d))}
          >
            {saving ? 'Saving…' : 'Save shot'}
          </button>
        </div>
      </aside>
    </>
  );
}
