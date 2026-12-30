import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  isTenantSessionId,
  listTenantFreshProviders,
  openTenantSession,
  runTenantTurn,
  stopTenantTurn,
  tenantOf,
} from '@/modules/flows/services/flow-tenant.service.js';
import { CLAUDE_CATALOG, readModels, startLocalProgram } from '@/modules/flows/services/flow-models.service.js';
import { plainError } from '@/modules/flows/services/flow-text.service.js';
import { notifyFlowAttention } from '@/modules/notifications/index.js';
import {
  providerAuthService,
  providerModelsService,
  providerRuntimeService,
  resolveCodexProgram,
  sessionsService,
} from '@/modules/providers/index.js';
import { chatRunRegistry, connectedClients, WS_OPEN_STATE } from '@/modules/websocket/index.js';
import { isRemoteAgentWorking } from '@/remote-control/rc-client.js';
import { allowAgentNameAtRuntime, listRemoteAgents, revokeRuntimeAgentName } from '@/services/rc.service.js';
import { currentAgentAllow, currentLinuxUser, runWithUserContext } from '@/services/user-context.js';
import { SERVICE_USER } from '@/services/user-fs.js';
import type {
  AnyRecord,
  FlowDrivers,
  FlowFreshProvider,
  FlowParticipant,
  FlowRecord,
  FlowStepNeeds,
  FlowTurnHooks,
  FlowTurnOutcome,
  LLMProvider,
} from '@/shared/types.js';
import { AppError } from '@/shared/utils.js';

/**
 * How the flow engine reaches real participants.
 *
 * Two send paths exist on this server and a flow uses both unchanged:
 *  - a live agent (any roster type, and a fresh Antigravity broker) is driven
 *    through the same channel mux the chat uses, with a collector in place of
 *    the browser socket;
 *  - a fresh Claude / Codex / OpenCode session is a normal project session of
 *    this server, run headless for one turn through the provider runtime and
 *    the chat run registry, so opening it in the chat shows the turn live.
 * In both, "the turn has finished" is the turn's `complete` frame — the same
 * signal the chat uses.
 */

type RelayDependencies = {
  queryRemoteChannel(command: string, options: unknown, writer: unknown): Promise<unknown>;
  abortRemoteSession(sessionId: string): unknown;
};

const LOCAL_FRESH: Array<{ provider: LLMProvider; label: string }> = [
  { provider: 'claude', label: 'Claude Code' },
  { provider: 'codex', label: 'Codex' },
  { provider: 'opencode', label: 'OpenCode' },
];
const NO_ACTIVITY_MS = 20 * 60 * 1000;
const SILENT_WORK_MAX_MS = 2 * 60 * 60 * 1000;
const BUSY_WAIT_MS = 10 * 60 * 1000;
const POLL_MS = 700;

let relay: RelayDependencies | null = null;

/** Used by the server entrypoint to hand the flows module the live-agent channel mux (the same one the chat socket gets). */
export function setFlowRelayDependencies(dependencies: RelayDependencies): void {
  relay = dependencies;
}

const sleep = (ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms).unref?.(); });
/** Providers whose sessions this server runs itself, turn by turn. Consumer: flows service. */
export const isLocalProvider = (provider: string) => LOCAL_FRESH.some((entry) => entry.provider === provider);
const isLocalSession = (participant: FlowParticipant) =>
  participant.kind !== 'agent' && isLocalProvider(participant.provider);

function inOwnerContext<T>(flow: Pick<FlowRecord, 'owner'>, fn: () => T): T {
  return runWithUserContext(flow.owner.agentAllowRaw, fn, flow.owner.linuxUser, flow.owner.agentDenyRaw);
}

function describePermission(frame: AnyRecord): FlowStepNeeds {
  const tool = typeof frame.toolName === 'string' && frame.toolName ? frame.toolName : 'a tool';
  if (tool === 'AskUserQuestion') {
    return { kind: 'question', message: 'The agent asked a question. Open the chat to answer it.' };
  }
  const input = (frame.input ?? {}) as AnyRecord;
  const target = [input.command, input.CommandLine, input.file_path, input.path, input.description]
    .find((value) => typeof value === 'string' && value.trim()) as string | undefined;
  return {
    kind: 'permission',
    message: `Waiting for your permission: ${tool}${target ? ` — ${target.slice(0, 160)}` : ''}. Open the chat to allow or deny.`,
  };
}

/**
 * Reads the frames of ONE turn and settles when its `complete` arrives. Shared
 * by both send paths: the frames are the same normalized chat frames.
 */
