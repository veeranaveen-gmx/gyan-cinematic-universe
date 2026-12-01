import { useEffect, useRef, type ReactNode } from 'react';
import { lookApi, voiceApi } from '../api/endpoints';
import { navigate, paths } from '../router';
import { useApp, type TrackId } from '../state/AppContext';
import { useSession } from '../state/session';
import { isLocked } from '../state/stages';
import type { ProjectStage } from '@gcu/shared';
import { Icon } from './Icon';

/**
 * The thread between the tracks: after the Shot Planner comes Look (Track 02), after Look comes Voice (Track 03),
 * and after Voice the animatic. Each finished step shows where to go next; a step switched off is skipped.
 */

const NEXT_COPY: Record<TrackId, { title: string; body: string; cta: string }> = {
  look: {
    title: 'Next: see your film',
    body: 'Draw the characters and locations, a storyboard for every scene and a final image for every shot, all from this locked plan.',
    cta: 'Continue to Look',
  },
  voice: {
    title: 'Next: hear your film',
    body: 'Cast a voice for every character and perform every line word for word, fitted to its shot.',
    cta: 'Continue to Voice',
  },
};

/** Where to go after `from`, given which bonus tracks this deployment has on. Null when there is nothing after it. */
export function nextTrack(from: 'export' | TrackId, tracks: Record<TrackId, boolean>): TrackId | null {
  const order: TrackId[] = ['look', 'voice'];
  const start = from === 'export' ? 0 : order.indexOf(from) + 1;
  return order.slice(start).find((t) => tracks[t]) ?? null;
}

export function NextStepCard({
  projectId,
  from,
  done,
  extra,
}: {
  projectId: string;
  from: 'export' | TrackId;
  /** Show it as the main call to action (the step is finished) rather than a quiet link. */
  done: boolean;
  extra?: ReactNode;
}) {
  const { tracks } = useSession();
  const next = nextTrack(from, tracks);
  if (!next && !extra) return null;
  const copy = next ? NEXT_COPY[next] : null;
  return (
    <div className={`next-step${done ? ' is-done' : ''}`} role="region" aria-label="Next step">
      <div className="next-step-icon" aria-hidden="true">
        <Icon name={done ? 'check' : 'sparkle'} size={20} />
      </div>
      <div className="next-step-text">
        <b>{done ? (copy ? `Done. ${copy.title}` : 'All done') : (copy?.title ?? '')}</b>
        {copy && <span>{copy.body}</span>}
      </div>
      <div className="next-step-actions">
        {extra}
        {next && copy && (
          <button
            type="button"
            className={`btn ${done ? 'btn-primary' : ''}`}
            onClick={() => navigate(paths.project(projectId, next))}
          >
            {copy.cta}
            <Icon name="next" size={14} />
          </button>
        )}
      </div>
    </div>
  );
}

/**
 * Reports whether Look and Voice are finished for the open project, once when it opens (the screens themselves keep
 * it current while they are on screen), so the header can tick them from any step.
 */
export function useTrackProgressLoader(): void {
  const { openProject, trackDone, reportTrack } = useApp();
  const { tracks } = useSession();
  const id = openProject?.id ?? null;
  const locked = openProject?.stage ? isLocked(openProject.stage as ProjectStage) : false;
  const asked = useRef(new Set<string>());
  useEffect(() => {
    if (!id || !locked) return;
    // Not aborted when the effect re-runs: each answer is small, and is wanted whenever it arrives.
    const want: Array<[TrackId, () => Promise<{ phase: string }>]> = [];
    if (tracks.look && trackDone[id]?.look === undefined && !asked.current.has(`${id}:look`)) {
      want.push(['look', () => lookApi.get(id)]);
    }
    if (tracks.voice && trackDone[id]?.voice === undefined && !asked.current.has(`${id}:voice`)) {
      want.push(['voice', () => voiceApi.get(id)]);
    }
    for (const [track, load] of want) {
      asked.current.add(`${id}:${track}`);
      load()
        .then((v) => reportTrack(id, track, v.phase === 'done'))
        .catch(() => undefined);
    }
  }, [id, locked, tracks.look, tracks.voice, trackDone, reportTrack]);
}
