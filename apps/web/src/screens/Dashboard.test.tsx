import type { ProjectSummary } from '@gcu/shared';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { ProjectCard } from './Dashboard';

const project: ProjectSummary = {
  id: '6b9d037c-8845-4e00-8a16-0e9af086c05f',
  title: 'The Boy Who Cried Wolf',
  owner: { id: '00000000-0000-4000-8000-000000000009', name: 'Mira Shah' },
  logline: 'A bored shepherd boy fools his village twice.',
  stage: 'PLAN_REVIEW',
  entryPath: 'story',
  detailLevel: 'core',
  format: '16:9 · 24 fps',
  activity: null,
  storyVersion: 1,
  sceneCount: 3,
  shotCount: 19,
  costUsd: 0,
  createdAt: '2026-11-28T10:00:00.000Z',
  updatedAt: '2026-11-28T10:00:00.000Z',
};

describe('ProjectCard', () => {
  it('offers delete as its own labelled button beside the card, never nested inside it', () => {
    const html = renderToStaticMarkup(<ProjectCard project={project} onDelete={() => undefined} />);
    expect(html).toContain('aria-label="Delete The Boy Who Cried Wolf"');
    // Two sibling buttons inside the wrapper: the card and the delete control.
    expect(html).toMatch(
      /^<div class="proj-wrap"><button[^>]*class="card proj"[\s\S]*<\/button><button[^>]*proj-delete/,
    );
  });

  it('shows the owner on the admin’s cards, and no delete control for a read-only account', () => {
    const html = renderToStaticMarkup(<ProjectCard project={project} showOwner />);
    expect(html).toContain('Mira Shah');
    expect(html).not.toContain('proj-delete');
  });
});