/** Reads one participant turn from its frames. Used in this file, and by the turn reader tests. */
export function createTurnReader(
  hooks: FlowTurnHooks,
  settle: (outcome: FlowTurnOutcome) => void,
  isStillWorking: () => Promise<boolean | null> = async () => false,
) {
  let lastFrameAt = Date.now();
  const texts: string[] = [];
  let deltas = '';
  let lastError = '';
  /** Permission requests nobody has answered yet. */
  const openRequests = new Set<string>();
  let settled = false;
  let idleTimer: NodeJS.Timeout | null = null;

  const finish = (outcome: FlowTurnOutcome) => {
    if (settled) return;
    settled = true;
    if (idleTimer) clearTimeout(idleTimer);
    settle(outcome);
  };
  const armIdle = () => {
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = setTimeout(async () => {
      // An agent waiting on long work sends nothing for a while; that is not a stall.
      const quietMs = Date.now() - lastFrameAt;
      const seen = lastFrameAt;
      if (quietMs < SILENT_WORK_MAX_MS && await isStillWorking().catch(() => null)) {
        if (!settled && seen === lastFrameAt) armIdle();
        return;
      }
      if (seen !== lastFrameAt) return;
      finish({ ok: false, text: '', needs: { kind: 'error', message: `No activity for ${Math.round(quietMs / 60_000)} minutes. Open the chat to see where it stands, then retry.` } });
    }, NO_ACTIVITY_MS);
    idleTimer.unref?.();
  };
  armIdle();

  return {
    isSettled: () => settled,
    fail(message: string) {
      finish({ ok: false, text: '', needs: { kind: 'error', message } });
    },
    onFrame(raw: unknown) {
      if (settled || !raw || typeof raw !== 'object') return;
      const frame = raw as AnyRecord;
      const kind = String(frame.kind ?? '');
      if (kind === 'activity') return;
      lastFrameAt = Date.now();
      armIdle();
      if (kind === 'permission_request') {
        openRequests.add(String(frame.requestId ?? ''));
        hooks.onNeeds(describePermission(frame));
        return;
      }
      if (openRequests.size > 0 && kind !== 'status' && kind !== 'error') {
        // Tools can run side by side: one that ends says nothing about another
        // that still waits. Every type but Claude reports an answered request;
        // for Claude the next frame of the turn has to do.
        openRequests.delete(kind === 'permission_cancelled' ? String(frame.requestId ?? '') : '');
        const wentOn = kind === 'complete' || kind === 'stream_delta' || (kind === 'text' && frame.role !== 'user');
        if (kind !== 'permission_cancelled' && (wentOn || frame.provider === 'claude')) openRequests.clear();
        if (openRequests.size === 0) hooks.onCleared();
      }
      if (kind === 'text' && frame.role !== 'user' && typeof frame.content === 'string') {
        texts.push(frame.content);
      } else if (kind === 'stream_delta' && typeof frame.content === 'string') {
        deltas += frame.content;
      } else if (kind === 'error' && typeof frame.content === 'string') {
        lastError = plainError(frame.content) || lastError;
      } else if (kind === 'complete') {
        const text = texts.length > 0 ? texts.join('\n\n') : deltas;
        if (frame.aborted) {
          finish({ ok: false, text, needs: { kind: 'error', message: 'The turn was stopped before it finished.' } });
        } else if (typeof frame.exitCode === 'number' && frame.exitCode !== 0) {
          const message = lastError || 'The turn ended with an error.';
          finish({ ok: false, text, needs: { kind: /usage limit|rate limit|quota/i.test(message) ? 'limit' : 'error', message: message.slice(0, 500) } });
        } else {
          finish({ ok: true, text, finalText: texts.filter((entry) => entry.trim()).at(-1) ?? text, needs: null });
        }
      }
    },
  };
}

/** An agent that is in the middle of its own turn is waited for, so the flow's prompt does not land inside it. */
async function waitUntilIdle(sessionId: string): Promise<void> {
  const deadline = Date.now() + BUSY_WAIT_MS;
  while (Date.now() < deadline) {
    const agents = await listRemoteAgents().catch(() => []);
    const agent = agents.find((entry) => entry.id === sessionId);
    if (!agent || !agent.running) return;
    await sleep(3000);
  }
}

