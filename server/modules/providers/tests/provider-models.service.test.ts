import assert from 'node:assert/strict';
import test from 'node:test';

import { createProviderModelsService } from '@/modules/providers/services/provider-models.service.js';
import type {
  CustomProviderModelInput,
  CustomProviderModelRecord,
  LLMProvider,
  ProviderCurrentActiveModel,
  ProviderModelsDefinition,
} from '@/shared/types.js';
import { AppError } from '@/shared/utils.js';

const createModels = (value: string): ProviderModelsDefinition => ({
  OPTIONS: [{ value, label: value }],
  DEFAULT: value,
});

const createCurrentActiveModel = (model: string): ProviderCurrentActiveModel => ({ model });

/** In-memory stand-in for the `sessions` table rows the service reads and writes. */
const createSessionStore = (
  rows: Record<string, string | null> = {},
  efforts: Record<string, string | null> = {},
) => {
  const sessions = new Map(Object.entries(rows).map(([sessionId, model]) => [
    sessionId,
    { model, effort: efforts[sessionId] ?? null },
  ]));
  return {
    sessions,
    getSessionById: (sessionId: string) =>
      sessions.get(sessionId) ?? null,
    setSessionModel: (sessionId: string, model: string) => {
      const session = sessions.get(sessionId);
      if (session) {
        session.model = model;
      }
    },
    setSessionEffort: (sessionId: string, effort: string) => {
      const session = sessions.get(sessionId);
      if (session) {
        session.effort = effort;
      }
    },
  };
};

const createCatalogStore = () => {
  const rows = new Map<LLMProvider, CustomProviderModelRecord[]>();
  let nextRecordId = 1;
  const readRows = (provider: LLMProvider) => rows.get(provider) ?? [];

  return {
    rows,
    listCustomProviderModels(provider: LLMProvider) {
      return [...readRows(provider)];
    },
    getCustomProviderModel(provider: LLMProvider, recordId: number) {
      return readRows(provider).find((record) => record.recordId === recordId) ?? null;
    },
    findCustomProviderModelByModelId(provider: LLMProvider, modelId: string) {
      return readRows(provider).find((record) => record.modelId === modelId) ?? null;
    },
    createCustomProviderModel(provider: LLMProvider, input: CustomProviderModelInput) {
      const record: CustomProviderModelRecord = {
        recordId: nextRecordId++,
        provider,
        modelId: input.id,
        model: input.model,
        sortOrder: readRows(provider).length,
      };
      rows.set(provider, [...readRows(provider), record]);
      return record;
    },
    updateCustomProviderModel(
      provider: LLMProvider,
      recordId: number,
      input: CustomProviderModelInput,
    ) {
      const existing = readRows(provider).find((record) => record.recordId === recordId);
      if (!existing) {
        return null;
      }
      const updated = { ...existing, modelId: input.id, model: input.model };
      rows.set(provider, readRows(provider).map((record) => (
        record.recordId === recordId ? updated : record
      )));
      return updated;
    },
    deleteCustomProviderModel(provider: LLMProvider, recordId: number, _fallbackModelId: string) {
      const existing = readRows(provider).find((record) => record.recordId === recordId);
      if (!existing) {
        return null;
      }
      rows.set(provider, readRows(provider).filter((record) => record.recordId !== recordId));
      return existing;
    },
  };
};

