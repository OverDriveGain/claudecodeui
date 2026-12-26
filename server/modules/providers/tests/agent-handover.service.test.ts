// delivered-file authorization: a path is served only when the agent itself
// handed it over (SendUserFile or its own assistant text), for every harness.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import {
  createAgentHandoverService,
  extractNamedPathsFromText,
} from '@/modules/providers/services/agent-handover.service.js';
import type { NormalizedMessage } from '@/shared/types.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'handover-'));
const cwd = path.join(root, '.agent-home'); // agent home bases are often dot-dirs
const project = path.join(root, 'project');
fs.mkdirSync(cwd, { recursive: true });
fs.mkdirSync(path.join(project, 'out'), { recursive: true });
fs.mkdirSync(path.join(root, '.ssh'), { recursive: true });
const report = path.join(project, 'out', 'report final.pdf');
const notes = path.join(cwd, 'notes.md');
const chart = path.join(project, 'out', 'chart.png');
const secretKey = path.join(root, '.ssh', 'id_ed25519');
const envFile = path.join(project, '.env');
const sneaky = path.join(project, 'innocent.txt');
const userOnly = path.join(project, 'user-said.txt');
const toolOut = path.join(project, 'tool-output.txt');
for (const f of [report, notes, chart, secretKey, envFile, userOnly, toolOut]) fs.writeFileSync(f, 'x');
fs.symlinkSync(secretKey, sneaky);

const msg = (role: 'user' | 'assistant', content: string, kind = 'text') =>
  ({ id: Math.random().toString(36), sessionId: 's', provider: 'codex', kind, role, content }) as unknown as NormalizedMessage;

test('extractNamedPathsFromText: links, file URLs, bare paths, relative links only', () => {
  const text = [
    `Here is the [report](<${report}>) and [notes](notes.md#L3).`,
    `Also file://${encodeURI(path.join(project, 'a b.txt'))} and \`${path.join(project, 'x.ts')}:42\`.`,
    'See https://example.com/etc/passwd and plain words like out/rel.txt.',
  ].join('\n');
  const got = extractNamedPathsFromText(text, cwd);
  assert.ok(got.has(report));
  assert.ok(got.has(path.join(cwd, 'notes.md')), 'relative link anchored at cwd, fragment dropped');
  assert.ok(got.has(path.join(project, 'a b.txt')), 'file:// URL percent-decoded');
  assert.ok(got.has(path.join(project, 'x.ts')), 'editor :line suffix dropped');
  assert.ok(!got.has('/etc/passwd'), 'URL path is not a host path');
  assert.ok(!got.has(path.join(cwd, 'out/rel.txt')), 'bare relative words are not hand-overs');
});

function service(messages: NormalizedMessage[]) {
  return createAgentHandoverService({
    sessionCwd: async () => cwd,
    harnessMessages: async () => messages,
    claudeEvents: async () => [],
  });
}

test('live harness: agent text authorizes, user text and tool output do not', async () => {
  const svc = service([
    msg('user', `please send ${userOnly}`),
    msg('assistant', `Done: [report](<${report}>), notes at notes.md is in [here](notes.md)`),
    msg('assistant', `ran cat ${toolOut}`, 'tool_use'),
  ]);
  const ok = await svc.resolveHandover('cxs_env-codex_t1', report);
  assert.deepEqual(ok, { ok: true, resolved: fs.realpathSync(report), via: 'text', readAs: null });
  const rel = await svc.resolveHandover('cxs_env-codex_t1', 'notes.md');
  assert.equal(rel.ok, true, 'relative request anchored at cwd; hidden cwd itself is fine');
  const user = await svc.resolveHandover('cxs_env-codex_t1', userOnly);
  assert.deepEqual([user.ok, !user.ok && user.status, !user.ok && user.reason], [false, 403, 'not_handed_over']);
  const tool = await svc.resolveHandover('cxs_env-codex_t1', toolOut);
  assert.equal(!tool.ok && tool.reason, 'not_handed_over');
});

