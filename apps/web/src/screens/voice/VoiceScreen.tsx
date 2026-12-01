import {
  VOICE_UPLOAD_MAX_BYTES,
  VOICE_UPLOAD_TYPES,
  type CastView,
  type LineReview,
  type LineView,
  type ProjectView,
  type TakeView,
  type VoiceView,
} from '@gcu/shared';
import { useCallback, useEffect, useRef, useState } from 'react';
import { newIdempotencyKey } from '../../api/client';
import { projectsApi, voiceApi } from '../../api/endpoints';
import { describeError } from '../../api/problem';
import { subscribeProjectEvents } from '../../api/sse';
import { Icon, Typing } from '../../components/Icon';
import { useOverlays } from '../../components/Overlays';
import { EmptyState, ErrorState, LoadingState } from '../../components/States';
import { money } from '../../lib/format';
import { navigate, paths } from '../../router';
import { isLocked } from '../../state/stages';
import { useResource } from '../../state/useResource';
import { BackHome } from '../common';
import { useProjectHeader } from '../ProjectRoutes';
import { AnimaticButton } from '../animatic/AnimaticPlayer';
import { NextStepCard } from '../../components/NextStep';
import { useTrackCompletion } from '../look/LookScreen';
import '../../styles/look.css';
import '../../styles/voice.css';

/**
 * Track 03 "Voice": cast a voice per speaking character (hear an audition, approve or ask for another), then every line
 * is performed in its direction, checked word for word and for length, heard by the voice director, and approved in
 * script order. A retake takes a one-line note and redoes only that line.
 */

type Tab = 'cast' | 'lines' | 'export';

const VERDICT: Record<LineReview['verdict'], { label: string; tone: string }> = {
  approve: { label: 'Sounds right', tone: 'ok' },
  check: { label: 'Have a listen', tone: 'warn' },
  retake: { label: 'Retake suggested', tone: 'bad' },
};

function useVoiceActions(projectId: string, apply: (v: VoiceView) => void) {
  const { toast } = useOverlays();
  const [busy, setBusy] = useState<string | null>(null);
  const run = useCallback(
    async (key: string, call: (o: { idempotencyKey: string }) => Promise<VoiceView>, done?: string) => {
      setBusy(key);
      try {
        apply(await call({ idempotencyKey: newIdempotencyKey() }));
        if (done) toast(done);
      } catch (e) {
        toast(describeError(e));
      } finally {
        setBusy(null);
      }
    },
    [apply, toast],
  );
  return { busy, run, projectId };
}
type Actions = ReturnType<typeof useVoiceActions>;

export function VoiceScreen({ projectId }: { projectId: string }) {
  const project = useResource((signal) => projectsApi.get(projectId, { signal }), [projectId]);
  const voice = useResource((signal) => voiceApi.get(projectId, { signal }), [projectId]);
  const [override, setOverride] = useState<VoiceView | null>(null);
  useProjectHeader(project.data, 'voice');

  // Takes are performed in the background; every change arrives as a `voice.updated` event and the view is refetched.
  const reload = voice.reload;
  const timer = useRef<ReturnType<typeof setTimeout>>();
  useEffect(() => {
    const close = subscribeProjectEvents(projectId, {
      onEvent: (e) => {
        if (e.type !== 'voice.updated' && e.type !== 'budget.alert') return;
        clearTimeout(timer.current);
        timer.current = setTimeout(() => {
          setOverride(null);
          reload();
        }, 400);
      },
      onOpen: () => reload(),
    });
    return () => {
      clearTimeout(timer.current);
      close();
    };
  }, [projectId, reload]);

  const view = override ?? voice.data;
  const apply = useCallback((v: VoiceView) => setOverride(v), []);

  if (project.error && !project.data) {
    return <ErrorState error={project.error} onRetry={project.reload} actions={<BackHome />} />;
  }
  if (!project.data) return <LoadingState label="Opening the voices…" />;
  if (!isLocked(project.data.stage)) {
    return (
      <section id="screen-voice">
        <EmptyState
          icon="lock"
          title="Lock your shot plan first"
          actions={
            <button
              type="button"
              className="btn btn-primary"
              onClick={() => navigate(paths.project(projectId, 'plan'))}
            >
              Go to shot plan
            </button>
          }
        >
          Every line is spoken exactly as written in the approved plan, with its delivery note and the shot&rsquo;s
          length.
        </EmptyState>
      </section>
    );
  }
  if (voice.error && !view) return <ErrorState error={voice.error} onRetry={voice.reload} actions={<BackHome />} />;
  if (!view) return <LoadingState label="Opening the voices…" />;
  if (view.blockedBy) {
    return (
      <section id="screen-voice">
        <EmptyState icon="lock" title="Not ready yet">
          {view.blockedBy}
        </EmptyState>
      </section>
    );
  }
  return <VoiceReady projectId={projectId} project={project.data} view={view} apply={apply} />;
}