const createTestService = (options: {
  catalog?: ReturnType<typeof createCatalogStore>;
  sessions?: ReturnType<typeof createSessionStore>;
  activeModel?: (provider: LLMProvider, sessionId?: string) => string;
  onCatalogRead?: (provider: LLMProvider) => void;
  remote?: ReturnType<typeof createRemoteStub>['remote'];
  live?: ReturnType<typeof createLiveStub>['live'] & {
    listModels?: (sessionId: string) => Promise<Array<{ value: string; label: string; efforts: string[]; defaultEffort: string | null }> | null>;
  };
} = {}) => {
  const catalog = options.catalog ?? createCatalogStore();
  const sessions = options.sessions ?? createSessionStore();
  const service = createProviderModelsService({
    catalog,
    sessions,
    remote: options.remote,
    live: options.live,
    resolveProvider: (provider) => ({
      models: {
        getSupportedModels: async () => {
          options.onCatalogRead?.(provider);
          return createModels(`${provider}-default`);
        },
        getCurrentActiveModel: async (sessionId) => createCurrentActiveModel(
          options.activeModel?.(provider, sessionId) ?? `${provider}-default`,
        ),
      },
    }),
  });

  return { service, catalog, sessions };
};

test('provider catalogs merge source-controlled defaults with custom persistence rows', async () => {
  const calls: LLMProvider[] = [];
  const { service, catalog } = createTestService({ onCatalogRead: (provider) => calls.push(provider) });

  const models = await service.getProviderModels('codex');

  assert.deepEqual(calls, ['codex']);
  assert.equal(models.DEFAULT, 'codex-default');
  assert.deepEqual(models.OPTIONS[0], {
    value: 'codex-default',
    label: 'codex-default',
    isCustom: false,
  });
  assert.deepEqual(catalog.rows.get('codex'), undefined);
});

test('custom models can be created, edited, and deleted', async () => {
  const { service } = createTestService();
  const created = await service.createCustomModel('claude', {
    model: 'My Claude',
    id: 'claude-my-model',
  });
  const recordId = created.model.recordId as number;

  assert.equal(created.model.isCustom, true);
  assert.equal(created.models.OPTIONS.at(-1)?.value, 'claude-my-model');

  const updated = await service.updateCustomModel('claude', recordId, {
    model: 'My Better Claude',
    id: 'claude-my-model-v2',
  });
  assert.equal(updated.model.label, 'My Better Claude');
  assert.equal(updated.model.value, 'claude-my-model-v2');

  const removed = await service.deleteCustomModel('claude', recordId);
  assert.equal(removed.model.value, 'claude-my-model-v2');
  assert.equal(removed.models.OPTIONS.some((option) => option.recordId === recordId), false);
});

test('duplicate model ids are rejected within one provider', async () => {
  const { service } = createTestService();
  await service.createCustomModel('cursor', { model: 'First', id: 'custom-id' });

  await assert.rejects(
    () => service.createCustomModel('cursor', { model: 'Second', id: 'custom-id' }),
    (error) => error instanceof AppError
      && error.code === 'MODEL_ID_ALREADY_EXISTS'
      && error.statusCode === 409,
  );

  await assert.rejects(
    () => service.createCustomModel('cursor', {
      model: 'Duplicate built-in',
      id: 'cursor-default',
    }),
    (error) => error instanceof AppError
      && error.code === 'MODEL_ID_ALREADY_EXISTS'
      && error.statusCode === 409,
  );
});

test('predefined models have no database record or mutation target', async () => {
  const { service, catalog } = createTestService();
  const models = await service.getProviderModels('opencode');
  assert.equal(models.OPTIONS[0]?.recordId, undefined);
  assert.equal(models.OPTIONS[0]?.isCustom, false);
  assert.deepEqual(catalog.rows.get('opencode'), undefined);

  await assert.rejects(
    () => service.updateCustomModel('opencode', 999, { model: 'Changed', id: 'changed' }),
    (error) => error instanceof AppError && error.code === 'MODEL_NOT_FOUND',
  );
});

test('resolveSessionModel asks the provider adapter for the requested session', async () => {
  const calls: Array<{ provider: LLMProvider; sessionId?: string }> = [];
  const { service } = createTestService({
    sessions: createSessionStore({ 'session-123': null }),
    activeModel: (provider, sessionId) => {
      calls.push({ provider, sessionId });
      return `${provider}-${sessionId}`;
    },
  });

  const resolved = await service.resolveSessionModel('opencode', { sessionId: 'session-123' });

  assert.deepEqual(calls, [{ provider: 'opencode', sessionId: 'session-123' }]);
  assert.equal(resolved.model, 'opencode-session-123');
});

