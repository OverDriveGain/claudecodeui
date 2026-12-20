// Answering a live Claude agent's tool permission (rc-client resolveRemotePermission),
// against a local mock relay. An Allow that carries no updatedInput (older app
// builds) must run the tool with the input the agent asked with — it used to
// send `{}`, running e.g. Bash with no command. An explicit updatedInput wins.
import assert from 'node:assert/strict';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { mkdtempSync } from 'node:fs';
import { after, before, test } from 'node:test';
import type { AddressInfo } from 'node:net';

import { WebSocketServer, type WebSocket as WsSocket } from 'ws';

const upstreams = new Map<string, WsSocket>();
const responses: Array<Record<string, any>> = [];

const server = http.createServer((req, res) => {
  const url = req.url || '';
  if (req.method === 'POST') {
    req.resume();
    req.on('end', () => { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{}'); });
    return;
  }
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(url.startsWith('/v1/code/sessions')
    ? JSON.stringify({ data: [], next_cursor: null })
    : JSON.stringify({ data: [], has_more: false, last_id: null }));
});

const wss = new WebSocketServer({ server });
wss.on('connection', (socket, req) => {
  const sessionId = /\/ws\/([^/]+)\/subscribe/.exec(req.url || '')?.[1] || '';
  upstreams.set(sessionId, socket);
  socket.on('message', (data) => {
    const m = JSON.parse(data.toString());
    if (m.type === 'control_response') responses.push(m.response);
  });
});

let rc: typeof import('../../../remote-control/rc-client.js');

before(async () => {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  process.env.RC_BASE_URL = `http://127.0.0.1:${port}`;
  process.env.RC_ACCOUNTS = JSON.stringify([{ label: 'test', token: 'tok', orgUuid: 'org' }]);
  process.env.RC_EVENTS_CACHE_DIR = mkdtempSync(path.join(os.tmpdir(), 'rc-perm-events-'));
  rc = await import('../../../remote-control/rc-client.js');
});

after(async () => {
  for (const c of wss.clients) c.terminate();
  wss.close();
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

const tick = (ms = 80) => new Promise((r) => setTimeout(r, ms));

async function askPermission(sessionId: string, requestId: string, input: Record<string, unknown>) {
  const frames: Array<Record<string, any>> = [];
  const writer = { send: (f: Record<string, any>) => { frames.push(f); } };
  await rc.driveRemoteSession({
    ws: writer, sessionId, command: 'go', normalize: () => [],
    images: undefined, model: undefined, onTurnComplete: undefined,
  });
  for (let i = 0; i < 20 && !upstreams.has(sessionId); i += 1) await tick(20);
  upstreams.get(sessionId)!.send(JSON.stringify({
    type: 'control_request', request_id: requestId,
    request: { subtype: 'can_use_tool', tool_name: 'Bash', input },
  }));
  await tick();
  const ask = frames.find((f) => f.kind === 'permission_request');
  assert.ok(ask, 'the GUI is asked');
  return ask!;
}

test('Allow without updatedInput runs the tool with the input it asked for', async () => {
  const sessionId = 'cse_perm_allow';
  try {
    const ask = await askPermission(sessionId, 'req-1', { command: 'ls -la', description: 'list' });
    assert.equal(rc.resolveRemotePermission(ask.requestId, { allow: true }), true);
    await tick();
    const answer = responses.find((r) => r.request_id === 'req-1');
    assert.deepEqual(answer?.response, { behavior: 'allow', updatedInput: { command: 'ls -la', description: 'list' } });
  } finally {
    rc.detachSession(sessionId);
  }
});

test('an explicit updatedInput (edited input / answers) wins', async () => {
  const sessionId = 'cse_perm_edit';
  try {
    const ask = await askPermission(sessionId, 'req-2', { command: 'rm -rf /' });
    rc.resolveRemotePermission(ask.requestId, { allow: true, updatedInput: { command: 'ls' } });
    await tick();
    assert.deepEqual(responses.find((r) => r.request_id === 'req-2')?.response, { behavior: 'allow', updatedInput: { command: 'ls' } });
  } finally {
    rc.detachSession(sessionId);
  }
});