function runLiveTurn(flow: Pick<FlowRecord, 'owner'>, participant: FlowParticipant, prompt: string, hooks: FlowTurnHooks): Promise<FlowTurnOutcome> {
  const sessionId = participant.sessionId ?? '';
  return new Promise<FlowTurnOutcome>((resolve) => {
    // The engines drop a writer whose socket is no longer open, so the collector
    // closes its stand-in socket once the turn is over.
    const socket = { readyState: WS_OPEN_STATE, send() {} };
    const reader = createTurnReader(hooks, (outcome) => {
      socket.readyState = 3;
      resolve(outcome);
    }, async () => (/^(?:cse|session)_/.test(sessionId) ? isRemoteAgentWorking(sessionId) : false));
    if (!relay) {
      reader.fail('Live agents are not available on this server.');
      return;
    }
    const writer = {
      ws: socket,
      userId: flow.owner.userId,
      sessionId,
      isWebSocketWriter: true,
      send: (frame: unknown) => reader.onFrame(frame),
      updateWebSocket() {},
      setSessionId() {},
      getSessionId: () => sessionId,
    };
    void (async () => {
      try {
        await waitUntilIdle(sessionId);
        await relay?.queryRemoteChannel(prompt, {
          sessionId,
          resume: true,
          remoteControl: sessionId,
          attachments: [],
          // Only a session the flow started gets its model set; an existing agent keeps its own.
          ...(participant.kind === 'fresh' && participant.model ? { model: participant.model } : {}),
        }, writer);
      } catch (error) {
        reader.fail((error as Error).message || 'The message could not be delivered.');
      }
    })();
  });
}

/** Used by the flows service for a turn outside a flow: one prompt in an existing agent's normal chat. */
export function runAgentTurn(owner: FlowRecord['owner'], sessionId: string, prompt: string, hooks: FlowTurnHooks): Promise<FlowTurnOutcome> {
  const participant: FlowParticipant = { kind: 'agent', provider: '', model: null, name: '', sessionId, sameProject: true };
  return inOwnerContext({ owner }, () => runLiveTurn({ owner }, participant, prompt, hooks));
}

function runLocalTurn(flow: FlowRecord, participant: FlowParticipant, role: 'writer' | 'reviewer', prompt: string, hooks: FlowTurnHooks): Promise<FlowTurnOutcome> {
  const sessionId = participant.sessionId ?? '';
  const provider = participant.provider as LLMProvider;
  return new Promise<FlowTurnOutcome>((resolve) => {
    const reader = createTurnReader(hooks, resolve);
    const run = chatRunRegistry.startRun({
      appSessionId: sessionId,
      provider,
      providerSessionId: sessionsService.resolveProviderSessionId(sessionId),
      // Nobody watches yet; a client that opens this chat attaches its own socket.
      connection: { readyState: WS_OPEN_STATE, send() {} },
      userId: flow.owner.userId,
    });
    if (!run) {
      reader.fail('This session already has a turn in progress.');
      return;
    }
    if (participant.model) providerModelsService.setSessionModel(provider, sessionId, participant.model);
    void providerRuntimeService.run(provider, prompt, {
      sessionId,
      cwd: flow.projectPath,
      projectPath: flow.projectPath,
      // The writer may edit files of the project folder without asking; a
      // reviewer runs in the type's default mode and has to ask before a change —
      // Codex cannot ask here, so its reviewer gets a read-only sandbox.
      permissionMode: role === 'writer' ? 'acceptEdits' : provider === 'codex' ? 'readOnly' : 'default',
      ...(participant.model ? { model: participant.model } : {}),
      attachments: [],
      images: [],
      files: [],
    }, run.writer).catch((error: unknown) => {
      console.error('[flows] provider runtime failed', { sessionId, error: (error as Error).message });
    }).finally(() => {
      chatRunRegistry.completeRunIfCurrent(run, { exitCode: 1 });
    });

    // The run's stream belongs to whichever client has the chat open, so the
    // flow reads the run's own event buffer instead of holding the socket.
    let lastSeq = 0;
    const timer = setInterval(() => {
      for (const event of chatRunRegistry.replayEvents(sessionId, lastSeq)) {
        lastSeq = Math.max(lastSeq, Number((event as AnyRecord).seq) || lastSeq);
        reader.onFrame(event);
      }
      if (reader.isSettled()) {
        clearInterval(timer);
      } else if (!chatRunRegistry.isProcessing(sessionId) && chatRunRegistry.replayEvents(sessionId, lastSeq).length === 0) {
        clearInterval(timer);
        reader.fail('The turn ended without a result.');
      }
    }, POLL_MS);
    timer.unref?.();
  });
}

// ---- fresh Antigravity sessions: one broker per participant, stopped with the flow ----

