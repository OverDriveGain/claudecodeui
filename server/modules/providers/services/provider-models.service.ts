import { appConfigDb, providerModelsDb, sessionsDb } from '@/modules/database/index.js';
import { providerRegistry } from '@/modules/providers/provider.registry.js';
import { providerCapabilitiesService } from '@/modules/providers/services/provider-capabilities.service.js';
import type { IProvider } from '@/shared/interfaces.js';
import type {
  CustomProviderModelInput,
  CustomProviderModelRecord,
  LLMProvider,
  ProviderCurrentActiveModel,
  ProviderModelOption,
  ProviderModelsDefinition,
  ProviderSessionModel,
} from '@/shared/types.js';
import { AppError } from '@/shared/utils.js';
import {
  getRemoteActiveModel,
  setRemoteSessionModel,
} from '@/remote-control/rc-client.js';
import { getOcActiveModel, listOcModels, parseOcId, setOcSessionModel } from '@/remote-control/oc-client.js';
import { getCxActiveModel, listCxModels, parseCxId, setCxSessionModel } from '@/remote-control/cx-client.js';
import { getKmActiveModel, setKmSessionModel } from '@/remote-control/km-client.js';
import { getVbActiveModel, setVbSessionModel } from '@/remote-control/vb-client.js';
import { getAgActiveModel, listAgModels, parseAgId, setAgSessionModel } from '@/remote-control/ag-client.js';
import { isAgentCaptureAllowed } from '@/services/rc.service.js';

/** Session-row access the service needs, narrowed so tests can stub it. */
type ProviderModelsSessionStore = {
  getSessionById(sessionId: string): {
    model: string | null;
    effort: string | null;
    permission_mode?: string | null;
    provider?: string | null;
  } | null;
  setSessionModel(sessionId: string, model: string): void;
  setSessionEffort(sessionId: string, effort: string): void;
  setSessionPermissionMode(sessionId: string, permissionMode: string): void;
  getLatestProjectSelection(projectPath: string, provider: string): {
    model: string | null;
    effort: string | null;
    permission_mode: string | null;
  } | null;
};

/** SQLite catalog operations used by the Providers service and its unit fakes. */
type ProviderModelsCatalogStore = Pick<
  typeof providerModelsDb,
  | 'listCustomProviderModels'
  | 'getCustomProviderModel'
  | 'findCustomProviderModelByModelId'
  | 'createCustomProviderModel'
  | 'updateCustomProviderModel'
  | 'deleteCustomProviderModel'
>;

/**
 * Remote-control agent access (rc-client + capture policy), narrowed so tests
 * can stub the relay. `setModel` never throws; it reports failures in-band.
 */
type ProviderModelsRemoteAgents = {
  isAllowed(sessionId: string): Promise<boolean>;
  getActiveModel(sessionId: string): Promise<
    { model: string; modelId: string | null; source: 'agent' | 'pending' } | null
  >;
  setModel(sessionId: string, model: string): Promise<
    { ok: boolean; notActive?: boolean; timeout?: boolean; error?: string }
  >;
};

/**
 * Live OpenCode (ocs_) / Codex (cxs_) / Kimi (kms_) / Vibe (vbs_) agents driven
 * through their own servers (oc-client / cx-client / km-client / vb-client).
 * OpenCode and Codex can't switch a model out-of-band, so `holdModel` keeps a
 * pick for the agent's next turn; Kimi and Vibe apply it to the session at once
 * (Vibe: right before the next turn when the session isn't the agent's attached
 * one) and report it when done.
 */
type ProviderModelsLiveAgents = {
  getActiveModel(sessionId: string): Promise<
    { model: string; modelId: string | null; source: 'agent' | 'pending' } | null
  >;
  /**
   * OpenCode/Codex answer at once (boolean: held). Kimi/Vibe write the agent's
   * session and answer when the agent did: `applied` says whether it reached
   * the agent now, `ok: false` carries the agent's refusal.
   */
  holdModel(sessionId: string, model: string):
    boolean | Promise<boolean | { ok: boolean; applied?: boolean; error?: string }>;
  /**
   * The models that agent's own server offers (its login decides them, not this
   * host's CLI catalog). Absent/null = the engine can't say; the host catalog
   * stands in.
   */
  listModels?(sessionId: string): Promise<LiveAgentModel[] | null>;
};

/** One model as a live agent's own server lists it. */
type LiveAgentModel = { value: string; label: string; efforts: string[]; defaultEffort: string | null };

/** Which provider a live engine's session ids belong to (`ocs_` is always OpenCode, …). */
const LIVE_ENGINE_PROVIDERS: Record<string, string> = {
  ocs_: 'opencode',
  cxs_: 'codex',
};

