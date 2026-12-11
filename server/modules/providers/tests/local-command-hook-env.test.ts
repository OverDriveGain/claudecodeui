// The local-command hook's environment: RC_SESSION_ID always, RC_AGENT_LINUX_USER
// only from the requesting account's linux user (the hook delivers into THAT
// user's terminal on a shared host, never another tenant's).
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { runWithUserContext } from '@/modules/mymu/index.js';
import { buildLocalCommandHookEnv } from '@/modules/providers/services/local-command-hook.service.js';
import { createRemoteSessionTypedInputService } from '@/modules/providers/services/remote-session-typed-input.service.js';

test('RC_AGENT_LINUX_USER comes from the request context, and an inherited one is dropped', () => {
  const saved = process.env.RC_AGENT_LINUX_USER;
  process.env.RC_AGENT_LINUX_USER = 'stale-owner';
  try {
    const mapped = runWithUserContext('quotomate-*', () => buildLocalCommandHookEnv('cse_1'), 'quotomate');
    assert.equal(mapped.RC_SESSION_ID, 'cse_1');
    assert.equal(mapped.RC_AGENT_LINUX_USER, 'quotomate');
    // Owner / unmapped account (linuxUser null) and no context at all: unset.
    const owner = runWithUserContext(null, () => buildLocalCommandHookEnv('cse_1'), null);
    assert.equal('RC_AGENT_LINUX_USER' in owner, false);
    assert.equal('RC_AGENT_LINUX_USER' in buildLocalCommandHookEnv('cse_1'), false);
    assert.equal('RC_AGENT_LINUX_USER' in buildLocalCommandHookEnv('cse_1', '  '), false);
  } finally {
    if (saved === undefined) delete process.env.RC_AGENT_LINUX_USER;
    else process.env.RC_AGENT_LINUX_USER = saved;
  }
});

test('a typed send hands the sender\'s linux user to the hook', async () => {
  const seen: Array<string | undefined> = [];
  const service = createRemoteSessionTypedInputService({
    hookPath: () => '/opt/hook.sh',
    getAgentState: async () => ({ title: 'quotomate-marketing', connected: true, running: false }),
    getAgentCwd: async () => '/home/quotomate/kaxtus-agents/quotomate-marketing',
    hasOpenDialog: () => false,
    runHook: async (_hookPath, _args, env) => {
      seen.push(env.RC_AGENT_LINUX_USER);
      return { code: 0, timedOut: false, stderr: '' };
    },
  });
  await runWithUserContext('quotomate-*', () => service.deliverPrompt('cse_1', 'hi'), 'quotomate');
  await runWithUserContext(null, () => service.deliverPrompt('cse_1', 'hi'), null);
  assert.deepEqual(seen, ['quotomate', undefined]);
});
