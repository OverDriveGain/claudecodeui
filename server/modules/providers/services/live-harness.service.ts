import type {
  LiveHarnessProvider,
  ProviderModelsDefinition,
  ProviderSessionModelSource,
} from '@/shared/types.js';
import { AppError } from '@/shared/utils.js';
import {
  getKmActiveModel,
  isKmConfigured,
  listKmModels,
  parseKmId,
  setKmSessionModel,
} from '@/remote-control/km-client.js';
import {
  getVbActiveModel,
  isVbConfigured,
  listVbModels,
  parseVbId,
  setVbSessionModel,
  hasVbCredential,
} from '@/remote-control/vb-client.js';
import {
  getAgActiveModel,
  isAgConfigured,
  listAgModels,
  parseAgId,
  setAgSessionModel,
  hasAgCredential,
} from '@/remote-control/ag-client.js';
import { isAgentCaptureAllowed } from '@/services/rc.service.js';

/**
 * What one live-only harness engine offers this service. Each engine attaches
 * to its agents' own servers (km-client for Kimi, vb-client for Vibe), so models come from a
 * registered agent and the active model from the agent's session itself.
 */
type LiveHarnessEngine = {
  /** Session-id prefix the engine routes (`kms_`, `vbs_`, `ags_`). */
  prefix: string;
  /** Agent name inside one of the engine's session ids, or null if malformed. */
  agentOf(sessionId: string): string | null;
  /** True when at least one agent is registered on this host. */
  isConfigured(): boolean;
  /** Models an agent's server offers (any registered agent when `agent` is null). */
  listModels(agent: string | null): Promise<Array<{ value: string; label: string; efforts: string[]; defaultEffort: string | null }>>;
  getActiveModel(sessionId: string): Promise<{ model: string; modelId: string | null; source: 'agent' | 'pending' } | null>;
  /**
   * Apply (or hold) a pick. Resolves once the agent answered: `applied` says
   * whether the session took it now (false = held for its next turn),
   * `ok: false` carries the agent's refusal. A bare boolean is "held or not".
   */
  setModel(sessionId: string, model: string):
    boolean | Promise<boolean | { ok: boolean; applied?: boolean; error?: string }>;
  /** Whether setModel reaches the agent at once (vs on its next turn) when it doesn't say. */
  appliesNow: boolean;
  /** Whether a registered agent holds a provider credential; absent = "lists models". */
  hasCredential?: (agent: string | null) => Promise<boolean>;
  /** What to tell the user when hasCredential says no. */
  noCredentialMessage?: string;
  /** Whether the agent reports its context-token use (the roster's token figure). */
  reportsTokenUsage?: boolean;
};

type LiveHarnessServiceDependencies = {
  engines?: Partial<Record<LiveHarnessProvider, LiveHarnessEngine>>;
  isAllowed?: (sessionId: string) => Promise<boolean>;
};

/** Composer capabilities of a live-only harness, same shape the provider capabilities route serves. */
type LiveHarnessCapabilities = {
  provider: LiveHarnessProvider;
  permissionModes: string[];
  defaultPermissionMode: string;
  supportsImages: boolean;
  supportsFiles: boolean;
  supportsAbort: boolean;
  supportsPermissionRequests: boolean;
  supportsTokenUsage: boolean;
  supportsEffort: boolean;
};

type LiveHarnessAuthStatus = {
  installed: boolean;
  provider: LiveHarnessProvider;
  authenticated: boolean;
  email: string | null;
  method: string | null;
  error?: string;
};

type LiveHarnessSessionModel = {
  provider: LiveHarnessProvider;
  sessionId: string;
  model: string | null;
  modelId: string | null;
  effort: string | null;
  source: ProviderSessionModelSource;
  applied?: boolean;
};

const LIVE_HARNESSES: readonly LiveHarnessProvider[] = ['kimi', 'vibe', 'antigravity'];

