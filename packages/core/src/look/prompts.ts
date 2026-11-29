import type { Character, Location, PlanScene, Shot } from '@gcu/shared';
import { agentTask } from '../agents/loader.js';

/**
 * The words of every Track 02 image request, built in code from the locked plan. The art-director agent's task text
 * is the system instruction (stable, so it caches); this module writes the per-image prompt.
 */

export type LookTask = 'character' | 'location' | 'panel' | 'keyframe';

export interface ImageBrief {
  /** System instruction for the image model. */
  system: string;
  /** `art-director@<hash>`, recorded with the image. */
  promptVersion: string;
  prompt: string;
  aspectRatio: string;
}

/**
 * What every image request knows about the film, built in code from the locked plan, so a single image is drawn as
 * part of this story and not on its own: the logline, the creator's intent, the world and the scene order.
 */
export interface FilmContext {
  title: string;
  logline: string;
  /** The creator's intent from the plan's front page. */
  intent: string;
  /** Each place of the film, "Hillside pasture: a green hillside above the village…". */
  world: string[];
  /** Each scene in order, "S03 The real wolf (dusk into night): Theo on the wall; a wolf slips out…". */
  scenes: string[];
}

export interface ShotContext {
  film?: FilmContext;
  /** Every shot of this scene in order, one line each; the shot being drawn is marked. */
  sceneBeats?: string[];
  /** The shot just before and just after (across scene boundaries), for continuity of light, props and position. */
  previous?: string | null;
  next?: string | null;
  shot: Shot;
  scene: Pick<PlanScene, 'sceneId' | 'title' | 'timeOfDay'>;
  /** Named characters in the shot, from the plan's character list (crowd groups are not included). */
  characters: Character[];
  /** Crowd groups in the shot without a sheet (villagers). */
  groups: string[];
  location: Location;
  /** The exact dialogue of the shot, "THEO: “Wolf! Please, this time it's real!”", for expression and mouth shape. */
  dialogue: string[];
}

/** Gemini image models accept these aspect ratios; anything else is drawn at the nearest one. */
const SUPPORTED_RATIOS = ['1:1', '2:3', '3:2', '3:4', '4:3', '4:5', '5:4', '9:16', '16:9', '21:9'] as const;

export function nearestAspectRatio(ratio: string): string {
  const [w, h] = ratio.split(':').map(Number);
  if (!w || !h) return '16:9';
  const target = w / h;
  let best: string = '16:9';
  let bestDiff = Infinity;
  for (const r of SUPPORTED_RATIOS) {
    const [a, b] = r.split(':').map(Number);
    const diff = Math.abs(a! / b! - target);
    if (diff < bestDiff) {
      best = r;
      bestDiff = diff;
    }
  }
  return best;
}

function task(name: LookTask): { system: string; version: string } {
  return agentTask('art-director', name);
}

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1).trimEnd()}…` : s);

/** The film block that opens every prompt. */
export function filmLines(film: FilmContext | undefined): string[] {
  if (!film) return [];
  return [
    `Film: "${film.title}". ${film.logline}`,
    `Creator's intent: ${clip(film.intent, 700)}`,
    `The world of the film: ${film.world.map((w) => clip(w, 220)).join(' | ')}`,
    `The story in scenes: ${film.scenes.map((s) => clip(s, 260)).join(' | ')}`,
    '',
  ];
}

function changeRequest(comment: string | null): string {
  return comment
    ? `\n\nChange request from the creator for this new version: ${comment}\nThe previous version is attached; change only what the request asks.`
    : '';
}

export function characterBrief(input: {
  style: string;
  character: Character;
  comment: string | null;
  film?: FilmContext;
  /** The shots this character is in, one line each ("S01_SH04: stands on the wall and shouts"), up to 8. */
  appearances?: string[];
}): ImageBrief {
  const { character: c } = input;
  const t = task('character');
  return {
    system: t.system,
    promptVersion: t.version,
    aspectRatio: '2:3',
    prompt:
      [
        ...filmLines(input.film),
        `Style direction for the whole film: ${input.style}`,
        `Character: ${c.name}, ${c.role}.`,
        `Look: ${c.look}`,
        `Personality, for the expression and stance only: ${c.personalityAndVoice}`,
        ...(input.appearances?.length
          ? [
              `Where ${c.name} appears in the film (so the design fits every one of these moments, without drawing them): ${input.appearances
                .slice(0, 8)
                .map((a) => clip(a, 160))
                .join(' | ')}`,
            ]
          : []),
      ].join('\n') + changeRequest(input.comment),
  };
}

