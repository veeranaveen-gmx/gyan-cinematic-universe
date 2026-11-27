import { FORMATS, type DetailLevel } from '@gcu/shared';
import { useRef, type ReactNode } from 'react';
import { isStorageOff } from '../../api/uploads';
import { Icon } from '../../components/Icon';
import { formatBytes, formatDuration, plural } from '../../lib/format';
import type { Attachment } from './useAttachments';
import { useRecorder, WAVE_BARS } from './useRecorder';

/** The mock's resting waveform: decorative only, replaced by live input levels while recording. */
const IDLE_WAVE = Array.from({ length: WAVE_BARS }, (_, i) =>
  Math.round(6 + Math.abs(Math.sin(i * 1.7) * 18 + Math.cos(i * 0.6) * 6)),
);

/** Contract format values, labelled like the mock. */
export const FORMAT_LABELS: Record<(typeof FORMATS)[number], string> = {
  '16:9 · 24 fps': '16:9 · 24 fps',
  '2.39:1 · 24 fps': '2.39:1 widescreen · 24 fps',
  '9:16 · 30 fps': '9:16 vertical · 30 fps',
  '1:1 · 24 fps': '1:1 square · 24 fps',
};
/** The select's value for `format: null` ("Let the interview decide"). */
export const INTERVIEW_DECIDES = 'interview';

export const DETAIL_HINT: Record<DetailLevel, string> = {
  core: 'All 10 fields later tracks need. Lowest cost per shot.',
  extended: 'Adds lens, light, sky and set detail to every shot, at roughly 3× the cost per shot.',
};

function statsLine(a: Attachment): string {
  if (a.status === 'uploading') return `Uploading… ${Math.round(a.fraction * 100)}% of ${formatBytes(a.sizeBytes)}`;
  if (a.status === 'processing') return a.kind === 'audio' ? 'Transcribing…' : 'Reading…';
  if (a.status === 'failed') return a.error?.title ?? 'Something went wrong.';
  if (a.kind === 'text')
    return `${plural(a.text?.split(/\s+/).filter(Boolean).length ?? 0, 'word')} · read in your browser`;
  const s = a.upload?.stats ?? {};
  const parts = [
    s.pages != null ? plural(s.pages, 'page') : null,
    s.durationSec != null ? `${Math.round(s.durationSec)} s` : null,
    s.scenes != null ? plural(s.scenes, 'scene') : null,
    s.dialogueLines != null ? `${plural(s.dialogueLines, 'dialogue line')} found` : null,
    s.words != null && s.pages == null ? plural(s.words, 'word') : null,
    a.upload?.method ?? null,
  ].filter(Boolean);
  return parts.join(' · ') || formatBytes(a.sizeBytes);
}

export function AttachmentRow({ a, onRemove, onRetry }: { a: Attachment; onRemove: () => void; onRetry: () => void }) {
  const storageOff = a.error && isStorageOff(a.error);
  return (
    <div className="file mt-8">
      <div className={`fi ${a.kind === 'audio' ? 'audio' : 'pdf'}`}>
        <Icon name={a.kind === 'audio' ? 'mic' : 'file'} />
      </div>
      <div className="grow">
        <b>{a.fileName}</b>
        <span className={a.status === 'failed' ? 'field-error' : undefined}>
          {storageOff
            ? a.kind === 'audio'
              ? 'Voice notes can’t be uploaded yet. Describe the feeling in your idea instead.'
              : 'PDF uploads aren’t switched on yet. Paste the text or use a .txt file instead.'
            : statsLine(a)}
        </span>
      </div>
      {a.status === 'ready' && (
        <span className="chip ok">
          <Icon name="check" size={12} />
          {a.kind === 'audio' ? 'Transcribed' : 'Ready'}
        </span>
      )}
      {(a.status === 'uploading' || a.status === 'processing') && <span className="chip info">Working</span>}
      {a.status === 'failed' && !storageOff && a.error?.transient !== false && (
        <button type="button" className="btn btn-sm" onClick={onRetry}>
          Retry
        </button>
      )}
      {a.status === 'failed' && <span className="chip bad">{storageOff ? 'Not available' : 'Failed'}</span>}
      <button type="button" className="icon-btn" aria-label={`Remove ${a.fileName}`} onClick={onRemove}>
        <Icon name="x" />
      </button>
    </div>
  );
}