const defaultEngines: Partial<Record<LiveHarnessProvider, LiveHarnessEngine>> = {
  kimi: {
    prefix: 'kms_',
    agentOf: (sessionId) => parseKmId(sessionId)?.agent ?? null,
    isConfigured: isKmConfigured,
    listModels: listKmModels,
    getActiveModel: getKmActiveModel,
    setModel: setKmSessionModel,
    appliesNow: true,
  },
  vibe: {
    prefix: 'vbs_',
    agentOf: (sessionId) => parseVbId(sessionId)?.agent ?? null,
    isConfigured: isVbConfigured,
    listModels: listVbModels,
    getActiveModel: getVbActiveModel,
    setModel: setVbSessionModel,
    // `config/model/write` (session only) on the agent's attached session; a
    // session it isn't attached to gets the pick right before its next turn.
    appliesNow: true,
    hasCredential: hasVbCredential,
  },
  antigravity: {
    prefix: 'ags_',
    agentOf: (sessionId) => parseAgId(sessionId)?.agent ?? null,
    isConfigured: isAgConfigured,
    listModels: listAgModels,
    getActiveModel: getAgActiveModel,
    setModel: setAgSessionModel,
    // `session/set_config_option` on a session the agent process holds; any
    // other session gets the pick right before its next turn.
    appliesNow: true,
    hasCredential: hasAgCredential,
    noCredentialMessage: 'The agent is not signed in to Antigravity (run `agy login` as its Linux user).',
    reportsTokenUsage: true,
  },
};

/**
 * Live agents own their permission posture (launch config), so the composer
 * offers no mode picker; approvals and questions still reach the app.
 */
const capabilitiesFor = (harness: LiveHarnessProvider, engine?: LiveHarnessEngine): LiveHarnessCapabilities => ({
  provider: harness,
  permissionModes: ['default'],
  defaultPermissionMode: 'default',
  supportsImages: true,
  supportsFiles: true,
  supportsAbort: true,
  supportsPermissionRequests: true,
  supportsTokenUsage: Boolean(engine?.reportsTokenUsage),
  supportsEffort: true,
});