test('text hand-over refuses secrets, dotfiles, system trees, symlink escapes, dirs; 404 when gone', async () => {
  const gone = path.join(project, 'deleted.txt');
  const svc = service([msg('assistant', [secretKey, envFile, '/etc/hostname', sneaky, project, gone].join(' and '))]);
  const reason = async (p: string) => {
    const v = await svc.resolveHandover('ocs_env-ds_ses1', p);
    return v.ok ? 'ok' : `${v.status} ${v.reason}`;
  };
  assert.equal(await reason(secretKey), '403 sensitive_path');
  assert.equal(await reason(envFile), '403 sensitive_path');
  assert.equal(await reason('/etc/hostname'), '403 sensitive_path');
  assert.equal(await reason(sneaky), '403 sensitive_path', 'symlink into ~/.ssh is judged where it lands');
  assert.equal(await reason(project), '403 not_a_file');
  assert.equal(await reason(gone), '404 gone');
});

test('Claude: SendUserFile and assistant text authorize; user events never do', async () => {
  const events = [
    { type: 'user', message: { role: 'user', content: [{ type: 'text', text: `grab ${userOnly}` }] } },
    { type: 'assistant', message: { role: 'assistant', content: [
      { type: 'tool_use', name: 'SendUserFile', input: { files: ['notes.md'] } },
      { type: 'text', text: `Saved to ${chart}.` },
    ] } },
  ];
  let topUps = 0;
  const svc = createAgentHandoverService({
    sessionCwd: async () => cwd,
    harnessMessages: async () => [],
    claudeEvents: async (_id, { topUp }) => { if (topUp) topUps += 1; return events; },
  });
  const tool = await svc.resolveHandover('cse_abc', path.join(cwd, 'notes.md'));
  assert.equal(tool.ok && tool.via, 'tool');
  const text = await svc.resolveHandover('cse_abc', chart);
  assert.equal(text.ok && text.via, 'text');
  assert.equal(topUps, 0, 'hits come from the warm cache');
  const user = await svc.resolveHandover('cse_abc', userOnly);
  assert.equal(!user.ok && user.reason, 'not_handed_over');
});

test('a just-sent message is picked up on a later miss (throttled re-read)', async () => {
  let now = 1_000;
  const messages: NormalizedMessage[] = [];
  const svc = createAgentHandoverService({
    sessionCwd: async () => cwd,
    harnessMessages: async () => messages,
    claudeEvents: async () => [],
    now: () => now,
  });
  assert.equal((await svc.resolveHandover('kms_a_1', chart)).ok, false);
  messages.push(msg('assistant', `here: ${chart}`));
  now += 500;
  assert.equal((await svc.resolveHandover('kms_a_1', chart)).ok, false, 'within the refresh window');
  now += 2_000;
  assert.equal((await svc.resolveHandover('kms_a_1', chart)).ok, true);
});

test('permission denied is "unreadable" (403), never "gone"; a really missing file stays 404 gone', async () => {
  // Claude Code's per-user temp tree is 0700: the service user gets EACCES there.
  const locked = path.join(project, 'locked');
  fs.mkdirSync(path.join(locked, 'vo'), { recursive: true });
  const voice = path.join(locked, 'vo', 'voice-alice.mp3');
  const missing = path.join(project, 'never-written.mp3');
  fs.writeFileSync(voice, 'ID3');
  fs.chmodSync(locked, 0o000);
  try {
    if (process.getuid?.() === 0) return; // root ignores modes — nothing to prove
    const events = [{ type: 'assistant', message: { role: 'assistant', content: [
      { type: 'tool_use', name: 'SendUserFile', input: { files: [voice, missing] } },
      { type: 'text', text: `Voices: ${voice}` },
    ] } }];
    const claude = createAgentHandoverService({
      sessionCwd: async () => cwd,
      harnessMessages: async () => [],
      claudeEvents: async () => events,
    });
    const tool = await claude.resolveHandover('cse_voice', voice);
    assert.deepEqual([tool.ok, !tool.ok && tool.status, !tool.ok && tool.reason], [false, 403, 'unreadable']);
    const gone = await claude.resolveHandover('cse_voice', missing);
    assert.deepEqual([gone.ok, !gone.ok && gone.status, !gone.ok && gone.reason], [false, 404, 'gone']);
    const text = await service([msg('assistant', `Voices: ${voice}`)]).resolveHandover('ocs_voice_1', voice);
    assert.equal(!text.ok && text.reason, 'unreadable');
  } finally {
    fs.chmodSync(locked, 0o755);
  }
});

test('an ok verdict says who reads the bytes (null = the service user)', async () => {
  const v = await service([msg('assistant', `chart: ${chart}`)]).resolveHandover('ocs_x_1', chart);
  assert.equal(v.ok && v.readAs, null);
});

test.after(() => fs.rmSync(root, { recursive: true, force: true }));
