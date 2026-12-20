#!/usr/bin/env node
// vibe-agent-broker — keeps one Mistral Vibe agent alive for MyMu.
//
//   node vibe-agent-broker.mjs --name <agent> --cwd <dir>
//        [--port 0] [--registry ~/.cloudcli/vibe-agents]
//        [--vibe-app-server <path>]
//
// `vibe-app-server` speaks newline-delimited JSON-RPC 2.0 over stdio, and one
// app-server process owns ONE attached root session with no promise of a
// second observer. A MyMu restart would close that stdio and end the agent's
// session, so this broker owns the stdio instead and outlives MyMu:
//
//   - spawns vibe-app-server in the agent's cwd, restarts it with backoff;
//   - does the per-connection initialize/initialized handshake ITSELF, once per
//     app-server process, and answers every client's `initialize` from that
//     cached result (its `initialized` is swallowed);
//   - listens on 127.0.0.1:<port> (NDJSON). The first line a client sends must
//     be {"token":"<token>"}; anything else closes the socket. One client at a
//     time: a newly authenticated client replaces the previous one;
//   - proxies JSON-RPC both ways, rewriting client request ids so a replaced
//     client's late responses never reach the new one;
//   - server→client REQUESTS (callback/call: approvals, questions) that arrive
//     while no client is connected stay pending and are re-delivered to the
//     next client; notifications are dropped (clients recover via session/read);
//   - writes <registry>/<name>.json (0600) with port + token, removed on exit.
//
// Node built-ins only, zero dependencies: it ships next to the agent, not MyMu.

import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';

// ── args ─────────────────────────────────────────────────────────────────────

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 1) {
    const key = argv[i];
    if (!key.startsWith('--')) throw new Error(`unexpected argument: ${key}`);
    const value = argv[i + 1];
    if (value === undefined || value.startsWith('--')) throw new Error(`${key} needs a value`);
    out[key.slice(2)] = value;
    i += 1;
  }
  return out;
}

const args = parseArgs(process.argv.slice(2));
const NAME = args.name;
const CWD = args.cwd ? path.resolve(args.cwd) : null;
if (!NAME || !/^[A-Za-z0-9._-]+$/.test(NAME) || !CWD) {
  console.error('usage: vibe-agent-broker.mjs --name <agent> --cwd <dir> [--port 0] [--registry <dir>] [--vibe-app-server <path>]');
  process.exit(2);
}
const PORT = Number.parseInt(args.port ?? '0', 10);
const REGISTRY = path.resolve(args.registry || path.join(os.homedir(), '.cloudcli', 'vibe-agents'));
const APP_SERVER = args['vibe-app-server'] || 'vibe-app-server';
const REG_FILE = path.join(REGISTRY, `${NAME}.json`);
const TOKEN = crypto.randomBytes(32).toString('base64url');

const RESTART_BASE_MS = 1000;
const RESTART_CAP_MS = 30 * 1000;
const STABLE_RUN_MS = 60 * 1000; // a child that lived this long resets the backoff
const AUTH_TIMEOUT_MS = 5000;
const MAX_LINE_BYTES = 64 * 1024 * 1024;

const log = (...parts) => console.error(`[vibe-broker ${NAME}]`, ...parts);

// ── NDJSON helpers ───────────────────────────────────────────────────────────