const agRegistryDir = () => process.env.AG_REGISTRY_DIR || path.join(os.homedir(), '.cloudcli', 'antigravity-agents');
const agBrokerScript = () => process.env.AG_BROKER_SCRIPT || path.join(process.cwd(), 'scripts', 'antigravity-agent-broker.mjs');
function agBinary(): string | null {
  const onPath = (process.env.PATH ?? '').split(path.delimiter).filter(Boolean).map((folder) => path.join(folder, 'agy'));
  const candidates = [process.env.AGY_BIN, path.join(os.homedir(), '.local', 'bin', 'agy'), ...onPath].filter(Boolean) as string[];
  return candidates.find((candidate) => fs.existsSync(candidate)) ?? null;
}
const agBrokerName = (flow: FlowRecord, participant: FlowParticipant) => {
  const index = flow.reviewers.indexOf(participant);
  return `flow-${flow.id}-${index < 0 ? 'w' : `r${index + 1}`}`;
};

async function openAntigravity(flow: FlowRecord, participant: FlowParticipant, role: 'writer' | 'reviewer'): Promise<string> {
  const binary = agBinary();
  if (!binary || !fs.existsSync(agBrokerScript())) {
    throw new AppError('Antigravity is not installed for this server.', { code: 'PROVIDER_NOT_AVAILABLE', statusCode: 409 });
  }
  const name = agBrokerName(flow, participant);
  const registration = path.join(agRegistryDir(), `${name}.json`);
  if (!fs.existsSync(registration)) {
    const logDir = path.join(os.homedir(), '.cloudcli', 'logs');
    fs.mkdirSync(logDir, { recursive: true });
    const log = fs.openSync(path.join(logDir, `antigravity-${name}.log`), 'a');
    const child = spawn(process.execPath, [
      agBrokerScript(), '--name', name, '--cwd', flow.projectPath, '--agy', binary,
      '--registry', agRegistryDir(), '--mode', role === 'writer' ? 'accept-edits' : 'default',
    ], { detached: true, stdio: ['ignore', log, log] });
    child.unref();
    fs.closeSync(log);
  }
  allowAgentNameAtRuntime(name);
  const deadline = Date.now() + 45_000;
  while (Date.now() < deadline) {
    await sleep(1500);
    if (!fs.existsSync(registration)) continue;
    const agents = await inOwnerContext(flow, () => listRemoteAgents({ force: true })).catch(() => []);
    const agent = agents.find((entry) => entry.title === name);
    if (agent && !agent.id.endsWith('_none')) return agent.id;
  }
  throw new Error('The Antigravity session did not start. Check that `agy login --status` is signed in for the server\'s user.');
}

function closeAntigravity(flow: FlowRecord, participant: FlowParticipant): void {
  const name = agBrokerName(flow, participant);
  revokeRuntimeAgentName(name);
  try {
    const registration = JSON.parse(fs.readFileSync(path.join(agRegistryDir(), `${name}.json`), 'utf8')) as { pid?: number };
    // Only ever a broker this module started: the name is flow-scoped and the pid comes from its own registration.
    if (typeof registration.pid === 'number' && registration.pid > 1) process.kill(registration.pid, 'SIGTERM');
  } catch { /* already gone */ }
}

