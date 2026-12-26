// Live-only harnesses (Kimi, Vibe) in the provider routes: models, auth status,
// capabilities and active-model come from the harness engine, never a catalog.
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createLiveHarnessService } from '@/modules/providers/services/live-harness.service.js';

type Engine = NonNullable<Parameters<typeof createLiveHarnessService>[0]>['engines'];

function stubEngine(overrides: Partial<NonNullable<NonNullable<Engine>['kimi']>> = {}) {
  const picks: Array<[string, string]> = [];
  const engine = {
    prefix: 'kms_',
    agentOf: (id: string) => (id.startsWith('kms_') ? 'agent' : null),
    isConfigured: () => true,
    listModels: async () => [{ value: 'kimi/k2', label: 'Kimi K2', efforts: ['low', 'high'], defaultEffort: 'high' }],
    getActiveModel: async () => ({ model: 'kimi/k2', modelId: 'kimi/k2', source: 'agent' as const }),
    setModel: (id: string, model: string) => { picks.push([id, model]); return true; },
    appliesNow: true,
    ...overrides,
  };
  return { engine, picks };
}

test('parseHarness accepts only harnesses with an engine', () => {
  const { engine } = stubEngine();
  const service = createLiveHarnessService({ engines: { kimi: engine }, isAllowed: async () => true });
  assert.equal(service.parseHarness('Kimi'), 'kimi');
  assert.equal(service.parseHarness('vibe'), null, 'no vibe engine registered here');
  assert.equal(service.parseHarness('claude'), null);
  assert.deepEqual(service.listCapabilities().map((c) => c.provider), ['kimi']);
});

test('models and auth come from a registered agent server', async () => {
  const { engine } = stubEngine();
  const service = createLiveHarnessService({ engines: { kimi: engine }, isAllowed: async () => true });
  assert.deepEqual(await service.getModels('kimi'), {
    OPTIONS: [{ value: 'kimi/k2', label: 'Kimi K2', effort: { default: 'high', values: [{ value: 'low' }, { value: 'high' }] } }],
    DEFAULT: 'kimi/k2',
  });
  assert.deepEqual(await service.getAuthStatus('kimi'), {
    installed: true, provider: 'kimi', authenticated: true, email: null, method: 'agent-server',
  });

  const none = createLiveHarnessService({ engines: { kimi: stubEngine({ isConfigured: () => false }).engine } });
  assert.equal((await none.getAuthStatus('kimi')).installed, false);
  assert.deepEqual(await none.getModels('kimi'), { OPTIONS: [], DEFAULT: '' });
});

test('active model: agent report, else unknown; picks are applied and gated', async () => {
  const { engine, picks } = stubEngine();
  let allowed = true;
  const service = createLiveHarnessService({ engines: { kimi: engine }, isAllowed: async () => allowed });
  assert.deepEqual(await service.resolveSessionModel('kimi', 'kms_agent_u1'), {
    provider: 'kimi', sessionId: 'kms_agent_u1', effort: null, model: 'kimi/k2', modelId: 'kimi/k2', source: 'agent',
  });
  assert.deepEqual(await service.applySessionModel('kimi', 'kms_agent_u1', 'kimi/k2-turbo'), {
    provider: 'kimi', sessionId: 'kms_agent_u1', model: 'kimi/k2-turbo', modelId: null, effort: null, source: 'pending', applied: true,
  });
  assert.deepEqual(picks, [['kms_agent_u1', 'kimi/k2-turbo']]);

  // The engine's own answer wins: held for a session not started yet, and a
  // refusal is an error with the agent's reason — never a silent "applied".
  const held = createLiveHarnessService({
    engines: { kimi: stubEngine({ setModel: async () => ({ ok: true, applied: false }) }).engine },
    isAllowed: async () => true,
  });
  assert.equal((await held.applySessionModel('kimi', 'kms_agent_none', 'kimi/k2')).applied, false);
  const refusing = createLiveHarnessService({
    engines: { kimi: stubEngine({ setModel: async () => ({ ok: false, error: 'unknown model alias' }) }).engine },
    isAllowed: async () => true,
  });
  await assert.rejects(
    refusing.applySessionModel('kimi', 'kms_agent_u1', 'kimi/nope'),
    { code: 'MODEL_SWITCH_FAILED', message: 'unknown model alias' },
  );

  allowed = false;
  assert.equal((await service.resolveSessionModel('kimi', 'kms_agent_u1')).source, 'unknown');
  await assert.rejects(service.applySessionModel('kimi', 'kms_agent_u1', 'x'), { code: 'AGENT_NOT_ALLOWED' });
  await assert.rejects(service.resolveSessionModel('kimi', 'cxs_agent_u1'), { code: 'INVALID_SESSION_ID' });
});