test('setSessionModel records the model on the session row', () => {
  const sessions = createSessionStore({ 'session-1': null });
  const { service } = createTestService({ sessions });

  const stored = service.setSessionModel('claude', 'session-1', 'opus');

  assert.deepEqual(stored, {
    provider: 'claude',
    sessionId: 'session-1',
    model: 'opus',
    effort: null,
    source: 'session',
  });
  assert.equal(sessions.sessions.get('session-1')?.model, 'opus');
});

test('setSessionModel ignores sessions that have no row yet', () => {
  const sessions = createSessionStore();
  const { service } = createTestService({ sessions });

  assert.equal(service.setSessionModel('claude', 'missing-session', 'opus'), null);
  assert.equal(sessions.sessions.size, 0);
});

test('setSessionEffort records an explicit effort on the session row', () => {
  const sessions = createSessionStore({ 'session-1': 'gpt-5.6-sol' });
  const { service } = createTestService({ sessions });

  const stored = service.setSessionEffort('codex', 'session-1', 'ultra');

  assert.deepEqual(stored, {
    provider: 'codex',
    sessionId: 'session-1',
    effort: 'ultra',
    source: 'session',
  });
  assert.equal(sessions.sessions.get('session-1')?.effort, 'ultra');
});

test('setSessionEffort ignores sessions that have no row yet', () => {
  const sessions = createSessionStore();
  const { service } = createTestService({ sessions });

  assert.equal(service.setSessionEffort('codex', 'missing-session', 'high'), null);
  assert.equal(sessions.sessions.size, 0);
});

test('resolveSessionModel prefers the recorded session model', async () => {
  const { service } = createTestService({
    sessions: createSessionStore({ 'session-1': 'haiku' }, { 'session-1': 'high' }),
    activeModel: () => 'provider-reported',
  });

  const resolved = await service.resolveSessionModel('claude', {
    sessionId: 'session-1',
    requestedModel: 'sonnet',
  });

  assert.equal(resolved.model, 'haiku');
  assert.equal(resolved.effort, 'high');
  assert.equal(resolved.source, 'session');
});

test('resolveSessionModel uses provider session state for unrecorded external sessions', async () => {
  const { service } = createTestService({
    sessions: createSessionStore({ 'session-1': null }),
    activeModel: () => 'provider-reported',
  });

  const resolved = await service.resolveSessionModel('opencode', {
    sessionId: 'session-1',
    requestedModel: 'requested',
  });

  assert.equal(resolved.model, 'provider-reported');
  assert.equal(resolved.source, 'provider');
});

test('resolveSessionModel uses the requested model when provider reports the catalog default', async () => {
  const { service } = createTestService({
    sessions: createSessionStore({ 'session-1': null }),
  });

  const resolved = await service.resolveSessionModel('claude', {
    sessionId: 'session-1',
    requestedModel: 'haiku',
  });

  assert.equal(resolved.model, 'haiku');
  assert.equal(resolved.source, 'session');
});

test('resolveSessionModel returns a requested model before a session exists', async () => {
  const { service } = createTestService();

  const resolved = await service.resolveSessionModel('codex', { requestedModel: 'gpt-5.5' });

  assert.equal(resolved.model, 'gpt-5.5');
  assert.equal(resolved.sessionId, null);
  assert.equal(resolved.source, 'session');
});

test('resolveSessionModel falls back to the provider adapter default', async () => {
  const { service } = createTestService();

  const resolved = await service.resolveSessionModel('codex');

  assert.equal(resolved.model, 'codex-default');
  assert.equal(resolved.source, 'default');
});

test('resolveResumeModel prefers the recorded session model over the requested one', async () => {
  const { service } = createTestService({
    sessions: createSessionStore({ 'session-456': 'composer-2' }),
  });

  const model = await service.resolveResumeModel('cursor', 'session-456', 'composer-2-fast');
  assert.equal(model, 'composer-2');
});

