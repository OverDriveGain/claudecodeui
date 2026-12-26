import assert from 'node:assert/strict';
import test from 'node:test';

import {
  clearPlaceholderTargets,
  forgetPlaceholderTarget,
  rememberPlaceholderTarget,
  resolvePlaceholderId,
  withPlaceholderAliases,
} from './placeholder-targets.js';

test('a placeholder resolves to the session its first turn created; other ids are untouched', () => {
  clearPlaceholderTargets();
  assert.equal(resolvePlaceholderId('kms_a_none'), 'kms_a_none');
  rememberPlaceholderTarget('kms_a_none', 'kms_a_1234');
  assert.equal(resolvePlaceholderId('kms_a_none'), 'kms_a_1234');
  assert.equal(resolvePlaceholderId('kms_a_1234'), 'kms_a_1234');
  assert.equal(resolvePlaceholderId('kms_b_none'), 'kms_b_none');
  forgetPlaceholderTarget('kms_a_none');
  assert.equal(resolvePlaceholderId('kms_a_none'), 'kms_a_none');
});

test('status rows gain an alias for a known placeholder, never a duplicate', () => {
  clearPlaceholderTargets();
  const rows = [{ id: 'kms_a_1234', running: true }, { id: 'cse_x', running: false }];
  assert.equal(withPlaceholderAliases(rows), rows);
  rememberPlaceholderTarget('kms_a_none', 'kms_a_1234');
  rememberPlaceholderTarget('cxs_gone_none', 'cxs_gone_t1');
  const out = withPlaceholderAliases(rows);
  assert.deepEqual(out.map((r) => r.id), ['kms_a_1234', 'cse_x', 'kms_a_none']);
  assert.equal(out[2].running, true);
  assert.deepEqual(withPlaceholderAliases([...rows, { id: 'kms_a_none', running: false }]).map((r) => r.id),
    ['kms_a_1234', 'cse_x', 'kms_a_none']);
  clearPlaceholderTargets();
});
