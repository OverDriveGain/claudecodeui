import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { createHeldPicks } from './held-picks.js';

const tmpDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'held-picks-'));

test('a held pick survives a restart (a second store over the same dir)', () => {
  const dir = tmpDir();
  const first = createHeldPicks(() => dir);
  first.set('ocs_a_ses_1', { model: 'deepseek/deepseek-v4-flash', at: Date.now() });
  first.set('ocs_b_ses_2', { model: 'opencode/big-pickle', at: Date.now() });
  first.delete('ocs_b_ses_2');

  const afterRestart = createHeldPicks(() => dir);
  assert.equal(afterRestart.get('ocs_a_ses_1')?.model, 'deepseek/deepseek-v4-flash');
  assert.equal(afterRestart.get('ocs_b_ses_2'), undefined, 'an applied/dropped pick stays dropped');
});

test('stale picks expire, a broken file starts empty, a missing dir is created', () => {
  const dir = path.join(tmpDir(), 'nested', 'cache');
  const old = createHeldPicks(() => dir, { now: () => 1_000 });
  old.set('cxs_a_t1', { model: 'gpt-6-luna', at: 1_000 });
  const later = createHeldPicks(() => dir, { now: () => 1_000 + 8 * 24 * 60 * 60 * 1000 });
  assert.equal(later.get('cxs_a_t1'), undefined);

  fs.writeFileSync(path.join(dir, 'held-model-picks.json'), '{not json');
  const broken = createHeldPicks(() => dir);
  assert.equal(broken.get('cxs_a_t1'), undefined);
  broken.set('cxs_a_t1', { model: 'gpt-6-sol', at: Date.now() });
  assert.equal(createHeldPicks(() => dir).get('cxs_a_t1')?.model, 'gpt-6-sol');
});

test('an unwritable location keeps the pick in memory instead of throwing', () => {
  // A regular file where the directory should be: mkdir/write both fail.
  const blocker = path.join(tmpDir(), 'not-a-dir');
  fs.writeFileSync(blocker, '');
  const picks = createHeldPicks(() => path.join(blocker, 'cache'));
  picks.set('kms_a_none', { model: 'kimi-code/k3', at: Date.now() });
  assert.equal(picks.get('kms_a_none')?.model, 'kimi-code/k3');
});
