import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';

import {
  recordRelayActivity,
  resetAgentActivity,
} from '@/modules/agent-activity/index.js';
import { createSessionActivityService } from '@/modules/providers/services/session-activity.service.js';
import { AppError } from '@/shared/utils.js';

type Call = { fn: string; sessionId: string; arg: unknown };

const make = (overrides: Record<string, unknown> = {}) => {
  const calls: Call[] = [];
  const service = createSessionActivityService({
    isAllowed: async () => true,
    seed: async (sessionId: string) => { calls.push({ fn: 'seed', sessionId, arg: null }); },
    setFlags: async (sessionId: string, flags: unknown) => { calls.push({ fn: 'setFlags', sessionId, arg: flags }); return { ok: true }; },
    stopTask: async (sessionId: string, taskId: string) => { calls.push({ fn: 'stopTask', sessionId, arg: taskId }); return { ok: true }; },
    ...overrides,
  });
  return { service, calls };
};

const rejectsWith = async (promise: Promise<unknown>, code: string, statusCode: number) => {
  await assert.rejects(promise, (err: unknown) => {
    assert.ok(err instanceof AppError);
    assert.equal(err.code, code);
    assert.equal(err.statusCode, statusCode);
    return true;
  });
};

const S = 'cse_activity_test';
const init = (effort: string) => ({ type: 'system', subtype: 'init', effort, fast_mode_state: 'off', fast_mode_disabled_reason: 'extra_usage_disabled' });

beforeEach(() => resetAgentActivity());

test('snapshot: a relay session is read once when unknown; hidden agents are refused', async () => {
  const { service, calls } = make({
    seed: async (sessionId: string) => { recordRelayActivity(sessionId, [init('high')]); },
  });
  const first = await service.getActivity('claude', S);
  assert.equal(first.known, true);
  assert.equal(first.provider, 'claude');
  assert.equal(first.effort, 'high');
  assert.equal(first.can.stopBackground, true);
  assert.equal(first.can.rewind, false);
  assert.equal(calls.length, 0);

  const hidden = make({ isAllowed: async () => false });
  await rejectsWith(hidden.service.getActivity('claude', S), 'AGENT_NOT_ALLOWED', 403);
  await rejectsWith(hidden.service.applyFlags(S, { effort: 'high' }), 'AGENT_NOT_ALLOWED', 403);
  assert.deepEqual(await hidden.service.getEffortFields(S), { effort: null, effortSource: null, fast: null });
});

test('snapshot: a read that hangs does not hold the request; a local session has nothing to act on', async () => {
  const { service } = make({ seed: () => new Promise(() => {}) });
  const started = Date.now();
  const snap = await service.getActivity('claude', 'cse_slow');
  assert.equal(snap.known, false);
  assert.ok(Date.now() - started < 2500);

  const local = await service.getActivity('claude', '0b7c2f1e-local-session');
  assert.equal(local.known, true);
  assert.deepEqual(local.can, { stopBackground: false, cancelScheduled: false, rewind: false, effort: false, fast: false });
  assert.equal(service.isLiveSession('0b7c2f1e-local-session'), false);
  assert.equal(service.isLiveSession('ocs_agent_ses'), true);
});

test('effort on a relay agent: applied now, validated, refusals mapped', async () => {
  recordRelayActivity(S, [init('low')]);
  const { service, calls } = make();
  const answer = await service.applyFlags(S, { effort: 'max' });
  assert.deepEqual(answer, { effort: 'max', effortSource: 'agent', fast: null, applied: true });
  assert.deepEqual(calls, [{ fn: 'setFlags', sessionId: S, arg: { effort: 'max' } }]);

  // 'default' is sent as null (the agent's own default); the agent's next init says what that is.
  await service.applyFlags(S, { effort: 'default' });
  assert.deepEqual(calls[1].arg, { effort: null });

  await rejectsWith(service.applyFlags(S, { effort: 'ultra' }), 'INVALID_EFFORT', 400);
  assert.equal(calls.length, 2);

  const offline = make({ setFlags: async () => ({ ok: false, notActive: true, error: 'offline' }) });
  await rejectsWith(offline.service.applyFlags(S, { effort: 'high' }), 'AGENT_OFFLINE', 409);
  const slow = make({ setFlags: async () => ({ ok: false, timeout: true }) });
  await rejectsWith(slow.service.applyFlags(S, { effort: 'high' }), 'AGENT_TIMEOUT', 504);
  const refused = make({ setFlags: async () => ({ ok: false, error: 'apply_flag_settings: this session\'s model has no fast mode' }) });
  await rejectsWith(refused.service.applyFlags(S, { fast: true }), 'FAST_REJECTED', 502);
});

test('effort and fast are sent to a relay agent as separate requests', async () => {
  recordRelayActivity(S, [{ type: 'system', subtype: 'init', effort: 'low', fast_mode_state: 'off' }]);
  const { service, calls } = make();
  const answer = await service.applyFlags(S, { effort: 'high', fast: true });
  assert.deepEqual(calls.map((c) => c.arg), [{ effort: 'high' }, { fast: true }]);
  assert.deepEqual(answer, { effort: 'high', effortSource: 'agent', fast: true, applied: true });
});

test('per-turn kinds hold the effort for their next turn and have no fast mode', async () => {
  const { service, calls } = make();
  const answer = await service.applyFlags('cxs_agent_thread', { effort: 'xhigh' });
  assert.deepEqual(answer, { effort: 'xhigh', effortSource: 'held', fast: null, applied: false });
  assert.equal(calls.length, 0);
  assert.equal((await service.getActivity('codex', 'cxs_agent_thread')).effort, 'xhigh');
  assert.deepEqual(await service.getEffortFields('cxs_agent_thread'), { effort: 'xhigh', effortSource: 'held', fast: null });
  await rejectsWith(service.applyFlags('cxs_agent_thread', { fast: true }), 'NOT_SUPPORTED', 501);
  const empty = await service.getActivity('opencode', 'ocs_agent_ses');
  assert.equal(empty.known, true);
  assert.equal(empty.can.stopBackground, false);
});

test('stop: only a listed task of a relay agent', async () => {
  recordRelayActivity(S, [{ type: 'system', subtype: 'background_tasks_changed', tasks: [{ task_id: 'b1', task_type: 'local_bash', description: 'sleep' }] }]);
  const { service, calls } = make();
  assert.deepEqual(await service.stopBackgroundTask(S, 'b1'), { ok: true });
  assert.deepEqual(calls, [{ fn: 'stopTask', sessionId: S, arg: 'b1' }]);
  await rejectsWith(service.stopBackgroundTask(S, 'nope'), 'TASK_NOT_FOUND', 404);
  await rejectsWith(service.stopBackgroundTask('ocs_agent_ses', 'b1'), 'NOT_SUPPORTED', 501);
  const offline = make({ stopTask: async () => ({ ok: false, notActive: true }) });
  await rejectsWith(offline.service.stopBackgroundTask(S, 'b1'), 'AGENT_OFFLINE', 409);
});
