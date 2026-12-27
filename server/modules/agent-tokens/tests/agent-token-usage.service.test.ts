import assert from 'node:assert/strict';
import { afterEach, beforeEach, mock, test } from 'node:test';

import {
  deriveOpenCodeContextUsage,
  deriveRelayContextUsage,
  getAgentTokenUsage,
  observeAgentEvent,
  recordAgentTokenUsage,
  registerAgentTokenLoader,
  resetAgentTokenUsage,
  scheduleAgentTokenRefresh,
} from '../services/agent-token-usage.service.js';

const assistant = (input: number, extra: Record<string, unknown> = {}) => ({
  type: 'assistant',
  message: { usage: { input_tokens: input, cache_creation_input_tokens: 5, cache_read_input_tokens: 100, output_tokens: 20 } },
  ...extra,
});
const flush = async () => { for (let i = 0; i < 5; i++) await Promise.resolve(); };

beforeEach(() => {
  resetAgentTokenUsage();
  process.env.CONTEXT_WINDOW = '160000';
  delete process.env.AGENT_TOKEN_REFRESH_CONCURRENCY;
  mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
});
afterEach(() => mock.timers.reset());

test('relay figure = newest main-thread usage of the current conversation', () => {
  assert.equal(deriveRelayContextUsage([]), null);
  assert.deepEqual(deriveRelayContextUsage([assistant(1000), assistant(2000)]), { usedTokens: 2125, windowTokens: 160000 });
  assert.equal(deriveRelayContextUsage([assistant(1000), assistant(90000, { parent_tool_use_id: 't' })])?.usedTokens, 1125);
  assert.equal(deriveRelayContextUsage([assistant(50000), { type: 'conversation_reset' }])?.usedTokens, 0);
  assert.equal(deriveRelayContextUsage([assistant(50000), { type: 'conversation_reset' }, assistant(300)])?.usedTokens, 425);
});

test('opencode figure = newest assistant row token total; window unknown', () => {
  const rows = [
    { info: { role: 'assistant', tokens: { total: 900, input: 1, output: 1, cache: { read: 0, write: 0 } } } },
    { info: { role: 'user' } },
    { info: { role: 'assistant', tokens: { input: 54, output: 16, reasoning: 0, cache: { read: 10880, write: 0 } } } },
  ];
  assert.deepEqual(deriveOpenCodeContextUsage(rows), { usedTokens: 10950, contextWindow: null });
  assert.equal(deriveOpenCodeContextUsage([{ info: { role: 'user' } }]), null);
});

test('both keys are always present; unknown is null', () => {
  assert.deepEqual(getAgentTokenUsage('cse_never'), { usedTokens: null, contextWindow: null });
});

test('live frames move the figure at once; /clear zeroes it; a rotated id starts unknown', () => {
  observeAgentEvent('cse_old', assistant(4000));
  assert.deepEqual(getAgentTokenUsage('cse_old'), { usedTokens: 4125, contextWindow: 160000 });
  observeAgentEvent('cse_old', { type: 'system', subtype: 'init' });
  observeAgentEvent('cse_old', assistant(70000, { parent_tool_use_id: 't' }));
  assert.equal(getAgentTokenUsage('cse_old').usedTokens, 4125, 'housekeeping and subagent frames change nothing');
  observeAgentEvent('cse_old', { type: 'conversation_reset' });
  assert.equal(getAgentTokenUsage('cse_old').usedTokens, 0);
  assert.equal(getAgentTokenUsage('cse_new').usedTokens, null, 'the new leaf does not inherit the old number');
});

test('unknown sessions are seeded in the background with bounded concurrency', async () => {
  let running = 0;
  let peak = 0;
  const release: Array<() => void> = [];
  registerAgentTokenLoader(['cse_'], async (id) => {
    running += 1;
    peak = Math.max(peak, running);
    await new Promise<void>((resolve) => release.push(resolve));
    running -= 1;
    return { usedTokens: Number(id.slice(4)), contextWindow: 200000 };
  });
  const rows = [1, 2, 3, 4, 5].map((n) => ({ id: `cse_${n}`, lastEventAt: 't0', connected: n === 5 }));
  scheduleAgentTokenRefresh(rows); // returns at once
  scheduleAgentTokenRefresh(rows); // a second poll queues nothing twice
  assert.equal(getAgentTokenUsage('cse_5').usedTokens, null);
  for (let i = 0; i < 5; i++) { await flush(); release.shift()?.(); await flush(); }
  assert.equal(peak, 2);
  assert.deepEqual(rows.map((r) => getAgentTokenUsage(r.id).usedTokens), [1, 2, 3, 4, 5]);
  assert.equal(release.length, 0, 'five reads for five sessions');
  // kinds without a loader are left alone
  scheduleAgentTokenRefresh([{ id: 'cxs_agent_thread', lastEventAt: 't0' }]);
  assert.deepEqual(getAgentTokenUsage('cxs_agent_thread'), { usedTokens: null, contextWindow: null });
});

test('a session is re-read when its roster activity stamp moves, throttled', async () => {
  let figure = 100;
  let reads = 0;
  registerAgentTokenLoader(['cse_'], async () => { reads += 1; return { usedTokens: figure, contextWindow: 200000 }; });
  const poll = async (stamp: string) => { scheduleAgentTokenRefresh([{ id: 'cse_x', lastEventAt: stamp }]); await flush(); };
  await poll('2026-01-01T00:00:00Z');
  assert.equal(reads, 1);
  await poll('2026-01-01T00:00:00Z');
  assert.equal(reads, 1, 'no activity, no read');
  figure = 250;
  mock.timers.tick(3000);
  await poll('2026-01-01T00:00:03Z');
  assert.equal(reads, 1, 'inside the throttle window');
  mock.timers.tick(6000);
  await poll('2026-01-01T00:00:03Z');
  assert.equal(reads, 2);
  assert.equal(getAgentTokenUsage('cse_x').usedTokens, 250);
});

test('activity this server streamed itself needs no extra read', async () => {
  let reads = 0;
  registerAgentTokenLoader(['cse_'], async () => { reads += 1; return { usedTokens: 1, contextWindow: 200000 }; });
  scheduleAgentTokenRefresh([{ id: 'cse_live', lastEventAt: new Date(Date.now()).toISOString() }]);
  await flush();
  mock.timers.tick(20_000);
  observeAgentEvent('cse_live', assistant(8000));
  scheduleAgentTokenRefresh([{ id: 'cse_live', lastEventAt: new Date(Date.now()).toISOString() }]);
  await flush();
  assert.equal(reads, 1);
  assert.equal(getAgentTokenUsage('cse_live').usedTokens, 8125);
});

test('a failing read backs off and keeps the last figure', async () => {
  let reads = 0;
  registerAgentTokenLoader(['cse_'], async () => { reads += 1; throw new Error('relay down'); });
  recordAgentTokenUsage('cse_f', { usedTokens: 42, contextWindow: 160000 });
  const poll = async () => { scheduleAgentTokenRefresh([{ id: 'cse_f', lastEventAt: 'a' }]); await flush(); };
  await poll();
  await poll();
  assert.equal(reads, 1);
  assert.equal(getAgentTokenUsage('cse_f').usedTokens, 42);
  mock.timers.tick(61_000);
  await poll();
  assert.equal(reads, 2);
});