/** App-wide key-value settings, narrowed to what the "custom models only" flag needs. */
type ProviderModelsSettingsStore = Pick<typeof appConfigDb, 'get' | 'set'>;

type ProviderModelsServiceDependencies = {
  resolveProvider?: (provider: LLMProvider) => Pick<IProvider, 'models'>;
  catalog?: ProviderModelsCatalogStore;
  sessions?: ProviderModelsSessionStore;
  remote?: ProviderModelsRemoteAgents;
  live?: ProviderModelsLiveAgents;
  settings?: ProviderModelsSettingsStore;
};

/** Remote-control agent session ids, as the relay and the sessions service spell them. */
const isRemoteAgentSessionId = (sessionId: string): boolean =>
  sessionId.startsWith('cse_') || sessionId.startsWith('session_');

/** Live agents attached through their own harness server (OpenCode, Codex, Kimi, Vibe). */
const LIVE_ENGINES: Record<string, ProviderModelsLiveAgents> = {
  ocs_: {
    getActiveModel: getOcActiveModel,
    holdModel: setOcSessionModel,
    listModels: async (sessionId) => {
      const agent = parseOcId(sessionId)?.agent;
      return agent ? listOcModels(agent) : null;
    },
  },
  cxs_: {
    getActiveModel: getCxActiveModel,
    holdModel: setCxSessionModel,
    listModels: async (sessionId) => {
      const agent = parseCxId(sessionId)?.agent;
      return agent ? listCxModels(agent) : null;
    },
  },
  // Kimi switches live (session profile), so its "hold" is applied at once.
  kms_: { getActiveModel: getKmActiveModel, holdModel: setKmSessionModel },
  // Vibe writes the pick to the session (`config/model/write`, session only).
  vbs_: { getActiveModel: getVbActiveModel, holdModel: setVbSessionModel },
  // Antigravity writes the pick to the session (`session/set_config_option`).
  ags_: {
    getActiveModel: getAgActiveModel,
    holdModel: setAgSessionModel,
    listModels: async (sessionId) => {
      const agent = parseAgId(sessionId)?.agent;
      return agent ? listAgModels(agent) : null;
    },
  },
};

const liveEngineFor = (sessionId: string): ProviderModelsLiveAgents | null =>
  LIVE_ENGINES[sessionId.slice(0, 4)] ?? null;

const isLiveEngineSessionId = (sessionId: string): boolean => liveEngineFor(sessionId) !== null;

const defaultLiveAgents: ProviderModelsLiveAgents = {
  getActiveModel: async (sessionId) => (await liveEngineFor(sessionId)?.getActiveModel(sessionId)) ?? null,
  holdModel: (sessionId, model) => liveEngineFor(sessionId)?.holdModel(sessionId, model) ?? false,
  listModels: async (sessionId) => (await liveEngineFor(sessionId)?.listModels?.(sessionId)) ?? null,
};

const defaultRemoteAgents: ProviderModelsRemoteAgents = {
  isAllowed: isAgentCaptureAllowed,
  getActiveModel: getRemoteActiveModel,
  setModel: setRemoteSessionModel,
};

/**
 * `app_config` key of one provider's "use only my models" flag. It is app-wide
 * like the custom rows it filters, which carry no user id either.
 */
const customModelsOnlyConfigKey = (provider: LLMProvider): string => (
  `provider_models_custom_only:${provider}`
);

/**
 * Converts a stored custom row into a catalog option.
 *
 * `effort` is emitted in the same shape predefined models use, so the composer
 * and every runtime's effort validation treat declared levels identically.
 * Rows without declared levels omit `effort` on purpose: the composer then
 * hides Reasoning and runtimes send no effort, instead of guessing levels the
 * model might reject.
 */
const toCustomProviderModelOption = (
  record: CustomProviderModelRecord,
): ProviderModelOption => ({
  value: record.modelId,
  label: record.model,
  recordId: record.recordId,
  isCustom: true,
  ...(record.effort
    ? {
      effort: {
        ...(record.effort.default ? { default: record.effort.default } : {}),
        values: record.effort.values.map((value) => ({ value })),
      },
    }
    : {}),
});

/**
 * Effort levels a custom model of this provider may declare, weakest first:
 * the levels its runtime can pass on, from the capability matrix. Empty
 * (Cursor) means no effort support at all.
 *
 * Deliberately not derived from the predefined models: OpenCode narrows its
 * catalog to the upstream providers this machine has connected, and only its
 * OpenCode Go models declare effort, so a catalog-derived set would vanish for
 * Zen, Anthropic, or OpenAI users and change with unrelated credentials.
 */
