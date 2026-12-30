import path from 'node:path';

import { flowDrivers, isLocalProvider, listFreshProviders, runAgentTurn, setFlowBroadcaster } from '@/modules/flows/services/flow-drivers.service.js';
import { createFlowEngine } from '@/modules/flows/services/flow-engine.service.js';
import { flowFiles } from '@/modules/flows/services/flow-files.service.js';
import { createKnowledgeDrafts } from '@/modules/flows/services/flow-knowledge-draft.service.js';
import { createFlowProjectsService, defaultProjectName } from '@/modules/flows/services/flow-projects.service.js';
import { createFlowStore } from '@/modules/flows/services/flow-store.service.js';
import { projectsDb, sessionsDb, userDb } from '@/modules/database/index.js';
import { effectiveModelDeny, isModelBlocked } from '@/modules/mymu/index.js';
import { listRemoteAgents } from '@/services/rc.service.js';
import { currentLinuxUser, isNameDeniedForUser, isPathOwnedByLinuxUser } from '@/services/user-context.js';
import { SERVICE_USER } from '@/services/user-fs.js';
import type { FlowParticipant, FlowRecord } from '@/shared/types.js';
import { AppError } from '@/shared/utils.js';

/**
 * The flows feature as the routes see it: projects, their knowledge file, and
 * flows. This file turns a client's participant choices into stored
 * participants (who they are, whether they can read the project folder) and
 * checks them; the state machine itself is the flow engine.
 */

const store = createFlowStore();
const engine = createFlowEngine(flowDrivers, store, flowFiles);
const projects = createFlowProjectsService(store);
const drafts = createKnowledgeDrafts({
  runTurn: runAgentTurn,
  agentStates: () => listRemoteAgents(),
  busyAgentSessions: () => engine.busyAgentSessions(),
});

setFlowBroadcaster((flow) => engine.toWire(flow, false));

type OwnerContext = FlowRecord['owner'];

/**
 * The fresh types for one user, without the models that user's block-list
 * hides — the same per-user rule the chat applies, so a flow is not a way
 * around it. A fresh session is then only accepted with a model of this list.
 */
async function freshProvidersFor(userId: string | number | null) {
  const deny = effectiveModelDeny(userId == null ? null : userDb.getUserById(Number(userId)));
  const providers = await listFreshProviders();
  if (deny.length === 0) return providers;
  return providers.map((entry) => {
    const models = entry.models.filter((model) => !isModelBlocked(model.value, deny));
    const defaultBlocked = entry.defaultModel ? isModelBlocked(entry.defaultModel, deny) : false;
    return { ...entry, models, defaultModel: defaultBlocked ? (models[0]?.value ?? null) : entry.defaultModel };
  });
}

const AFTER_APPROVAL_MAX = 4000;

/** The after-approval text of a request: undefined when it was not sent, null when it is empty ("do nothing"). */
function readAfterApproval(raw: unknown): string | null | undefined {
  if (raw === undefined) return undefined;
  if (raw === null) return null;
  if (typeof raw !== 'string') {
    throw new AppError('What happens after approval must be a text.', { code: 'AFTER_APPROVAL_INVALID', statusCode: 400 });
  }
  const text = raw.trim();
  if (text.length > AFTER_APPROVAL_MAX) {
    throw new AppError(`What happens after approval can be at most ${AFTER_APPROVAL_MAX} characters.`, { code: 'AFTER_APPROVAL_TOO_LONG', statusCode: 400 });
  }
  return text || null;
}

type ParticipantInput = { kind?: unknown; sessionId?: unknown; provider?: unknown; model?: unknown };

const isInside = (folder: string, candidate: string): boolean =>
  candidate === folder || candidate.startsWith(`${folder}${path.sep}`);

/** Whether the current account may see what lies in this folder — the rule the chat's project list applies to local projects. */
function maySeeFolder(folder: string): boolean {
  const linuxUser = currentLinuxUser();
  return !isNameDeniedForUser(path.basename(folder)) && (!linuxUser || isPathOwnedByLinuxUser(folder, linuxUser));
}

