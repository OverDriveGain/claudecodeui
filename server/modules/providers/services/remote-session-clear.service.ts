import { execFile } from 'node:child_process';

import {
  getLatestConversationReset,
  getSessionEventsCached,
  waitForConversationReset,
} from '@/remote-control/rc-client.js';
import { deriveOpenTurn } from '@/modules/providers/services/sessions.service.js';
import { getRemoteAgentCwd, getRemoteAgentState } from '@/services/rc.service.js';
import type { LLMProvider } from '@/shared/types.js';
import { AppError } from '@/shared/utils.js';

/**
 * Clearing a remote-control agent's conversation.
 *
 * A "/clear" posted to the relay never runs: the agent's CLI only dispatches
 * slash commands from messages the relay stamps as human-origin, and events
 * posted with an operator OAuth token are not stamped (they arrive as peer
 * messages, which skip slash dispatch). The only path that works is typing
 * "/clear" into the agent's own terminal, which is host- and launcher-specific
 * (dtach, tmux, screen, ...). So delivery is delegated to an operator-configured
 * hook — `RC_LOCAL_COMMAND_HOOK=/path/to/script`, run as
 * `script <agent-name> <agent-cwd> <command>` with RC_SESSION_ID in the env;
 * exit 0 = delivered — and success is confirmed by the relay recording a
 * `conversation_reset` for the session.
 */

const HOOK_TIMEOUT_MS = 10_000;
const RESET_WAIT_MS = 10_000;
const CLEAR_COMMAND = '/clear';

/** /clear and the aliases the Claude Code CLI accepts for it. */
const CLEAR_COMMAND_PATTERN = /^\/(?:clear|new|reset)\s*$/i;

type HookResult = { code: number | null; timedOut: boolean; stderr: string; spawnError?: string };

/** Everything the service touches outside itself, narrowed so tests can stub it. */
type RemoteSessionClearDependencies = {
  hookPath(): string | null;
  getAgentState(sessionId: string): Promise<{ title: string; connected: boolean; running: boolean } | null>;
  getAgentCwd(sessionId: string): Promise<string | null>;
  hasOpenTurn(sessionId: string): Promise<boolean>;
  getLatestReset(sessionId: string): Promise<{ uuid: string; conversationId: string } | null>;
  waitForReset(
    sessionId: string,
    options: { afterUuid: string | null; sinceMs: number; timeoutMs: number },
  ): Promise<{ uuid: string; conversationId: string } | null>;
  runHook(hookPath: string, args: string[], env: NodeJS.ProcessEnv): Promise<HookResult>;
};

const runHookProcess = (hookPath: string, args: string[], env: NodeJS.ProcessEnv): Promise<HookResult> =>
  new Promise((resolve) => {
    execFile(
      hookPath,
      args,
      { env, timeout: HOOK_TIMEOUT_MS, killSignal: 'SIGKILL', maxBuffer: 256 * 1024 },
      (error, _stdout, stderr) => {
        const err = error as (NodeJS.ErrnoException & { killed?: boolean; code?: number | string }) | null;
        if (!err) {
          resolve({ code: 0, timedOut: false, stderr: String(stderr || '') });
          return;
        }
        if (typeof err.code === 'string') {
          // Spawn failure (ENOENT, EACCES, ...): the hook never ran.
          resolve({ code: null, timedOut: false, stderr: '', spawnError: `${err.code}: ${err.message}` });
          return;
        }
        resolve({
          code: typeof err.code === 'number' ? err.code : null,
          timedOut: Boolean(err.killed),
          stderr: String(stderr || ''),
        });
      },
    );
  });

const defaultDependencies: RemoteSessionClearDependencies = {
  hookPath: () => process.env.RC_LOCAL_COMMAND_HOOK?.trim() || null,
  getAgentState: getRemoteAgentState,
  getAgentCwd: getRemoteAgentCwd,
  hasOpenTurn: async (sessionId) => deriveOpenTurn(await getSessionEventsCached(sessionId)) !== null,
  getLatestReset: getLatestConversationReset,
  waitForReset: waitForConversationReset,
  runHook: runHookProcess,
};

const isRemoteAgentSessionId = (sessionId: string): boolean =>
  sessionId.startsWith('cse_') || sessionId.startsWith('session_');

/** Last non-empty stderr line, trimmed to something a chat row can show. */
const lastStderrLine = (stderr: string): string =>
  stderr.split('\n').map((line) => line.trim()).filter(Boolean).at(-1)?.slice(0, 300) ?? '';

/**
 * Creates the clear service. Consumers: providers routes
 * (POST /:provider/sessions/:sessionId/clear) and the websocket module's
 * chat.send, which routes a typed "/clear" (or /new, /reset) here instead of
 * relaying it as text.
 */
