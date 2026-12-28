import {
  getAgentActivity,
  hasBackgroundTask,
  noteRelayFlags,
  setHeldEffort,
} from '@/modules/agent-activity/index.js';
import type { AgentActivitySnapshot } from '@/modules/agent-activity/index.js';
import { seedRemoteActivity, setRemoteSessionFlags, stopRemoteTask } from '@/remote-control/rc-client.js';
import { isAgentCaptureAllowed } from '@/services/rc.service.js';
import { AppError } from '@/shared/utils.js';

/**
 * The HTTP side of a session's activity snapshot (usage limit, background
 * work, schedules, task list, effort / fast mode) and the two things a client
 * can do to it: change effort / fast mode, stop a background task.
 *
 * Three kinds of session id:
 *   - relay   (cse_ / session_): a live Claude agent. Everything comes from its
 *     event log; effort, fast mode and task stops are control requests the
 *     running agent answers.
 *   - turn    (ocs_ / cxs_ / kms_ / vbs_ / ags_): harnesses that take effort per turn.
 *     The pick is held here and sent with every later turn.
 *   - local   (anything else): a conversation this server runs itself. It has
 *     no live process between turns; its effort lives on the session row.
 */

type ControlResult = { ok: boolean; notActive?: boolean; timeout?: boolean; error?: string };

type SessionActivityDependencies = {
  isAllowed(sessionId: string): Promise<boolean>;
  /** Resolves once the relay session's log was read (or the read failed). */
  seed(sessionId: string): Promise<unknown>;
  setFlags(sessionId: string, flags: { effort?: string | null; fast?: boolean }): Promise<ControlResult>;
  stopTask(sessionId: string, taskId: string): Promise<ControlResult>;
};

const defaultDependencies: SessionActivityDependencies = {
  isAllowed: isAgentCaptureAllowed,
  seed: seedRemoteActivity,
  setFlags: setRemoteSessionFlags,
  stopTask: stopRemoteTask,
};

/** The levels the Claude CLI accepts over Remote Control (verified on 2.1.353). */
const RELAY_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];
/** How long a snapshot request waits for a session's first read. */
const SEED_WAIT_MS = 1500;

type SessionKind = 'relay' | 'turn' | 'local';

const kindOf = (sessionId: string): SessionKind =>
  sessionId.startsWith('cse_') || sessionId.startsWith('session_')
    ? 'relay'
    : /^(?:ocs|cxs|kms|vbs|ags)_/.test(sessionId) ? 'turn' : 'local';

/** Effort / fast fields added to the active-model answers of live sessions. */
type SessionEffortFields = {
  effort: string | null;
  effortSource: 'agent' | 'held' | null;
  fast: boolean | null;
};

const effortFieldsOf = (snapshot: AgentActivitySnapshot): SessionEffortFields => ({
  effort: snapshot.effort,
  effortSource: snapshot.effortSource,
  fast: snapshot.fast,
});

const controlError = (result: ControlResult, rejectedCode: string, what: string): AppError =>
  new AppError(result.error || `The agent did not accept the ${what}.`, {
    code: result.notActive ? 'AGENT_OFFLINE' : result.timeout ? 'AGENT_TIMEOUT' : rejectedCode,
    statusCode: result.notActive ? 409 : result.timeout ? 504 : 502,
  });

