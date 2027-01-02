import assert from 'node:assert/strict';
import { test } from 'vitest';

import { liveAgentPlaceholderStem, liveAgentProviderOf, resolveLiveAgentPlaceholder } from './liveAgents';

test('harness comes from the session-id prefix', () => {
  assert.equal(liveAgentProviderOf('kms_a_none'), 'kimi');
  assert.equal(liveAgentProviderOf('cse_01abc'), 'claude');
  assert.equal(liveAgentProviderOf('7f3c-local'), null);
});

test('placeholder ids are recognised per harness', () => {
  assert.equal(liveAgentPlaceholderStem('kms_my-agent_none'), 'kms_my-agent_');
  assert.equal(liveAgentPlaceholderStem('ags_my_agent_none'), 'ags_my_agent_');
  assert.equal(liveAgentProviderOf('ags_my_agent_conv-1'), 'antigravity');
  assert.equal(liveAgentPlaceholderStem('ocs_env-ds_ses_none'), 'ocs_env-ds_ses_');
  assert.equal(liveAgentPlaceholderStem('kms_my-agent_20e377d1'), null);
  assert.equal(liveAgentPlaceholderStem('cse_none'), null, 'relay agents have no placeholder');
  assert.equal(liveAgentPlaceholderStem('kms__none'), null);
});

test('a placeholder follows its agent to the real session', () => {
  const rows = [
    { sessionId: 'kms_a_20e377d1', agentName: 'a' },
    { sessionId: 'cxs_a_0199', agentName: 'a' },
    { sessionId: 'vbs_v_none', agentName: 'v' },
  ];
  assert.equal(resolveLiveAgentPlaceholder('kms_a_none', rows), 'kms_a_20e377d1');
  assert.equal(resolveLiveAgentPlaceholder('vbs_v_none', rows), null, 'still no session');
  assert.equal(resolveLiveAgentPlaceholder('kms_other_none', rows), null);
  // Names sharing a stem: the row's agent name decides, an unnamed tie resolves to nothing.
  const shared = [
    { sessionId: 'kms_a_b_1111', agentName: 'a_b' },
    { sessionId: 'kms_a_2222', agentName: 'a' },
  ];
  assert.equal(resolveLiveAgentPlaceholder('kms_a_none', shared), 'kms_a_2222');
  assert.equal(
    resolveLiveAgentPlaceholder('kms_a_none', shared.map((row) => ({ sessionId: row.sessionId }))),
    null,
  );
});