export const createRemoteSessionClearService = (
  overrides: Partial<RemoteSessionClearDependencies> = {},
) => {
  const deps: RemoteSessionClearDependencies = { ...defaultDependencies, ...overrides };
  // One clear per session at a time: a double tap must not type /clear twice.
  const inFlight = new Map<string, Promise<{ ok: true; conversationId: string }>>();

  const runClear = async (sessionId: string): Promise<{ ok: true; conversationId: string }> => {
    const agent = await deps.getAgentState(sessionId);
    if (!agent) {
      throw new AppError('This agent is not available on your account.', {
        code: 'AGENT_NOT_ALLOWED',
        statusCode: 403,
      });
    }
    if (!agent.connected) {
      throw new AppError(`${agent.title} is offline — its session is archived or disconnected, so it can’t be cleared.`, {
        code: 'AGENT_NOT_ACTIVE',
        statusCode: 409,
      });
    }
    // Never type into a live turn. The roster's running flag can stay stale
    // after a turn (and after a /clear), so a turn counts as live only when the
    // agent's own events also show it open.
    if (agent.running && (await deps.hasOpenTurn(sessionId))) {
      throw new AppError(`${agent.title} is working right now. Wait for it to finish (or stop it), then clear.`, {
        code: 'AGENT_BUSY',
        statusCode: 409,
      });
    }
    const hookPath = deps.hookPath();
    if (!hookPath) {
      throw new AppError('Clearing a live agent isn’t set up on this server (RC_LOCAL_COMMAND_HOOK is not configured).', {
        code: 'NOT_SUPPORTED',
        statusCode: 501,
      });
    }

    const before = await deps.getLatestReset(sessionId).catch(() => null);
    const startedAt = Date.now();
    const cwd = (await deps.getAgentCwd(sessionId).catch(() => null)) || '';
    const hook = await deps.runHook(hookPath, [agent.title, cwd, CLEAR_COMMAND], {
      ...process.env,
      RC_SESSION_ID: sessionId,
    });
    if (hook.spawnError) {
      console.warn('[rc-clear] local-command hook could not run', { sessionId, hookPath, error: hook.spawnError });
      throw new AppError(`The server’s local-command hook could not run (${hook.spawnError}).`, {
        code: 'CLEAR_FAILED',
        statusCode: 502,
      });
    }
    if (hook.timedOut) {
      throw new AppError(`The local-command hook did not finish within ${HOOK_TIMEOUT_MS / 1000}s.`, {
        code: 'AGENT_TIMEOUT',
        statusCode: 504,
      });
    }
    if (hook.code !== 0) {
      const reason = lastStderrLine(hook.stderr) || `the hook exited with code ${hook.code}`;
      console.warn('[rc-clear] local-command hook failed', { sessionId, agent: agent.title, code: hook.code, reason });
      throw new AppError(`Couldn’t deliver /clear to ${agent.title}: ${reason}`, {
        code: 'CLEAR_FAILED',
        statusCode: 502,
      });
    }

    const reset = await deps.waitForReset(sessionId, {
      afterUuid: before?.uuid ?? null,
      sinceMs: startedAt,
      timeoutMs: RESET_WAIT_MS,
    });
    if (!reset) {
      throw new AppError(`/clear was delivered, but ${agent.title} did not confirm a new conversation within ${RESET_WAIT_MS / 1000}s.`, {
        code: 'AGENT_TIMEOUT',
        statusCode: 504,
      });
    }
    console.log('[rc-clear] conversation cleared', { sessionId, agent: agent.title, conversationId: reset.conversationId });
    return { ok: true, conversationId: reset.conversationId };
  };

  return {
    /** True for a typed "/clear", "/new" or "/reset" (nothing else on the line). */
    isClearCommand: (text: string): boolean => CLEAR_COMMAND_PATTERN.test(text.trim()),

    /** True when `clearSession` applies (claude relay agents only). */
    isRemoteAgentSession: (provider: LLMProvider, sessionId: string): boolean =>
      provider === 'claude' && isRemoteAgentSessionId(sessionId.trim()),

    /**
     * Clears a remote agent's conversation and resolves with the new
     * conversation id. Throws a readable AppError: 400 NOT_A_LIVE_AGENT,
     * 403 AGENT_NOT_ALLOWED, 409 AGENT_NOT_ACTIVE / AGENT_BUSY,
     * 501 NOT_SUPPORTED (no hook), 502 CLEAR_FAILED, 504 AGENT_TIMEOUT.
     */
    clearSession: (provider: LLMProvider, sessionId: string): Promise<{ ok: true; conversationId: string }> => {
      const id = sessionId.trim();
      if (!(provider === 'claude' && isRemoteAgentSessionId(id))) {
        return Promise.reject(new AppError('Only live agents can be cleared here — start a new conversation instead.', {
          code: 'NOT_A_LIVE_AGENT',
          statusCode: 400,
        }));
      }
      const pending = inFlight.get(id);
      if (pending) return pending;
      const run = runClear(id).finally(() => inFlight.delete(id));
      inFlight.set(id, run);
      return run;
    },
  };
};

/** Shared instance. Consumers: providers routes and the websocket chat.send path. */
export const remoteSessionClearService = createRemoteSessionClearService();