const readCustomModelEffortLevels = (provider: LLMProvider): string[] => (
  providerCapabilitiesService.getProviderCapabilities(provider).effortLevels
);

/** Native effort variants own their IDs even when the picker shows their family. */
const predefinedModelIds = (options: readonly ProviderModelOption[]): Set<string> => {
  const ids = new Set<string>();
  for (const option of options) {
    ids.add(option.value);
    for (const level of option.effort?.values ?? []) {
      if (level.modelId) ids.add(level.modelId);
    }
  }
  return ids;
};

/**
 * Builds the catalog every picker, command, and runtime reads.
 *
 * Built-in models come first, then custom ones. With `customModelsOnly` set the
 * built-ins are left out and the first custom model becomes the default, so a
 * provider pointed at a gateway lists only what that gateway serves. The flag
 * only applies while at least one custom model exists: an empty catalog would
 * leave the composer and the runtimes with no model at all.
 *
 * A custom row whose id later became a built-in (a user added a new model by
 * hand, then an update shipped it) is left out while the built-ins are listed:
 * ids must stay unique in a picker, and lookups already found the built-in
 * first. The row is kept, so it returns if the built-in is ever removed.
 * A model only the provider's CLI reported is the reverse: it can appear at any
 * time without an update, so the user's own row, with its label and effort
 * levels, stays in force.
 *
 * `customOptions` holds the custom models the provider's own restrictions
 * allow (see mergeCatalog).
 */
const mergeProviderModels = (
  provider: LLMProvider,
  predefined: ProviderModelsDefinition,
  customOptions: ProviderModelOption[],
  customModelsOnly: boolean,
): ProviderModelsDefinition => {
  const listOnlyCustomModels = customModelsOnly && customOptions.length > 0;
  const customIds = new Set(customOptions.map((option) => option.value));
  const builtInOptions = predefined.OPTIONS
    .filter((option) => !(option.fromCli && customIds.has(option.value)))
    .map(({ fromCli: _fromCli, ...option }) => ({ ...option, isCustom: false }));
  const builtInIds = predefinedModelIds(builtInOptions);
  return {
    OPTIONS: listOnlyCustomModels
      ? customOptions
      : [
        ...builtInOptions,
        ...customOptions.filter((option) => !builtInIds.has(option.value)),
      ],
    DEFAULT: listOnlyCustomModels ? customOptions[0].value : predefined.DEFAULT,
    // Copied so no caller can mutate the shared capability matrix.
    EFFORT_LEVELS: [...readCustomModelEffortLevels(provider)],
    CUSTOM_MODELS_ONLY: customModelsOnly,
    ...(predefined.BEDROCK ? { BEDROCK: predefined.BEDROCK } : {}),
  };
};

const normalizeCustomModelInput = (input: CustomProviderModelInput): CustomProviderModelInput => ({
  id: input.id.trim(),
  model: input.model.trim(),
  ...(input.effort === undefined ? {} : { effort: input.effort }),
});

const assertEffortLevelsSupported = (
  provider: LLMProvider,
  input: CustomProviderModelInput,
): void => {
  const declaredLevels = input.effort?.values ?? [];
  if (declaredLevels.length === 0) {
    return;
  }

  const supportedLevels = readCustomModelEffortLevels(provider);
  if (supportedLevels.length === 0) {
    throw new AppError(`${provider} models do not support reasoning effort.`, {
      code: 'MODEL_EFFORT_NOT_SUPPORTED',
      statusCode: 400,
    });
  }

  const unsupportedLevel = declaredLevels.find((level) => !supportedLevels.includes(level));
  if (unsupportedLevel) {
    throw new AppError(
      `"${unsupportedLevel}" is not a ${provider} effort level. Use one of: ${supportedLevels.join(', ')}.`,
      {
        code: 'INVALID_MODEL_EFFORT',
        statusCode: 400,
      },
    );
  }
};

const isUniqueConstraintError = (error: unknown): boolean => (
  error !== null
  && error !== undefined
  && typeof error === 'object'
  && 'code' in error
  && String(error.code).startsWith('SQLITE_CONSTRAINT')
);

/** What one provider's adapter contributes to its catalog (see readAdapterCatalog). */
type AdapterCatalog = {
  predefined: ProviderModelsDefinition;
  filterAllowed: (options: ProviderModelOption[]) => ProviderModelOption[];
};

/**
 * Creates the provider model application service used by Providers routes,
 * Commands, and provider runtimes.
 *
 * Each adapter answers with its source-controlled catalog, plus what its CLI
 * reports where it asks (OpenCode, Claude, Codex and Antigravity do, each with
 * its own short-lived cache), and that is merged at read time with custom SQLite rows.
 * This service keeps no copy of the predefined models itself.
 * Tests inject a small custom-model store through the same boundary.
 */