function VoiceReady(props: {
  projectId: string;
  project: ProjectView;
  view: VoiceView;
  apply: (v: VoiceView) => void;
}) {
  const { projectId, project, view } = props;
  const actions = useVoiceActions(projectId, props.apply);
  useTrackCompletion(projectId, 'voice', view.phase === 'done');
  const defaultTab: Tab = view.phase === 'casting' ? 'cast' : view.phase === 'done' ? 'export' : 'lines';
  const [tab, setTab] = useState<Tab>(defaultTab);
  const lastPhase = useRef(view.phase);
  useEffect(() => {
    if (view.phase !== lastPhase.current) {
      lastPhase.current = view.phase;
      setTab(defaultTab);
    }
  }, [view.phase, defaultTab]);

  if (view.phase === 'not_started') return <StartCard view={view} actions={actions} />;
  const castDone = view.cast.filter((c) => c.status === 'approved').length;
  const linesDone = view.lines.filter((l) => l.status === 'approved').length;
  return (
    <section id="screen-voice">
      <div className="page-head look-head">
        <div>
          <h1>Voices and dialogue</h1>
          <p>
            Every line of locked shot plan v{view.planVersion} of <b>{project.title}</b>, spoken word for word. Approve
            a voice for each character, then each line in script order. To redo one, say what to change: only that line
            is performed again.
          </p>
        </div>
        <div className="stack gap-8 look-head-side">
          <CostCard view={view} />
          <AnimaticButton projectId={projectId} />
        </div>
      </div>
      {view.phase === 'done' && (
        <NextStepCard
          projectId={projectId}
          from="voice"
          done
          extra={
            <>
              <button type="button" className="btn" onClick={() => navigate(paths.project(projectId, 'export'))}>
                Back to export
              </button>
              <AnimaticButton projectId={projectId} className="btn btn-primary" />
            </>
          }
        />
      )}
      <div className="tabs" role="tablist">
        <TabButton id="cast" tab={tab} setTab={setTab} label="Cast" count={`${castDone} of ${view.cast.length}`} />
        <TabButton id="lines" tab={tab} setTab={setTab} label="Lines" count={`${linesDone} of ${view.lines.length}`} />
        <TabButton id="export" tab={tab} setTab={setTab} label="Export" />
      </div>
      {tab === 'cast' && <CastTab view={view} actions={actions} />}
      {tab === 'lines' && <LinesTab view={view} actions={actions} />}
      {tab === 'export' && <ExportTab projectId={projectId} view={view} />}
    </section>
  );
}

function TabButton(props: { id: Tab; tab: Tab; setTab: (t: Tab) => void; label: string; count?: string }) {
  return (
    <button
      type="button"
      role="tab"
      className="tab"
      aria-selected={props.tab === props.id}
      onClick={() => props.setTab(props.id)}
    >
      {props.label}
      {props.count && <span className="chip">{props.count}</span>}
    </button>
  );
}

function estimate(usd: number | null): string {
  return usd === null ? 'Set the voice model prices in Settings to see an estimate.' : `About ${money(usd)}.`;
}

function CostCard({ view }: { view: VoiceView }) {
  const c = view.cost;
  return (
    <div className="card pad look-cost" aria-label="Cost of this step">
      <span className="muted">Spent on this step</span>
      <b className="look-cost-big">{money(c.totalUsd)}</b>
      <div className="look-cost-row">
        <span>Approved lines</span>
        <b>
          {c.approvedLines} of {view.lines.length}
        </b>
      </div>
      <div className="look-cost-row">
        <span>Cost per approved line</span>
        <b>{c.perApprovedLine === null ? '—' : money(c.perApprovedLine)}</b>
      </div>
      {c.unpriced && <p className="hint warn">A model in use has no price in Settings, so this is a lower bound.</p>}
    </div>
  );
}