export function VoiceNoteCard({
  notes,
  onRecorded,
  onFiles,
  onRemove,
  onRetry,
  message,
}: {
  notes: Attachment[];
  onRecorded: (blob: Blob, fileName: string) => void;
  onFiles: (files: File[]) => void;
  onRemove: (id: string) => void;
  onRetry: (id: string) => void;
  message: string | null;
}) {
  const rec = useRecorder(onRecorded);
  const picker = useRef<HTMLInputElement>(null);
  const recording = rec.state === 'recording';
  return (
    <div className="card pad">
      <div className="row between">
        <h3>
          Tell us how it should feel{' '}
          <span className="muted" style={{ fontWeight: 500 }}>
            (optional)
          </span>
        </h3>
        <span className="chip">Bonus</span>
      </div>
      <p className="hint mt-4">
        Talk for a minute about the mood, the look and the ending. We use it to skip questions you’ve already answered.
      </p>
      {rec.state !== 'unsupported' && (
        <div className="record mt-12">
          <button
            type="button"
            className={`rec-btn${recording ? ' recording' : ''}`}
            aria-label={recording ? 'Stop recording' : 'Record a voice note'}
            aria-pressed={recording}
            disabled={rec.state === 'starting'}
            onClick={() => (recording ? rec.stop() : void rec.start())}
          >
            {recording ? <Icon name="x" /> : <Icon name="mic" />}
          </button>
          <div className="wave" aria-hidden="true">
            {recording
              ? rec.levels.map((l, i) => <i key={i} style={{ height: `${4 + Math.round(l * 24)}px` }} />)
              : IDLE_WAVE.map((h, i) => <i key={i} style={{ height: `${h}px` }} />)}
          </div>
          <span className="hint" aria-live="polite">
            {recording ? formatDuration(rec.elapsed) : '0:00'}
          </span>
        </div>
      )}
      <p className="hint mt-8">
        {rec.state === 'unsupported' ? 'Recording isn’t supported in this browser. ' : ''}
        <button type="button" className="link-btn" onClick={() => picker.current?.click()}>
          Upload an audio file
        </button>{' '}
        (MP3, M4A, WAV, WebM or OGG)
      </p>
      <input
        ref={picker}
        type="file"
        accept="audio/*"
        hidden
        onChange={(e) => {
          onFiles([...(e.target.files ?? [])]);
          e.target.value = '';
        }}
      />
      {rec.error && <p className="hint bad mt-8">{rec.error}</p>}
      {message && <p className="hint bad mt-8">{message}</p>}
      {notes.map((n) => (
        <div key={n.localId}>
          <AttachmentRow a={n} onRemove={() => onRemove(n.localId)} onRetry={() => onRetry(n.localId)} />
          {n.upload?.text && (
            <details className="mt-8" open>
              <summary className="hint" style={{ cursor: 'pointer' }}>
                Transcript
              </summary>
              <div className="transcript">“{n.upload.text}”</div>
            </details>
          )}
        </div>
      ))}
    </div>
  );
}

export interface SettingsValues {
  title: string;
  /** A FORMATS value, or INTERVIEW_DECIDES. */
  format: string;
  detail: DetailLevel;
}

export function ProjectSettingsCard({
  values,
  onChange,
  titleError,
  children,
}: {
  values: SettingsValues;
  onChange: (patch: Partial<SettingsValues>) => void;
  titleError?: string;
  children?: ReactNode;
}) {
  return (
    <div className="card pad">
      <h3>Project settings</h3>
      <div className="field mt-12">
        <label htmlFor="p-title">Title</label>
        <input
          className={`input${titleError ? ' invalid' : ''}`}
          id="p-title"
          value={values.title}
          maxLength={120}
          placeholder="We’ll suggest one from your story"
          aria-invalid={!!titleError}
          aria-describedby={titleError ? 'p-title-error' : undefined}
          onChange={(e) => onChange({ title: e.target.value })}
        />
        {titleError && (
          <span className="hint bad" id="p-title-error">
            {titleError}
          </span>
        )}
      </div>
      <div className="field mt-12">
        <label htmlFor="p-format">Format</label>
        <select
          className="select"
          id="p-format"
          value={values.format}
          onChange={(e) => onChange({ format: e.target.value })}
        >
          {FORMATS.map((f) => (
            <option key={f} value={f}>
              {FORMAT_LABELS[f]}
            </option>
          ))}
          <option value={INTERVIEW_DECIDES}>Let the interview decide</option>
        </select>
      </div>
      <div className="field mt-12">
        <span className="label" id="detail-label">
          Detail per shot
        </span>
        <div className="seg" role="group" aria-labelledby="detail-label">
          {(['core', 'extended'] as const).map((d) => (
            <button key={d} type="button" aria-pressed={values.detail === d} onClick={() => onChange({ detail: d })}>
              {d === 'core' ? 'Standard' : 'Extended frame detail'}
            </button>
          ))}
        </div>
        <span className="hint">{DETAIL_HINT[values.detail]}</span>
      </div>
      {children}
    </div>
  );
}
