// Remote-control model switching in server/remote-control/rc-client.js, run
// against a local mock relay.
//  - A: getRemoteActiveModel reports what the agent itself last ran (assistant
//    message.model / system init model), and a just-applied pick as 'pending'.
//  - B: setRemoteSessionModel applies a pick NOW as a `set_model` control_request
//    (a typed "/model x" relay message is handed to the model as text by the CLI).
//  - C: driveRemoteSession never switches implicitly to 'default' and applies an
//    explicit pick only once.
import assert from 'node:assert/strict';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { mkdtempSync } from 'node:fs';
import { after, before, beforeEach, test } from 'node:test';
import type { AddressInfo } from 'node:net';

import { WebSocketServer } from 'ws';

type RelayEvent = Record<string, unknown>;
type ControlRequest = { sessionId: string; request: { subtype: string; model?: string } };

const eventsBySession = new Map<string, RelayEvent[]>();
const controlRequests: ControlRequest[] = [];
const sentMessages: Array<{ sessionId: string; body: unknown }> = [];
// How the mock agent answers a set_model: 'confirm' also re-emits init with the
// new model (what the real CLI does), 'silent' answers without re-emitting.
const agentBySession = new Map<string, 'confirm' | 'silent' | 'reject' | 'not-found'>();

const MODEL_IDS: Record<string, string> = {
  opus: 'claude-opus-5-5',
  'opus[1m]': 'claude-opus-5-5',
  sonnet: 'claude-sonnet-5-5',
  haiku: 'claude-haiku-5-5',
};

const server = http.createServer((req, res) => {
  const url = req.url || '';
  if (req.method === 'POST' && /\/v1\/code\/sessions\/[^/]+\/events/.test(url)) {
    const sessionId = /\/v1\/code\/sessions\/([^/]+)\/events/.exec(url)?.[1] || '';
    let raw = '';
    req.on('data', (chunk) => { raw += chunk; });
    req.on('end', () => {
      sentMessages.push({ sessionId, body: JSON.parse(raw || 'null') });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{}');
    });
    return;
  }
  if (url.startsWith('/v1/code/sessions')) {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ data: [], next_cursor: null }));
    return;
  }
  const sessionId = /\/v1\/sessions\/([^/]+)\/events/.exec(url)?.[1] || '';
  const all = eventsBySession.get(sessionId) || [];
  const afterId = new URL(url, 'http://x').searchParams.get('after_id');
  const start = afterId ? all.findIndex((e) => e.uuid === afterId) + 1 : 0;
  const data = all.slice(start);
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ data, has_more: false, last_id: data.at(-1)?.uuid ?? afterId }));
});

const wss = new WebSocketServer({ server });
wss.on('connection', (socket, req) => {
  const sessionId = /\/ws\/([^/]+)\/subscribe/.exec(req.url || '')?.[1] || '';
  const agent = agentBySession.get(sessionId) || 'confirm';
  if (agent === 'not-found') { socket.close(1003, 'not_found'); return; }
  socket.on('message', (data) => {
    const m = JSON.parse(data.toString());
    if (m.type !== 'control_request') return;
    controlRequests.push({ sessionId, request: m.request });
    if (agent === 'reject') {
      socket.send(JSON.stringify({
        type: 'control_response',
        response: { subtype: 'error', request_id: m.request_id, error: 'unknown model' },
      }));
      return;
    }
    if (agent === 'confirm' && m.request.subtype === 'set_model') {
      const list = eventsBySession.get(sessionId) || [];
      list.push({
        uuid: `init-${list.length}`,
        type: 'system',
        subtype: 'init',
        model: MODEL_IDS[m.request.model] || 'claude-opus-5-5',
        created_at: new Date(Date.now() + 50).toISOString(),
      });
      eventsBySession.set(sessionId, list);
    }
    socket.send(JSON.stringify({
      type: 'control_response',
      response: { subtype: 'success', request_id: m.request_id },
    }));
  });
});

let rc: typeof import('../../../remote-control/rc-client.js');

