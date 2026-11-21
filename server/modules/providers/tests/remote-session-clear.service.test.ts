// Clearing a live agent's conversation (remote-session-clear.service): gating
// (visibility, offline, busy, no hook), hook invocation contract, and the
// conversation_reset confirmation.
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createRemoteSessionClearService } from '@/modules/providers/services/remote-session-clear.service.js';
import { AppError } from '@/shared/utils.js';

type Overrides = Parameters<typeof createRemoteSessionClearService>[0];

function harness(overrides: Overrides = {}) {
  const hookCalls: Array<{ hookPath: string; args: string[]; sessionEnv?: string }> = [];
  const waits: Array<{ afterUuid: string | null }> = [];
  const service = createRemoteSessionClearService({
    hookPath: () => '/opt/hook.sh',
    getAgentState: async () => ({ title: 'probe', connected: true, running: false }),
    getAgentCwd: async () => '/home/u/agents/probe',
    hasOpenTurn: async () => false,
    getLatestReset: async () => ({ uuid: 'old-reset', conversationId: 'old-conv' }),
    waitForReset: async (_sid, options) => {
      waits.push({ afterUuid: options.afterUuid });
      return { uuid: 'new-reset', conversationId: 'new-conv' };
    },
    runHook: async (hookPath, args, env) => {
      hookCalls.push({ hookPath, args, sessionEnv: env.RC_SESSION_ID });
      return { code: 0, timedOut: false, stderr: '' };
    },
    ...overrides,
  });
  return { service, hookCalls, waits };
}

async function rejectsWith(promise: Promise<unknown>, code: string, statusCode: number) {
  await assert.rejects(promise, (error: unknown) => {
    assert.ok(error instanceof AppError);
    assert.equal(error.code, code);
    assert.equal(error.statusCode, statusCode);
    return true;
  });
}

test('typed clear commands: /clear, /new, /reset only', () => {
  const { service } = harness();
  for (const text of ['/clear', ' /clear ', '/new', '/reset', '/CLEAR']) assert.equal(service.isClearCommand(text), true, text);
  for (const text of ['/clear now', 'clear', '/model opus', '/clearx', 'please /clear']) assert.equal(service.isClearCommand(text), false, text);
});

test('success: hook gets <name> <cwd> /clear + RC_SESSION_ID, answer carries the new conversation id', async () => {
  const { service, hookCalls, waits } = harness();
  assert.deepEqual(await service.clearSession('claude', 'cse_1'), { ok: true, conversationId: 'new-conv' });
  assert.deepEqual(hookCalls, [{ hookPath: '/opt/hook.sh', args: ['probe', '/home/u/agents/probe', '/clear'], sessionEnv: 'cse_1' }]);
  assert.deepEqual(waits, [{ afterUuid: 'old-reset' }], 'waits for a reset other than the pre-existing one');
});

test('gating: not a live agent 400, hidden 403, offline 409, busy 409, no hook 501', async () => {
  await rejectsWith(harness().service.clearSession('claude', 'local-uuid'), 'NOT_A_LIVE_AGENT', 400);
  await rejectsWith(harness().service.clearSession('codex', 'cse_1'), 'NOT_A_LIVE_AGENT', 400);
  await rejectsWith(harness({ getAgentState: async () => null }).service.clearSession('claude', 'cse_1'), 'AGENT_NOT_ALLOWED', 403);
  await rejectsWith(
    harness({ getAgentState: async () => ({ title: 'p', connected: false, running: false }) }).service.clearSession('claude', 'cse_1'),
    'AGENT_NOT_ACTIVE', 409,
  );
  const busy = harness({
    getAgentState: async () => ({ title: 'p', connected: true, running: true }),
    hasOpenTurn: async () => true,
  });
  await rejectsWith(busy.service.clearSession('claude', 'cse_1'), 'AGENT_BUSY', 409);
  assert.equal(busy.hookCalls.length, 0, 'never types into a live turn');
  await rejectsWith(harness({ hookPath: () => null }).service.clearSession('claude', 'cse_1'), 'NOT_SUPPORTED', 501);
});

test('a stale running flag with no open turn in the events does not block the clear', async () => {
  const { service } = harness({
    getAgentState: async () => ({ title: 'p', connected: true, running: true }),
    hasOpenTurn: async () => false,
  });
  assert.equal((await service.clearSession('claude', 'cse_1')).ok, true);
});

test('hook failures: non-zero exit 502 with stderr, spawn error 502, hook timeout 504, no reset 504', async () => {
  const failing = harness({ runHook: async () => ({ code: 3, timedOut: false, stderr: 'noise\nno dtach socket for probe\n' }) });
  await assert.rejects(failing.service.clearSession('claude', 'cse_1'), (error: unknown) => {
    assert.ok(error instanceof AppError);
    assert.equal(error.code, 'CLEAR_FAILED');
    assert.equal(error.statusCode, 502);
    assert.match(error.message, /no dtach socket for probe/);
    return true;
  });
  await rejectsWith(
    harness({ runHook: async () => ({ code: null, timedOut: false, stderr: '', spawnError: 'ENOENT: spawn /opt/hook.sh' }) })
      .service.clearSession('claude', 'cse_1'),
    'CLEAR_FAILED', 502,
  );
  await rejectsWith(
    harness({ runHook: async () => ({ code: null, timedOut: true, stderr: '' }) }).service.clearSession('claude', 'cse_1'),
    'AGENT_TIMEOUT', 504,
  );
  await rejectsWith(harness({ waitForReset: async () => null }).service.clearSession('claude', 'cse_1'), 'AGENT_TIMEOUT', 504);
});

test('concurrent clears of one session run the hook once', async () => {
  let release: () => void = () => {};
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const { service, hookCalls } = harness({
    waitForReset: async () => { await gate; return { uuid: 'r', conversationId: 'c' }; },
  });
  const a = service.clearSession('claude', 'cse_1');
  const b = service.clearSession('claude', 'cse_1');
  release();
  assert.deepEqual(await Promise.all([a, b]), [{ ok: true, conversationId: 'c' }, { ok: true, conversationId: 'c' }]);
  assert.equal(hookCalls.length, 1);
});
