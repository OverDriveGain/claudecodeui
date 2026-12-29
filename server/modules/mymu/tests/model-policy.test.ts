import assert from 'node:assert/strict';
import test from 'node:test';

import { isAgentsOwnModel, isModelBlocked, parseModelDeny } from '@/modules/mymu/model-policy.js';

test('block-list parsing and matching', () => {
  const deny = parseModelDeny('opus, opus[1m]  Fable');
  assert.deepEqual(deny, ['opus', 'opus[1m]', 'fable']);
  assert.equal(isModelBlocked('Opus', deny), true);
  assert.equal(isModelBlocked('sonnet', deny), false);
  assert.equal(isModelBlocked('', deny), false);
  // Combined picks run a blocked model, so they are blocked with it.
  assert.equal(isModelBlocked('best', deny), true);
  assert.equal(isModelBlocked('best', ['fable']), true);
  assert.equal(isModelBlocked('opusplan', ['opus']), true);
  assert.equal(isModelBlocked('opusplan', ['fable']), false);
  assert.equal(isModelBlocked('best', ['haiku']), false);
});

test("the model a live agent already runs is not the user's pick", () => {
  const reported = { model: 'opus', modelId: 'claude-opus-5-5', source: 'agent' };
  // The client echoes the picker value (alias or full id) with a prompt.
  assert.equal(isAgentsOwnModel('opus', reported), true);
  assert.equal(isAgentsOwnModel(' Claude-Opus-5-5 ', reported), true);
  // A different model is a real switch and stays subject to the block-list.
  assert.equal(isAgentsOwnModel('fable', reported), false);
  // A pending pick, an unknown agent, or nothing requested never passes.
  assert.equal(isAgentsOwnModel('opus', { ...reported, source: 'pending' }), false);
  assert.equal(isAgentsOwnModel('opus', { model: null, modelId: null, source: 'unknown' }), false);
  assert.equal(isAgentsOwnModel('opus', null), false);
  assert.equal(isAgentsOwnModel('', reported), false);
});