export function locationBrief(input: {
  style: string;
  location: Location;
  timeOfDay: string;
  comment: string | null;
  film?: FilmContext;
  /** The scenes set here, "S01 The first cry (morning)". */
  scenesHere?: string[];
}): ImageBrief {
  const t = task('location');
  return {
    system: t.system,
    promptVersion: t.version,
    aspectRatio: '16:9',
    prompt:
      [
        ...filmLines(input.film),
        `Style direction for the whole film: ${input.style}`,
        `Location: ${input.location.name}.`,
        `Description: ${input.location.description}`,
        ...(input.scenesHere?.length ? [`Scenes set here: ${input.scenesHere.join(' | ')}`] : []),
        `Draw it at: ${input.timeOfDay}.`,
      ].join('\n') + changeRequest(input.comment),
  };
}

/** The frame-detail layer, when the plan has one, condensed to what changes the picture. */
function frameDetailLines(shot: Shot): string[] {
  const d = shot.frameDetail;
  if (!d) return [];
  const els = (label: string, xs: Array<{ label: string; description: string; screenPosition: string }>) =>
    xs.length ? [`${label}: ${xs.map((e) => `${e.label} (${e.screenPosition}): ${e.description}`).join('; ')}`] : [];
  return [
    ...els('Foreground', d.frame.foreground),
    ...els('Midground', d.frame.midground),
    ...els('Background', d.frame.background),
    `Sky: ${d.sky.timeOfDay}, ${d.sky.clouds}, ${d.sky.weather}.`,
    `Light: key from ${d.lighting.key.direction} at ${d.lighting.key.colorTempK} K, ${d.lighting.mood}${d.lighting.practicals.length ? `; practicals: ${d.lighting.practicals.join(', ')}` : ''}.`,
    `Lens: ${d.lens.lensMm} mm at ${d.lens.heightM} m, ${d.lens.focus}.`,
    ...d.characters.map(
      (c) =>
        `${c.characterId}: ${c.position}, ${c.pose}, ${c.action}, expression ${c.expression}, looking ${c.eyeline}.`,
    ),
    ...(d.props.length ? [`Props: ${d.props.map((p) => `${p.name} ${p.position} (${p.state})`).join('; ')}.`] : []),
  ];
}

function shotLines(ctx: ShotContext): string[] {
  const { shot, scene } = ctx;
  const who = [
    ...ctx.characters.map((c) => c.name),
    ...ctx.groups.map((g) => `${g} (in the background, no faces in focus)`),
  ];
  return [
    ...filmLines(ctx.film),
    ...(ctx.sceneBeats?.length
      ? [`Scene ${scene.sceneId} "${scene.title}", shot by shot: ${ctx.sceneBeats.join(' | ')}`]
      : []),
    ...(ctx.previous ? [`Shot before this one: ${clip(ctx.previous, 220)}`] : []),
    ...(ctx.next ? [`Shot after this one: ${clip(ctx.next, 220)}`] : []),
    `Draw now: shot ${shot.shotId}, scene ${scene.sceneId} "${scene.title}", ${scene.timeOfDay}.`,
    `Framing: ${shot.framing}. Camera: ${shot.camera}.`,
    `Location: ${ctx.location.name}.`,
    `In the shot: ${who.length ? who.join(', ') : 'no characters'}.`,
    `What we see: ${shot.whatWeSee}`,
    `Emotion to show: ${shot.emotion}.`,
    ...(ctx.dialogue.length
      ? [`Being said (for expression and mouth shape only; draw no text): ${ctx.dialogue.join(' ')}`]
      : []),
    ...frameDetailLines(shot),
  ];
}

export function panelBrief(input: {
  style: string;
  aspectRatio: string;
  shot: ShotContext;
  comment: string | null;
}): ImageBrief {
  const t = task('panel');
  return {
    system: t.system,
    promptVersion: t.version,
    aspectRatio: nearestAspectRatio(input.aspectRatio),
    prompt:
      [`Style direction for the whole film: ${input.style}`, ...shotLines(input.shot)].join('\n') +
      changeRequest(input.comment),
  };
}

export function keyframeBrief(input: {
  style: string;
  aspectRatio: string;
  shot: ShotContext;
  /** Notes carried from the storyboard review ("Mara's shawl must read deep blue"). */
  notes: string[];
  comment: string | null;
}): ImageBrief {
  const t = task('keyframe');
  return {
    system: t.system,
    promptVersion: t.version,
    aspectRatio: nearestAspectRatio(input.aspectRatio),
    prompt:
      [
        `Style direction for the whole film: ${input.style}`,
        ...shotLines(input.shot),
        ...(input.notes.length ? [`Notes from the storyboard review: ${input.notes.join(' ')}`] : []),
      ].join('\n') + changeRequest(input.comment),
  };
}

/** The default style direction: the creator's intent from the plan's front page. */
export function defaultStyle(intentSummary: readonly string[]): string {
  return intentSummary.join(' ').slice(0, 800);
}
