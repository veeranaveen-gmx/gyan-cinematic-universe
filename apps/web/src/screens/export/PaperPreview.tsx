import type { PlanView, Shot } from '@gcu/shared';
import { useState } from 'react';
import { Icon } from '../../components/Icon';
import { locationName, nameOf, shotDialogue } from '../plan/planModel';

/** Rows that fit one landscape page at the mock's type size; longer scenes continue on the next page. */
const SHOTS_PER_PAGE = 7;

export type PaperPage =
  { kind: 'cover' } | { kind: 'scene'; sceneNo: number; part: number; parts: number; shots: Shot[] };

/** The preview's pages: the cover, then each scene, split where it would overflow a page. */
export function paperPages(plan: PlanView): PaperPage[] {
  const pages: PaperPage[] = [{ kind: 'cover' }];
  for (const sc of plan.scenes) {
    const shots = sc.scene?.shots ?? [];
    const parts = Math.max(1, Math.ceil(shots.length / SHOTS_PER_PAGE));
    for (let p = 0; p < parts; p++) {
      pages.push({
        kind: 'scene',
        sceneNo: sc.sceneNo,
        part: p + 1,
        parts,
        shots: shots.slice(p * SHOTS_PER_PAGE, (p + 1) * SHOTS_PER_PAGE),
      });
    }
  }
  return pages;
}

function Cover({ plan }: { plan: PlanView }) {
  const half = Math.ceil(plan.intentSummary.length / 2);
  return (
    <div className="paper">
      <div className="kick">SHOT PLANNER · APPROVED</div>
      <div className="ttl">{plan.title}</div>
      <div className="log">{plan.logline}</div>
      <div className="stats">
        {(
          [
            [plan.stats.scenes, 'SCENES'],
            [plan.stats.shots, 'SHOTS'],
            [plan.stats.dialogueLines, 'DIALOGUE LINES'],
            [`${plan.stats.runningTimeSec} s`, 'RUNNING TIME'],
            [`${plan.format.aspectRatio} · ${plan.format.fps} fps`, 'FORMAT'],
          ] as const
        ).map(([b, s]) => (
          <div key={s}>
            <b>{b}</b>
            <small>{s}</small>
          </div>
        ))}
      </div>
      <h5>Creator’s intent</h5>
      <div className="two">
        <div>{plan.intentSummary.slice(0, half).join(' ')}</div>
        <div>{plan.intentSummary.slice(half).join(' ')}</div>
      </div>
      <h5>Characters</h5>
      <table>
        <thead>
          <tr>
            <th>NAME</th>
            <th>ROLE</th>
            <th>LOOK</th>
            <th>PERSONALITY AND VOICE</th>
          </tr>
        </thead>
        <tbody>
          {plan.characters.map((c) => (
            <tr key={c.characterId}>
              <td>
                <b>{c.name}</b>
              </td>
              <td>{c.role}</td>
              <td style={{ width: '45%' }}>{c.look}</td>
              <td>{c.personalityAndVoice}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <h5>Locations</h5>
      <table>
        <thead>
          <tr>
            <th>LOCATION</th>
            <th>DESCRIPTION</th>
          </tr>
        </thead>
        <tbody>
          {plan.locations.map((l) => (
            <tr key={l.locationId}>
              <td style={{ width: '18%' }}>
                <b>{l.name}</b>
              </td>
              <td>{l.description}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function ScenePage({ plan, page }: { plan: PlanView; page: Extract<PaperPage, { kind: 'scene' }> }) {
  const sc = plan.scenes.find((s) => s.sceneNo === page.sceneNo);
  if (!sc) return null;
  const id = `S${String(sc.sceneNo).padStart(2, '0')}`;
  return (
    <div className="paper">
      <div className="sc-head">
        <b>
          {id} · {sc.title}
          {page.parts > 1 ? ` (${page.part} of ${page.parts})` : ''}
        </b>
        <span>
          {sc.locationIds.map((l) => locationName(plan, l)).join(' and ')} · {sc.timeOfDay}
        </span>
      </div>
      <table style={{ marginTop: '1.2cqw' }}>
        <thead>
          <tr>
            <th>SHOT</th>
            <th>SEC</th>
            <th>FRAMING · CAMERA</th>
            <th>CHARACTERS · LOCATION</th>
            <th>WHAT WE SEE</th>
            <th>DIALOGUE</th>
            <th>EMOTION</th>
            <th>SOUND</th>
          </tr>
        </thead>
        <tbody>
          {page.shots.map((sh) => {
            const lines = shotDialogue(plan, sh);
            return (
              <tr key={sh.shotId}>
                <td>
                  <b style={{ fontFamily: 'var(--mono)' }}>{sh.shotId}</b>
                </td>
                <td>{sh.durationSec}</td>
                <td>
                  {sh.framing}
                  <span className="dl">{sh.camera}</span>
                </td>
                <td>
                  {sh.characterIds.map((c) => nameOf(plan, c)).join(', ')}
                  <span className="dl">{locationName(plan, sh.locationId)}</span>
                </td>
                <td style={{ width: '20%' }}>{sh.whatWeSee}</td>
                <td style={{ width: '24%' }}>
                  {lines.length === 0 ? (
                    <span className="dl">None</span>
                  ) : (
                    lines.map((l) => (
                      <div key={l.lineIds.join()}>
                        <span className="spkp">{l.speaker.toUpperCase()}</span>{' '}
                        <span className="dq">“{l.text.replace(/^[“"]|[”"]$/g, '')}”</span>
                        <span className="dl">{l.delivery}</span>
                      </div>
                    ))
                  )}
                </td>
                <td>{sh.emotion}</td>
                <td>{sh.sound}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

/** The mock's paper viewer: one page at a time, with thumbnails and a pager. */
export function PaperPreview({ plan }: { plan: PlanView }) {
  const pages = paperPages(plan);
  const [index, setIndex] = useState(0);
  const at = Math.min(index, pages.length - 1);
  const page = pages[at]!;
  return (
    <div className="viewer">
      <div id="paper-host" aria-live="polite" aria-label={`Page ${at + 1} of ${pages.length}`}>
        {page.kind === 'cover' ? <Cover plan={plan} /> : <ScenePage plan={plan} page={page} />}
      </div>
      <div className="pager">
        <button
          type="button"
          className="icon-btn"
          aria-label="Previous page"
          disabled={at === 0}
          onClick={() => setIndex(at - 1)}
        >
          <Icon name="arrow-left" />
        </button>
        <div className="thumbs">
          {pages.map((_, p) => (
            <button
              key={p}
              type="button"
              className="thumb"
              aria-label={`Page ${p + 1}`}
              aria-current={p === at}
              onClick={() => setIndex(p)}
            >
              {p + 1}
            </button>
          ))}
        </div>
        <button
          type="button"
          className="icon-btn"
          aria-label="Next page"
          disabled={at === pages.length - 1}
          onClick={() => setIndex(at + 1)}
        >
          <Icon name="arrow-right" />
        </button>
      </div>
    </div>
  );
}
