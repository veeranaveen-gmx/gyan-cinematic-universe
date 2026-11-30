import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { BANNED_VAGUE_TERMS } from '@gcu/shared';
import { assertAgents, agentTask, loadAgents, REQUIRED_AGENT_TASKS } from './loader.js';

function fixture(files: Record<string, string>) {
  const root = mkdtempSync(join(tmpdir(), 'agents-'));
  mkdirSync(join(root, 'agents'));
  mkdirSync(join(root, 'skills'));
  for (const [path, text] of Object.entries(files)) writeFileSync(join(root, path), text);
  return { agentsDir: join(root, 'agents'), skillsDir: join(root, 'skills') };
}

describe('agent definitions', () => {
  it('composes skills then the task, with a stable version', () => {
    const dirs = fixture({
      'skills/style.md': '---\nname: style\ntitle: House style\n---\nBe plain.',
      'agents/narrator.md':
        '---\nname: narrator\nrole: story_partner\nskills: [style]\n---\n# turn\nAsk one thing.\n# draft\nWrite.',
    });
    const a = loadAgents(dirs).get('narrator')!;
    expect(a.tasks.turn!.system).toBe('## House style\n\nBe plain.\n\n## Your task\n\nAsk one thing.');
    expect(a.tasks.turn!.version).toMatch(/^narrator@[0-9a-f]{10}$/);
    expect(loadAgents(dirs).get('narrator')!.tasks.turn!.version).toBe(a.tasks.turn!.version);
  });

  it('refuses unknown skills, stray front matter and text outside tasks', () => {
    const base = '---\nname: n\nrole: r\nskills: [missing]\n---\n# turn\nx';
    expect(() => loadAgents(fixture({ 'agents/n.md': base }))).toThrow(/unknown skill "missing"/);
    expect(() =>
      loadAgents(fixture({ 'agents/n.md': '---\nname: n\nrole: r\nskills: []\nmodel: gpt\n---\n# turn\nx' })),
    ).toThrow(/unexpected front matter/);
    expect(() =>
      loadAgents(fixture({ 'agents/n.md': '---\nname: n\nrole: r\nskills: []\n---\nloose\n# turn\nx' })),
    ).toThrow(/before the first/);
  });

  it('ships both product agents with every task the code calls', () => {
    expect(() => assertAgents(REQUIRED_AGENT_TASKS)).not.toThrow();
    expect(agentTask('intent-capture', 'turn').system).toContain('## Coverage');
    expect(agentTask('story-narrator', 'turn').system).toContain('## Scene discussion');
    // Each task loads only the skills it uses.
    expect(agentTask('story-narrator', 'apply').system).not.toContain('## Asking questions');
    expect(agentTask('intent-capture', 'derive').system).toContain('## Coverage');
    expect(agentTask('intent-capture', 'summary').system).not.toContain('## Issues');
  });

  it('tells every agent that writes words the same banned vague words the quality gate enforces', () => {
    const agents = loadAgents();
    // Image roles instruct an image model and write no words a creator reads.
    const drawsImages = (agent: string) => ['storyboarder', 'illustrator'].includes(agents.get(agent)?.role ?? '');
    for (const [agent, tasks] of Object.entries(REQUIRED_AGENT_TASKS)) {
      if (drawsImages(agent)) continue;
      for (const task of tasks) {
        const system = agentTask(agent, task).system;
        for (const term of BANNED_VAGUE_TERMS)
          expect(system, `${agent}/${task} misses "${term}"`).toContain(`"${term}"`);
      }
    }
  });
});