// createLiveHarnessService: the factory behind liveHarnessService; exported so tests inject engines.
export function createLiveHarnessService(dependencies: LiveHarnessServiceDependencies = {}) {
  const engines = dependencies.engines ?? defaultEngines;
  const isAllowed = dependencies.isAllowed ?? isAgentCaptureAllowed;

  const engineFor = (harness: LiveHarnessProvider): LiveHarnessEngine => {
    const engine = engines[harness];
    if (!engine) {
      throw new AppError(`Provider "${harness}" is not supported by this server yet.`, {
        code: 'UNSUPPORTED_PROVIDER',
        statusCode: 400,
      });
    }
    return engine;
  };

  const sessionEngine = (harness: LiveHarnessProvider, sessionId: string): LiveHarnessEngine => {
    const engine = engineFor(harness);
    if (!sessionId.startsWith(engine.prefix) || !engine.agentOf(sessionId)) {
      throw new AppError(`"${sessionId}" is not a live ${harness} agent session.`, {
        code: 'INVALID_SESSION_ID',
        statusCode: 400,
      });
    }
    return engine;
  };

  const assertAllowed = async (sessionId: string): Promise<void> => {
    if (!(await isAllowed(sessionId))) {
      throw new AppError('This agent is not available on your account.', {
        code: 'AGENT_NOT_ALLOWED',
        statusCode: 403,
      });
    }
  };

  return {
    /** Narrow a route's `:provider` param to a live-only harness this server knows. */
    parseHarness(value: unknown): LiveHarnessProvider | null {
      const normalized = typeof value === 'string' ? value.trim().toLowerCase() : '';
      return (LIVE_HARNESSES as readonly string[]).includes(normalized) && engines[normalized as LiveHarnessProvider]
        ? (normalized as LiveHarnessProvider)
        : null;
    },

    /** Capability rows for every live-only harness this server supports. */
    listCapabilities(): LiveHarnessCapabilities[] {
      return LIVE_HARNESSES.filter((h) => engines[h]).map((h) => capabilitiesFor(h, engines[h]));
    },

    getCapabilities(harness: LiveHarnessProvider): LiveHarnessCapabilities {
      return capabilitiesFor(harness, engineFor(harness));
    },

    /**
     * "Installed" = at least one agent of this harness is registered here; the
     * agent's own server holds its login, so a reachable model list stands in
     * for "authenticated".
     */
    async getAuthStatus(harness: LiveHarnessProvider): Promise<LiveHarnessAuthStatus> {
      const engine = engineFor(harness);
      if (!engine.isConfigured()) {
        return { installed: false, provider: harness, authenticated: false, email: null, method: null };
      }
      try {
        if (engine.hasCredential) {
          const authenticated = await engine.hasCredential(null);
          return {
            installed: true, provider: harness, authenticated, email: null, method: 'agent-server',
            ...(authenticated ? {} : { error: engine.noCredentialMessage ?? 'The agent has no provider credential (API key) configured.' }),
          };
        }
        const models = await engine.listModels(null);
        return {
          installed: true,
          provider: harness,
          authenticated: models.length > 0,
          email: null,
          method: 'agent-server',
          ...(models.length === 0 ? { error: 'The agent server lists no models (not logged in?).' } : {}),
        };
      } catch (err) {
        return {
          installed: true, provider: harness, authenticated: false, email: null, method: 'agent-server',
          error: err instanceof Error ? err.message : String(err),
        };
      }
    },

    /**
     * The model picker catalog, read from a registered agent's server. With a
     * `sessionId` it is THAT agent's list (agents of one harness can be logged
     * in to different providers); without, any registered agent answers.
     */
    async getModels(harness: LiveHarnessProvider, sessionId?: string): Promise<ProviderModelsDefinition> {
      const engine = sessionId ? sessionEngine(harness, sessionId) : engineFor(harness);
      if (sessionId) await assertAllowed(sessionId);
      if (!engine.isConfigured()) return { OPTIONS: [], DEFAULT: '' };
      let models: Awaited<ReturnType<LiveHarnessEngine['listModels']>> = [];
      try { models = await engine.listModels(sessionId ? engine.agentOf(sessionId) : null); } catch { models = []; }
      return {
        OPTIONS: models.map((m) => ({
          value: m.value,
          label: m.label,
          ...(m.efforts.length > 0
            ? { effort: { ...(m.defaultEffort ? { default: m.defaultEffort } : {}), values: m.efforts.map((value) => ({ value })) } }
            : {}),
        })),
        DEFAULT: models[0]?.value ?? '',
      };
    },

    /**
     * What a live agent runs: the agent's own report, a just-made pick as
     * 'pending', else model null + 'unknown' — never a catalog default.
     */
    async resolveSessionModel(harness: LiveHarnessProvider, sessionId: string): Promise<LiveHarnessSessionModel> {
      const engine = sessionEngine(harness, sessionId);
      const reported = await isAllowed(sessionId)
        ? await engine.getActiveModel(sessionId).catch(() => null)
        : null;
      return reported
        ? { provider: harness, sessionId, effort: null, ...reported }
        : { provider: harness, sessionId, model: null, modelId: null, effort: null, source: 'unknown' };
    },

    /** Apply a composer pick to a live agent ('default' only drops a held pick). */
    async applySessionModel(harness: LiveHarnessProvider, sessionId: string, model: string): Promise<LiveHarnessSessionModel> {
      const engine = sessionEngine(harness, sessionId);
      await assertAllowed(sessionId);
      const result = await engine.setModel(sessionId, model);
      const outcome = typeof result === 'boolean' ? { ok: result, applied: engine.appliesNow } : result;
      if (!outcome.ok) {
        // The agent refused (unknown model, not logged in, unreachable): say so
        // instead of reporting a switch that never happened.
        throw new AppError(outcome.error || 'The agent did not accept the model switch.', {
          code: 'MODEL_SWITCH_FAILED',
          statusCode: 502,
        });
      }
      if (model === 'default') {
        return { ...(await this.resolveSessionModel(harness, sessionId)), applied: false };
      }
      return {
        provider: harness, sessionId, model, modelId: null, effort: null, source: 'pending',
        applied: outcome.applied ?? engine.appliesNow,
      };
    },
  };
}

// liveHarnessService: used by provider.routes to serve models/auth/capabilities/active-model for kimi and vibe.
export const liveHarnessService = createLiveHarnessService();