test('resolveResumeModel never consults provider-global state', async () => {
  let providerLookups = 0;
  const { service } = createTestService({
    sessions: createSessionStore({ 'session-456': null }),
    activeModel: () => {
      providerLookups += 1;
      return 'global-config-model';
    },
  });

  const model = await service.resolveResumeModel('codex', 'session-456', 'gpt-5.5');

  assert.equal(model, 'gpt-5.5');
  assert.equal(providerLookups, 0);
});

/** Stub relay: what the agent reports, what a switch returns, which calls ran. */
const createRemoteStub = (options: {
  allowed?: boolean;
  reported?: { model: string; modelId: string | null; source: 'agent' | 'pending' } | null;
  switchResult?: { ok: boolean; notActive?: boolean; timeout?: boolean; error?: string };
} = {}) => {
  const switches: Array<{ sessionId: string; model: string }> = [];
  return {
    switches,
    remote: {
      isAllowed: async () => options.allowed ?? true,
      getActiveModel: async () => options.reported ?? null,
      setModel: async (sessionId: string, model: string) => {
        switches.push({ sessionId, model });
        return options.switchResult ?? { ok: true };
      },
    },
  };
};

test('A: a remote agent reports the model it actually runs, never requestedModel', async () => {
  const { remote } = createRemoteStub({
    reported: { model: 'opus', modelId: 'claude-opus-5-5', source: 'agent' },
  });
  const { service } = createTestService({ remote });

  const resolved = await service.resolveSessionModel('claude', {
    sessionId: 'cse_014Ln9nSJau74RZQT3eDNsda',
    requestedModel: 'sonnet',
  });

  assert.deepEqual(resolved, {
    provider: 'claude',
    sessionId: 'cse_014Ln9nSJau74RZQT3eDNsda',
    model: 'opus',
    modelId: 'claude-opus-5-5',
    effort: null,
    source: 'agent',
  });
});

test('A: an unknown or hidden remote agent reads as the catalog default', async () => {
  const unknown = createTestService({ remote: createRemoteStub({ reported: null }).remote });
  const resolved = await unknown.service.resolveSessionModel('claude', {
    sessionId: 'cse_quiet',
    requestedModel: 'sonnet',
  });
  assert.equal(resolved.model, 'claude-default');
  assert.equal(resolved.source, 'default', 'a client echo is not passed off as the agent model');

  const hidden = createTestService({
    remote: createRemoteStub({
      allowed: false,
      reported: { model: 'opus', modelId: 'claude-opus-5-5', source: 'agent' },
    }).remote,
  });
  const hiddenResolved = await hidden.service.resolveSessionModel('claude', { sessionId: 'cse_hidden' });
  assert.equal(hiddenResolved.source, 'default', 'agents outside the capture policy reveal nothing');
});

test('B: applying a model to a remote agent switches it now and reports pending', async () => {
  const stub = createRemoteStub();
  const { service, sessions } = createTestService({ remote: stub.remote });

  assert.equal(service.isRemoteAgentSession('claude', 'cse_abc'), true);
  assert.equal(service.isRemoteAgentSession('claude', 'local-uuid'), false);
  assert.equal(service.isRemoteAgentSession('codex', 'cse_abc'), false);

  const applied = await service.applyRemoteSessionModel('claude', 'cse_abc', 'sonnet');
  assert.deepEqual(applied, {
    provider: 'claude',
    sessionId: 'cse_abc',
    model: 'sonnet',
    modelId: null,
    effort: null,
    source: 'pending',
    applied: true,
  });
  assert.deepEqual(stub.switches, [{ sessionId: 'cse_abc', model: 'sonnet' }]);
  assert.equal(sessions.sessions.size, 0, 'no session row is written for a remote agent');
});