const MAX_SESSIONS = 20;

/**
 * Ordinary chat sessions of a project that can go on inside a flow, newest
 * first. Such a session runs as the server's own user, so an account that maps
 * to another Linux user has none.
 */
function projectSessions(projectPath: string) {
  const tenant = currentLinuxUser();
  if ((tenant && tenant !== SERVICE_USER) || !maySeeFolder(projectPath)) return [];
  const started = engine.startedSessions();
  return sessionsDb.getSessionsByProjectPath(projectPath)
    .filter((row) => isLocalProvider(row.provider) && !started.has(row.session_id))
    .sort((a, b) => b.updated_at.localeCompare(a.updated_at))
    .slice(0, MAX_SESSIONS)
    .map((row) => ({
      sessionId: row.session_id,
      name: row.custom_name?.trim() || 'Untitled session',
      provider: row.provider,
      updatedAt: row.updated_at,
    }));
}

async function resolveParticipant(
  raw: unknown,
  role: 'writer' | 'reviewer',
  project: { path: string },
  agents: Awaited<ReturnType<typeof projects.hostAgents>>,
  fresh: Awaited<ReturnType<typeof listFreshProviders>>,
): Promise<FlowParticipant> {
  const input = (raw && typeof raw === 'object' ? raw : {}) as ParticipantInput;
  if (input.kind === 'agent') {
    const sessionId = typeof input.sessionId === 'string' ? input.sessionId : '';
    const agent = agents.find((entry) => entry.sessionId === sessionId);
    if (!agent) {
      throw new AppError('One of the chosen agents is not in your list on this host any more.', { code: 'AGENT_NOT_FOUND', statusCode: 404 });
    }
    const sameProject = isInside(project.path, agent.cwd);
    if (role === 'writer' && !sameProject) {
      throw new AppError('The writer must be an agent of this project, or a fresh session.', { code: 'WRITER_NOT_IN_PROJECT', statusCode: 400 });
    }
    if (engine.busyAgentSessions().has(sessionId)) {
      throw new AppError(`${agent.name} already takes part in a flow that has not ended.`, { code: 'PARTICIPANT_BUSY', statusCode: 409 });
    }
    return { kind: 'agent', provider: agent.provider, model: null, name: agent.name, sessionId, sameProject };
  }
  if (input.kind === 'session') {
    const session = projectSessions(project.path).find((entry) => entry.sessionId === input.sessionId);
    if (!session) {
      throw new AppError('One of the chosen sessions is not in this project any more.', { code: 'SESSION_NOT_FOUND', statusCode: 404 });
    }
    if (engine.busyAgentSessions().has(session.sessionId)) {
      throw new AppError(`"${session.name}" already takes part in a flow that has not ended.`, { code: 'PARTICIPANT_BUSY', statusCode: 409 });
    }
    return { kind: 'session', provider: session.provider, model: null, name: session.name.slice(0, 80), sessionId: session.sessionId, sameProject: true };
  }
  if (input.kind === 'fresh') {
    const provider = typeof input.provider === 'string' ? input.provider : '';
    const entry = fresh.find((candidate) => candidate.provider === provider);
    if (!entry || !entry.available) {
      throw new AppError(entry?.reason || `A fresh ${provider || 'session'} cannot be started on this host.`, { code: 'PROVIDER_NOT_AVAILABLE', statusCode: 409 });
    }
    // Without a pick the session runs on the default the client was shown; without a list, on the program's own.
    const model = typeof input.model === 'string' && input.model.trim() ? input.model.trim() : entry.defaultModel || null;
    if (model && !entry.models.some((candidate) => candidate.value === model)) {
      throw new AppError(entry.models.length > 0
        ? `${entry.label} has no model "${model}" for your account on this server.`
        : `The models of ${entry.label} could not be read, so "${model}" cannot be chosen now. Start without choosing a model.`,
      { code: 'MODEL_NOT_AVAILABLE', statusCode: 400 });
    }
    const tenant = currentLinuxUser();
    if (tenant && tenant !== SERVICE_USER && !isPathOwnedByLinuxUser(project.path, tenant)) {
      throw new AppError('A fresh session can only be started in a folder of your own home on this server.', { code: 'PATH_NOT_ALLOWED', statusCode: 403 });
    }
    return { kind: 'fresh', provider, model, name: `new ${entry.label} session`, sessionId: null, sameProject: true };
  }
  throw new AppError(role === 'writer' ? 'Pick a writer.' : 'A reviewer is not valid.', { code: role === 'writer' ? 'WRITER_REQUIRED' : 'REVIEWER_REQUIRED', statusCode: 400 });
}

