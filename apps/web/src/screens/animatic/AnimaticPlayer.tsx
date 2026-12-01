import type { LookView, VoiceView } from '@gcu/shared';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { lookApi, planApi, voiceApi } from '../../api/endpoints';
import { describeError } from '../../api/problem';
import { Icon } from '../../components/Icon';
import { money } from '../../lib/format';
import { buildAnimatic, cardAt, clock, type Animatic, type AnimaticCard, type CameraMove } from './timeline';
import '../../styles/animatic.css';

/**
 * "Press play on your story": the locked plan as a timed, voiced animatic. Each shot holds for its planned length with
 * its camera move on the best image we have (final, else storyboard panel, else a text card), and every approved
 * line plays in its cast voice with a subtitle. Runs entirely in the browser from data the app already has.
 */

type Load = { state: 'loading' } | { state: 'error'; message: string } | { state: 'ready'; animatic: Animatic };

async function loadAnimatic(projectId: string, signal: AbortSignal): Promise<Animatic> {
  // Image and voice links are signed for 15 minutes, so the player fetches fresh views each time it opens.
  const [look, voice] = await Promise.allSettled([
    lookApi.get(projectId, { signal }),
    voiceApi.get(projectId, { signal }),
  ]);
  const lv: LookView | null = look.status === 'fulfilled' ? look.value : null;
  const vv: VoiceView | null = voice.status === 'fulfilled' ? voice.value : null;
  const version = lv?.planVersion ?? vv?.planVersion;
  const plan = version
    ? await planApi.version(projectId, version, { signal })
    : await planApi.get(projectId, { signal });
  return buildAnimatic(plan, lv, vv);
}

const ease = (p: number) => (p < 0.5 ? 2 * p * p : 1 - (-2 * p + 2) ** 2 / 2);

/** The transform for a still frame `p` of the way (0–1) through a shot with this camera move. */
function moveTransform(move: CameraMove, p: number, t: number): string {
  const e = ease(Math.min(1, Math.max(0, p)));
  const lerp = (a: number, b: number) => a + (b - a) * e;
  switch (move) {
    case 'in':
      return `scale(${lerp(1.03, 1.2)})`;
    case 'out':
      return `scale(${lerp(1.2, 1.03)})`;
    case 'left':
      return `scale(1.16) translateX(${lerp(-5, 5)}%)`;
    case 'right':
      return `scale(1.16) translateX(${lerp(5, -5)}%)`;
    case 'up':
      return `scale(1.16) translateY(${lerp(-5, 5)}%)`;
    case 'down':
      return `scale(1.16) translateY(${lerp(5, -5)}%)`;
    case 'handheld':
      return `scale(1.1) translate(${Math.sin(t * 2.1) * 0.6 + Math.sin(t * 5.3) * 0.25}%, ${Math.cos(t * 1.7) * 0.5 + Math.sin(t * 4.1) * 0.2}%) rotate(${Math.sin(t * 1.3) * 0.25}deg)`;
    case 'drift-l':
      return `scale(${lerp(1.04, 1.1)}) translateX(${lerp(1.5, -1.5)}%)`;
    case 'drift-r':
      return `scale(${lerp(1.04, 1.1)}) translateX(${lerp(-1.5, 1.5)}%)`;
  }
}

export function AnimaticButton({ projectId, className = 'btn' }: { projectId: string; className?: string }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button type="button" className={`${className} animatic-launch`} onClick={() => setOpen(true)}>
        <Icon name="play" size={16} />
        Play animatic
      </button>
      {open && <AnimaticPlayer projectId={projectId} onClose={() => setOpen(false)} />}
    </>
  );
}

export function AnimaticPlayer({ projectId, onClose }: { projectId: string; onClose: () => void }) {
  const [load, setLoad] = useState<Load>({ state: 'loading' });
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    const ctrl = new AbortController();
    setLoad({ state: 'loading' });
    loadAnimatic(projectId, ctrl.signal)
      .then((animatic) => setLoad({ state: 'ready', animatic }))
      .catch((e: unknown) => {
        if (!ctrl.signal.aborted) setLoad({ state: 'error', message: describeError(e) });
      });
    return () => ctrl.abort();
  }, [projectId, attempt]);

  // A dialog over the whole app: no page scroll behind it, and Escape closes it.
  useEffect(() => {
    const prev = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      document.body.style.overflow = prev;
    };
  }, []);

  return (
    <div className="animatic" role="dialog" aria-modal="true" aria-label="Animatic">
      {load.state === 'loading' && (
        <div className="animatic-status">
          <div className="animatic-spinner" aria-hidden="true" />
          Gathering shots, images and voices…
        </div>
      )}
      {load.state === 'error' && (
        <div className="animatic-status">
          <p>The animatic could not open: {load.message}</p>
          <div className="row gap-8">
            <button type="button" className="btn btn-primary" onClick={() => setAttempt((n) => n + 1)}>
              Try again
            </button>
            <button type="button" className="btn" onClick={onClose}>
              Close
            </button>
          </div>
        </div>
      )}
      {load.state === 'ready' && <Player animatic={load.animatic} onClose={onClose} />}
    </div>
  );
}

