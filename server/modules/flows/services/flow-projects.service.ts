import { createHash } from 'node:crypto';
import path from 'node:path';

import { flowFiles } from '@/modules/flows/services/flow-files.service.js';
import { KNOWLEDGE_FILE, readProjectKnowledge } from '@/modules/flows/services/flow-knowledge.service.js';
import type { createFlowStore } from '@/modules/flows/services/flow-store.service.js';
import { getRemoteAgentCwd, isAgentHostedHere, listRemoteAgents } from '@/services/rc.service.js';
import { currentLinuxUser, isPathOwnedByLinuxUser } from '@/services/user-context.js';
import type { FlowKnowledgeSource } from '@/shared/types.js';
import { AppError } from '@/shared/utils.js';

/**
 * Projects as flows see them: a folder on this host, its knowledge file
 * `PROJECT.md`, and the roster agents that work in it.
 *
 * A project is not stored unless a person added it by hand: the list is the
 * distinct working folders of the agents the current user may see on this host,
 * plus the added ones. The id is a short hash of the absolute path, so it is
 * stable across restarts and the same for every client.
 */

const MAX_KNOWLEDGE_CHARS = 200_000;
const CWD_TTL_MS = 60_000;

type ProjectAgent = { sessionId: string; name: string; provider: string };
type FlowProject = {
  id: string;
  name: string;
  path: string;
  added: boolean;
  knowledge: {
    path: string;
    exists: boolean;
    updatedAt: string | null;
    source: 'PROJECT.md' | 'derived' | 'none';
    /** The files a derived text is taken from; empty otherwise. */
    sources: FlowKnowledgeSource[];
  };
  agents: ProjectAgent[];
};
type ProjectDependencies = {
  listAgents(): Promise<Array<{ id: string; title: string }>>;
  agentCwd(sessionId: string): Promise<string | null>;
  isHostedHere(sessionId: string): boolean;
};

const defaultDependencies: ProjectDependencies = {
  listAgents: () => listRemoteAgents(),
  agentCwd: (sessionId) => getRemoteAgentCwd(sessionId),
  isHostedHere: (sessionId) => isAgentHostedHere(sessionId),
};

const PROVIDER_BY_PREFIX: Record<string, string> = {
  ocs_: 'opencode', cxs_: 'codex', kms_: 'kimi', vbs_: 'vibe', ags_: 'antigravity',
};

const projectId = (absolutePath: string): string => createHash('sha1').update(absolutePath).digest('hex').slice(0, 12);

/** The knowledge of a project as clients get it: the summary for lists, and the texts for the project page. */
async function describeKnowledge(projectPath: string) {
  const { text, derivedText, ...facts } = await readProjectKnowledge(projectPath);
  const summary: FlowProject['knowledge'] = { ...facts, updatedAt: facts.exists ? flowFiles.modifiedAt(facts.path) : null };
  return { summary, text, derivedText };
}

/**
 * A readable name for a folder nobody named: many agents work in a hidden
 * home-base folder inside the real project (`…/claudecodeui/.agent`), so a
 * dotted last segment gives way to the first folder above it that is not hidden.
 * Also used by the flows service for the folders it suggests.
 */
export function defaultProjectName(projectPath: string): string {
  let current = projectPath;
  while (path.basename(current).startsWith('.') && path.dirname(current) !== current) {
    current = path.dirname(current);
  }
  return path.basename(current) || projectPath;
}

/**
 * No two projects of one list share a name. Among projects with the same name,
 * the one whose agent carries that name keeps it; the others add their agent
 * ("environment · environment-codex"), and a number settles whatever is left.
 * A name the person gave is never changed.
 */
