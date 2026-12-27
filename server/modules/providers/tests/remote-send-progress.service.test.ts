// Progress frames for a send to a live agent (remote-send-progress service):
// an immediate receipt, a "held" notice only when delivery is slow, and one
// final outcome.
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createRemoteSendProgress } from '@/modules/providers/services/remote-send-progress.service.js';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function harness(holdAfterMs = 30) {
  const frames: Array<Record<string, unknown>> = [];
  const progress = createRemoteSendProgress({ sessionId: 'cse_x', send: (f) => frames.push(f), holdAfterMs });
  return { frames, progress, states: () => frames.map((f) => f.sendState) };
}

test('a fast send reports received then delivered, never held', async () => {
  const { progress, frames, states } = harness();
  progress.received();
  progress.stage('typing');
  progress.finish('delivered');
  await sleep(60);
  assert.deepEqual(states(), ['received', 'delivered']);
  assert.ok(frames.every((f) => f.kind === 'status' && f.sessionId === 'cse_x' && !('text' in f)));
});

test('a slow send reports held with the step it waits on, again when the step changes', async () => {
  const { progress, frames, states } = harness();
  progress.received();
  await sleep(60);
  assert.deepEqual(states(), ['received', 'held']);
  assert.equal(frames[1].stage, 'checking');
  assert.match(String(frames[1].message), /checking the agent/);
  assert.ok(Number(frames[1].heldMs) >= 30);
  progress.stage('typing');
  progress.stage('typing');
  assert.deepEqual(states(), ['received', 'held', 'held']);
  assert.match(String(frames[2].message), /terminal/);
  progress.finish('failed');
  progress.finish('delivered');
  assert.deepEqual(states(), ['received', 'held', 'held', 'failed']);
});

test('a refused send ends quietly and a throwing socket never breaks the send', async () => {
  const { progress, states } = harness();
  progress.received();
  progress.finish(null);
  await sleep(60);
  assert.deepEqual(states(), ['received']);

  const broken = createRemoteSendProgress({ sessionId: 'cse_y', send: () => { throw new Error('closed'); }, holdAfterMs: 5 });
  broken.received();
  await sleep(20);
  broken.finish('delivered');
});

test('a failed send carries its machine-readable reason; a delivered one never does', () => {
  const refused = harness();
  refused.progress.received();
  refused.progress.finish('failed', 'not_allowed');
  assert.deepEqual(refused.states(), ['received', 'failed']);
  assert.equal(refused.frames[1].reason, 'not_allowed');
  assert.equal(refused.frames[1].kind, 'status');
  assert.equal('text' in refused.frames[1], false);

  const sent = harness();
  sent.progress.received();
  sent.progress.finish('delivered', 'ignored');
  assert.equal('reason' in sent.frames[1], false);
});