export const createProviderModelsService = (dependencies: ProviderModelsServiceDependencies = {}) => {
  const resolveProvider = dependencies.resolveProvider ?? providerRegistry.resolveProvider;
  const catalog = dependencies.catalog ?? providerModelsDb;
  const sessions = dependencies.sessions ?? sessionsDb;
  const remote = dependencies.remote ?? defaultRemoteAgents;
  const live = dependencies.live ?? defaultLiveAgents;
  const settings = dependencies.settings ?? appConfigDb;

  const isCustomModelsOnly = (provider: LLMProvider): boolean => (
    settings.get(customModelsOnlyConfigKey(provider)) === 'true'
  );

  /**
   * Reads everything that comes from outside the database: the adapter's
   * catalog and the filter for models the provider's CLI would refuse to run.
   *
   * Every operation awaits this first and does the rest without awaiting, so
   * two requests cannot act on each other's half-finished changes.
   */
  const readAdapterCatalog = async (
    models: IProvider['models'],
    readPredefined: () => Promise<ProviderModelsDefinition> = () => models.getSupportedModels(),
  ): Promise<AdapterCatalog> => {
    const [predefined, filterAllowed] = await Promise.all([readPredefined(), models.readModelFilter?.()]);
    return { predefined, filterAllowed: filterAllowed ?? ((options) => options) };
  };

  /**
   * Merges the adapter catalog with the provider's custom rows and flag. A row
   * the CLI would refuse is left out; it stays stored and returns once the
   * restriction is lifted.
   */
  const mergeCatalog = (
    provider: LLMProvider,
    { predefined, filterAllowed }: AdapterCatalog,
    records: CustomProviderModelRecord[] = catalog.listCustomProviderModels(provider),
  ): ProviderModelsDefinition => mergeProviderModels(
    provider,
    predefined,
    filterAllowed(records.map(toCustomProviderModelOption)),
    isCustomModelsOnly(provider),
  );

  /** Refuses a model id the provider's CLI would not run, instead of storing a row no picker shows. */
  const assertModelAllowed = (
    provider: LLMProvider,
    { filterAllowed }: AdapterCatalog,
    input: CustomProviderModelInput,
  ): void => {
    if (filterAllowed([{ value: input.id, label: input.model }]).length === 0) {
      throw new AppError(`The ${provider} settings on this machine do not allow this model.`, {
        code: 'MODEL_RESTRICTED',
        statusCode: 403,
      });
    }
  };

  const getProviderModels = async (provider: LLMProvider): Promise<ProviderModelsDefinition> => {
    const adapterCatalog = await readAdapterCatalog(resolveProvider(provider).models);
    return mergeCatalog(provider, adapterCatalog);
  };

  /**
   * Has the adapter list its models again where it lists them from outside
   * the source tree (Claude, Codex, OpenCode and Antigravity, from their CLI or
   * Amazon Bedrock), and returns the merged catalog. For every other adapter
   * this reads the catalog as usual.
   */
  const refreshProviderModels = async (provider: LLMProvider): Promise<ProviderModelsDefinition> => {
    const models = resolveProvider(provider).models;
    return mergeCatalog(provider, await readAdapterCatalog(
      models,
      () => models.refreshSupportedModels?.() ?? models.getSupportedModels(),
    ));
  };

  /**
   * Turns "use only my models" on or off for one provider and returns the
   * catalog it produces. Turning it on with no custom models is allowed: the
   * built-ins stay listed until the first custom model is added.
   */
  const setCustomModelsOnly = async (
    provider: LLMProvider,
    enabled: boolean,
  ): Promise<ProviderModelsDefinition> => {
    const adapterCatalog = await readAdapterCatalog(resolveProvider(provider).models);
    settings.set(customModelsOnlyConfigKey(provider), enabled ? 'true' : 'false');
    return mergeCatalog(provider, adapterCatalog);
  };

  /**
   * The model picker catalog for ONE session. A live OpenCode/Codex agent
   * answers with what its own server offers — an agent logged in to DeepSeek or
   * a newer Codex plan lists models this host's CLI catalog has never seen, and
   * a host-only model would fail the agent's turn. Everything else (local
   * sessions, relay agents, an agent that can't answer right now) gets the
   * provider catalog.
   */
  const getSessionProviderModels = async (
    provider: LLMProvider,
    sessionId: string,
  ): Promise<ProviderModelsDefinition> => {
    const normalizedSessionId = sessionId.trim();
    const isProvidersLiveAgent = isLiveEngineSessionId(normalizedSessionId)
      && LIVE_ENGINE_PROVIDERS[normalizedSessionId.slice(0, 4)] === provider;
    if (!isProvidersLiveAgent) {
      return getProviderModels(provider);
    }
    if (!(await remote.isAllowed(normalizedSessionId))) {
      throw new AppError('This agent is not available on your account.', {
        code: 'AGENT_NOT_ALLOWED',
        statusCode: 403,
      });
    }

    const agentModels = await live.listModels?.(normalizedSessionId).catch(() => null);
    if (!agentModels || agentModels.length === 0) {
      return getProviderModels(provider);
    }
    return {
      OPTIONS: agentModels.map((model) => ({
        value: model.value,
        label: model.label,
        isCustom: false,
        ...(model.efforts.length > 0
          ? {
            effort: {
              ...(model.defaultEffort ? { default: model.defaultEffort } : {}),
              values: model.efforts.map((value) => ({ value })),
            },
          }
          : {}),
      })),
      // No default: the agent's own current model is the truth (active-model).
      DEFAULT: '',
    };
  };

  const getCurrentActiveModel = async (
    provider: LLMProvider,
    sessionId?: string,
  ): Promise<ProviderCurrentActiveModel> => resolveProvider(provider).models.getCurrentActiveModel(sessionId);

  const readCustomModel = (
    provider: LLMProvider,
    recordId: number,
  ): CustomProviderModelRecord => {
    const existing = catalog.getCustomProviderModel(provider, recordId);
    if (!existing) {
      throw new AppError('Model not found.', {
        code: 'MODEL_NOT_FOUND',
        statusCode: 404,
      });
    }

    return existing;
  };

  const assertModelIdAvailable = (
    provider: LLMProvider,
    predefined: ProviderModelsDefinition,
    modelId: string,
    currentRecordId?: number,
  ): void => {
    const customOwner = catalog.findCustomProviderModelByModelId(provider, modelId);
    // A row keeping its own id stays editable even after a built-in took that
    // id: with custom-models-only on it is still listed, and renaming it must
    // not be refused because of an update the user had no part in.
    if (customOwner && customOwner.recordId === currentRecordId) {
      return;
    }

    if (customOwner || predefinedModelIds(predefined.OPTIONS).has(modelId)) {
      throw new AppError(`A ${provider} model with this ID already exists.`, {
        code: 'MODEL_ID_ALREADY_EXISTS',
        statusCode: 409,
      });
    }
  };

  const createCustomModel = async (
    provider: LLMProvider,
    input: CustomProviderModelInput,
  ): Promise<{ model: ProviderModelOption; models: ProviderModelsDefinition }> => {
    const adapterCatalog = await readAdapterCatalog(resolveProvider(provider).models);
    const normalized = normalizeCustomModelInput(input);
    assertModelIdAvailable(provider, adapterCatalog.predefined, normalized.id);
    assertModelAllowed(provider, adapterCatalog, normalized);
    assertEffortLevelsSupported(provider, normalized);

    try {
      const created = catalog.createCustomProviderModel(provider, normalized);
      return {
        model: toCustomProviderModelOption(created),
        models: mergeCatalog(provider, adapterCatalog),
      };
    } catch (error) {
      if (isUniqueConstraintError(error)) {
        throw new AppError(`A ${provider} model with this ID already exists.`, {
          code: 'MODEL_ID_ALREADY_EXISTS',
          statusCode: 409,
        });
      }
      throw error;
    }
  };

  const updateCustomModel = async (
    provider: LLMProvider,
    recordId: number,
    input: CustomProviderModelInput,
  ): Promise<{ model: ProviderModelOption; models: ProviderModelsDefinition }> => {
    const adapterCatalog = await readAdapterCatalog(resolveProvider(provider).models);
    const existing = readCustomModel(provider, recordId);
    const normalized = normalizeCustomModelInput(input);
    assertModelIdAvailable(provider, adapterCatalog.predefined, normalized.id, recordId);
    if (normalized.id !== existing.modelId) {
      assertModelAllowed(provider, adapterCatalog, normalized);
    }
    assertEffortLevelsSupported(provider, normalized);

    try {
      const updated = catalog.updateCustomProviderModel(provider, recordId, normalized);
      if (!updated) {
        throw new AppError('Model not found.', {
          code: 'MODEL_NOT_FOUND',
          statusCode: 404,
        });
      }

      return {
        model: toCustomProviderModelOption(updated),
        models: mergeCatalog(provider, adapterCatalog),
      };
    } catch (error) {
      if (isUniqueConstraintError(error)) {
        throw new AppError(`A ${provider} model with this ID already exists.`, {
          code: 'MODEL_ID_ALREADY_EXISTS',
          statusCode: 409,
        });
      }
      throw error;
    }
  };

  const deleteCustomModel = async (
    provider: LLMProvider,
    recordId: number,
  ): Promise<{ model: ProviderModelOption; models: ProviderModelsDefinition }> => {
    const adapterCatalog = await readAdapterCatalog(resolveProvider(provider).models);
    readCustomModel(provider, recordId);
    // Sessions on the deleted model move to the default of the catalog left
    // behind: the first remaining custom model (the new DEFAULT) while only
    // custom models are listed, or the built-in default once none remain.
    const fallbackModelId = mergeCatalog(
      provider,
      adapterCatalog,
      catalog.listCustomProviderModels(provider).filter((record) => record.recordId !== recordId),
    ).DEFAULT;
    const removed = catalog.deleteCustomProviderModel(provider, recordId, fallbackModelId);
    if (!removed) {
      throw new AppError('Model not found.', {
        code: 'MODEL_NOT_FOUND',
        statusCode: 404,
      });
    }

    return {
      model: toCustomProviderModelOption(removed),
      models: mergeCatalog(provider, adapterCatalog),
    };
  };

  const readRecordedSessionSelection = (
    sessionId: string,
  ): { model: string | null; effort: string | null } | null => {
    const session = sessions.getSessionById(sessionId);
    if (!session) {
      return null;
    }

    return {
      model: session.model?.trim() || null,
      effort: session.effort?.trim() || null,
    };
  };

  /**
   * Records the model one session runs with.
   *
   * Called from the active-model route when the user picks a model and from
   * `chat.send` on every turn, so the row always matches what the session last
   * ran with. Sessions the app has not created yet (no row) are ignored rather
   * than treated as an error: the client keeps its own pending selection and
   * the value lands on the row with the first send.
   */
  const setSessionModel = (
    provider: LLMProvider,
    sessionId: string,
    model: string,
  ): ProviderSessionModel | null => {
    const normalizedSessionId = sessionId.trim();
    const normalizedModel = model.trim();
    if (!normalizedSessionId || !normalizedModel) {
      return null;
    }

    const recordedSelection = readRecordedSessionSelection(normalizedSessionId);
    if (!recordedSelection) {
      return null;
    }

    sessions.setSessionModel(normalizedSessionId, normalizedModel);
    return {
      provider,
      sessionId: normalizedSessionId,
      model: normalizedModel,
      effort: recordedSelection.effort,
      source: 'session',
    };
  };

  /**
   * Switches a remote-control agent's model now (POST active-model on a cse_ /
   * session_ id), or holds the pick for a live OpenCode / Codex agent's next
   * turn (ocs_ / cxs_). Unlike a local session there is no row to record into:
   * the agent persists the choice itself. Throws a readable AppError when the
   * agent is hidden from this user, offline, or rejects the switch.
   */
  const applyRemoteSessionModel = async (
    provider: LLMProvider,
    sessionId: string,
    model: string,
  ): Promise<ProviderSessionModel> => {
    if (!(await remote.isAllowed(sessionId))) {
      throw new AppError('This agent is not available on your account.', {
        code: 'AGENT_NOT_ALLOWED',
        statusCode: 403,
      });
    }
    if (isLiveEngineSessionId(sessionId)) {
      // OpenCode/Codex: no out-of-band switch, the pick rides on the agent's
      // next turn (`applied: false` — nothing reached the agent yet). Kimi /
      // Vibe: the session's setting is changed now (`applied: true`).
      const held = await live.holdModel(sessionId, model);
      const outcome = typeof held === 'boolean' ? { ok: held, applied: false } : held;
      if (!outcome.ok) {
        throw new AppError(outcome.error || 'The agent did not accept the model switch.', {
          code: 'MODEL_SWITCH_FAILED',
          statusCode: 502,
        });
      }
      // 'default' drops a held pick: answer with what the agent runs instead.
      if (model === 'default') return { ...(await resolveSessionModel(provider, { sessionId })), applied: false };
      return {
        provider, sessionId, model, modelId: null, effort: null, source: 'pending',
        applied: outcome.applied === true,
      };
    }
    const result = await remote.setModel(sessionId, model);
    if (!result.ok) {
      throw new AppError(result.error || 'The agent did not accept the model switch.', {
        code: result.notActive ? 'AGENT_NOT_ACTIVE' : result.timeout ? 'AGENT_TIMEOUT' : 'MODEL_SWITCH_FAILED',
        statusCode: result.notActive ? 409 : result.timeout ? 504 : 502,
      });
    }
    return { provider, sessionId, model, modelId: null, effort: null, source: 'pending', applied: true };
  };

  /**
   * Records the reasoning effort one session runs with.
   *
   * Like `setSessionModel`, this ignores an id that has not been allocated by
   * the session gateway yet. The websocket send path records it once the row
   * exists, so a pre-session composer choice is not lost.
   */
  const setSessionEffort = (
    provider: LLMProvider,
    sessionId: string,
    effort: string,
  ): { provider: LLMProvider; sessionId: string; effort: string; source: 'session' } | null => {
    const normalizedSessionId = sessionId.trim();
    const normalizedEffort = effort.trim();
    if (!normalizedSessionId || !normalizedEffort) {
      return null;
    }

    if (!readRecordedSessionSelection(normalizedSessionId)) {
      return null;
    }

    sessions.setSessionEffort(normalizedSessionId, normalizedEffort);
    return {
      provider,
      sessionId: normalizedSessionId,
      effort: normalizedEffort,
      source: 'session',
    };
  };

  /**
   * Records the permission mode one session runs with.
   *
   * Like `setSessionEffort`, this ignores an id without a session row. A mode
   * the provider does not offer is ignored too, so the row only ever holds a
   * mode the composer can show again.
   */
  const setSessionPermissionMode = (
    provider: LLMProvider,
    sessionId: string,
    permissionMode: string,
  ): { provider: LLMProvider; sessionId: string; permissionMode: string; source: 'session' } | null => {
    const normalizedSessionId = sessionId.trim();
    const row = normalizedSessionId ? sessions.getSessionById(normalizedSessionId) : null;
    // Checked against the session's own provider: the URL's can name another one.
    const rowProvider = (row?.provider || provider) as LLMProvider;
    if (!row || !providerCapabilitiesService.getProviderCapabilities(rowProvider).permissionModes.includes(permissionMode)) {
      return null;
    }

    sessions.setSessionPermissionMode(normalizedSessionId, permissionMode);
    return { provider: rowProvider, sessionId: normalizedSessionId, permissionMode, source: 'session' };
  };

  /**
   * Records the model, effort and permission mode a session runs with, from an
   * untrusted payload. Blank or missing values are skipped, so a partial
   * payload never clears what the row already holds.
   */
  const recordSessionSelection = (
    provider: LLMProvider,
    sessionId: string,
    selection: { model?: unknown; effort?: unknown; permissionMode?: unknown },
  ): void => {
    if (typeof selection.model === 'string' && selection.model.trim()) {
      setSessionModel(provider, sessionId, selection.model);
    }
    if (typeof selection.effort === 'string' && selection.effort.trim()) {
      setSessionEffort(provider, sessionId, selection.effort);
    }
    if (typeof selection.permissionMode === 'string') {
      setSessionPermissionMode(provider, sessionId, selection.permissionMode);
    }
  };

  /** Whether the session has a row the selection setters can write to. */
  const hasSession = (sessionId: string): boolean => Boolean(sessions.getSessionById(sessionId.trim()));

  /** The permission mode recorded on one session row, or null when none was. */
  const readSessionPermissionMode = (sessionId: string): string | null => (
    sessions.getSessionById(sessionId.trim())?.permission_mode?.trim() || null
  );

  /**
   * What a new chat in a project starts with: the selection of the provider's
   * most recently active session there. Nulls mean the project has no answer
   * and the composer keeps its per-provider default.
   */
  const resolveProjectSelection = (
    provider: LLMProvider,
    projectPath: string,
  ): { provider: LLMProvider; model: string | null; effort: string | null; permissionMode: string | null } => {
    const row = sessions.getLatestProjectSelection(projectPath, provider);
    return {
      provider,
      model: row?.model?.trim() || null,
      effort: row?.effort?.trim() || null,
      permissionMode: row?.permission_mode?.trim() || null,
    };
  };

  /**
   * Answers "which model is this session using?" for every display surface.
   *
   * Precedence, highest first:
   *   1. the model recorded on the session row;
   *   2. the provider's own session state for externally-created sessions;
   *   3. `requestedModel`, the client's current default;
   *   4. the source-controlled provider catalog default.
   */
  const resolveSessionModel = async (
    provider: LLMProvider,
    options: { sessionId?: string | null; requestedModel?: string | null } = {},
  ): Promise<ProviderSessionModel> => {
    const normalizedSessionId = typeof options.sessionId === 'string' ? options.sessionId.trim() : '';
    const normalizedRequestedModel = typeof options.requestedModel === 'string'
      ? options.requestedModel.trim()
      : '';

    if (normalizedSessionId && provider === 'claude' && isRemoteAgentSessionId(normalizedSessionId)) {
      // The agent's own events are the truth; a client's requestedModel or the
      // catalog default must never pose as what a live agent runs.
      const reported = await remote.isAllowed(normalizedSessionId)
        ? await remote.getActiveModel(normalizedSessionId)
        : null;
      if (reported) {
        return { provider, sessionId: normalizedSessionId, effort: null, ...reported };
      }
      const providerCatalog = await getProviderModels(provider);
      return {
        provider,
        sessionId: normalizedSessionId,
        model: providerCatalog.DEFAULT,
        modelId: null,
        effort: null,
        source: 'default',
      };
    }

    if (normalizedSessionId && isLiveEngineSessionId(normalizedSessionId)) {
      // Same rule as relay agents, stricter fallback: what the agent's own
      // messages/thread say, else model null + source 'unknown' — never the
      // catalog default (the agent's real model is unrelated to it).
      const reported = await remote.isAllowed(normalizedSessionId)
        ? await live.getActiveModel(normalizedSessionId).catch(() => null)
        : null;
      return reported
        ? { provider, sessionId: normalizedSessionId, effort: null, ...reported }
        : { provider, sessionId: normalizedSessionId, model: null, modelId: null, effort: null, source: 'unknown' };
    }

    if (normalizedSessionId) {
      const recordedSelection = readRecordedSessionSelection(normalizedSessionId);
      if (recordedSelection?.model) {
        return {
          provider,
          sessionId: normalizedSessionId,
          model: recordedSelection.model,
          effort: recordedSelection.effort,
          source: 'session',
        };
      }

      const adapterCatalog = await readAdapterCatalog(resolveProvider(provider).models);
      const providerCatalog = mergeCatalog(provider, adapterCatalog);
      const providerModel = await getCurrentActiveModel(provider, normalizedSessionId);
      const resolvedProviderModel = providerModel.model?.trim();
      // Adapters flag the built-in default they answer with when they know
      // nothing about the session; a session that really runs on that model
      // (e.g. Cursor's `auto`) is still a provider answer.
      if (resolvedProviderModel && !providerModel.isFallback) {
        return {
          provider,
          sessionId: normalizedSessionId,
          model: resolvedProviderModel,
          effort: recordedSelection?.effort ?? null,
          source: 'provider',
        };
      }

      return {
        provider,
        sessionId: normalizedSessionId,
        model: normalizedRequestedModel || providerCatalog.DEFAULT,
        effort: recordedSelection?.effort ?? null,
        source: normalizedRequestedModel ? 'session' : 'default',
      };
    }

    if (normalizedRequestedModel) {
      return {
        provider,
        sessionId: null,
        model: normalizedRequestedModel,
        effort: null,
        source: 'session',
      };
    }

    const providerCatalog = await getProviderModels(provider);
    return {
      provider,
      sessionId: null,
      model: providerCatalog.DEFAULT,
      effort: null,
      source: 'default',
    };
  };

  /**
   * Picks the model one resumed provider run should use.
   *
   * Provider-global state is deliberately ignored because it must never
   * override the model explicitly selected in the composer.
   */
  const resolveResumeModel = async (
    provider: LLMProvider,
    sessionId: string | undefined,
    requestedModel?: string | null,
  ): Promise<string | undefined> => {
    void provider;
    const normalizedRequestedModel = typeof requestedModel === 'string' ? requestedModel.trim() : '';
    const normalizedSessionId = sessionId?.trim();
    if (!normalizedSessionId) {
      return normalizedRequestedModel || undefined;
    }

    const recordedModel = readRecordedSessionSelection(normalizedSessionId)?.model;
    return recordedModel || normalizedRequestedModel || undefined;
  };

  return {
    getProviderModels,
    getSessionProviderModels,
    refreshProviderModels,
    setCustomModelsOnly,
    createCustomModel,
    updateCustomModel,
    deleteCustomModel,
    setSessionModel,
    applyRemoteSessionModel,
    isRemoteAgentSession: (provider: LLMProvider, sessionId: string) =>
      (provider === 'claude' && isRemoteAgentSessionId(sessionId.trim()))
      || isLiveEngineSessionId(sessionId.trim()),
    setSessionEffort,
    setSessionPermissionMode,
    recordSessionSelection,
    readSessionPermissionMode,
    hasSession,
    resolveProjectSelection,
    resolveSessionModel,
    resolveResumeModel,
  };
};

/** Shared Providers service used by routes, Commands, and provider runtimes. */
export const providerModelsService = createProviderModelsService();
