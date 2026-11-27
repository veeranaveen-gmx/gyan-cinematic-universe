import type { FORMATS } from '@gcu/shared';
import {
  CreateProjectRequest,
  MAX_IDEA_CHARS,
  MAX_STORY_CHARS,
  RECOMMENDED_DEFAULTS,
  type DetailLevel,
  type EntryPath,
  type ProjectInput,
} from '@gcu/shared';
import { useEffect, useRef, useState, type DragEvent } from 'react';
import { projectsApi, settingsApi } from '../../api/endpoints';
import { ApiError, isAbortError } from '../../api/problem';
import { Icon } from '../../components/Icon';
import { useOverlays } from '../../components/Overlays';
import { InlineError } from '../../components/States';
import { navigate, paths } from '../../router';
import { useApp, useSaveStatus } from '../../state/AppContext';
import { useResource } from '../../state/useResource';
import { useProjectHeader } from '../ProjectRoutes';
import {
  AttachmentRow,
  INTERVIEW_DECIDES,
  ProjectSettingsCard,
  VoiceNoteCard,
  type SettingsValues,
} from './InputParts';
import { attachmentInputs, useAttachments } from './useAttachments';

const DRAFT_KEY = 'sp-new-project-draft';

interface Draft {
  choice: EntryPath;
  idea: string;
  pasted: string;
  title: string;
  format: string | null;
  detail: DetailLevel | null;
}

const EMPTY_DRAFT: Draft = { choice: 'idea', idea: '', pasted: '', title: '', format: null, detail: null };

/** The form is kept in this browser until the project exists, so leaving and coming back loses nothing. */
function loadDraft(): Draft {
  try {
    const raw = localStorage.getItem(DRAFT_KEY);
    if (!raw) return EMPTY_DRAFT;
    const d = JSON.parse(raw) as Partial<Draft>;
    return {
      choice: d.choice === 'story' ? 'story' : 'idea',
      idea: typeof d.idea === 'string' ? d.idea : '',
      pasted: typeof d.pasted === 'string' ? d.pasted : '',
      title: typeof d.title === 'string' ? d.title : '',
      format: typeof d.format === 'string' ? d.format : null,
      detail: d.detail === 'core' || d.detail === 'extended' ? d.detail : null,
    };
  } catch {
    return EMPTY_DRAFT;
  }
}

function saveDraft(d: Draft | null): void {
  try {
    if (d) localStorage.setItem(DRAFT_KEY, JSON.stringify(d));
    else localStorage.removeItem(DRAFT_KEY);
  } catch {
    // Not kept between visits; the form still works.
  }
}

