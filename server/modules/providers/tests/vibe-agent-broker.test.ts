// scripts/vibe-agent-broker.mjs against a FAKE vibe-app-server
// (fixtures/fake-vibe-app-server.mjs: NDJSON JSON-RPC on stdio, no model).
//  - registration file: 0600, port + token, removed on SIGTERM.
//  - auth: a wrong first line closes the socket; the right token is accepted.
//  - handshake: the broker initializes once; a client's initialize is answered
//    from the cache and its `initialized` is swallowed.
//  - proxying both ways, with client request ids rewritten so a replaced
//    client's late response never reaches the new one.
//  - server REQUESTS (callback/call) wait for a client and are re-delivered.
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, before, test } from 'node:test';

const here = path.dirname(fileURLToPath(import.meta.url));
const BROKER = path.resolve(here, '../../../../scripts/vibe-agent-broker.mjs');
const FAKE = path.join(here, 'fixtures', 'fake-vibe-app-server.mjs');

type Json = Record<string, any>;

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vb-broker-'));
const registry = path.join(tmp, 'registry');
const cwd = path.join(tmp, 'work');
fs.mkdirSync(cwd);
const regFile = path.join(registry, 'agent-1.json');
let broker: ChildProcess;
let reg: Json;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function waitFor<T>(fn: () => T | null | undefined | false, what: string, ms = 8000): Promise<T> {
  const until = Date.now() + ms;
  for (;;) {
    const v = fn();
    if (v) return v;
    if (Date.now() > until) throw new Error(`timed out waiting for ${what}`);
    await sleep(25);
  }
}

/** A raw NDJSON client: send lines, await matching messages, see close. */
function connect(firstLine: Json) {
  const sock = net.connect({ host: '127.0.0.1', port: reg.port });
  const received: Json[] = [];
  let closed = false;
  let buf = '';
  sock.setEncoding('utf8');
  sock.on('data', (chunk: string) => {
    buf += chunk;
    let idx;
    while ((idx = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, idx);
      buf = buf.slice(idx + 1);
      if (line.trim()) received.push(JSON.parse(line));
    }
  });
  sock.on('close', () => { closed = true; });
  sock.on('error', () => {});
  sock.write(`${JSON.stringify(firstLine)}\n`);
  return {
    sock,
    received,
    isClosed: () => closed,
    send: (msg: Json) => sock.write(`${JSON.stringify({ jsonrpc: '2.0', ...msg })}\n`),
    waitMsg: (pred: (m: Json) => boolean, what: string) => waitFor(() => received.find(pred), what),
    close: () => sock.destroy(),
  };
}