test('B: a failed remote switch surfaces a readable error with a fitting status', async () => {
  const cases = [
    { result: { ok: false, notActive: true, error: 'This agent is offline.' }, status: 409, code: 'AGENT_NOT_ACTIVE' },
    { result: { ok: false, timeout: true, error: 'No answer.' }, status: 504, code: 'AGENT_TIMEOUT' },
    { result: { ok: false, error: 'unknown model' }, status: 502, code: 'MODEL_SWITCH_FAILED' },
  ];
  for (const { result, status, code } of cases) {
    const { service } = createTestService({ remote: createRemoteStub({ switchResult: result }).remote });
    await assert.rejects(
      () => service.applyRemoteSessionModel('claude', 'cse_abc', 'sonnet'),
      (error) => error instanceof AppError
        && error.statusCode === status
        && error.code === code
        && error.message === result.error,
    );
  }

  const hidden = createRemoteStub({ allowed: false });
  const { service } = createTestService({ remote: hidden.remote });
  await assert.rejects(
    () => service.applyRemoteSessionModel('claude', 'cse_abc', 'sonnet'),
    (error) => error instanceof AppError && error.statusCode === 403,
  );
  assert.equal(hidden.switches.length, 0, 'a hidden agent is never driven');
});

/** Stub OpenCode / Codex engines: what the agent reports, which picks were held. */
const createLiveStub = (options: {
  reported?: { model: string; modelId: string | null; source: 'agent' | 'pending' } | null;
} = {}) => {
  const held: Array<{ sessionId: string; model: string }> = [];
  return {
    held,
    live: {
      getActiveModel: async () => options.reported ?? null,
      holdModel: (sessionId: string, model: string) => {
        held.push({ sessionId, model });
        return true;
      },
    },
  };
};

test('C: a live OpenCode/Codex agent reports its own model, never the catalog default', async () => {
  const reported = { model: 'deepseek/deepseek-v4-pro', modelId: 'deepseek/deepseek-v4-pro', source: 'agent' as const };
  const { service } = createTestService({ remote: createRemoteStub().remote, live: createLiveStub({ reported }).live });
  const resolved = await service.resolveSessionModel('opencode', {
    sessionId: 'ocs_env-ds_ses_abc',
    requestedModel: 'opencode/gpt-5.6-terra',
  });
  assert.deepEqual(resolved, {
    provider: 'opencode', sessionId: 'ocs_env-ds_ses_abc', effort: null, ...reported,
  });

  for (const sessionId of ['ocs_env-ds_ses_abc', 'cxs_env-codex_0199']) {
    const unknown = createTestService({ remote: createRemoteStub().remote, live: createLiveStub({ reported: null }).live });
    assert.deepEqual(
      await unknown.service.resolveSessionModel('opencode', { sessionId, requestedModel: 'x/y' }),
      { provider: 'opencode', sessionId, model: null, modelId: null, effort: null, source: 'unknown' },
    );
  }

  const hidden = createTestService({
    remote: createRemoteStub({ allowed: false }).remote,
    live: createLiveStub({ reported }).live,
  });
  const hiddenResolved = await hidden.service.resolveSessionModel('codex', { sessionId: 'cxs_env-codex_0199' });
  assert.equal(hiddenResolved.model, null, 'a hidden agent leaks nothing');
  assert.equal(hiddenResolved.source, 'unknown');
});