export function NewProjectScreen() {
  const { queue } = useApp();
  const save = useSaveStatus();
  const { toast } = useOverlays();
  const [draft, setDraft] = useState<Draft>(loadDraft);
  const [dragOver, setDragOver] = useState(false);
  const [fileMessage, setFileMessage] = useState<string | null>(null);
  const [voiceMessage, setVoiceMessage] = useState<string | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [creating, setCreating] = useState(false);
  const picker = useRef<HTMLInputElement>(null);
  const files = useAttachments();
  const story = files.items.filter((a) => a.kind !== 'audio');
  const notes = files.items.filter((a) => a.kind === 'audio');

  // Workspace defaults are for owners and admins; anyone else starts from the recommended ones.
  const defaults = useResource((signal) => settingsApi.defaults({ signal }), []);
  const base = defaults.data?.defaults ?? (defaults.error || !defaults.loading ? RECOMMENDED_DEFAULTS : null);
  const settings: SettingsValues = {
    title: draft.title,
    format: draft.format ?? base?.format ?? RECOMMENDED_DEFAULTS.format,
    detail: draft.detail ?? base?.detail ?? RECOMMENDED_DEFAULTS.detail,
  };

  useProjectHeader(undefined, 'input', draft.title.trim() || 'New project');

  useEffect(() => {
    const t = setTimeout(() => saveDraft(draft), 300);
    return () => clearTimeout(t);
  }, [draft]);

  const update = (patch: Partial<Draft>) => {
    setError(null);
    setDraft((d) => ({ ...d, ...patch }));
  };

  const inputs: ProjectInput[] = [];
  if (draft.choice === 'idea') {
    if (draft.idea.trim()) inputs.push({ kind: 'idea', text: draft.idea.trim() });
  } else {
    inputs.push(...attachmentInputs(story));
    if (draft.pasted.trim()) inputs.push({ kind: 'text', text: draft.pasted.trim(), isIntentEvidence: false });
  }
  inputs.push(...attachmentInputs(notes));

  const request = {
    title: draft.title.trim() || undefined,
    entryPath: draft.choice,
    inputs,
    format: settings.format === INTERVIEW_DECIDES ? null : (settings.format as (typeof FORMATS)[number]),
    detailLevel: settings.detail,
  };
  const parsed = CreateProjectRequest.safeParse(request);
  const ideaTooLong = draft.idea.length > MAX_IDEA_CHARS;
  const pastedTooLong = draft.pasted.length > MAX_STORY_CHARS;
  const blockedBy = files.busy
    ? 'Wait for your files to finish uploading.'
    : !parsed.success
      ? draft.choice === 'idea'
        ? 'Write your idea first.'
        : 'Add your story as a PDF, a .txt file or pasted text.'
      : null;

  const start = async () => {
    if (!parsed.success || creating) return;
    setCreating(true);
    setError(null);
    try {
      const project = await queue.enqueue({
        label: 'your new project',
        run: ({ idempotencyKey, signal }) => projectsApi.create(request, { idempotencyKey, signal }),
      });
      saveDraft(null);
      toast('Project created');
      navigate(paths.project(project.id, 'story'), { replace: true });
    } catch (e) {
      if (!isAbortError(e)) setError(e);
      setCreating(false);
    }
  };

  const onDrop = (e: DragEvent) => {
    e.preventDefault();
    setDragOver(false);
    setFileMessage(files.addFiles([...e.dataTransfer.files]));
  };

  const apiError = error instanceof ApiError ? error : null;
  const fieldError = (path: string) => apiError?.fieldMessage(path);
  const waitingOnRetry = creating && save.state === 'error';

  return (
    <section>
      <div className="page-head">
        <div>
          <h1>Start with your story</h1>
          <p>
            Bring a one-line idea or a finished story. You approve every important step, and nothing expensive runs
            without your go-ahead.
          </p>
        </div>
      </div>
      <div className="choice-grid" role="group" aria-label="What do you have?">
        <button
          type="button"
          className="choice"
          aria-pressed={draft.choice === 'idea'}
          onClick={() => update({ choice: 'idea' })}
        >
          <span className="ic">
            <Icon name="bulb" size={22} />
          </span>
          <span>
            <b>I have an idea</b>
            <span>A sentence or two is enough. We’ll write the story together in a chat.</span>
          </span>
          <span className="radio" />
        </button>
        <button
          type="button"
          className="choice"
          aria-pressed={draft.choice === 'story'}
          onClick={() => update({ choice: 'story' })}
        >
          <span className="ic">
            <Icon name="book" size={22} />
          </span>
          <span>
            <b>I have a finished story</b>
            <span>Paste it or upload a PDF. We’ll go straight to a few questions.</span>
          </span>
          <span className="radio" />
        </button>
      </div>

      <div className="input-layout">
        <div className="stack gap-16">
          {draft.choice === 'idea' ? (
            <div className="card pad">
              <div className="field">
                <label htmlFor="idea-text">Your idea</label>
                <textarea
                  className={`textarea${ideaTooLong || fieldError('inputs') ? ' invalid' : ''}`}
                  id="idea-text"
                  rows={4}
                  value={draft.idea}
                  placeholder="e.g. The boy who cried wolf, as a warm hand-painted animated short…"
                  aria-describedby="idea-count"
                  onChange={(e) => update({ idea: e.target.value })}
                />
                <div className="row between">
                  <span className="hint">Tip: say the feeling you want, not only what happens.</span>
                  <span className={`hint${ideaTooLong ? ' bad' : ''}`} id="idea-count">
                    {draft.idea.length.toLocaleString()} characters
                    {ideaTooLong ? ` (at most ${MAX_IDEA_CHARS.toLocaleString()})` : ''}
                  </span>
                </div>
              </div>
            </div>
          ) : (
            <div className="card pad">
              <div className="field">
                <span className="label">Your story</span>
                <div
                  className={`drop${dragOver ? ' dragover' : ''}`}
                  onDragOver={(e) => {
                    e.preventDefault();
                    setDragOver(true);
                  }}
                  onDragLeave={() => setDragOver(false)}
                  onDrop={onDrop}
                >
                  <Icon name="upload" size={22} />
                  <b>Drop a PDF or .txt file here</b>
                  <span className="hint">
                    or{' '}
                    <button type="button" className="link-btn" onClick={() => picker.current?.click()}>
                      browse files
                    </button>{' '}
                    · several files are fine
                  </span>
                  <input
                    ref={picker}
                    type="file"
                    accept=".pdf,.txt,application/pdf,text/plain"
                    multiple
                    hidden
                    onChange={(e) => {
                      setFileMessage(files.addFiles([...(e.target.files ?? [])]));
                      e.target.value = '';
                    }}
                  />
                </div>
                {fileMessage && <span className="hint bad">{fileMessage}</span>}
                {story.map((a) => (
                  <AttachmentRow
                    key={a.localId}
                    a={a}
                    onRemove={() => files.remove(a.localId)}
                    onRetry={() => files.retry(a.localId)}
                  />
                ))}
                <details className="mt-8" open={draft.pasted.length > 0}>
                  <summary className="hint" style={{ cursor: 'pointer' }}>
                    Or paste the text instead
                  </summary>
                  <textarea
                    className={`textarea mt-8${pastedTooLong ? ' invalid' : ''}`}
                    rows={5}
                    aria-label="Paste your story"
                    placeholder="Paste your story here..."
                    value={draft.pasted}
                    onChange={(e) => update({ pasted: e.target.value })}
                  />
                  {pastedTooLong && (
                    <span className="hint bad">
                      Stories are limited to {MAX_STORY_CHARS.toLocaleString()} characters.
                    </span>
                  )}
                </details>
              </div>
            </div>
          )}

          <VoiceNoteCard
            notes={notes}
            message={voiceMessage}
            onRecorded={(blob, name) => {
              setVoiceMessage(null);
              files.addBlob(blob, name);
            }}
            onFiles={(list) => setVoiceMessage(files.addFiles(list, 'audio'))}
            onRemove={files.remove}
            onRetry={files.retry}
          />
        </div>

        <aside className="sticky-side">
          <ProjectSettingsCard
            values={settings}
            titleError={fieldError('title')}
            onChange={(p) =>
              update({
                ...(p.title !== undefined ? { title: p.title } : {}),
                ...(p.format !== undefined ? { format: p.format } : {}),
                ...(p.detail !== undefined ? { detail: p.detail } : {}),
              })
            }
          >
            <div className="divider" />
            <div className="kv">
              <span>What happens next</span>
              <b>{draft.choice === 'idea' ? 'Story chat' : 'Intent questions'}</b>
            </div>
            <div className="kv">
              <span>Cost to start</span>
              <b>$0.00</b>
            </div>
            <button
              type="button"
              className="btn btn-primary btn-lg mt-16"
              style={{ width: '100%' }}
              disabled={!!blockedBy || creating || ideaTooLong || pastedTooLong}
              title={blockedBy ?? undefined}
              onClick={() => void start()}
            >
              {creating ? 'Creating…' : draft.choice === 'idea' ? 'Start co-writing' : 'Continue to questions'}
              {!creating && <Icon name="arrow-right" />}
            </button>
            {waitingOnRetry ? (
              <p className="hint bad mt-8" role="alert" style={{ textAlign: 'center' }}>
                We couldn’t reach the server. Your project is kept here;{' '}
                <button type="button" className="link-btn" onClick={() => queue.retry()}>
                  try again
                </button>
                .
              </p>
            ) : (
              <p className="hint mt-8" style={{ textAlign: 'center' }}>
                {blockedBy && !creating ? blockedBy : 'You can change any of this later.'}
              </p>
            )}
            {error ? (
              <div className="mt-8">
                <InlineError error={error} />
              </div>
            ) : null}
          </ProjectSettingsCard>
        </aside>
      </div>
    </section>
  );
}