before(async () => {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  process.env.RC_BASE_URL = `http://127.0.0.1:${port}`;
  process.env.RC_ACCOUNTS = JSON.stringify([{ label: 'test', token: 'tok', orgUuid: 'org' }]);
  process.env.RC_EVENTS_CACHE_DIR = mkdtempSync(path.join(os.tmpdir(), 'rc-model-events-'));
  rc = await import('../../../remote-control/rc-client.js');
});

after(async () => {
  wss.close();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

beforeEach(() => {
  controlRequests.length = 0;
  sentMessages.length = 0;
});

const assistant = (uuid: string, model: string, ageMs: number): RelayEvent => ({
  uuid,
  type: 'assistant',
  message: { role: 'assistant', model, content: [{ type: 'text', text: 'hi' }] },
  created_at: new Date(Date.now() - ageMs).toISOString(),
});

// driveRemoteSession's JS signature has no optional markers; fill the unused ones.
const drive = (args: { ws: unknown; sessionId: string; command: string; model?: string; normalize: () => unknown[] }) =>
  rc.driveRemoteSession({ images: undefined, model: undefined, onTurnComplete: undefined, ...args });

function fakeWriter() {
  const frames: Array<{ kind?: string; content?: string; exitCode?: number }> = [];
  return { frames, writer: { send: (frame: { kind?: string }) => { frames.push(frame); } } };
}

test('A: active model is the newest model the agent reported, skipping synthetic rows', async () => {
  eventsBySession.set('cse_reports', [
    assistant('a1', 'claude-sonnet-5-5', 60_000),
    assistant('a2', 'claude-opus-5-5', 30_000),
    assistant('a3', '<synthetic>', 10_000),
  ]);
  assert.deepEqual(await rc.getRemoteActiveModel('cse_reports'), {
    model: 'opus',
    modelId: 'claude-opus-5-5',
    source: 'agent',
  });

  eventsBySession.set('cse_unmapped', [assistant('u1', 'claude-experimental-9', 1000)]);
  assert.deepEqual(await rc.getRemoteActiveModel('cse_unmapped'), {
    model: 'claude-experimental-9',
    modelId: 'claude-experimental-9',
    source: 'agent',
  }, 'an id with no catalogue alias is returned in full');

  eventsBySession.set('cse_1m', [assistant('m1', 'claude-opus-5-5[1m]', 1000)]);
  assert.equal((await rc.getRemoteActiveModel('cse_1m'))?.model, 'opus[1m]', 'the [1m] context variant is kept');

  eventsBySession.set('cse_empty', []);
  assert.equal(await rc.getRemoteActiveModel('cse_empty'), null, 'nothing known → caller falls back');
});

test('B: a pick is applied now as set_model and reads pending until the agent confirms it', async () => {
  eventsBySession.set('cse_silent', [assistant('s1', 'claude-opus-5-5', 30_000)]);
  agentBySession.set('cse_silent', 'silent');
  assert.deepEqual(await rc.setRemoteSessionModel('cse_silent', 'sonnet'), { ok: true });
  assert.deepEqual(controlRequests, [
    { sessionId: 'cse_silent', request: { subtype: 'set_model', model: 'sonnet' } },
  ]);
  assert.equal(sentMessages.length, 0, 'no "/model" text message reaches the agent');
  assert.deepEqual(await rc.getRemoteActiveModel('cse_silent'), {
    model: 'sonnet',
    modelId: null,
    source: 'pending',
  }, 'the older opus report does not override the fresh pick');

  // The real CLI re-emits system/init with the new model right after a switch.
  eventsBySession.set('cse_confirm', [assistant('c1', 'claude-sonnet-5-5', 30_000)]);
  assert.deepEqual(await rc.setRemoteSessionModel('cse_confirm', 'opus[1m]'), { ok: true });
  assert.deepEqual(await rc.getRemoteActiveModel('cse_confirm'), {
    model: 'opus[1m]',
    modelId: 'claude-opus-5-5',
    source: 'agent',
  }, 'a confirmed pick keeps its catalogue value (the [1m] variant survives)');
});

test('B: default is sent as a model-less set_model; failures come back readable', async () => {
  agentBySession.set('cse_default', 'silent');
  assert.deepEqual(await rc.setRemoteSessionModel('cse_default', 'default'), { ok: true });
  assert.deepEqual(controlRequests[0]?.request, { subtype: 'set_model' });
  assert.equal((await rc.getRemoteActiveModel('cse_default'))?.source, 'pending');

  // Once the agent reports, a family-less pick reads as what it actually runs.
  eventsBySession.set('cse_default_confirm', [assistant('dc1', 'claude-haiku-5-5', 30_000)]);
  agentBySession.set('cse_default_confirm', 'confirm');
  assert.deepEqual(await rc.setRemoteSessionModel('cse_default_confirm', 'default'), { ok: true });
  assert.deepEqual(await rc.getRemoteActiveModel('cse_default_confirm'), {
    model: 'opus',
    modelId: 'claude-opus-5-5',
    source: 'agent',
  });

  agentBySession.set('cse_rejects', 'reject');
  const rejected = await rc.setRemoteSessionModel('cse_rejects', 'nope');
  assert.equal(rejected.ok, false);
  assert.equal(rejected.error, 'unknown model');
  assert.equal(await rc.getRemoteActiveModel('cse_rejects'), null, 'a rejected pick is not remembered');

  agentBySession.set('cse_gone', 'not-found');
  const gone = await rc.setRemoteSessionModel('cse_gone', 'opus');
  assert.equal(gone.ok, false);
  assert.equal(gone.notActive, true);
  assert.match(gone.error || '', /offline/);
});

test('C: sends never switch implicitly to default and apply an explicit pick once', async () => {
  const sessionId = 'cse_drive';
  eventsBySession.set(sessionId, [assistant('d1', 'claude-opus-5-5', 30_000)]);
  agentBySession.set(sessionId, 'confirm');
  const { writer } = fakeWriter();
  try {
    await drive({ ws: writer, sessionId, command: 'hello', model: 'default', normalize: () => [] });
    assert.equal(controlRequests.length, 0, 'a fetched "default" echoed back is a no-op');
    assert.equal(sentMessages.length, 1);

    await drive({ ws: writer, sessionId, command: 'switch', model: 'haiku', normalize: () => [] });
    assert.deepEqual(controlRequests.map((c) => c.request), [{ subtype: 'set_model', model: 'haiku' }]);

    await drive({ ws: writer, sessionId, command: 'again', model: 'haiku', normalize: () => [] });
    assert.equal(controlRequests.length, 1, 'an already-applied pick is not re-sent');
    assert.equal(sentMessages.length, 3, 'every message still goes out as text');
    assert.ok(sentMessages.every((m) => !JSON.stringify(m.body).includes('/model')), 'no /model text injected');
  } finally {
    rc.detachSession(sessionId);
  }
});

test('C: a typed "/model x" is applied as set_model, not relayed as text', async () => {
  const sessionId = 'cse_typed';
  eventsBySession.set(sessionId, []);
  agentBySession.set(sessionId, 'confirm');
  const { frames, writer } = fakeWriter();
  try {
    await drive({ ws: writer, sessionId, command: '/model sonnet', normalize: () => [] });
    assert.deepEqual(controlRequests.map((c) => c.request), [{ subtype: 'set_model', model: 'sonnet' }]);
    assert.equal(sentMessages.length, 0, 'the command text never reaches the model');
    assert.ok(frames.some((f) => f.kind === 'system' && /sonnet/.test(f.content || '')), 'switch is acknowledged');
    assert.ok(frames.some((f) => f.kind === 'complete' && f.exitCode === 0), 'the loader is released');
    assert.equal((await rc.getRemoteActiveModel(sessionId))?.model, 'sonnet');
  } finally {
    rc.detachSession(sessionId);
  }
});