// createSessionActivityService: the factory behind sessionActivityService; exported so tests inject the relay calls.
export const createSessionActivityService = (overrides: Partial<SessionActivityDependencies> = {}) => {
  const deps: SessionActivityDependencies = { ...defaultDependencies, ...overrides };

  const assertAllowed = async (sessionId: string): Promise<void> => {
    if (!(await deps.isAllowed(sessionId))) {
      throw new AppError('This agent is not available on your account.', {
        code: 'AGENT_NOT_ALLOWED',
        statusCode: 403,
      });
    }
  };

  /** Read a relay session's log if it was never read, without holding the request long. */
  const seedBriefly = async (sessionId: string): Promise<void> => {
    if (kindOf(sessionId) !== 'relay' || getAgentActivity(sessionId).known) return;
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([
      deps.seed(sessionId).catch(() => undefined),
      new Promise((resolve) => { timer = setTimeout(resolve, SEED_WAIT_MS); }),
    ]);
    clearTimeout(timer);
  };

  return {
    /** True for a live agent session (relay or per-turn kind). Used by the routes to pick this service. */
    isLiveSession: (sessionId: string): boolean => kindOf(sessionId) !== 'local',

    /** The snapshot the activity route serves. */
    getActivity: async (provider: string, sessionId: string): Promise<AgentActivitySnapshot & { provider: string }> => {
      const kind = kindOf(sessionId);
      if (kind === 'local') {
        // No live process: nothing to list and nothing to act on. Effort is the
        // stored pick, served by active-model as before.
        const snapshot = getAgentActivity(sessionId);
        return {
          ...snapshot, provider, known: true, effort: null, effortSource: null,
          can: { stopBackground: false, cancelScheduled: false, rewind: false, effort: false, fast: false },
        };
      }
      await assertAllowed(sessionId);
      await seedBriefly(sessionId);
      const snapshot = getAgentActivity(sessionId);
      // A per-turn kind has no log to read: what is held in memory is all there is.
      return { ...snapshot, provider, known: kind === 'turn' ? true : snapshot.known };
    },

    /** Effort / fast fields for a live session's active-model answer. */
    getEffortFields: async (sessionId: string): Promise<SessionEffortFields> => {
      if (!(await deps.isAllowed(sessionId))) return { effort: null, effortSource: null, fast: null };
      await seedBriefly(sessionId);
      return effortFieldsOf(getAgentActivity(sessionId));
    },

    /**
     * Change a live session's effort and/or fast mode. Relay agents take it
     * now (`applied: true`); per-turn kinds hold it for their next turn.
     */
    applyFlags: async (
      sessionId: string,
      flags: { effort?: string; fast?: boolean },
    ): Promise<SessionEffortFields & { applied: boolean }> => {
      const kind = kindOf(sessionId);
      await assertAllowed(sessionId);
      const effort = flags.effort?.trim();
      if (kind === 'turn') {
        if (typeof flags.fast === 'boolean') {
          throw new AppError('This agent has no fast mode.', { code: 'NOT_SUPPORTED', statusCode: 501 });
        }
        if (effort) setHeldEffort(sessionId, effort);
        return { ...effortFieldsOf(getAgentActivity(sessionId)), applied: false };
      }
      if (effort) {
        if (effort !== 'default' && !RELAY_EFFORTS.includes(effort)) {
          throw new AppError(`"${effort}" is not an effort level this agent accepts (${RELAY_EFFORTS.join(', ')}).`, {
            code: 'INVALID_EFFORT',
            statusCode: 400,
          });
        }
        const value = effort === 'default' ? null : effort;
        const result = await deps.setFlags(sessionId, { effort: value });
        if (!result.ok) throw controlError(result, 'EFFORT_REJECTED', 'effort change');
        noteRelayFlags(sessionId, { effort: value });
      }
      if (typeof flags.fast === 'boolean') {
        // The CLI takes fast mode only on its own, never together with effort.
        const result = await deps.setFlags(sessionId, { fast: flags.fast });
        if (!result.ok) throw controlError(result, 'FAST_REJECTED', 'fast mode change');
        noteRelayFlags(sessionId, { fast: flags.fast });
      }
      return { ...effortFieldsOf(getAgentActivity(sessionId)), applied: true };
    },

    /** Stop one running background task of a relay agent. */
    stopBackgroundTask: async (sessionId: string, taskId: string): Promise<{ ok: true }> => {
      if (kindOf(sessionId) !== 'relay') {
        throw new AppError('Background tasks of this session cannot be stopped from here.', {
          code: 'NOT_SUPPORTED',
          statusCode: 501,
        });
      }
      await assertAllowed(sessionId);
      await seedBriefly(sessionId);
      // The agent answers success for any id, so an unknown one is caught here.
      if (!hasBackgroundTask(sessionId, taskId)) {
        throw new AppError('That background task is not running any more.', {
          code: 'TASK_NOT_FOUND',
          statusCode: 404,
        });
      }
      const result = await deps.stopTask(sessionId, taskId);
      if (!result.ok) throw controlError(result, 'STOP_REJECTED', 'stop request');
      return { ok: true };
    },
  };
};

// sessionActivityService: used by provider.routes for the activity snapshot, effort / fast changes and background stops.
export const sessionActivityService = createSessionActivityService();
