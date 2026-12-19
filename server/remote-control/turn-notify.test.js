import { test } from 'node:test';
import assert from 'node:assert/strict';

import { armTurnNotify, noteTurnNotifyFrame } from './turn-notify.js';

const text = (id, content, role = 'assistant') => ({ kind: 'text', id, role, content });
const complete = (exitCode = 0, sessionId = 'ocs_a_ses_1') => ({ kind: 'complete', exitCode, sessionId });

test('fires once on a successful complete with the reply preview and session id', () => {
  const calls = [];
  const entry = {};
  armTurnNotify(entry, (preview, sid) => calls.push({ preview, sid }), 'hello agent');
  noteTurnNotifyFrame(entry, text('u1', 'hello agent', 'user'));
  noteTurnNotifyFrame(entry, text('u2', 'hello agent')); // echo with unknown role
  noteTurnNotifyFrame(entry, text('p1', 'Hi'));
  noteTurnNotifyFrame(entry, text('p1', 'Hi there.')); // re-emitted final text, same id
  noteTurnNotifyFrame(entry, text('p2', 'Done.'));
  noteTurnNotifyFrame(entry, complete(0, 'cxs_a_thr'));
  noteTurnNotifyFrame(entry, complete(0, 'cxs_a_thr'));
  assert.deepEqual(calls, [{ preview: 'Hi there. Done.', sid: 'cxs_a_thr' }]);
  assert.equal(entry.turnNotify, null);
});

test('a failed or aborted turn disarms without notifying', () => {
  const calls = [];
  const entry = {};
  armTurnNotify(entry, () => calls.push(1), 'x');
  noteTurnNotifyFrame(entry, complete(1));
  noteTurnNotifyFrame(entry, complete(0));
  armTurnNotify(entry, () => calls.push(2), 'x');
  noteTurnNotifyFrame(entry, { ...complete(0), aborted: true });
  assert.deepEqual(calls, []);
});

test('unarmed entries and a throwing callback never disturb the stream', () => {
  noteTurnNotifyFrame({}, complete(0));
  noteTurnNotifyFrame(null, complete(0));
  const entry = {};
  armTurnNotify(entry, () => { throw new Error('boom'); }, '');
  assert.doesNotThrow(() => noteTurnNotifyFrame(entry, complete(0)));
});

test('preview is capped', () => {
  let got = null;
  const entry = {};
  armTurnNotify(entry, (p) => { got = p; }, '');
  noteTurnNotifyFrame(entry, text('p', 'a'.repeat(500)));
  noteTurnNotifyFrame(entry, complete(0));
  assert.equal(got.length, 200);
});
