// A live agent that waits on long work sends nothing for minutes. Its turn may only
// be ended for it when the relay says the agent is not working any more.
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';

import { WebSocketServer } from 'ws';

let sessionStatus = 'running';
let asked = 0;
const server = http.createServer((req, res) => {
  res.writeHead(200, { 'content-type': 'application/json' });
  if (/^\/v1\/sessions\/[^/]+$/.test(req.url || '')) {
    asked += 1;
    res.end(JSON.stringify({ session_status: sessionStatus, connection_status: 'connected' }));
    return;
  }
  res.end(JSON.stringify({ data: [], has_more: false, last_id: null, next_cursor: null }));
});
const wss = new WebSocketServer({ server });
// The turn opens with one event, then the socket stays up and silent.
wss.on('connection', (socket) => socket.send(JSON.stringify({ uuid: 'ev-1', type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'waiting' }] } })));

let rc: typeof import('../../../remote-control/rc-client.js');
before(async () => {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  process.env.RC_BASE_URL = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  process.env.RC_ACCOUNTS = JSON.stringify([{ label: 'test', token: 'tok', orgUuid: 'org' }]);
  process.env.RC_EVENTS_CACHE_DIR = mkdtempSync(path.join(os.tmpdir(), 'rc-events-'));
  process.env.RC_STALL_CHECK_MS = '2000';
  process.env.RC_STALL_QUIET_MS = '5000';
  process.env.RC_TURN_FINALIZE_MS = '6000';
  rc = await import('../../../remote-control/rc-client.js');
});
after(() => {
  rc.detachSession('cse_silent');
  for (const client of wss.clients) client.terminate();
  wss.close();
  server.close();
});

test('a silent turn lasts while the relay says the agent works, and ends when it does not', { timeout: 60_000 }, async () => {
  const frames: Array<Record<string, unknown>> = [];
  const socket = {
    readyState: 1,
    send: (raw: unknown) => { frames.push((typeof raw === 'string' ? JSON.parse(raw) : raw) as Record<string, unknown>); },
  };
  const ended = () => frames.some((frame) => frame.kind === 'complete');
  await rc.attachSession('cse_silent', socket, () => []);

  while (asked < 2) await new Promise((resolve) => { setTimeout(resolve, 250); });
  assert.equal(ended(), false, 'still working: the turn stays open');

  sessionStatus = 'idle';
  const until = Date.now() + 20_000;
  while (!ended() && Date.now() < until) await new Promise((resolve) => { setTimeout(resolve, 250); });
  assert.equal(ended(), true, 'not working any more: the turn is ended');
});