function StartCard({ view, actions }: { view: VoiceView; actions: Actions }) {
  return (
    <section id="screen-voice">
      <div className="page-head">
        <div>
          <h1>Voices and dialogue</h1>
          <p>
            {view.cast.length} speaking characters and {view.lines.length} lines in the plan. First, a voice is cast for
            each character and you hear a short audition of their most demanding line.
          </p>
        </div>
      </div>
      <div className="card pad look-start">
        <ul className="voice-castlist">
          {view.cast.map((c) => (
            <li key={c.characterId}>
              <b>{c.name}</b> <span className="muted">· {c.lineCount} lines</span>
              <div className="hint">{c.description}</div>
            </li>
          ))}
        </ul>
        <div className="row mt-12 wrap">
          <button
            type="button"
            className="btn btn-primary btn-lg"
            disabled={actions.busy !== null}
            onClick={() => void actions.run('start', (o) => voiceApi.start(actions.projectId, o))}
          >
            <Icon name="mic" />
            {actions.busy === 'start' ? 'Starting…' : 'Cast the voices'}
          </button>
          <span className="muted">{estimate(view.estimates.cast)}</span>
        </div>
      </div>
    </section>
  );
}

function Player({ take, label }: { take: TakeView | null; label: string }) {
  if (!take) return null;
  if (take.status === 'queued' || take.status === 'generating') {
    return (
      <div className="voice-wait" role="status">
        <Typing />
        {take.status === 'queued' ? 'Waiting for the voice' : 'Recording'}
      </div>
    );
  }
  if (!take.url) return null;
  return <audio className="voice-audio" controls preload="none" src={take.url} aria-label={label} />;
}

// ---------------------------------------------------------------- cast

const CAST_CHIP: Record<CastView['status'], { label: string; tone: string }> = {
  not_started: { label: 'Not cast', tone: '' },
  preparing: { label: 'Casting', tone: 'info' },
  ready: { label: 'Listen and approve', tone: 'accent' },
  approved: { label: 'Approved', tone: 'ok' },
  failed: { label: 'Needs you', tone: 'bad' },
};

function CastTab({ view, actions }: { view: VoiceView; actions: Actions }) {
  const allApproved = view.cast.every((c) => c.status === 'approved');
  return (
    <div>
      <div className="voice-cast-grid">
        {view.cast.map((c) => (
          <CastCard key={c.characterId} cast={c} view={view} actions={actions} />
        ))}
      </div>
      {allApproved && view.canStartLines && <StartLines view={view} actions={actions} />}
    </div>
  );
}

