import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

// The registry dir must be set before local-sessions is first read.
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hosted-here-'));
process.env.CLAUDE_SESSIONS_DIR = dir;
fs.writeFileSync(
  path.join(dir, '4242.json'),
  JSON.stringify({ pid: 4242, cwd: '/tmp', name: 'here-agent', bridgeSessionId: 'session_01HOSTEDHERE' }),
);

const { isAgentHostedHere } = await import('@/services/rc.service.js');

test('a Claude session in this host registry is local, under either relay prefix', () => {
  assert.equal(isAgentHostedHere('cse_01HOSTEDHERE'), true);
  assert.equal(isAgentHostedHere('session_01HOSTEDHERE'), true);
});

test('a relay-only Claude session is not local', () => {
  assert.equal(isAgentHostedHere('cse_01ELSEWHERE'), false);
  assert.equal(isAgentHostedHere(''), false);
});

test('live harness sessions are local by construction', () => {
  for (const id of ['ocs_agent_ses_1', 'cxs_agent_t1', 'kms_agent_u1', 'vbs_agent_v1']) {
    assert.equal(isAgentHostedHere(id), true, id);
  }
});

test.after(() => fs.rmSync(dir, { recursive: true, force: true }));
