// Typing a live agent's prompt into its terminal (remote-session-typed-input
// service): hook contract, text preparation, and when the caller must relay
// instead (fallback) versus report a failure (no double delivery).
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createRemoteSessionTypedInputService } from '@/modules/providers/services/remote-session-typed-input.service.js';

type Overrides = Parameters<typeof createRemoteSessionTypedInputService>[0];

const ch = (codePoint: number) => String.fromCodePoint(codePoint);

function harness(overrides: Overrides = {}) {
  const calls: Array<{ args: string[]; sessionEnv?: string; input: string }> = [];
  const service = createRemoteSessionTypedInputService({
    hookPath: () => '/opt/hook.sh',
    getAgentState: async () => ({ title: 'probe', connected: true, running: false }),
    getAgentCwd: async () => '/home/u/agents/probe',
    hasOpenDialog: () => false,
    runHook: async (_hookPath, args, env, input) => {
      calls.push({ args, sessionEnv: env.RC_SESSION_ID, input });
      return { code: 0, timedOut: false, stderr: '' };
    },
    ...overrides,
  });
  return { service, calls };
}

const hookExit = (code: number | null, stderr = '', extra: object = {}) =>
  async () => ({ code, timedOut: false, stderr, ...extra });

test('delivers via <name> <cwd> --send with the prompt on stdin and RC_SESSION_ID', async () => {
  const { service, calls } = harness();
  assert.deepEqual(await service.deliverPrompt('cse_1', 'line one\nline two'), { delivered: true });
  assert.deepEqual(calls, [{ args: ['probe', '/home/u/agents/probe', '--send'], sessionEnv: 'cse_1', input: 'line one\nline two' }]);
});

test('prepares text: CRLF to LF, control and invisible characters out, ZWJ/RTL text kept', async () => {
  const { service, calls } = harness();
  const family = `${ch(0x1f468)}${ch(0x200d)}${ch(0x1f469)}`;
  const arabic = 'مرحبا';
  const raw = `a\r\nb\rc${ch(0x1b)}[201~d${ch(0x200b)}e${ch(0xfeff)}f${ch(0x200f)}\tg ${family} ${arabic}${ch(0x2028)}h`;
  await service.deliverPrompt('cse_1', raw);
  assert.equal(calls[0].input, `a\nb\nc[201~def\tg ${family} ${arabic}\nh`);
});

test('a leading "/" or "!" is defused with a space (no slash/shell command, no dialog)', async () => {
  const { service, calls } = harness();
  await service.deliverPrompt('cse_1', '/compact please');
  await service.deliverPrompt('cse_1', '!rm -rf /tmp/x');
  await service.deliverPrompt('cse_1', 'path /tmp/x is fine mid-text');
  assert.deepEqual(calls.map((c) => c.input), [' /compact please', ' !rm -rf /tmp/x', 'path /tmp/x is fine mid-text']);
});

test('fallback (relay instead, nothing typed): not relay id, no hook, empty, oversized, open dialog, offline', async () => {
  const cases: Array<[string, Overrides, string, string]> = [
    ['local session', {}, 'local-uuid', 'hi'],
    ['no hook', { hookPath: () => null }, 'cse_1', 'hi'],
    ['only invisible', {}, 'cse_1', `${ch(0x200b)}${ch(0x7)}`],
    ['oversized', {}, 'cse_1', 'x'.repeat(64 * 1024 + 1)],
    ['dialog open', { hasOpenDialog: () => true }, 'cse_1', 'hi'],
    ['hidden agent', { getAgentState: async () => null }, 'cse_1', 'hi'],
    ['offline agent', { getAgentState: async () => ({ title: 'probe', connected: false, running: false }) }, 'cse_1', 'hi'],
  ];
  for (const [label, overrides, sid, text] of cases) {
    const { service, calls } = harness(overrides);
    const out = await service.deliverPrompt(sid, text);
    assert.equal(out.delivered, false, label);
    assert.equal(out.delivered === false && out.fallback, true, label);
    assert.equal(calls.length, 0, `${label}: hook not run`);
  }
});

test('hook exit 3 (no terminal here), 2 (rejected) and spawn errors fall back to the relay', async () => {
  for (const runHook of [
    hookExit(3, 'no dtach socket for probe\n'),
    hookExit(2, 'command not allowed: --send\n'),
    hookExit(null, '', { spawnError: 'ENOENT: no such file' }),
  ]) {
    const out = await harness({ runHook }).service.deliverPrompt('cse_1', 'hi');
    assert.equal(out.delivered === false && out.fallback, true);
  }
});

test('a relay fallback is logged with the hook exit code and its reason', async () => {
  const logged: unknown[][] = [];
  const original = console.log;
  console.log = (...args: unknown[]) => { logged.push(args); };
  try {
    const out = await harness({ runHook: hookExit(3, 'no dtach socket for probe at /run/user/1/probe.sock\n') })
      .service.deliverPrompt('cse_1', 'hi');
    assert.equal(out.delivered === false && out.fallback && out.reason, 'hook exit 3: no dtach socket for probe at /run/user/1/probe.sock');
  } finally {
    console.log = original;
  }
  const line = logged.find((args) => args[0] === '[rc-typed] relaying prompt instead of typing it');
  assert.ok(line, 'fallback logged');
  assert.deepEqual(line[1], {
    sessionId: 'cse_1', agent: 'probe', reason: 'hook exit 3: no dtach socket for probe at /run/user/1/probe.sock',
  });
});

test('hook exit 4 or a timeout is reported, never relayed on top (could double-deliver)', async () => {
  const failed = await harness({ runHook: hookExit(4, 'dtach push failed (stale socket)\n') }).service.deliverPrompt('cse_1', 'hi');
  assert.equal(failed.delivered, false);
  assert.equal(failed.delivered === false && failed.fallback, false);
  assert.match(failed.delivered === false && !failed.fallback ? failed.error : '', /probe.*stale socket/);

  const timedOut = await harness({ runHook: async () => ({ code: null, timedOut: true, stderr: '' }) }).service.deliverPrompt('cse_1', 'hi');
  assert.equal(timedOut.delivered === false && timedOut.fallback, false);
});
