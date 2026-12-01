import type { LookImageView, LookView, PlanView, Shot, VoiceView } from '@gcu/shared';

/**
 * The animatic: every shot of the locked plan held for its length, with the camera move it describes, the best image
 * we have for it and its approved dialogue in the cast voices. Built from views the app already has: no model calls.
 */

export type CameraMove = 'in' | 'out' | 'left' | 'right' | 'up' | 'down' | 'handheld' | 'drift-l' | 'drift-r';

export interface AnimaticLine {
  lineKey: string;
  speaker: string;
  text: string;
  /** Presigned MP3; null plays the line as a subtitle only. */
  url: string | null;
  /** Seconds from the start of the shot. */
  startSec: number;
  durationSec: number;
}

export interface AnimaticCard {
  kind: 'title' | 'shot' | 'end';
  id: string;
  /** Seconds from the start of the animatic. */
  startSec: number;
  durationSec: number;
  sceneNo: number | null;
  sceneTitle: string;
  timeOfDay: string;
  framing: string;
  camera: string;
  whatWeSee: string;
  sound: string;
  image: string | null;
  /** Where the image comes from: the approved final, the storyboard panel, or nothing yet (a text card). */
  imageSource: 'final' | 'panel' | null;
  move: CameraMove;
  lines: AnimaticLine[];
}

export interface Animatic {
  title: string;
  logline: string;
  /** Width over height, from the plan's format. */
  aspect: number;
  cards: AnimaticCard[];
  totalSec: number;
  shots: number;
  shotsWithImages: number;
  linesWithVoice: number;
  lines: number;
  costUsd: number;
}

const TITLE_SEC = 3.5;
const END_SEC = 4.5;
/** A beat before the first line of a shot, and between lines. */
const LEAD_SEC = 0.35;
const GAP_SEC = 0.2;
const TAIL_SEC = 0.4;
/** Unvoiced lines are shown for as long as they take to read. */
const WORDS_PER_SEC = 2.6;

export function aspectOf(ratio: string): number {
  const [w, h] = ratio.split(':').map(Number);
  return w && h && Number.isFinite(w / h) ? w / h : 16 / 9;
}

/** Reads the camera direction the planner wrote ("Slow push in on Theo") as one of a few moves on a still frame. */
export function cameraMove(camera: string, index: number): CameraMove {
  const c = camera.toLowerCase();
  if (/(push|dolly|zoom|move|creep|track)s?(ing)? (in|into|towards|forward|closer)|push-in|close in on/.test(c))
    return 'in';
  if (/(pull|dolly|zoom|move|track)s?(ing)? (back|out|away)|pull-back|reveal|widen/.test(c)) return 'out';
  if (/(pan|track|truck|slide|follow)s?(ing)? (to the )?left|leftward/.test(c)) return 'left';
  if (/(pan|track|truck|slide|follow)s?(ing)? (to the )?right|rightward/.test(c)) return 'right';
  if (/(tilt|crane|boom|rise|rising)s?(ing)? ?up|crane up|tilts? up|rises/.test(c)) return 'up';
  if (/(tilt|crane|boom)s?(ing)? ?down/.test(c)) return 'down';
  if (/hand-?held|shak|jitter|whip/.test(c)) return 'handheld';
  if (/\bpan|\btrack|\bfollow/.test(c)) return index % 2 ? 'left' : 'right';
  return index % 2 ? 'drift-l' : 'drift-r';
}

function usable(img: LookImageView | null | undefined): string | null {
  return img?.url && (img.status === 'approved' || img.status === 'ready') ? img.url : null;
}

function readSec(text: string): number {
  return Math.max(1.2, text.trim().split(/\s+/).length / WORDS_PER_SEC);
}