function CastCard({ cast, view, actions }: { cast: CastView; view: VoiceView; actions: Actions }) {
  const { ask } = useOverlays();
  const [recording, setRecording] = useState(false);
  const busy = actions.busy !== null;
  const chip = CAST_CHIP[cast.status];
  const locked = cast.status === 'approved';
  const another = async () => {
    const comment = await ask({
      title: `A different voice for ${cast.name}`,
      text: 'Say what to change. A new voice is cast and auditioned; the voice you turned down is not offered again.',
      ok: 'Cast again',
      icon: 'mic',
      comment: { placeholder: 'e.g. Younger and cheekier, less polished', label: 'What should be different?' },
    });
    if (comment) {
      await actions.run(cast.characterId, (o) =>
        voiceApi.decideCast(actions.projectId, cast.characterId, { decision: 'reject', comment }, o),
      );
    }
  };
  const design = async () => {
    const designPrompt = await ask({
      title: `Design a voice for ${cast.name}`,
      text: 'Describe the voice: age, accent, timbre, pace. Custom voices need Google to enable voice creation for this project.',
      ok: 'Design and audition',
      icon: 'wand',
      comment: { placeholder: cast.designPrompt, label: 'Describe the voice' },
    });
    if (designPrompt) {
      await actions.run(cast.characterId, (o) =>
        voiceApi.setCast(actions.projectId, cast.characterId, { mode: 'designed', designPrompt }, o),
      );
    }
  };
  return (
    <article className="card voice-card">
      <header className="voice-card-head">
        <div>
          <h3>{cast.name}</h3>
          <span className="hint">
            {cast.lineCount} line{cast.lineCount === 1 ? '' : 's'}
          </span>
        </div>
        <span className={`chip ${chip.tone}`}>{chip.label}</span>
      </header>
      <p className="hint">{cast.description}</p>
      <label className="field">
        <span className="label">Voice</span>
        <select
          className="input"
          value={cast.mode === 'preset' ? (cast.preset ?? '') : `__${cast.mode}`}
          disabled={busy || locked || cast.status === 'preparing'}
          onChange={(e) => {
            const preset = e.target.value;
            if (!preset || preset.startsWith('__')) return;
            void actions.run(cast.characterId, (o) =>
              voiceApi.setCast(actions.projectId, cast.characterId, { mode: 'preset', preset }, o),
            );
          }}
        >
          {cast.mode === 'preset' && !cast.preset && <option value="">Choosing…</option>}
          {cast.mode !== 'preset' && (
            <option value={`__${cast.mode}`}>{cast.mode === 'designed' ? 'Designed voice' : 'Your recording'}</option>
          )}
          {view.presets.map((p) => (
            <option key={p.name} value={p.name}>
              {p.name} · {p.style}
            </option>
          ))}
        </select>
      </label>
      <p className="voice-quote">&ldquo;{cast.auditionLine}&rdquo;</p>
      <Player
        take={cast.status === 'preparing' && !cast.audition ? ({ status: 'queued' } as TakeView) : cast.audition}
        label={`Audition of ${cast.name}`}
      />
      {cast.error && <p className="hint warn">{cast.error}</p>}
      <div className="row wrap look-acts">
        {cast.status === 'ready' && (
          <button
            type="button"
            className="btn btn-sm btn-ok"
            disabled={busy}
            onClick={() =>
              void actions.run(cast.characterId, (o) =>
                voiceApi.decideCast(actions.projectId, cast.characterId, { decision: 'approve' }, o),
              )
            }
          >
            <Icon name="check" size={14} />
            Approve voice
          </button>
        )}
        {(cast.status === 'ready' || cast.status === 'failed') && (
          <button type="button" className="btn btn-sm" disabled={busy} onClick={() => void another()}>
            <Icon name="undo" size={14} />
            Different voice
          </button>
        )}
        {cast.status === 'failed' && (
          <button
            type="button"
            className="btn btn-sm"
            disabled={busy}
            onClick={() =>
              void actions.run(cast.characterId, (o) => voiceApi.retryCast(actions.projectId, cast.characterId, o))
            }
          >
            <Icon name="history" size={14} />
            Try again
          </button>
        )}
        {!locked && cast.status !== 'preparing' && (
          <>
            <button type="button" className="btn btn-sm btn-ghost" disabled={busy} onClick={() => void design()}>
              <Icon name="wand" size={14} />
              Describe a voice
            </button>
            <button
              type="button"
              className="btn btn-sm btn-ghost"
              disabled={busy}
              onClick={() => setRecording((r) => !r)}
            >
              <Icon name="upload" size={14} />
              Use a recording
            </button>
          </>
        )}
      </div>
      {recording && !locked && <RecordingForm cast={cast} actions={actions} onDone={() => setRecording(false)} />}
    </article>
  );
}