/** Used by the flows barrel as the engine's real drivers. */
export const flowDrivers: FlowDrivers = {
  async openFresh(flow, participant, role) {
    // A tenant's fresh session runs as the tenant or not at all.
    if (tenantOf(flow)) return openTenantSession(flow, participant);
    if (participant.provider === 'antigravity') return openAntigravity(flow, participant, role);
    if (!isLocalSession(participant)) {
      throw new AppError(`A fresh ${participant.provider} session cannot be started on this server.`, { code: 'PROVIDER_NOT_AVAILABLE', statusCode: 409 });
    }
    const created = sessionsService.createAppSession(
      participant.provider as LLMProvider,
      flow.projectPath,
      `${flow.title} — ${role === 'writer' ? 'writer' : 'reviewer'} (flow)`,
    );
    return created.sessionId;
  },

  async closeFresh(flow, participant) {
    if (tenantOf(flow)) {
      stopTenantTurn(flow, participant);
      return;
    }
    if (participant.provider === 'antigravity') closeAntigravity(flow, participant);
    // A fresh Claude / Codex / OpenCode session runs per turn: nothing stays open.
  },

  runTurn(flow, participant, role, prompt, hooks) {
    if (!participant.sessionId) {
      return Promise.resolve({ ok: false, text: '', needs: { kind: 'error', message: 'This participant has no session.' } });
    }
    if (participant.kind === 'fresh' && (tenantOf(flow) || isTenantSessionId(participant.sessionId))) {
      return runTenantTurn(flow, participant, role, prompt, hooks);
    }
    return inOwnerContext(flow, () => (isLocalSession(participant)
      ? runLocalTurn(flow, participant, role, prompt, hooks)
      : runLiveTurn(flow, participant, prompt, hooks)));
  },

  async abortTurn(flow, participant) {
    if (!participant.sessionId) return;
    const sessionId = participant.sessionId;
    if (participant.kind === 'fresh' && (tenantOf(flow) || isTenantSessionId(sessionId))) {
      stopTenantTurn(flow, participant);
      return;
    }
    if (isLocalSession(participant)) {
      await providerRuntimeService.abort(participant.provider as LLMProvider, sessionId).catch(() => false);
      chatRunRegistry.completeRun(sessionId, { exitCode: 0, aborted: true });
      return;
    }
    await inOwnerContext(flow, async () => relay?.abortRemoteSession(sessionId));
  },

  notify(flow, kind, message, sessionId) {
    notifyFlowAttention({ userId: flow.owner.userId, flowId: flow.id, projectId: flow.projectId, title: flow.title, message, kind, sessionId });
  },

  broadcast(flow) {
    // Filled in by the flows barrel, which owns the client shape of a flow.
    flowBroadcaster?.(flow);
  },
};

let flowBroadcaster: ((flow: FlowRecord) => void) | null = null;

/** Used by the flows barrel to push a flow's summary to every socket of its owner. */
export function setFlowBroadcaster(summarize: (flow: FlowRecord) => unknown): void {
  flowBroadcaster = (flow) => {
    const payload = JSON.stringify({ kind: 'flow', flow: summarize(flow), timestamp: new Date().toISOString() });
    const owner = String(flow.owner.userId ?? '');
    connectedClients.forEach((client) => {
      if (client.readyState === WS_OPEN_STATE && String(client.userId ?? '') === owner) client.send(payload);
    });
  };
}

/**
 * Which session types can be started fresh for a flow on this host, for the
 * current user. Consumer: flows routes (`GET /api/flows/providers`).
 */
export async function listFreshProviders(): Promise<FlowFreshProvider[]> {
  // An account that maps to another Linux user gets its fresh sessions started
  // as that user, on that user's own sign-ins — never as the server's user.
  const tenant = currentLinuxUser();
  if (tenant && tenant !== SERVICE_USER) return listTenantFreshProviders(tenant);
  const providers: FlowFreshProvider[] = [];
  for (const { provider, label } of LOCAL_FRESH) {
    let available = false;
    let reason: string | undefined;
    try {
      const status = await providerAuthService.getProviderAuthStatus(provider);
      available = Boolean(status.installed && status.authenticated);
      if (!status.installed) reason = `${label} is not installed on this host.`;
      else if (!status.authenticated) reason = `${label} is not signed in on this host.`;
    } catch {
      reason = `${label} could not be checked on this host.`;
    }
    const catalog = !available ? { models: [], defaultModel: null }
      : provider === 'claude' ? CLAUDE_CATALOG
        : await readModels(provider, SERVICE_USER, provider === 'codex' ? await resolveCodexProgram() : provider, startLocalProgram);
    providers.push({ provider, label, available, ...(reason ? { reason } : {}), ...catalog });
  }

  // Antigravity: a broker per session, for the owner of the server only.
  const restricted = Boolean(currentAgentAllow()?.length);
  const agInstalled = Boolean(agBinary()) && fs.existsSync(agBrokerScript());
  providers.push({
    provider: 'antigravity',
    label: 'Antigravity',
    available: agInstalled && !restricted,
    ...(agInstalled
      ? (restricted ? { reason: 'A fresh Antigravity session can only be started by the owner of this server.' } : {})
      : { reason: 'Antigravity is not installed on this host.' }),
    ...(agInstalled && !restricted ? await readModels('antigravity', SERVICE_USER, agBinary(), startLocalProgram) : { models: [], defaultModel: null }),
  });
  for (const [provider, label] of [['kimi', 'Kimi Code'], ['vibe', 'Mistral Vibe']] as const) {
    providers.push({
      provider,
      label,
      available: false,
      reason: `A fresh ${label} session cannot be started by the server yet. Pick an existing ${label} agent instead.`,
      models: [],
      defaultModel: null,
    });
  }
  return providers;
}