export function buildAnimatic(plan: PlanView, look: LookView | null, voice: VoiceView | null): Animatic {
  const finals = new Map<string, string>();
  const panels = new Map<string, string>();
  for (const k of look?.keyframes ?? []) {
    const f = usable(k.current);
    if (f) finals.set(k.shotId, f);
    const p = usable(k.panel);
    if (p) panels.set(k.shotId, p);
  }
  for (const b of look?.boards ?? []) {
    for (const p of b.panels) {
      const url = usable(p.current);
      if (url && !panels.has(p.shotId)) panels.set(p.shotId, url);
    }
  }
  const voiced = new Map<string, NonNullable<VoiceView['lines'][number]['current']>>();
  for (const l of voice?.lines ?? []) {
    if (l.current?.url && (l.status === 'approved' || l.status === 'ready')) voiced.set(l.lineKey, l.current);
  }
  const spokenText = new Map((voice?.lines ?? []).map((l) => [l.lineKey, l.text]));
  const names = new Map(plan.characters.map((c) => [c.characterId, c.name]));

  const cards: AnimaticCard[] = [];
  let t = 0;
  const base = {
    sceneNo: null,
    sceneTitle: '',
    timeOfDay: '',
    framing: '',
    camera: '',
    sound: '',
    image: null,
    imageSource: null,
    lines: [],
  } as const;
  cards.push({
    ...base,
    kind: 'title',
    id: 'title',
    startSec: 0,
    durationSec: TITLE_SEC,
    whatWeSee: plan.logline,
    move: 'in',
    lines: [],
  });
  t += TITLE_SEC;

  let shots = 0;
  let withImages = 0;
  let lineCount = 0;
  let voicedCount = 0;
  for (const s of plan.scenes) {
    if (!s.scene) continue;
    for (const shot of s.scene.shots as Shot[]) {
      const lines: AnimaticLine[] = [];
      let at = LEAD_SEC;
      shot.dialogue.forEach((d, i) => {
        // Same key and words as the Voice step: shot ID plus the line's place in the shot.
        const lineKey = `${shot.shotId}_L${String(i + 1).padStart(2, '0')}`;
        const text =
          spokenText.get(lineKey) ??
          d.lineIds
            .map((id) => plan.dialogue[id]?.text ?? '')
            .filter(Boolean)
            .join(' ');
        if (!text) return;
        const take = voiced.get(lineKey);
        const durationSec = take?.durationSec && take.durationSec > 0 ? take.durationSec : readSec(text);
        lines.push({
          lineKey,
          speaker: names.get(d.speakerId) ?? '',
          text,
          url: take?.url ?? null,
          startSec: at,
          durationSec,
        });
        lineCount += 1;
        if (take?.url) voicedCount += 1;
        at += durationSec + GAP_SEC;
      });
      const spoken = lines.length ? at - GAP_SEC + TAIL_SEC : 0;
      const durationSec = Math.max(shot.durationSec, spoken);
      const final = finals.get(shot.shotId) ?? null;
      const panel = final ? null : (panels.get(shot.shotId) ?? null);
      if (final || panel) withImages += 1;
      cards.push({
        kind: 'shot',
        id: shot.shotId,
        startSec: t,
        durationSec,
        sceneNo: s.sceneNo,
        sceneTitle: s.title,
        timeOfDay: s.timeOfDay,
        framing: shot.framing,
        camera: shot.camera,
        whatWeSee: shot.whatWeSee,
        sound: shot.sound,
        image: final ?? panel,
        imageSource: final ? 'final' : panel ? 'panel' : null,
        move: cameraMove(shot.camera, shots),
        lines,
      });
      t += durationSec;
      shots += 1;
    }
  }
  cards.push({
    ...base,
    kind: 'end',
    id: 'end',
    startSec: t,
    durationSec: END_SEC,
    whatWeSee: plan.title,
    move: 'out',
    lines: [],
  });
  t += END_SEC;

  return {
    title: plan.title,
    logline: plan.logline,
    aspect: aspectOf(plan.format.aspectRatio),
    cards,
    totalSec: t,
    shots,
    shotsWithImages: withImages,
    lines: lineCount,
    linesWithVoice: voicedCount,
    costUsd: (look?.cost.totalUsd ?? 0) + (voice?.cost.totalUsd ?? 0),
  };
}

/** The card playing at `t` seconds; the last card once the animatic has ended. */
export function cardAt(a: Animatic, t: number): number {
  let lo = 0;
  let hi = a.cards.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (a.cards[mid]!.startSec <= t) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

export function clock(sec: number): string {
  const s = Math.max(0, Math.floor(sec));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}