/** Used by the flows routes: every operation of the feature, scoped to the calling user. */
export const flowsService = {
  async listProjects(userId: string | number | null) {
    const flows = engine.list(userId);
    return (await projects.list(userId)).map((project) => {
      const own = flows.filter((flow) => flow.projectId === project.id);
      return {
        ...project,
        flowCount: own.length,
        activeFlowCount: own.filter((flow) => !flow.endedAt).length,
      };
    });
  },

  async getProject(userId: string | number | null, id: string) {
    const project = (await flowsService.listProjects(userId)).find((entry) => entry.id === id);
    if (!project) throw new AppError('This project does not exist.', { code: 'PROJECT_NOT_FOUND', statusCode: 404 });
    return project;
  },

  /** Ordinary chat sessions of the project that can write or review in a flow. */
  async listProjectSessions(userId: string | number | null, id: string) {
    return projectSessions((await projects.get(userId, id)).path);
  },

  /** Folders this server already knows from its chats and that are not a project yet, as suggestions for adding one. */
  async suggestProjects(userId: string | number | null) {
    const known = new Set((await projects.list(userId)).map((project) => project.path));
    const folders = projectsDb.getProjectPaths()
      .filter((row) => path.isAbsolute(row.project_path) && !known.has(row.project_path) && maySeeFolder(row.project_path));
    const present = await Promise.all(folders.map((row) => flowFiles.isDirectory(row.project_path)));
    return folders.filter((_row, index) => present[index])
      .map((row) => ({ path: row.project_path, name: row.custom_project_name?.trim() || defaultProjectName(row.project_path) }))
      .sort((a, b) => a.name.localeCompare(b.name));
  },

  async addProject(userId: string | number | null, rawPath: unknown, rawName: unknown) {
    const added = await projects.add(userId, rawPath, rawName);
    return flowsService.getProject(userId, added.id);
  },

  removeProject(userId: string | number | null, id: string): void {
    if (engine.list(userId, id).some((flow) => !flow.endedAt)) {
      throw new AppError('Stop the flows of this project first.', { code: 'PROJECT_HAS_ACTIVE_FLOW', statusCode: 409 });
    }
    projects.removeAdded(userId, id);
  },

  readKnowledge: (userId: string | number | null, id: string) => projects.readKnowledge(userId, id),
  async writeKnowledge(userId: string | number | null, id: string, text: unknown) {
    const saved = await projects.writeKnowledge(userId, id, text);
    // The person has settled the text; an open proposal is history.
    if (drafts.get(userId, id).state !== 'working') drafts.dismiss(userId, id);
    return saved;
  },
  async startKnowledgeDraft(owner: OwnerContext, id: string, sessionId: unknown) {
    return drafts.start(owner, await projects.get(owner.userId, id), sessionId);
  },
  async getKnowledgeDraft(userId: string | number | null, id: string) {
    await projects.get(userId, id);
    return drafts.get(userId, id);
  },
  dismissKnowledgeDraft: (userId: string | number | null, id: string) => drafts.dismiss(userId, id),
  listFreshProviders: freshProvidersFor,

  listFlows(userId: string | number | null, projectId: string | null) {
    return engine.list(userId, projectId).map((flow) => engine.toWire(flow, false));
  },

  getFlow(userId: string | number | null, id: string) {
    return engine.toWire(engine.get(id, userId), true);
  },

  async createFlow(owner: OwnerContext, body: Record<string, unknown>) {
    const project = await projects.get(owner.userId, typeof body.projectId === 'string' ? body.projectId : '');
    const task = typeof body.task === 'string' ? body.task : '';
    if (!task.trim()) throw new AppError('Say what the writer should write.', { code: 'TASK_REQUIRED', statusCode: 400 });
    if (!body.writer) throw new AppError('Pick a writer.', { code: 'WRITER_REQUIRED', statusCode: 400 });
    const afterApproval = readAfterApproval(body.afterApproval) ?? null;
    const reviewerInputs = Array.isArray(body.reviewers) ? body.reviewers : [];
    if (reviewerInputs.length === 0) throw new AppError('Pick at least one reviewer.', { code: 'REVIEWER_REQUIRED', statusCode: 400 });

    const [agents, fresh] = await Promise.all([projects.hostAgents(), freshProvidersFor(owner.userId)]);
    const writer = await resolveParticipant(body.writer, 'writer', project, agents, fresh);
    const reviewers: FlowParticipant[] = [];
    for (const input of reviewerInputs) {
      reviewers.push(await resolveParticipant(input, 'reviewer', project, agents, fresh));
    }
    const agentIds = [writer, ...reviewers].filter((entry) => entry.kind !== 'fresh').map((entry) => entry.sessionId);
    if (new Set(agentIds).size !== agentIds.length) {
      throw new AppError('The same agent is chosen twice.', { code: 'DUPLICATE_PARTICIPANT', statusCode: 400 });
    }
    // Two fresh sessions of one type get told apart by number.
    const seen = new Map<string, number>();
    for (const reviewer of reviewers) {
      if (reviewer.kind !== 'fresh') continue;
      const count = (seen.get(reviewer.name) ?? 0) + 1;
      seen.set(reviewer.name, count);
      if (count > 1) reviewer.name = `${reviewer.name} ${count}`;
    }
    const flow = await engine.create({
      project: { id: project.id, path: project.path, name: project.name },
      title: typeof body.title === 'string' ? body.title.slice(0, 120) : null,
      task: task.slice(0, 20_000),
      afterApproval,
      writer,
      reviewers,
      owner,
    });
    return engine.toWire(flow, true);
  },

  approve: (userId: string | number | null, id: string, afterApproval: unknown) =>
    engine.toWire(engine.approve(id, userId, readAfterApproval(afterApproval)), true),
  anotherRound: (userId: string | number | null, id: string, note: unknown) =>
    engine.toWire(engine.anotherRound(id, userId, typeof note === 'string' ? note : null), true),
  stop: async (userId: string | number | null, id: string) => engine.toWire(await engine.stop(id, userId), true),
  retry: (userId: string | number | null, id: string, stepId: unknown) =>
    engine.toWire(engine.retry(id, userId, typeof stepId === 'string' && stepId ? stepId : null), true),
  remove: (userId: string | number | null, id: string) => engine.remove(id, userId),

  async readDocument(userId: string | number | null, id: string) {
    const flow = engine.get(id, userId);
    const text = await flowFiles.read(flow.documentPath);
    return {
      path: flow.documentPath,
      name: path.basename(flow.documentPath),
      text: text ?? '',
      exists: text !== null,
      updatedAt: flowFiles.modifiedAt(flow.documentPath) ?? flow.documentSeenAt,
    };
  },
};

/** Used by the server entrypoint once at start, after the live-agent channels are wired: settles flows that were mid-step. */
export function resumeFlowsAfterRestart(): void {
  engine.resumeAfterRestart();
}