/** Feed chunks, get whole lines. Oversized garbage is dropped, never buffered forever. */
function lineReader(onLine) {
  let buf = '';
  return (chunk) => {
    buf += chunk;
    let idx;
    while ((idx = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (line) onLine(line);
    }
    if (buf.length > MAX_LINE_BYTES) buf = '';
  };
}

function parse(line) {
  try {
    const msg = JSON.parse(line);
    return msg && typeof msg === 'object' && !Array.isArray(msg) ? msg : null;
  } catch { return null; }
}

const isRequest = (m) => typeof m.method === 'string' && m.id !== undefined && m.id !== null;
const isNotification = (m) => typeof m.method === 'string' && (m.id === undefined || m.id === null);
const isResponse = (m) => m.method === undefined && m.id !== undefined && ('result' in m || 'error' in m);

// ── app-server child ─────────────────────────────────────────────────────────

let child = null;
let childStartedAt = 0;
let restartDelay = RESTART_BASE_MS;
let restartTimer = null;
let shuttingDown = false;

let initResult = null;            // cached `initialize` result of the current child
let initWaiters = [];             // client initialize requests waiting for it
const INIT_ID = 'broker-initialize';

let nextUpstreamId = 1;
// upstream id -> { gen, id } : which client asked, under which id.
const upstreamIds = new Map();
// server→client request id -> raw line, until a client answers it.
const pendingServerRequests = new Map();

function writeChild(msg) {
  if (!child || !child.stdin.writable) return false;
  child.stdin.write(`${JSON.stringify(msg)}\n`);
  return true;
}

function startChild() {
  restartTimer = null;
  initResult = null;
  childStartedAt = Date.now();
  log(`starting ${APP_SERVER} in ${CWD}`);
  // Product analytics / crash reports off: this is a hosted agent process.
  const proc = spawn(APP_SERVER, ['--disable-external-monitoring'], {
    cwd: CWD,
    env: process.env,
    stdio: ['pipe', 'pipe', 'inherit'],
  });
  child = proc;
  proc.stdout.setEncoding('utf8');
  proc.stdout.on('data', lineReader((line) => onChildLine(line)));
  proc.stdin.on('error', () => { /* child died; 'exit' handles it */ });
  proc.on('error', (err) => log(`spawn failed: ${err.message}`));
  proc.on('exit', (code, signal) => {
    if (child !== proc) return;
    child = null;
    initResult = null;
    // Everything in flight belonged to the dead process.
    upstreamIds.clear();
    pendingServerRequests.clear();
    // The client's attached session died with the process: drop it so it
    // reconnects and re-reads state instead of talking to a fresh, empty server.
    if (client) client.destroy();
    if (shuttingDown) return;
    if (Date.now() - childStartedAt > STABLE_RUN_MS) restartDelay = RESTART_BASE_MS;
    log(`app-server exited (code ${code}, signal ${signal}); restarting in ${restartDelay}ms`);
    restartTimer = setTimeout(startChild, restartDelay);
    restartDelay = Math.min(RESTART_CAP_MS, restartDelay * 2);
  });
  writeChild({
    jsonrpc: '2.0',
    id: INIT_ID,
    method: 'initialize',
    params: {
      clientInfo: { name: 'mymu-vibe-broker', version: '1' },
      // Approvals and questions are answered by the attached MyMu client.
      capabilities: { callbackKinds: ['approval', 'user_input'] },
    },
  });
}

function onChildLine(line) {
  const msg = parse(line);
  if (!msg) return;
  if (isResponse(msg) && msg.id === INIT_ID) {
    if (msg.error) {
      log(`initialize failed: ${JSON.stringify(msg.error)}`);
      child?.kill('SIGTERM'); // restarted with backoff
      return;
    }
    initResult = msg.result;
    writeChild({ jsonrpc: '2.0', method: 'initialized', params: {} });
    const waiters = initWaiters;
    initWaiters = [];
    for (const w of waiters) w();
    return;
  }
  if (isResponse(msg)) {
    const origin = upstreamIds.get(msg.id);
    if (!origin) return;
    upstreamIds.delete(msg.id);
    // A replaced client's late answer is dropped, never handed to the new one.
    if (client && origin.gen === clientGen) sendClient({ ...msg, id: origin.id });
    return;
  }
  if (isRequest(msg)) {
    pendingServerRequests.set(msg.id, line);
    if (client) client.write(`${line}\n`);
    return;
  }
  if (isNotification(msg) && client) client.write(`${line}\n`);
}

// ── the one client ───────────────────────────────────────────────────────────

let client = null;   // authenticated socket
let clientGen = 0;   // bumps on every new authenticated client

function sendClient(msg) {
  if (client) client.write(`${JSON.stringify(msg)}\n`);
}

function tokenMatches(candidate) {
  if (typeof candidate !== 'string') return false;
  // Hash both sides so the compare is constant-time whatever the lengths.
  const a = crypto.createHash('sha256').update(candidate).digest();
  const b = crypto.createHash('sha256').update(TOKEN).digest();
  return crypto.timingSafeEqual(a, b);
}

function onClientMessage(gen, msg) {
  if (gen !== clientGen) return;
  if (isNotification(msg)) {
    if (msg.method === 'initialized') return; // the broker already sent it
    writeChild(msg);
    return;
  }
  if (isRequest(msg)) {
    if (msg.method === 'initialize') {
      const reply = () => {
        if (gen === clientGen) sendClient({ jsonrpc: '2.0', id: msg.id, result: initResult });
      };
      if (initResult) reply(); else initWaiters.push(reply);
      return;
    }
    const upstreamId = nextUpstreamId;
    nextUpstreamId += 1;
    upstreamIds.set(upstreamId, { gen, id: msg.id });
    if (!writeChild({ ...msg, id: upstreamId })) {
      upstreamIds.delete(upstreamId);
      sendClient({ jsonrpc: '2.0', id: msg.id, error: { code: 'internal_error', message: 'vibe-app-server is restarting' } });
    }
    return;
  }
  if (isResponse(msg)) {
    // An answer to a server request (callback/call acknowledgement).
    if (pendingServerRequests.delete(msg.id)) writeChild(msg);
  }
}

function attachClient(socket) {
  if (client && client !== socket) {
    log('new client replaces the previous one');
    client.destroy();
  }
  clientGen += 1;
  client = socket;
  const gen = clientGen;
  socket.on('close', () => { if (client === socket) client = null; });
  // Re-deliver server requests nobody has answered yet (approvals that opened
  // while MyMu was away, or that the replaced client never acknowledged).
  for (const line of pendingServerRequests.values()) socket.write(`${line}\n`);
  return gen;
}

const server = net.createServer((socket) => {
  socket.setEncoding('utf8');
  socket.on('error', () => { /* peer reset */ });
  let gen = null;
  const authTimer = setTimeout(() => socket.destroy(), AUTH_TIMEOUT_MS);
  authTimer.unref();
  socket.on('data', lineReader((line) => {
    if (socket.destroyed) return;
    const msg = parse(line);
    if (gen === null) {
      clearTimeout(authTimer);
      if (!msg || !tokenMatches(msg.token)) {
        socket.destroy();
        return;
      }
      gen = attachClient(socket);
      return;
    }
    if (msg) onClientMessage(gen, msg);
  }));
});

// ── registration ─────────────────────────────────────────────────────────────

function writeRegistration(port) {
  fs.mkdirSync(REGISTRY, { recursive: true, mode: 0o700 });
  const reg = {
    name: NAME,
    port,
    host: '127.0.0.1',
    cwd: CWD,
    user: os.userInfo().username,
    token: TOKEN,
    pid: process.pid,
    startedAt: new Date().toISOString(),
  };
  // Write-then-rename so a reader never sees half a file; 0600 because the
  // token is the only gate on a loopback port any local user can reach.
  const tmp = `${REG_FILE}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(reg, null, 2)}\n`, { mode: 0o600 });
  fs.chmodSync(tmp, 0o600);
  fs.renameSync(tmp, REG_FILE);
}

function removeRegistration() {
  try {
    // Only our own file: a newer broker for the same name may have replaced it.
    const raw = JSON.parse(fs.readFileSync(REG_FILE, 'utf8'));
    if (raw.pid === process.pid) fs.unlinkSync(REG_FILE);
  } catch { /* already gone */ }
}

function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  log(`${signal}: shutting down`);
  removeRegistration();
  if (restartTimer) clearTimeout(restartTimer);
  server.close();
  if (client) client.destroy();
  if (child) {
    const proc = child;
    proc.kill('SIGTERM');
    // vibe-app-server ends on SIGTERM; don't wait forever if it doesn't.
    setTimeout(() => proc.kill('SIGKILL'), 3000).unref();
    proc.on('exit', () => process.exit(0));
  } else {
    process.exit(0);
  }
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('exit', removeRegistration);

server.listen(PORT, '127.0.0.1', () => {
  const { port } = server.address();
  writeRegistration(port);
  log(`listening on 127.0.0.1:${port}, registration ${REG_FILE}`);
  startChild();
});