/** A real voice the creator may use: a sample of it and the speaker's spoken consent, both uploaded. */
function RecordingForm({ cast, actions, onDone }: { cast: CastView; actions: Actions; onDone: () => void }) {
  const { toast } = useOverlays();
  const [source, setSource] = useState<File | null>(null);
  const [consent, setConsent] = useState<File | null>(null);
  const [permission, setPermission] = useState(false);
  const [busy, setBusy] = useState(false);
  const upload = async (file: File, part: 'source' | 'consent') => {
    if (!(VOICE_UPLOAD_TYPES as readonly string[]).includes(file.type))
      throw new Error('Choose a WAV, MP3, M4A, WebM or Ogg recording.');
    if (file.size > VOICE_UPLOAD_MAX_BYTES) throw new Error('That recording is larger than 20 MB.');
    const ticket = await voiceApi.uploadTicket(
      actions.projectId,
      {
        characterId: cast.characterId,
        part,
        contentType: file.type as (typeof VOICE_UPLOAD_TYPES)[number],
        sizeBytes: file.size,
      },
      { idempotencyKey: newIdempotencyKey() },
    );
    const put = await fetch(ticket.url, { method: 'PUT', headers: ticket.headers, body: file });
    if (!put.ok) throw new Error('The upload did not finish. Try again.');
    return ticket.token;
  };
  const submit = async () => {
    if (!source || !consent || !permission) return;
    setBusy(true);
    try {
      const [sourceToken, consentToken] = await Promise.all([upload(source, 'source'), upload(consent, 'consent')]);
      await actions.run(
        cast.characterId,
        (o) =>
          voiceApi.useRecording(
            actions.projectId,
            { characterId: cast.characterId, sourceToken, consentToken, permission: true },
            o,
          ),
        'Recording received; the voice is being made.',
      );
      onDone();
    } catch (e) {
      toast(describeError(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="voice-record">
      <label className="field">
        <span className="label">A clear sample of the voice (10 to 60 seconds)</span>
        <input
          type="file"
          accept={VOICE_UPLOAD_TYPES.join(',')}
          onChange={(e) => setSource(e.target.files?.[0] ?? null)}
        />
      </label>
      <label className="field">
        <span className="label">The speaker saying they consent to this voice being used</span>
        <input
          type="file"
          accept={VOICE_UPLOAD_TYPES.join(',')}
          onChange={(e) => setConsent(e.target.files?.[0] ?? null)}
        />
      </label>
      <label className="row">
        <input type="checkbox" checked={permission} onChange={(e) => setPermission(e.target.checked)} />
        <span>This is my voice, or I have the speaker&rsquo;s permission to use it.</span>
      </label>
      <button
        type="button"
        className="btn btn-sm btn-primary mt-12"
        disabled={busy || !source || !consent || !permission}
        onClick={() => void submit()}
      >
        {busy ? 'Uploading…' : 'Make this voice'}
      </button>
    </div>
  );
}

function StartLines({ view, actions }: { view: VoiceView; actions: Actions }) {
  return (
    <div className="card pad mt-16 row wrap">
      <button
        type="button"
        className="btn btn-primary btn-lg"
        disabled={actions.busy !== null}
        onClick={() => void actions.run('lines', (o) => voiceApi.startLines(actions.projectId, undefined, o))}
      >
        <Icon name="mic" />
        {actions.busy === 'lines' ? 'Starting…' : `Perform all ${view.lines.length} lines`}
      </button>
      <span className="muted">Two takes per line; the best is picked for you. {estimate(view.estimates.lines)}</span>
    </div>
  );
}

// ---------------------------------------------------------------- lines

const LINE_CHIP: Record<LineView['status'], { label: string; tone: string }> = {
  not_started: { label: 'Not performed', tone: '' },
  performing: { label: 'Recording', tone: 'info' },
  ready: { label: 'Ready for review', tone: 'accent' },
  approved: { label: 'Approved', tone: 'ok' },
  failed: { label: 'Needs you', tone: 'bad' },
};

function LinesTab({ view, actions }: { view: VoiceView; actions: Actions }) {
  if (view.phase === 'casting') {
    return <p className="hint">Approve a voice for every character first; lines are performed in those voices.</p>;
  }
  const notStarted = view.lines.some((l) => l.status === 'not_started');
  // The next line to approve, in script order.
  const next = view.lines.find((l) => l.status !== 'approved');
  return (
    <div>
      {notStarted && view.canStartLines && <StartLines view={view} actions={actions} />}
      <ol className="voice-lines">
        {view.lines.map((l) => (
          <LineRow key={l.lineKey} line={l} actions={actions} isNext={next?.lineKey === l.lineKey} />
        ))}
      </ol>
    </div>
  );
}

function LineRow({ line, actions, isNext }: { line: LineView; actions: Actions; isNext: boolean }) {
  const { ask } = useOverlays();
  const busy = actions.busy !== null;
  const chip = LINE_CHIP[line.status];
  const take = line.current;
  const retake = async () => {
    const comment = await ask({
      title: `Retake ${line.lineKey}`,
      text: 'Say how it should sound. Only this line is performed again, in the same voice, with your note.',
      ok: 'Retake',
      icon: 'mic',
      comment: { placeholder: 'e.g. More scared, a little quieter', label: 'Director’s note' },
    });
    if (comment)
      await actions.run(line.lineKey, (o) =>
        voiceApi.decideLine(actions.projectId, line.lineKey, { decision: 'reject', comment }, o),
      );
  };
  return (
    <li className={`card voice-line${isNext ? ' next' : ''}`}>
      <div className="voice-line-head">
        <code>{line.lineKey}</code>
        <b>{line.speakerName}</b>
        <span className={`chip ${chip.tone}`}>{chip.label}</span>
      </div>
      <p className="voice-quote">&ldquo;{line.text}&rdquo;</p>
      <p className="hint">
        {line.delivery} · {line.emotion} · shot {line.shotSec} s
      </p>
      <Player
        take={line.status === 'performing' ? ({ status: 'generating' } as TakeView) : take}
        label={`${line.lineKey} take`}
      />
      {take && line.status !== 'performing' && <Checks take={take} shotSec={line.shotSec} />}
      {line.takes.length > 1 && line.status === 'ready' && (
        <div className="voice-takes">
          {line.takes.map((t) => (
            <button
              key={t.id}
              type="button"
              className={`chip-btn${t.chosen ? ' on' : ''}`}
              disabled={busy || t.status !== 'ready' || t.chosen}
              title={t.wordsExact === false ? `Heard: ${t.transcript ?? ''}` : undefined}
              onClick={() => void actions.run(t.id, (o) => voiceApi.chooseTake(actions.projectId, t.id, o))}
            >
              Take {t.take}
              {t.wordsExact === false ? ' · words differ' : ''}
            </button>
          ))}
        </div>
      )}
      {line.takes.find((t) => t.error) && line.status === 'failed' && (
        <p className="hint warn">{line.takes.find((t) => t.error)!.error}</p>
      )}
      <div className="row wrap look-acts">
        {line.status === 'ready' && take && (
          <button
            type="button"
            className="btn btn-sm btn-ok"
            disabled={busy}
            onClick={() =>
              void actions.run(line.lineKey, (o) =>
                voiceApi.decideLine(actions.projectId, line.lineKey, { decision: 'approve' }, o),
              )
            }
          >
            <Icon name="check" size={14} />
            Approve
          </button>
        )}
        {(line.status === 'ready' || line.status === 'approved' || line.status === 'failed') && (
          <button type="button" className="btn btn-sm" disabled={busy} onClick={() => void retake()}>
            <Icon name="edit" size={14} />
            Retake
          </button>
        )}
        {line.status === 'failed' && (
          <button
            type="button"
            className="btn btn-sm"
            disabled={busy}
            onClick={() =>
              void actions.run(line.lineKey, (o) => voiceApi.retryLine(actions.projectId, line.lineKey, o))
            }
          >
            <Icon name="history" size={14} />
            Try again
          </button>
        )}
      </div>
    </li>
  );
}

function Checks({ take, shotSec }: { take: TakeView; shotSec: number }) {
  const v = take.review ? VERDICT[take.review.verdict] : null;
  return (
    <div className="voice-checks">
      <span className={`chip ${take.wordsExact ? 'ok' : 'bad'}`} title={take.transcript ?? undefined}>
        {take.wordsExact ? 'Exact words' : 'Words differ'}
      </span>
      <span className={`chip ${take.fitsShot ? 'ok' : 'warn'}`}>
        {take.durationSec ?? '—'} s of {shotSec} s{take.fitted ? ' · fitted' : ''}
      </span>
      {take.review && (
        <>
          <span className="chip">Heard: {take.review.emotionHeard}</span>
          {v && <span className={`chip ${v.tone}`}>{v.label}</span>}
          <span className="hint">{take.review.note}</span>
        </>
      )}
      {!take.wordsExact && take.transcript && <span className="hint">Heard: &ldquo;{take.transcript}&rdquo;</span>}
    </div>
  );
}

// ---------------------------------------------------------------- export

function ExportTab({ projectId, view }: { projectId: string; view: VoiceView }) {
  const { toast } = useOverlays();
  const [busy, setBusy] = useState(false);
  const approved = view.lines.filter((l) => l.status === 'approved').length;
  const download = async () => {
    const tab = window.open('', '_blank');
    setBusy(true);
    try {
      const exp = await voiceApi.export(projectId, { idempotencyKey: newIdempotencyKey() });
      if (tab) {
        tab.opener = null;
        tab.location.href = exp.url;
      } else window.location.assign(exp.url);
      toast(`${exp.files} lines packed.`);
    } catch (e) {
      tab?.close();
      toast(describeError(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div>
      <div className="row wrap">
        <button
          type="button"
          className="btn btn-primary btn-lg"
          disabled={busy || !approved}
          onClick={() => void download()}
        >
          <Icon name="download" />
          {busy ? 'Packing…' : 'Download the Voice pack (.zip)'}
        </button>
        <span className="muted">
          {approved} of {view.lines.length} lines approved. Only approved lines are included.
        </span>
      </div>
      <pre className="look-tree mt-16">
        {`voice-pack/
├─ lines/             ${view.lines
          .slice(0, 3)
          .map((l) => `${l.lineKey}.mp3`)
          .join(' · ')} … (${approved} files)
├─ voice-review.pdf   file, line, direction, emotion heard, words and length, verdict, takes
├─ cast.json          each character's voice and when it was approved
└─ usage-log.csv      every model call, the total and the cost per approved line`}
      </pre>
    </div>
  );
}