test('C: a pick on a live OpenCode/Codex agent is held for its next turn', async () => {
  const stub = createLiveStub();
  const { service, sessions } = createTestService({ remote: createRemoteStub().remote, live: stub.live });
  assert.equal(service.isRemoteAgentSession('opencode', 'ocs_env-ds_ses_abc'), true);
  assert.equal(service.isRemoteAgentSession('codex', 'cxs_env-codex_0199'), true);
  const applied = await service.applyRemoteSessionModel('opencode', 'ocs_env-ds_ses_abc', 'deepseek/deepseek-v4-flash');
  assert.deepEqual(applied, {
    provider: 'opencode',
    sessionId: 'ocs_env-ds_ses_abc',
    model: 'deepseek/deepseek-v4-flash',
    modelId: null,
    effort: null,
    source: 'pending',
    applied: false,
  });
  assert.deepEqual(stub.held, [{ sessionId: 'ocs_env-ds_ses_abc', model: 'deepseek/deepseek-v4-flash' }]);
  assert.equal(sessions.sessions.size, 0);

  // 'default' drops the held pick and answers with what the agent runs.
  const reporting = createLiveStub({ reported: { model: 'gpt-6.2-astra', modelId: 'gpt-6.2-astra', source: 'agent' } });
  const { service: codexService } = createTestService({ remote: createRemoteStub().remote, live: reporting.live });
  assert.deepEqual(await codexService.applyRemoteSessionModel('codex', 'cxs_env-codex_0199', 'default'), {
    provider: 'codex',
    sessionId: 'cxs_env-codex_0199',
    effort: null,
    model: 'gpt-6.2-astra',
    modelId: 'gpt-6.2-astra',
    source: 'agent',
    applied: false,
  });
  assert.deepEqual(reporting.held, [{ sessionId: 'cxs_env-codex_0199', model: 'default' }]);

  const hidden = createLiveStub();
  const { service: hiddenService } = createTestService({
    remote: createRemoteStub({ allowed: false }).remote,
    live: hidden.live,
  });
  await assert.rejects(
    () => hiddenService.applyRemoteSessionModel('codex', 'cxs_env-codex_0199', 'gpt-6.2-astra'),
    (error) => error instanceof AppError && error.statusCode === 403,
  );
  assert.equal(hidden.held.length, 0);
});

test('C: a live OpenCode/Codex agent lists its own models; everything else the provider catalog', async () => {
  const agentModels = [
    { value: 'deepseek/deepseek-v4-pro', label: 'DeepSeek V4 Pro · DeepSeek', efforts: ['low', 'high'], defaultEffort: null },
    { value: 'fokus/qwen3.8', label: 'Qwen · FOKUS', efforts: [], defaultEffort: null },
  ];
  const live = { ...createLiveStub().live, listModels: async () => agentModels };
  const { service } = createTestService({ remote: createRemoteStub().remote, live });

  assert.deepEqual(await service.getSessionProviderModels('opencode', 'ocs_env-ds_ses_abc'), {
    OPTIONS: [
      {
        value: 'deepseek/deepseek-v4-pro', label: 'DeepSeek V4 Pro · DeepSeek', isCustom: false,
        effort: { values: [{ value: 'low' }, { value: 'high' }] },
      },
      { value: 'fokus/qwen3.8', label: 'Qwen · FOKUS', isCustom: false },
    ],
    DEFAULT: '',
  });

  // Not this provider's agent, a local session, a relay agent: the provider catalog.
  const hostCatalog = await service.getProviderModels('opencode');
  assert.deepEqual(await service.getSessionProviderModels('opencode', 'cxs_env-codex_0199'), hostCatalog);
  assert.deepEqual(await service.getSessionProviderModels('opencode', 'local-session-1'), hostCatalog);
  assert.deepEqual(
    await service.getSessionProviderModels('claude', 'cse_01abc'),
    await service.getProviderModels('claude'),
  );

  // An agent that can't answer (offline) falls back instead of an empty picker.
  const offline = createTestService({
    remote: createRemoteStub().remote,
    live: { ...createLiveStub().live, listModels: async () => { throw new Error('ECONNREFUSED'); } },
  });
  assert.deepEqual(
    await offline.service.getSessionProviderModels('codex', 'cxs_env-codex_0199'),
    await offline.service.getProviderModels('codex'),
  );

  // A hidden agent's catalog is not readable.
  const hidden = createTestService({ remote: createRemoteStub({ allowed: false }).remote, live });
  await assert.rejects(
    hidden.service.getSessionProviderModels('opencode', 'ocs_env-ds_ses_abc'),
    /not available on your account/,
  );
});
