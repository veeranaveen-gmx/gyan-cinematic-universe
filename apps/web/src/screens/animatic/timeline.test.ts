import type { LookView, PlanView, VoiceView } from '@gcu/shared';
import { describe, expect, it } from 'vitest';
import { aspectOf, buildAnimatic, cameraMove, cardAt, clock } from './timeline';

function shot(id: string, over: Record<string, unknown> = {}) {
  return {
    shotId: id,
    order: Number(id.slice(-2)),
    durationSec: 4,
    framing: 'Wide',
    camera: 'Static',
    characterIds: ['boy'],
    locationId: 'hill',
    whatWeSee: `What we see in ${id}`,
    dialogue: [],
    emotion: 'calm',
    sound: 'wind',
    ...over,
  };
}

const plan = {
  version: 3,
  title: 'The Boy Who Cried Wolf',
  logline: 'A bored boy learns the cost of a lie.',
  format: { label: 'Short', aspectRatio: '2.39:1', fps: 24 },
  characters: [{ characterId: 'boy', name: 'Theo' }],
  locations: [{ locationId: 'hill', name: 'Hill' }],
  dialogue: { D1: { speakerId: 'boy', text: 'Wolf!' }, D2: { speakerId: 'boy', text: 'Wolf! Wolf! Come quick!' } },
  scenes: [
    {
      sceneNo: 1,
      title: 'The hill',
      timeOfDay: 'Dawn',
      scene: {
        sceneId: 'S01',
        shots: [
          shot('S01_SH01', { camera: 'Slow push in on Theo' }),
          shot('S01_SH02', {
            durationSec: 2,
            camera: 'Handheld',
            dialogue: [{ lineIds: ['D1', 'D2'], speakerId: 'boy', delivery: 'shouting' }],
          }),
          shot('S01_SH03', { camera: 'Pan right across the valley' }),
        ],
      },
    },
  ],
} as unknown as PlanView;

const img = (url: string, status = 'approved') => ({ url, status }) as never;

const look = {
  planVersion: 3,
  cost: { totalUsd: 1.5 },
  keyframes: [
    { shotId: 'S01_SH01', current: img('final-1'), panel: img('panel-1') },
    { shotId: 'S01_SH02', current: img('broken', 'failed'), panel: img('panel-2') },
  ],
  boards: [],
} as unknown as LookView;

const voice = {
  planVersion: 3,
  cost: { totalUsd: 0.25 },
  lines: [
    {
      lineKey: 'S01_SH02_L01',
      text: 'Wolf! Wolf! Wolf! Come quick!',
      status: 'approved',
      current: { url: 'line-1.mp3', durationSec: 3 },
    },
  ],
} as unknown as VoiceView;

describe('animatic timeline', () => {
  it('holds every shot for its length, with a title card first and an end card last', () => {
    const a = buildAnimatic(plan, look, voice);
    expect(a.cards.map((c) => c.kind)).toEqual(['title', 'shot', 'shot', 'shot', 'end']);
    expect(a.aspect).toBeCloseTo(2.39);
    expect(a.shots).toBe(3);
    expect(a.costUsd).toBe(1.75);
    // Cards follow each other with no gaps.
    for (let i = 1; i < a.cards.length; i++) {
      expect(a.cards[i]!.startSec).toBeCloseTo(a.cards[i - 1]!.startSec + a.cards[i - 1]!.durationSec);
    }
    expect(a.totalSec).toBeCloseTo(a.cards.at(-1)!.startSec + a.cards.at(-1)!.durationSec);
  });

  it('uses the final image, else the storyboard panel, else a text card', () => {
    const [, s1, s2, s3] = buildAnimatic(plan, look, voice).cards;
    expect(s1).toMatchObject({ image: 'final-1', imageSource: 'final' });
    expect(s2).toMatchObject({ image: 'panel-2', imageSource: 'panel' });
    expect(s3).toMatchObject({ image: null, imageSource: null });
  });

  it('plays the approved take in the voice step words, and stretches a shot so the line is never cut off', () => {
    const s2 = buildAnimatic(plan, look, voice).cards[2]!;
    expect(s2.lines).toEqual([
      expect.objectContaining({ lineKey: 'S01_SH02_L01', speaker: 'Theo', url: 'line-1.mp3', durationSec: 3 }),
    ]);
    expect(s2.lines[0]!.text).toBe('Wolf! Wolf! Wolf! Come quick!');
    expect(s2.durationSec).toBeGreaterThan(2);
    expect(s2.durationSec).toBeGreaterThanOrEqual(s2.lines[0]!.startSec + 3);
  });

  it('still plays with no images or voices: lines become timed subtitles', () => {
    const a = buildAnimatic(plan, null, null);
    expect(a.shotsWithImages).toBe(0);
    const line = a.cards[2]!.lines[0]!;
    expect(line).toMatchObject({ url: null, text: 'Wolf! Wolf! Wolf! Come quick!' });
    expect(line.durationSec).toBeGreaterThan(1);
  });

  it('reads camera directions as moves on a still frame', () => {
    expect(cameraMove('Slow push in on Theo', 0)).toBe('in');
    expect(cameraMove('Pull back to reveal the village', 0)).toBe('out');
    expect(cameraMove('Pan right across the valley', 0)).toBe('right');
    expect(cameraMove('Tilt up to the sky', 0)).toBe('up');
    expect(cameraMove('Handheld, nervous', 0)).toBe('handheld');
    expect(['drift-l', 'drift-r']).toContain(cameraMove('Static', 3));
  });

  it('finds the card at a time, and formats the clock', () => {
    const a = buildAnimatic(plan, look, voice);
    expect(cardAt(a, 0)).toBe(0);
    expect(cardAt(a, a.cards[2]!.startSec + 0.1)).toBe(2);
    expect(cardAt(a, a.totalSec + 5)).toBe(a.cards.length - 1);
    expect(clock(75.9)).toBe('1:15');
    expect(aspectOf('bad')).toBeCloseTo(16 / 9);
  });
});
