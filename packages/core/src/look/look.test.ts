import { Plan, type BoardReview } from '@gcu/shared';
import { boyWhoCriedWolfPlan } from '@gcu/shared/fixtures';
import { describe, expect, it } from 'vitest';
import { ModelGateway } from '../gateway/gateway.js';
import type { AdapterRequest, AdapterResult, ProviderAdapter } from '../gateway/types.js';
import { ctx, MemoryPorts, model, profile, result, silentLogger } from '../test/fakes.js';
import {
  characterBrief,
  defaultStyle,
  keyframeBrief,
  locationBrief,
  nearestAspectRatio,
  panelBrief,
  type ShotContext,
} from './prompts.js';
import { normaliseReview, reviewBoard } from './review.js';

const plan = Plan.parse(boyWhoCriedWolfPlan);
const scene3 = plan.scenes[2]!;
const theo = plan.characters.find((c) => c.characterId === 'theo')!;
const pasture = plan.locations[0]!;

function shotContext(i: number): ShotContext {
  const shot = scene3.shots[i]!;
  return {
    shot,
    scene: scene3,
    characters: plan.characters.filter((c) => shot.characterIds.includes(c.characterId)),
    groups: shot.characterIds.filter((id) => !plan.characters.some((c) => c.characterId === id)),
    location: plan.locations.find((l) => l.locationId === shot.locationId)!,
    dialogue: ["THEO: “Wolf! Please, this time it's real!”"],
  };
}

describe('image briefs', () => {
  it('builds a character sheet request from the plan, portrait, with the art-director instructions', () => {
    const b = characterBrief({ style: 'Warm hand-painted animation.', character: theo, comment: null });
    expect(b.aspectRatio).toBe('2:3');
    expect(b.prompt).toContain(theo.look);
    expect(b.prompt).toContain('Warm hand-painted animation.');
    expect(b.system).toContain('Exactly one character');
    expect(b.system).toContain('Never draw text'); // the shared visual-continuity skill
    expect(b.promptVersion).toMatch(/^art-director@[0-9a-f]{10}$/);
  });

  it('adds a change request only when the creator asked for one', () => {
    const plain = locationBrief({ style: 's', location: pasture, timeOfDay: 'dusk', comment: null });
    const fixed = locationBrief({
      style: 's',
      location: pasture,
      timeOfDay: 'dusk',
      comment: 'Move the oak to the left',
    });
    expect(plain.prompt).not.toContain('Change request');
    expect(fixed.prompt).toContain('Change request from the creator for this new version: Move the oak to the left');
  });

  it('writes a panel from the shot: framing, camera, characters, emotion and the exact line, never as text to draw', () => {
    const b = panelBrief({ style: 's', aspectRatio: '16:9', shot: shotContext(2), comment: null });
    const shot = scene3.shots[2]!;
    expect(b.prompt).toContain(`Framing: ${shot.framing}. Camera: ${shot.camera}.`);
    expect(b.prompt).toContain(shot.whatWeSee);
    expect(b.prompt).toContain('draw no text');
    expect(b.system).toContain('storyboard panel');
  });

  it('carries the review notes into the final image', () => {
    const b = keyframeBrief({
      style: 's',
      aspectRatio: '2.39:1',
      shot: shotContext(5),
      notes: ["Mara's shawl must read deep blue."],
      comment: null,
    });
    expect(b.prompt).toContain("Notes from the storyboard review: Mara's shawl must read deep blue.");
    expect(b.aspectRatio).toBe('21:9');
  });

  it('maps any aspect ratio to the nearest one the image models draw', () => {
    expect(nearestAspectRatio('16:9')).toBe('16:9');
    expect(nearestAspectRatio('9:16')).toBe('9:16');
    expect(nearestAspectRatio('1.85:1')).toBe('16:9');
    expect(nearestAspectRatio('nonsense')).toBe('16:9');
    expect(defaultStyle(plan.intentSummary)).toContain(plan.intentSummary[0]!);
  });
});

describe('board review', () => {
  const ids = scene3.shots.map((s) => s.shotId);

  it('gives every panel exactly one verdict, in order, flagging any the reviewer skipped', () => {
    const raw: BoardReview = {
      panels: [
        { shotId: ids[1]!, verdict: 'approve', note: 'Wolf at the forest edge.' },
        { shotId: ids[0]!, verdict: 'approve', note: 'Theo bored on the wall.' },
        { shotId: ids[0]!, verdict: 'fix', note: 'duplicate, ignored' },
        { shotId: 'S09_SH01', verdict: 'fix', note: 'not on this board' },
      ],
      across: ['Theo is consistent.'],
      result: 'Board approved.',
    };
    const out = normaliseReview(raw, ids);
    expect(out.panels.map((p) => p.shotId)).toEqual(ids);
    expect(out.panels[0]).toMatchObject({ verdict: 'approve', note: 'Theo bored on the wall.' });
    expect(out.panels[2]).toMatchObject({ verdict: 'check' });
  });

  it('sends references and panels to the vision reviewer and returns the checked review', async () => {
    const calls: AdapterRequest[] = [];
    const vertex: ProviderAdapter = {
      provider: 'vertex',
      imageInput: true,
      listModels: () => Promise.resolve([]),
      generate(_c, req): Promise<AdapterResult> {
        calls.push(req);
        return Promise.resolve(
          result({
            text: JSON.stringify({
              panels: ids.map((shotId) => ({ shotId, verdict: 'approve', note: 'Matches the plan.' })),
              across: ['Lighting moves from dusk to night as planned.'],
              result: 'Board approved.',
            }),
          }),
        );
      },
    };
    const ports = new MemoryPorts(() =>
      profile({
        role: 'vision_reviewer',
        primary: model({ provider: 'vertex', modelId: 'gemini-3.8-flash', capabilities: ['text', 'json', 'vision'] }),
      }),
    );
    const gateway = new ModelGateway({
      adapters: { vertex },
      config: ports,
      budget: ports,
      usage: ports,
      logger: silentLogger,
    });
    const px = new Uint8Array([1, 2, 3]);
    const res = await reviewBoard(
      gateway,
      { ...ctx, step: 'board_review', shotId: 'S03' },
      {
        scene: scene3,
        shots: scene3.shots.map((_, i) => shotContext(i)),
        references: [{ label: 'Reference: Theo', mimeType: 'image/png', data: px }],
        panels: ids.map((id) => ({ label: `Panel ${id}`, mimeType: 'image/png', data: px })),
      },
    );
    expect(res.value.panels).toHaveLength(ids.length);
    expect(res.promptVersion).toMatch(/^board-reviewer@/);
    const images = calls[0]!.messages[0]!.images!;
    expect(images.map((i) => i.label)).toEqual(['Reference: Theo', ...ids.map((id) => `Panel ${id}`)]);
    expect(calls[0]!.messages[0]!.content).toContain(`${ids[2]}: ${scene3.shots[2]!.framing}`);
    expect(calls[0]!.structured?.name).toBe('board_review');
    expect(ports.rows[0]).toMatchObject({ step: 'board_review', role: 'vision_reviewer' });
  });
});
