import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

/**
 * The product's agents are defined in markdown (packages/core/agents/*.md) and share skills (packages/core/skills/*.md).
 * An agent file names its skills in front matter and holds one section per task ("# draft", "# turn"…). A task's
 * instructions are its skills (the stable prefix, shared by every task so the provider's prompt cache applies) plus
 * the task section. The text is hashed into a version that is recorded with what it produced.
 */

export interface AgentTask {
  system: string;
  /** `<agent>@<hash>`, stable while the agent's files are unchanged. */
  version: string;
}

export interface AgentDefinition {
  name: string;
  role: string;
  skills: string[];
  tasks: Record<string, AgentTask>;
}

interface Parsed {
  meta: Record<string, string | string[]>;
  body: string;
}

const KEYS = { agent: ['name', 'role', 'skills'], skill: ['name', 'title'] } as const;

export class AgentDefinitionError extends Error {}

/** Front matter of `key: value` lines; `[a, b]` is a list. Anything else is an error, not a guess. */
export function parseMarkdown(text: string, file: string, allowed: readonly string[]): Parsed {
  const m = /^---\n([\s\S]*?)\n---\n?([\s\S]*)$/.exec(text.replace(/\r\n/g, '\n'));
  if (!m) throw new AgentDefinitionError(`${file}: missing front matter`);
  const meta: Record<string, string | string[]> = {};
  for (const line of m[1]!.split('\n')) {
    if (!line.trim()) continue;
    const kv = /^([a-z]+):\s*(.*)$/.exec(line);
    if (!kv || !allowed.includes(kv[1]!))
      throw new AgentDefinitionError(`${file}: unexpected front matter line "${line}"`);
    const value = kv[2]!.trim();
    meta[kv[1]!] = /^\[.*\]$/.test(value)
      ? value
          .slice(1, -1)
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean)
      : value;
  }
  for (const key of allowed) if (!(key in meta)) throw new AgentDefinitionError(`${file}: front matter needs "${key}"`);
  return { meta, body: m[2]!.trim() };
}

/**
 * Splits an agent body into its "# task" sections. A heading may name the task's own skills, "# apply [house-style]";
 * otherwise the task uses every skill in the front matter.
 */
export function taskSections(body: string, file: string): Record<string, { text: string; skills: string[] | null }> {
  const parts = body.split(/^# ([a-z_]+)(?:[ \t]+\[([^\]\n]*)\])?[ \t]*$/m);
  if (parts[0]!.trim()) throw new AgentDefinitionError(`${file}: text before the first "# task" heading`);
  const tasks: Record<string, { text: string; skills: string[] | null }> = {};
  for (let i = 1; i < parts.length; i += 3) {
    const name = parts[i]!;
    if (tasks[name] !== undefined) throw new AgentDefinitionError(`${file}: task "${name}" is defined twice`);
    const list = parts[i + 1];
    tasks[name] = {
      text: parts[i + 2]!.trim(),
      skills:
        list === undefined
          ? null
          : list
              .split(',')
              .map((x) => x.trim())
              .filter(Boolean),
    };
  }
  return tasks;
}

export interface LoadOptions {
  agentsDir?: string;
  skillsDir?: string;
}

const defaultDir = (name: string) => fileURLToPath(new URL(`../../${name}/`, import.meta.url));

export function loadAgents(opts: LoadOptions = {}): Map<string, AgentDefinition> {
  const agentsDir = opts.agentsDir ?? defaultDir('agents');
  const skillsDir = opts.skillsDir ?? defaultDir('skills');
  const skills = new Map<string, { title: string; body: string }>();
  for (const file of readdirSync(skillsDir).filter((f) => f.endsWith('.md'))) {
    const { meta, body } = parseMarkdown(readFileSync(`${skillsDir}/${file}`, 'utf8'), file, KEYS.skill);
    if (`${meta.name as string}.md` !== file) throw new AgentDefinitionError(`${file}: name must match the file name`);
    skills.set(meta.name as string, { title: meta.title as string, body });
  }
  const agents = new Map<string, AgentDefinition>();
  for (const file of readdirSync(agentsDir).filter((f) => f.endsWith('.md'))) {
    const { meta, body } = parseMarkdown(readFileSync(`${agentsDir}/${file}`, 'utf8'), file, KEYS.agent);
    const name = meta.name as string;
    if (`${name}.md` !== file) throw new AgentDefinitionError(`${file}: name must match the file name`);
    const skillNames: string[] = Array.isArray(meta.skills) ? meta.skills : [meta.skills as string];
    const prefixOf = (names: string[]) =>
      names
        .map((s) => {
          const skill = skills.get(s);
          if (!skill) throw new AgentDefinitionError(`${file}: unknown skill "${s}"`);
          return `## ${skill.title}\n\n${skill.body}`;
        })
        .join('\n\n');
    const tasks: Record<string, AgentTask> = {};
    for (const [task, section] of Object.entries(taskSections(body, file))) {
      const system = `${prefixOf(section.skills ?? skillNames)}\n\n## Your task\n\n${section.text}`;
      tasks[task] = { system, version: `${name}@${createHash('sha256').update(system).digest('hex').slice(0, 10)}` };
    }
    agents.set(name, { name, role: meta.role as string, skills: skillNames, tasks });
  }
  return agents;
}

let cache: Map<string, AgentDefinition> | null = null;

/** The instructions for one agent task; loaded once per process and validated on first use. */
export function agentTask(agent: string, task: string): AgentTask {
  cache ??= loadAgents();
  const def = cache.get(agent);
  const t = def?.tasks[task];
  if (!t) throw new AgentDefinitionError(`agent "${agent}" has no task "${task}"`);
  return t;
}

/** Fails fast at startup if any agent file is broken or a required task is missing. */
export function assertAgents(required: Record<string, string[]>): void {
  cache = loadAgents();
  for (const [agent, tasks] of Object.entries(required)) for (const task of tasks) agentTask(agent, task);
}

export const REQUIRED_AGENT_TASKS = {
  'story-narrator': ['draft', 'turn', 'apply', 'edit'],
  'intent-capture': ['derive', 'issues', 'turn', 'summary'],
  'art-director': ['character', 'location', 'panel', 'keyframe'],
  'board-reviewer': ['review'],
  'voice-director': ['cast', 'review'],
} as const satisfies Record<string, string[]>;