function makeNamesUnique(projects: FlowProject[], namedByPerson: Set<string>): void {
  const groups = new Map<string, FlowProject[]>();
  for (const project of projects) {
    const key = project.name.toLowerCase();
    groups.set(key, [...(groups.get(key) ?? []), project]);
  }
  for (const group of groups.values()) {
    if (group.length < 2) continue;
    for (const project of group) {
      if (namedByPerson.has(project.path)) continue;
      const agent = project.agents[0]?.name;
      if (agent && agent.toLowerCase() !== project.name.toLowerCase()) project.name = `${project.name} · ${agent}`;
    }
  }
  const taken = new Set<string>();
  for (const project of [...projects].sort((a, b) => a.path.localeCompare(b.path))) {
    const base = project.name;
    for (let n = 2; taken.has(project.name.toLowerCase()); n += 1) project.name = `${base} (${n})`;
    taken.add(project.name.toLowerCase());
  }
}

/** Used by the flows barrel (real roster) and the flow tests (a stand-in roster). */
export function createFlowProjectsService(
  store: ReturnType<typeof createFlowStore>,
  dependencyOverrides: Partial<ProjectDependencies> = {},
) {
  const dependencies = { ...defaultDependencies, ...dependencyOverrides };
  // An agent's working folder does not change while it runs; asking for it on
  // every list would cost one lookup per agent per request.
  const cwdCache = new Map<string, { at: number; cwd: string | null }>();

  async function cwdOf(sessionId: string): Promise<string | null> {
    const cached = cwdCache.get(sessionId);
    if (cached && Date.now() - cached.at < CWD_TTL_MS) return cached.cwd;
    const cwd = await dependencies.agentCwd(sessionId).catch(() => null);
    cwdCache.set(sessionId, { at: Date.now(), cwd });
    return cwd;
  }

  /** Every roster agent of the current user that runs on this host, with its working folder. */
  async function hostAgents(): Promise<Array<ProjectAgent & { cwd: string }>> {
    const agents = await dependencies.listAgents().catch(() => []);
    const located = await Promise.all(agents
      .filter((agent) => !agent.id.endsWith('_none') && dependencies.isHostedHere(agent.id))
      // A session a flow started itself is a participant, not an agent of the project.
      .filter((agent) => !/^flow-[a-f0-9]{8}-(?:w|r\d+)$/.test(agent.title))
      .map(async (agent) => {
        const cwd = await cwdOf(agent.id);
        return cwd ? { sessionId: agent.id, name: agent.title, provider: PROVIDER_BY_PREFIX[agent.id.slice(0, 4)] ?? 'claude', cwd: path.resolve(cwd) } : null;
      }));
    return located.filter((agent): agent is ProjectAgent & { cwd: string } => agent !== null);
  }

  async function list(userId: string | number | null): Promise<FlowProject[]> {
    const agents = await hostAgents();
    const byPath = new Map<string, FlowProject>();
    const ensure = (projectPath: string, name: string | null, added: boolean): FlowProject => {
      let project = byPath.get(projectPath);
      if (!project) {
        project = {
          id: projectId(projectPath),
          name: name || defaultProjectName(projectPath),
          path: projectPath,
          added,
          knowledge: { path: path.join(projectPath, KNOWLEDGE_FILE), exists: false, updatedAt: null, source: 'none', sources: [] },
          agents: [],
        };
        byPath.set(projectPath, project);
      } else if (added) {
        project.added = true;
        if (name) project.name = name;
      }
      return project;
    };
    for (const agent of agents) {
      ensure(agent.cwd, null, false).agents.push({ sessionId: agent.sessionId, name: agent.name, provider: agent.provider });
    }
    for (const added of store.loadAddedProjects()) {
      if (String(added.userId ?? '') !== String(userId ?? '')) continue;
      ensure(added.path, added.name, true);
    }
    const named = new Set(store.loadAddedProjects()
      .filter((added) => added.name && String(added.userId ?? '') === String(userId ?? ''))
      .map((added) => added.path));
    await Promise.all([...byPath.values()].map(async (project) => {
      project.knowledge = (await describeKnowledge(project.path)).summary;
    }));
    makeNamesUnique([...byPath.values()], named);
    return [...byPath.values()].sort((a, b) => a.name.localeCompare(b.name));
  }

  async function get(userId: string | number | null, id: string): Promise<FlowProject> {
    const project = (await list(userId)).find((entry) => entry.id === id);
    if (!project) throw new AppError('This project does not exist.', { code: 'PROJECT_NOT_FOUND', statusCode: 404 });
    return project;
  }

  return {
    list,
    get,
    hostAgents,

    /** Adds a folder as a project for this user. The folder must exist; a restricted user may only add folders of their own home. */
    async add(userId: string | number | null, rawPath: unknown, rawName: unknown): Promise<FlowProject> {
      const given = typeof rawPath === 'string' ? rawPath.trim() : '';
      if (!given) throw new AppError('Give the folder of the project.', { code: 'PATH_REQUIRED', statusCode: 400 });
      const expanded = given === '~' || given.startsWith('~/') ? path.join(process.env.HOME || '', given.slice(1)) : given;
      if (!path.isAbsolute(expanded)) {
        throw new AppError('Give the full path of the folder, starting with / or ~.', { code: 'PATH_NOT_FOUND', statusCode: 400 });
      }
      const absolute = path.resolve(expanded);
      if (!(await flowFiles.isDirectory(absolute))) {
        throw new AppError(`There is no folder ${absolute} on this host.`, { code: 'PATH_NOT_FOUND', statusCode: 404 });
      }
      const linuxUser = currentLinuxUser();
      if (linuxUser && !isPathOwnedByLinuxUser(absolute, linuxUser)) {
        throw new AppError('You can only add folders of your own home on this host.', { code: 'PATH_NOT_ALLOWED', statusCode: 403 });
      }
      const name = typeof rawName === 'string' && rawName.trim() ? rawName.trim().slice(0, 80) : null;
      const all = store.loadAddedProjects().filter((entry) => !(entry.path === absolute && String(entry.userId ?? '') === String(userId ?? '')));
      all.push({ id: projectId(absolute), path: absolute, name, userId });
      store.saveAddedProjects(all);
      return get(userId, projectId(absolute));
    },

    /** Takes an added project off the list. The folder and its files are never touched. */
    removeAdded(userId: string | number | null, id: string): void {
      const all = store.loadAddedProjects();
      const kept = all.filter((entry) => !(entry.id === id && String(entry.userId ?? '') === String(userId ?? '')));
      if (kept.length === all.length) {
        throw new AppError('Only a project you added yourself can be removed.', { code: 'PROJECT_NOT_REMOVABLE', statusCode: 409 });
      }
      store.saveAddedProjects(kept);
    },

    async readKnowledge(userId: string | number | null, id: string) {
      const project = await get(userId, id);
      const { summary, text, derivedText } = await describeKnowledge(project.path);
      return { text, derivedText, ...summary };
    },

    async writeKnowledge(userId: string | number | null, id: string, rawText: unknown) {
      if (typeof rawText !== 'string') {
        throw new AppError('Send the text of PROJECT.md.', { code: 'TEXT_REQUIRED', statusCode: 400 });
      }
      if (rawText.length > MAX_KNOWLEDGE_CHARS) {
        throw new AppError(`PROJECT.md can hold at most ${MAX_KNOWLEDGE_CHARS} characters.`, { code: 'TEXT_TOO_LONG', statusCode: 413 });
      }
      const project = await get(userId, id);
      try {
        await flowFiles.write(project.knowledge.path, rawText);
      } catch (error) {
        throw new AppError(`PROJECT.md could not be saved in ${project.path}: ${(error as Error).message}`, { code: 'KNOWLEDGE_NOT_WRITABLE', statusCode: 500 });
      }
      const { summary, derivedText } = await describeKnowledge(project.path);
      return { text: rawText, derivedText, ...summary };
    },
  };
}