test('vibe: its own engine and prefix, served next to kimi', async () => {
  const kimi = stubEngine().engine;
  const { engine: vibe, picks } = stubEngine({
    prefix: 'vbs_',
    agentOf: (id: string) => (id.startsWith('vbs_') ? 'agent' : null),
    listModels: async () => [{ value: 'mistral-large-4-0', label: 'Mistral Large 4', efforts: [], defaultEffort: null }],
    getActiveModel: async () => ({ model: 'mistral-large-4-0', modelId: 'mistral-large-4-0', source: 'agent' as const }),
  });
  const service = createLiveHarnessService({ engines: { kimi, vibe }, isAllowed: async () => true });
  assert.equal(service.parseHarness('VIBE'), 'vibe');
  assert.deepEqual(service.listCapabilities().map((c) => c.provider), ['kimi', 'vibe']);
  assert.deepEqual(await service.getModels('vibe'), {
    OPTIONS: [{ value: 'mistral-large-4-0', label: 'Mistral Large 4' }],
    DEFAULT: 'mistral-large-4-0',
  });
  const uuid = '2d1fef62-0b1e-4c55-9a3e-6f2f0c1a9b10';
  assert.equal((await service.resolveSessionModel('vibe', `vbs_agent_${uuid}`)).model, 'mistral-large-4-0');
  assert.equal((await service.applySessionModel('vibe', `vbs_agent_${uuid}`, 'devstral-2')).applied, true);
  assert.deepEqual(picks, [[`vbs_agent_${uuid}`, 'devstral-2']]);
  await assert.rejects(service.resolveSessionModel('vibe', `kms_agent_${uuid}`), { code: 'INVALID_SESSION_ID' });
});

test('the default service routes vibe through vb-client', async () => {
  const { liveHarnessService } = await import('@/modules/providers/services/live-harness.service.js');
  assert.equal(liveHarnessService.parseHarness('vibe'), 'vibe');
  assert.equal(liveHarnessService.getCapabilities('vibe').provider, 'vibe');
});

test('auth status uses the engine credential check when it has one', async () => {
  let hasKey = false;
  const { engine } = stubEngine({ prefix: 'vbs_', hasCredential: async () => hasKey });
  const service = createLiveHarnessService({ engines: { vibe: engine }, isAllowed: async () => true });
  const keyless = await service.getAuthStatus('vibe');
  assert.equal(keyless.authenticated, false, 'a keyless agent that still lists models is not logged in');
  assert.match(keyless.error || '', /credential/);
  hasKey = true;
  assert.equal((await service.getAuthStatus('vibe')).authenticated, true);
});

test('models with a sessionId come from that agent and honor the capture policy', async () => {
  const asked: Array<string | null> = [];
  const { engine } = stubEngine({
    listModels: async (agent: string | null) => {
      asked.push(agent);
      return [{ value: 'kimi/k3', label: 'Kimi K3', efforts: [], defaultEffort: null }];
    },
  });
  const service = createLiveHarnessService({ engines: { kimi: engine }, isAllowed: async (id) => id === 'kms_agent_1' });

  assert.deepEqual(await service.getModels('kimi', 'kms_agent_1'), {
    OPTIONS: [{ value: 'kimi/k3', label: 'Kimi K3' }],
    DEFAULT: 'kimi/k3',
  });
  assert.deepEqual(asked, ['agent'], 'the list is read from the session\'s own agent');

  await assert.rejects(service.getModels('kimi', 'kms_other_2'), /not available on your account/);
  await assert.rejects(service.getModels('kimi', 'ocs_x_1'), /not a live kimi agent session/);
});
