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

  allowed = false;
  assert.equal((await service.resolveSessionModel('kimi', 'kms_agent_u1')).source, 'unknown');
  await assert.rejects(service.applySessionModel('kimi', 'kms_agent_u1', 'x'), { code: 'AGENT_NOT_ALLOWED' });
  await assert.rejects(service.resolveSessionModel('kimi', 'cxs_agent_u1'), { code: 'INVALID_SESSION_ID' });
});
