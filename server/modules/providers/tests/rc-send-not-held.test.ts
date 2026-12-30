// A send to a live agent must never wait on a stalled relay request, and a
// housekeeping event after a turn's result must not look like a new turn.
// Both come from one incident (2026-12-27): the relay sat on a roster request,
// a chat.send awaited it and reached the agent five minutes late, and each
// turn was "finalized" a second time five minutes after it had ended.
import assert from 'node:assert/strict';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { mkdtempSync } from 'node:fs';
import { after, before, test } from 'node:test';
import type { AddressInfo } from 'node:net';

import { WebSocketServer } from 'ws';

let rosterMode: 'ok' | 'stall-body' = 'ok';
let rosterRequests = 0;
const stalled: http.ServerResponse[] = [];
const ROW = {
  id: 'cse_probe',
  title: 'probe',
  worker_status: 'running', // the relay's flag trails; our observed turn end must win
  connection_status: 'connected',
  status: 'active',
  last_event_at: '2026-01-01T00:00:00Z',
};

const relay = http.createServer((req, res) => {
  if ((req.url || '').startsWith('/v1/code/sessions')) {
    rosterRequests++;
    res.writeHead(200, { 'content-type': 'application/json' });
    if (rosterMode === 'stall-body') {
      res.write('{"data":['); // headers and a first chunk, then silence
      stalled.push(res);
      return;
    }
    res.end(JSON.stringify({ data: [ROW], next_cursor: null }));
    return;
  }
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ data: [], has_more: false, last_id: null }));
});
const wss = new WebSocketServer({ server: relay });
wss.on('connection', (socket) => {
  // One short turn, then the `system:init` the CLI writes right after a result.
  socket.send(JSON.stringify({ uuid: 'ev-1', type: 'assistant' }));
  socket.send(JSON.stringify({ uuid: 'ev-2', type: 'result' }));
  socket.send(JSON.stringify({ uuid: 'ev-3', type: 'system', subtype: 'init' }));
  socket.send(JSON.stringify({ uuid: 'ev-4', type: 'rate_limit_event' }));
});

let rcClient: typeof import('../../../remote-control/rc-client.js');
let rcService: typeof import('../../../services/rc.service.js');

before(async () => {
  await new Promise<void>((resolve) => relay.listen(0, '127.0.0.1', resolve));
  process.env.RC_BASE_URL = `http://127.0.0.1:${(relay.address() as AddressInfo).port}`;
  process.env.RC_ACCOUNTS = JSON.stringify([{ label: 'test', token: 'tok', orgUuid: 'org' }]);
  process.env.RC_EVENTS_CACHE_DIR = mkdtempSync(path.join(os.tmpdir(), 'rc-held-events-'));
  process.env.RC_FETCH_TIMEOUT_MS = '2000';
  delete process.env.RC_AGENT_ALLOW;
  delete process.env.RC_AGENT_DENY;
  for (const engine of ['OC', 'CX', 'KM', 'VB', 'AG']) {
    process.env[`${engine}_REGISTRY_DIR`] = mkdtempSync(path.join(os.tmpdir(), `rc-held-${engine}-`));
    process.env[`${engine}_EVENTS_CACHE_DIR`] = mkdtempSync(path.join(os.tmpdir(), `rc-held-${engine}-ev-`));
  }
  rcClient = await import('../../../remote-control/rc-client.js');
  rcService = await import('../../../services/rc.service.js');
});

after(async () => {
  rcClient.detachSession('cse_probe');
  for (const res of stalled) res.destroy();
  wss.close();
  relay.closeAllConnections();
  await new Promise<void>((resolve) => relay.close(() => resolve()));
});

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

test('a system:init after the result does not re-open the turn', async () => {
  const frames: Array<{ kind?: string }> = [];
  await rcClient.attachSession('cse_probe', { send: (f: { kind?: string }) => { frames.push(f); } }, () => []);
  await sleep(400);
  assert.equal(frames.filter((f) => f.kind === 'complete').length, 1, 'the result ended the turn once');
  const row = (await rcClient.listAgents()).find((a: { id: string }) => a.id === 'cse_probe');
  assert.equal(row?.running, false, 'the turn we saw end stays ended');
});

test('callers with a roster in hand are not held by a stalled relay request', async () => {
  const first = await rcService.listRemoteAgents();
  assert.deepEqual(first.map((a) => a.id), ['cse_probe']);

  await sleep(5100); // past the roster TTL: the next call refreshes
  rosterMode = 'stall-body';
  const before = rosterRequests;
  const startedAt = Date.now();
  // What one chat.send does (capture check, title, agent state), plus polls.
  const results = await Promise.all([
    rcService.isAgentCaptureAllowed('cse_probe'),
    rcService.listRemoteAgents(),
    rcService.getRemoteAgentState('cse_probe'),
    rcService.listRemoteAgents(),
    rcService.isAgentCaptureAllowed('cse_probe'),
  ]);
  const waited = Date.now() - startedAt;
  assert.ok(waited < 1900, `answered from the last good roster after ${waited} ms`);
  assert.equal(results[0], true);
  assert.equal(results[2]?.title, 'probe');
  assert.equal(rosterRequests - before, 1, 'one shared refresh, not one per caller');

  // A caller arriving while that refresh is still stuck does not wait again.
  const again = Date.now();
  assert.equal(await rcService.isAgentCaptureAllowed('cse_probe'), true);
  assert.ok(Date.now() - again < 300, 'no second wait behind the same stuck refresh');

  // The stuck request is cut off (2 s, one retry) and the roster recovers.
  rosterMode = 'ok';
  await sleep(4500);
  const fresh = await rcService.listRemoteAgents();
  assert.deepEqual(fresh.map((a) => a.id), ['cse_probe']);
  assert.ok(rosterRequests - before >= 2, 'the refresh was retried after the timeout');
});