function Player({ animatic, onClose }: { animatic: Animatic; onClose: () => void }) {
  const a = animatic;
  const root = useRef<HTMLDivElement>(null);
  const frame = useRef<HTMLDivElement>(null);
  const bar = useRef<HTMLDivElement>(null);
  const timeText = useRef<HTMLSpanElement>(null);
  const tRef = useRef(0);
  const playingRef = useRef(false);
  const [playing, setPlaying] = useState(false);
  const [started, setStarted] = useState(false);
  const [index, setIndex] = useState(0);
  const [line, setLine] = useState<string | null>(null);
  const [fullscreen, setFullscreen] = useState(false);
  const card: AnimaticCard = a.cards[index]!;

  // One audio element per voiced line, loaded up front so lines start on cue.
  const audio = useMemo(() => {
    const m = new Map<string, HTMLAudioElement>();
    for (const c of a.cards) {
      for (const l of c.lines) {
        if (!l.url) continue;
        const el = new Audio();
        el.preload = 'auto';
        el.src = l.url;
        m.set(l.lineKey, el);
      }
    }
    return m;
  }, [a]);
  useEffect(
    () => () => {
      for (const el of audio.values()) {
        el.pause();
        el.removeAttribute('src');
        el.load();
      }
    },
    [audio],
  );
  // Warm the browser cache with every frame so cuts are instant.
  useEffect(() => {
    for (const c of a.cards) {
      if (c.image) new Image().src = c.image;
    }
  }, [a]);

  const syncAudio = useCallback(
    (c: AnimaticCard, local: number, play: boolean) => {
      let shown: string | null = null;
      const active = new Set<string>();
      for (const l of c.lines) {
        if (local >= l.startSec && local < l.startSec + l.durationSec) {
          shown = l.lineKey;
          active.add(l.lineKey);
        }
      }
      for (const [key, el] of audio) {
        if (!play || !active.has(key)) {
          if (!el.paused) el.pause();
          continue;
        }
        const l = c.lines.find((x) => x.lineKey === key)!;
        const want = local - l.startSec;
        if (Math.abs(el.currentTime - want) > 0.35) el.currentTime = Math.max(0, want);
        if (el.paused && want < (Number.isFinite(el.duration) ? el.duration : l.durationSec)) {
          void el.play().catch(() => undefined);
        }
      }
      setLine(shown);
    },
    [audio],
  );

  const paint = useCallback(
    (t: number) => {
      const i = cardAt(a, t);
      const c = a.cards[i]!;
      const local = t - c.startSec;
      if (frame.current) frame.current.style.transform = moveTransform(c.move, local / c.durationSec, t);
      if (bar.current) bar.current.style.width = `${Math.min(100, (t / a.totalSec) * 100)}%`;
      if (timeText.current) timeText.current.textContent = `${clock(t)} / ${clock(a.totalSec)}`;
      setIndex(i);
      syncAudio(c, local, playingRef.current);
    },
    [a, syncAudio],
  );

  // The clock: advances only while playing, so pausing freezes the camera, the subtitle and the voice together.
  useEffect(() => {
    if (!playing) return;
    let last = performance.now();
    let raf = 0;
    const tick = (now: number) => {
      tRef.current = Math.min(a.totalSec, tRef.current + (now - last) / 1000);
      last = now;
      paint(tRef.current);
      if (tRef.current >= a.totalSec) {
        playingRef.current = false;
        setPlaying(false);
        return;
      }
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [playing, a, paint]);

  const setPlay = useCallback(
    (on: boolean) => {
      if (on && tRef.current >= a.totalSec) tRef.current = 0;
      playingRef.current = on;
      setPlaying(on);
      setStarted(true);
      paint(tRef.current);
    },
    [a, paint],
  );
  const seek = useCallback(
    (t: number) => {
      tRef.current = Math.max(0, Math.min(a.totalSec - 0.01, t));
      for (const el of audio.values()) el.pause();
      setStarted(true);
      paint(tRef.current);
    },
    [a, audio, paint],
  );
  const jump = useCallback(
    (delta: number) => {
      const i = Math.max(0, Math.min(a.cards.length - 1, cardAt(a, tRef.current) + delta));
      seek(a.cards[i]!.startSec + 0.001);
    },
    [a, seek],
  );

  const toggleFullscreen = useCallback(() => {
    if (document.fullscreenElement) void document.exitFullscreen();
    else void root.current?.requestFullscreen?.().catch(() => undefined);
  }, []);
  useEffect(() => {
    const on = () => setFullscreen(!!document.fullscreenElement);
    document.addEventListener('fullscreenchange', on);
    return () => document.removeEventListener('fullscreenchange', on);
  }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.target instanceof HTMLElement && e.target.closest('input, textarea, select')) return;
      if (e.key === ' ' || e.key === 'k') {
        e.preventDefault();
        setPlay(!playingRef.current);
      } else if (e.key === 'ArrowRight') jump(1);
      else if (e.key === 'ArrowLeft') jump(-1);
      else if (e.key === 'f') toggleFullscreen();
      else if (e.key === 'Escape' && !document.fullscreenElement) onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [setPlay, jump, toggleFullscreen, onClose]);

  useEffect(() => paint(0), [paint]);

  const current = card.lines.find((l) => l.lineKey === line) ?? null;
  const shotCards = a.cards.filter((c) => c.kind === 'shot');

  return (
    <div className={`animatic-root${fullscreen ? ' is-fullscreen' : ''}`} ref={root}>
      <header className="animatic-top">
        <div className="animatic-title">
          <Icon name="film" size={16} />
          <b>{a.title}</b>
          <span className="muted">Animatic</span>
        </div>
        <button type="button" className="animatic-icon" aria-label="Close the animatic" onClick={onClose} autoFocus>
          <Icon name="x" size={18} />
        </button>
      </header>

      <div className="animatic-stage">
        <div
          className="animatic-screen"
          style={{ aspectRatio: String(a.aspect), ['--ar' as string]: String(a.aspect) }}
        >
          <div className="animatic-frame" ref={frame} key={card.id}>
            {card.kind === 'shot' && card.image ? (
              <img src={card.image} alt={card.whatWeSee} draggable={false} />
            ) : card.kind === 'shot' ? (
              <div className="animatic-card">
                <span className="animatic-card-kicker">
                  {card.id} · {card.framing}
                </span>
                <p>{card.whatWeSee}</p>
              </div>
            ) : (
              <div className={`animatic-card animatic-${card.kind}`}>
                {card.kind === 'title' ? (
                  <>
                    <span className="animatic-card-kicker">GMX Cinematic Universe presents</span>
                    <h2>{a.title}</h2>
                    <p>{a.logline}</p>
                  </>
                ) : (
                  <>
                    <h2>{a.title}</h2>
                    <p>
                      {a.shots} shots · {clock(a.totalSec)} · {a.linesWithVoice} voiced lines
                    </p>
                    <span className="animatic-card-kicker">From one idea to a voiced animatic</span>
                  </>
                )}
              </div>
            )}
          </div>
          <div className="animatic-vignette" aria-hidden="true" />
          {card.kind === 'shot' && (
            <div className="animatic-slate">
              <b>{card.id}</b>
              <span>
                {card.framing} · {card.camera}
              </span>
              {card.imageSource === 'panel' && <span className="animatic-tag">Storyboard</span>}
            </div>
          )}
          {current && (
            <div className="animatic-sub" aria-live="polite">
              {current.speaker && <b>{current.speaker}</b>}
              <span>{current.text}</span>
            </div>
          )}
          {!started && (
            <button type="button" className="animatic-poster" onClick={() => setPlay(true)}>
              <span className="animatic-play-big" aria-hidden="true">
                <Icon name="play" size={34} />
              </span>
              <span className="animatic-poster-text">
                <b>Press play on your story</b>
                <span>
                  {a.shots} shots · {clock(a.totalSec)} · {a.shotsWithImages} of {a.shots} with images ·{' '}
                  {a.linesWithVoice} of {a.lines} lines voiced
                  {a.costUsd > 0 ? ` · ${money(a.costUsd)} of images and voices` : ''}
                </span>
              </span>
            </button>
          )}
        </div>
      </div>

      <footer className="animatic-controls">
        <div className="animatic-scrub" role="group" aria-label="Shots">
          {shotCards.map((c) => (
            <button
              key={c.id}
              type="button"
              className={`animatic-seg${c.id === card.id ? ' on' : ''}${c.image ? '' : ' no-image'}`}
              style={{ flexGrow: c.durationSec }}
              title={`${c.id} · ${c.framing}`}
              aria-label={`Jump to ${c.id}`}
              onClick={() => seek(c.startSec + 0.001)}
            />
          ))}
        </div>
        <div className="animatic-progress" aria-hidden="true">
          <div ref={bar} />
        </div>
        <div className="animatic-buttons">
          <button type="button" className="animatic-icon" aria-label="Previous shot" onClick={() => jump(-1)}>
            <Icon name="prev" size={18} />
          </button>
          <button
            type="button"
            className="animatic-icon animatic-main"
            aria-label={playing ? 'Pause' : 'Play'}
            onClick={() => setPlay(!playing)}
          >
            <Icon name={playing ? 'pause' : 'play'} size={20} />
          </button>
          <button type="button" className="animatic-icon" aria-label="Next shot" onClick={() => jump(1)}>
            <Icon name="next" size={18} />
          </button>
          <span className="animatic-time" ref={timeText}>
            0:00 / {clock(a.totalSec)}
          </span>
          <span className="animatic-now">
            {card.kind === 'shot' ? `Scene ${card.sceneNo} · ${card.sceneTitle} · ${card.timeOfDay}` : ''}
          </span>
          <button
            type="button"
            className="animatic-icon"
            aria-label={fullscreen ? 'Exit full screen' : 'Full screen'}
            onClick={toggleFullscreen}
          >
            <Icon name="expand" size={18} />
          </button>
        </div>
      </footer>
    </div>
  );
}
