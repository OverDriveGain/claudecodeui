// "An agent is waiting on you" push (needs_input): the live-agent observer
// (remote-control/needs-input-notify.js) and the orchestrator's mobile alert.
//  - observer: one push per open request, to everyone who opened/drove the
//    session — even after their socket is gone; never for other frames.
//  - alert: kind needs_input, readable body (question / "Run: <cmd>" / file),
//    no collapse id; a turn-complete push keeps its session collapse id.
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  closeConnection,
  initializeDatabase,
  notificationChannelEndpointsDb,
  notificationPreferencesDb,
  userDb,
} from '@/modules/database/index.js';
import {
  noteNeedsInputFrame,
  rememberWatcher,
  setNeedsInputNotifier,
} from '@/remote-control/needs-input-notify.js';

import { notifyNeedsInput, notifyTurnCompleted } from '../services/notification-orchestrator.service.js';
import { UNIFIEDPUSH_CHANNEL } from '../services/unifiedpush.service.js';

test('observer: one notify per open request, to every user who opened or drove the session', async () => {
  const calls: Array<{ userIds: unknown[]; toolName: unknown; requestId: unknown }> = [];
  setNeedsInputNotifier((args: { userIds: unknown[]; toolName: unknown; requestId: unknown }) => { calls.push(args); });
  try {
    const entry: Record<string, unknown> = { writers: new Set([{ userId: 7, send() {} }]) };
    rememberWatcher(entry, { userId: 3 });
    rememberWatcher(entry, { userId: null }); // anonymous writer: nobody to notify
    const frame = { kind: 'permission_request', requestId: 'oc:1', toolName: 'Bash', input: { command: 'ls' }, sessionId: 'ocs_a_s', provider: 'opencode' };
    noteNeedsInputFrame(entry, frame);
    noteNeedsInputFrame(entry, frame); // re-emit / replay of the same request
    noteNeedsInputFrame(entry, { kind: 'text', content: 'hi' });
    (entry.writers as Set<unknown>).clear(); // app backgrounded: socket pruned
    noteNeedsInputFrame(entry, { ...frame, requestId: 'oc:2', toolName: 'AskUserQuestion' });
    await new Promise((r) => setImmediate(r));
    assert.deepEqual(calls.map((c) => [[...c.userIds].sort(), c.toolName, c.requestId]), [
      [[3, 7], 'Bash', 'oc:1'],
      [[3, 7], 'AskUserQuestion', 'oc:2'],
    ]);
  } finally {
    setNeedsInputNotifier(null);
  }
});

test('alert: needs_input carries the question or command, no collapse id', async () => {
  const received: Array<Record<string, unknown>> = [];
  const server = http.createServer((req, res) => {
    let data = '';
    req.on('data', (c) => { data += c; });
    req.on('end', () => { received.push(JSON.parse(data)); res.end(); });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const endpoint = `http://127.0.0.1:${(server.address() as AddressInfo).port}/up`;
  const previous = process.env.DATABASE_PATH;
  const dir = await mkdtemp(path.join(tmpdir(), 'needs-input-'));
  closeConnection();
  process.env.DATABASE_PATH = path.join(dir, 'auth.db');
  await initializeDatabase();
  try {
    const userId = Number(userDb.createUser('ni-tester', 'x').id);
    notificationChannelEndpointsDb.upsertEndpoint({
      userId, channel: UNIFIEDPUSH_CHANNEL, endpointId: endpoint, label: null, metadata: {}, enabled: true,
    });
    const prefs = notificationPreferencesDb.getPreferences(userId);
    notificationPreferencesDb.updatePreferences(userId, { ...prefs, channels: { ...prefs.channels, [UNIFIEDPUSH_CHANNEL]: true } });

    notifyNeedsInput({
      userId, provider: 'kimi', sessionId: 'kms_a_1', projectId: 'remote:kms_a_1', sessionName: 'kimi-agent',
      toolName: 'Shell', toolInput: { command: 'rm -rf build' }, requestId: 'km:a:1',
    });
    notifyNeedsInput({
      userId, provider: 'claude', sessionId: 'cse_x', sessionName: 'env',
      toolName: 'AskUserQuestion', toolInput: { questions: [{ question: 'Deploy to box now?' }] }, requestId: 'rc:9',
    });
    notifyNeedsInput({
      userId, provider: 'codex', sessionId: 'cxs_a_2', sessionName: 'cx',
      toolName: 'Edit', toolInput: { file_path: '/srv/app.ts' }, requestId: 'cx:a:2',
    });
    notifyNeedsInput({
      userId, provider: 'kimi', sessionId: 'kms_a_3', sessionName: 'k',
      toolName: 'Write', toolInput: { action: 'Writing a.txt', display: { kind: 'file_io', path: '/w/a.txt' } }, requestId: 'km:a:3',
    });
    notifyTurnCompleted({ userId, provider: 'kimi', sessionId: 'kms_a_1', sessionName: 'kimi-agent', replyPreview: 'Done.' });
    for (let i = 0; i < 50 && received.length < 5; i += 1) await new Promise((r) => setTimeout(r, 20));

    const byBody = new Map(received.map((r) => [r.body, r]));
    assert.deepEqual(byBody.get('Run: rm -rf build'), {
      title: 'kimi-agent', body: 'Run: rm -rf build', sessionId: 'kms_a_1', projectId: 'remote:kms_a_1',
      collapseId: null, kind: 'needs_input',
    });
    assert.equal(byBody.get('Deploy to box now?')?.kind, 'needs_input');
    assert.equal(byBody.get('Edit: /srv/app.ts')?.kind, 'needs_input');
    assert.equal(byBody.get('Write: /w/a.txt')?.kind, 'needs_input', "Kimi's display.path names the file");
    const done = byBody.get('Done.');
    assert.equal(done?.collapseId, 'kms_a_1', 'turn-complete still collapses per session');
    assert.equal(done?.kind, undefined);
  } finally {
    closeConnection();
    if (previous === undefined) delete process.env.DATABASE_PATH;
    else process.env.DATABASE_PATH = previous;
    await rm(dir, { recursive: true, force: true });
    server.close();
  }
});