before(async () => {
  broker = spawn(process.execPath, [BROKER, '--name', 'agent-1', '--cwd', cwd, '--registry', registry, '--vibe-app-server', FAKE], {
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  broker.stderr?.resume();
  reg = await waitFor(() => {
    try { return JSON.parse(fs.readFileSync(regFile, 'utf8')); } catch { return null; }
  }, 'registration file');
});

after(() => {
  if (broker.exitCode === null) broker.kill('SIGKILL');
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('registration: owner-only file with port, token and identity', () => {
  assert.equal(fs.statSync(regFile).mode & 0o777, 0o600);
  assert.equal(reg.name, 'agent-1');
  assert.equal(reg.host, '127.0.0.1');
  assert.equal(reg.cwd, cwd);
  assert.equal(reg.user, os.userInfo().username);
  assert.equal(reg.pid, broker.pid);
  assert.ok(Number.isInteger(reg.port) && reg.port > 0);
  assert.match(reg.token, /^[A-Za-z0-9_-]{43}$/, '32 random bytes, base64url');
  assert.ok(!Number.isNaN(Date.parse(reg.startedAt)));
});

test('auth: a wrong token is disconnected without a reply', async () => {
  const bad = connect({ token: 'nope' });
  await waitFor(() => bad.isClosed(), 'socket close');
  assert.equal(bad.received.length, 0);
  const garbage = connect({ hello: 1 });
  await waitFor(() => garbage.isClosed(), 'socket close');
});

test('handshake is cached; requests and notifications proxy both ways', async () => {
  const c = connect({ token: reg.token });
  c.send({ id: 1, method: 'initialize', params: { clientInfo: { name: 't', version: '1' } } });
  const init = await c.waitMsg((m) => m.id === 1, 'initialize reply');
  assert.equal(init.result.serverInfo.name, 'fake-vibe');
  c.send({ method: 'initialized', params: {} });
  c.send({ id: 'two', method: 'fake/echo', params: { x: 1 } });
  const echo = await c.waitMsg((m) => m.id === 'two', 'echo reply');
  assert.deepEqual(echo.result, { params: { x: 1 } }, 'the client sees its own id back');
  c.send({ id: 3, method: 'fake/stats' });
  const stats = await c.waitMsg((m) => m.id === 3, 'stats');
  assert.equal(stats.result.initializeCount, 1, 'only the broker initialized the app-server');
  assert.equal(stats.result.initializedCount, 1, "the client's initialized was swallowed");
  c.send({ id: 4, method: 'fake/notify', params: { n: 7 } });
  const note = await c.waitMsg((m) => m.method === 'fake/note', 'notification');
  assert.deepEqual(note.params, { n: 7 });
  c.close();
});

test('a new client replaces the old one; the old one\'s late reply is dropped', async () => {
  const a = connect({ token: reg.token });
  a.send({ id: 1, method: 'fake/slow', params: { ms: 300, who: 'a' } });
  await sleep(50);
  const b = connect({ token: reg.token });
  await waitFor(() => a.isClosed(), 'old client closed');
  b.send({ id: 1, method: 'fake/echo', params: { who: 'b' } });
  const reply = await b.waitMsg((m) => m.id === 1, 'b reply');
  assert.deepEqual(reply.result, { params: { who: 'b' } });
  await sleep(400);
  assert.equal(b.received.filter((m) => m.id === 1).length, 1, "a's slow reply (same client id) never reached b");
  b.close();
});

test('a server request waits for a client and is re-delivered until answered', async () => {
  const a = connect({ token: reg.token });
  a.send({ id: 1, method: 'fake/callback', params: { callbackId: 'cb-1' } });
  const first = await a.waitMsg((m) => m.method === 'callback/call', 'callback/call');
  a.close(); // gone without answering
  await sleep(100);
  const b = connect({ token: reg.token });
  const again = await b.waitMsg((m) => m.method === 'callback/call', 're-delivered callback/call');
  assert.equal(again.id, first.id);
  assert.equal(again.params.callback.callbackId, 'cb-1');
  b.send({ id: again.id, result: { callbackId: 'cb-1', accepted: true } });
  const answered = await b.waitMsg((m) => m.method === 'fake/answered', 'answer reached the app-server');
  assert.deepEqual(answered.params, { id: first.id, result: { callbackId: 'cb-1', accepted: true } });
  b.close();
  const c = connect({ token: reg.token });
  c.send({ id: 9, method: 'fake/echo' });
  await c.waitMsg((m) => m.id === 9, 'echo');
  assert.ok(!c.received.some((m) => m.method === 'callback/call'), 'an answered request is not re-delivered');
  c.close();
});

test('the app-server is restarted after it dies, and initialized again', async () => {
  const a = connect({ token: reg.token });
  a.send({ id: 1, method: 'fake/stats' });
  const before = await a.waitMsg((m) => m.id === 1, 'stats');
  a.send({ id: 2, method: 'fake/exit' });
  await waitFor(() => a.isClosed(), 'client dropped with the dead app-server');
  // Connecting before the restart (1s backoff) is fine: initialize waits for it.
  const b = connect({ token: reg.token });
  b.send({ id: 1, method: 'initialize', params: { clientInfo: { name: 't', version: '1' } } });
  const init = await b.waitMsg((m) => m.id === 1, 'initialize after restart');
  assert.notEqual(init.result.processId, before.result.pid, 'a fresh app-server process');
  b.send({ id: 2, method: 'fake/stats' });
  const stats = await b.waitMsg((m) => m.id === 2, 'stats after restart');
  assert.equal(stats.result.initializeCount, 1);
  b.close();
});

test('SIGTERM removes the registration and stops the app-server', async () => {
  const c = connect({ token: reg.token });
  c.send({ id: 1, method: 'fake/stats' });
  const { result } = await c.waitMsg((m) => m.id === 1, 'stats');
  c.close();
  broker.kill('SIGTERM');
  await waitFor(() => broker.exitCode !== null, 'broker exit');
  assert.equal(fs.existsSync(regFile), false);
  await waitFor(() => {
    try { process.kill(result.pid, 0); return false; } catch { return true; }
  }, 'app-server gone');
});
