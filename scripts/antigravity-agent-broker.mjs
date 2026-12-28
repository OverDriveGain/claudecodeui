#!/usr/bin/env node
// antigravity-agent-broker — keeps one Google Antigravity CLI agent alive for MyMu.
//
//   node antigravity-agent-broker.mjs --name <agent> --cwd <dir>
//        [--port 0] [--registry ~/.cloudcli/antigravity-agents]
//        [--agy <path>] [--agy-arg <flag>]...
//        [--mode default|accept-edits|auto|plan]
//
// `--mode` is the agent's permission posture: MyMu sets it on every session it
// opens (default = every risky step asks, and the app shows Allow / Deny).
//
// `agy acp` is an Agent Client Protocol server: newline-delimited JSON-RPC 2.0
// on stdio, protocol version 1. The sessions it has loaded live in that one
// process, and a turn is ONE long `session/prompt` request whose response is
// the end of the turn. A MyMu restart would close the stdio and lose both, so
// this broker owns the stdio instead and outlives MyMu:
//
//   - spawns `agy acp` in the agent's cwd, restarts it with backoff;
//   - does the `initialize` handshake ITSELF, once per agy process, and answers
//     every client's `initialize` from that cached result;
//   - listens on 127.0.0.1:<port> (NDJSON). The first line a client sends must
//     be {"token":"<token>"}; anything else closes the socket. One client at a
//     time: a newly authenticated client replaces the previous one;
//   - proxies JSON-RPC both ways, rewriting client request ids so a replaced
//     client's late responses never reach the new one;
//   - knows which sessions the agy process has loaded and which have a turn
//     running, and reports the end of every turn as a NOTIFICATION
//     (`_mymu/turn_ended`) next to the `session/prompt` response, so a client
//     that connected after the prompt was sent still learns the turn is over;
//   - notifications that arrive while no client is connected are kept (bounded)
//     and delivered, in order, to the next client; agent→client REQUESTS
//     (`session/request_permission`) stay pending and are re-delivered;
//   - answers `_mymu/status` itself (loaded sessions, running turns, child pid);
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

const REPEATABLE = new Set(['agy-arg']);

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 1) {
    const key = argv[i];
    if (!key.startsWith('--')) throw new Error(`unexpected argument: ${key}`);
    const value = argv[i + 1];
    if (value === undefined) throw new Error(`${key} needs a value`);
    const name = key.slice(2);
    if (REPEATABLE.has(name)) (out[name] ||= []).push(value);
    else out[name] = value;
    i += 1;
  }
  return out;
}

let args;
try { args = parseArgs(process.argv.slice(2)); } catch (err) { console.error(err.message); process.exit(2); }
const NAME = args.name;
const CWD = args.cwd ? path.resolve(args.cwd) : null;
if (!NAME || !/^[A-Za-z0-9._-]+$/.test(NAME) || !CWD) {
  console.error('usage: antigravity-agent-broker.mjs --name <agent> --cwd <dir> [--port 0] [--registry <dir>] [--agy <path>] [--agy-arg <flag>]... [--mode default|accept-edits|auto|plan]');
  process.exit(2);
}
const PORT = Number.parseInt(args.port ?? '0', 10);
const REGISTRY = path.resolve(args.registry || path.join(os.homedir(), '.cloudcli', 'antigravity-agents'));
const REG_FILE = path.join(REGISTRY, `${NAME}.json`);
const TOKEN = crypto.randomBytes(32).toString('base64url');
const EXTRA_ARGS = args['agy-arg'] || [];
const MODES = ['default', 'accept-edits', 'auto', 'plan'];
const MODE = args.mode || 'default';
if (!MODES.includes(MODE)) {
  console.error(`--mode must be one of: ${MODES.join(', ')}`);
  process.exit(2);
}

/** `agy` installs to ~/.local/bin, which is not on a service's PATH. */
function resolveAgy() {
  if (args.agy) return args.agy;
  const local = path.join(os.homedir(), '.local', 'bin', 'agy');
  try { fs.accessSync(local, fs.constants.X_OK); return local; } catch { return 'agy'; }
}
const AGY = resolveAgy();

const RESTART_BASE_MS = 1000;
const RESTART_CAP_MS = 30 * 1000;
const STABLE_RUN_MS = 60 * 1000; // a child that lived this long resets the backoff
const AUTH_TIMEOUT_MS = 5000;
const MAX_LINE_BYTES = 64 * 1024 * 1024;
const BACKLOG_MAX_LINES = 5000;
const BACKLOG_MAX_BYTES = 32 * 1024 * 1024;

const log = (...parts) => console.error(`[antigravity-broker ${NAME}]`, ...parts);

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

// ── agy child ────────────────────────────────────────────────────────────────

let child = null;
let childStartedAt = 0;
let restartDelay = RESTART_BASE_MS;
let restartTimer = null;
let shuttingDown = false;

let initResult = null;            // cached `initialize` result of the current child
let initWaiters = [];             // client initialize requests waiting for it
const INIT_ID = 'broker-initialize';

let nextUpstreamId = 1;
// upstream id -> { gen, id, method, sessionId } : which client asked what, under which id.
const upstreamIds = new Map();
// agent→client request id -> raw line, until a client answers it.
const pendingServerRequests = new Map();

const loadedSessions = new Set();  // sessions the current child holds (new / load / resume)
const runningTurns = new Map();    // sessionId -> number of `session/prompt` requests in flight

// Notifications nobody was connected to receive, oldest first.
let backlog = [];
let backlogBytes = 0;
let backlogDropped = 0;

function writeChild(msg) {
  if (!child || !child.stdin.writable) return false;
  child.stdin.write(`${JSON.stringify(msg)}\n`);
  return true;
}

function deliver(line) {
  if (client) { client.write(`${line}\n`); return; }
  backlog.push(line);
  backlogBytes += line.length;
  while (backlog.length > BACKLOG_MAX_LINES || backlogBytes > BACKLOG_MAX_BYTES) {
    backlogBytes -= backlog.shift().length;
    backlogDropped += 1;
  }
}

function turnEnded(sessionId, body) {
  const left = Math.max(0, (runningTurns.get(sessionId) || 0) - 1);
  if (left > 0) runningTurns.set(sessionId, left); else runningTurns.delete(sessionId);
  deliver(JSON.stringify({
    jsonrpc: '2.0',
    method: '_mymu/turn_ended',
    params: { sessionId, remaining: left, ...body },
  }));
}

function startChild() {
  restartTimer = null;
  initResult = null;
  childStartedAt = Date.now();
  log(`starting ${AGY} acp in ${CWD}`);
  // Product telemetry off: this is a hosted agent process.
  const proc = spawn(AGY, ['acp', '--disable-telemetry', ...EXTRA_ARGS], {
    cwd: CWD,
    env: process.env,
    stdio: ['pipe', 'pipe', 'inherit'],
  });
  child = proc;
  proc.stdout.setEncoding('utf8');
  proc.stdout.on('data', lineReader((line) => onChildLine(line)));
  proc.stdin.on('error', () => { /* child died; 'exit' handles it */ });
  proc.on('error', (err) => {
    log(`spawn failed: ${err.message}`);
    // ENOENT never raises 'exit': schedule the retry here.
    if (child === proc && proc.pid === undefined) onChildGone(proc, null, null);
  });
  proc.on('exit', (code, signal) => onChildGone(proc, code, signal));
  writeChild({
    jsonrpc: '2.0',
    id: INIT_ID,
    method: 'initialize',
    params: {
      protocolVersion: 1,
      clientInfo: { name: 'mymu-antigravity-broker', version: '1' },
      // The agent uses its own file and shell tools; MyMu only watches and answers.
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
    },
  });
}

function onChildGone(proc, code, signal) {
  if (child !== proc) return;
  child = null;
  initResult = null;
  // Everything in flight belonged to the dead process.
  upstreamIds.clear();
  pendingServerRequests.clear();
  loadedSessions.clear();
  const wasRunning = [...runningTurns.keys()];
  runningTurns.clear();
  // The client's view of the sessions died with the process: drop it so it
  // reconnects and reads the new state; the turn ends reach it from the backlog.
  if (client) client.destroy();
  client = null;
  for (const sessionId of wasRunning) {
    deliver(JSON.stringify({
      jsonrpc: '2.0',
      method: '_mymu/turn_ended',
      params: { sessionId, remaining: 0, error: { code: -32603, message: 'The Antigravity process stopped while this turn was running.' } },
    }));
  }
  if (shuttingDown) return;
  if (Date.now() - childStartedAt > STABLE_RUN_MS) restartDelay = RESTART_BASE_MS;
  log(`agy exited (code ${code}, signal ${signal}); restarting in ${restartDelay}ms`);
  restartTimer = setTimeout(startChild, restartDelay);
  restartDelay = Math.min(RESTART_CAP_MS, restartDelay * 2);
}

/** Session bookkeeping from the answer to a client request. */
function noteAnswer(origin, msg) {
  const ok = !msg.error;
  switch (origin.method) {
    case 'session/new':
    case 'session/fork':
      if (ok && typeof msg.result?.sessionId === 'string') loadedSessions.add(msg.result.sessionId);
      break;
    case 'session/load':
    case 'session/resume':
      if (ok && origin.sessionId) loadedSessions.add(origin.sessionId);
      break;
    case 'session/close':
      if (origin.sessionId) loadedSessions.delete(origin.sessionId);
      break;
    case 'session/prompt':
      if (origin.sessionId) {
        turnEnded(origin.sessionId, ok
          ? { stopReason: msg.result?.stopReason ?? null, result: msg.result ?? null }
          : { error: msg.error });
      }
      break;
    default:
  }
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
    const waiters = initWaiters;
    initWaiters = [];
    for (const w of waiters) w();
    return;
  }
  if (isResponse(msg)) {
    const origin = upstreamIds.get(msg.id);
    if (!origin) return;
    upstreamIds.delete(msg.id);
    noteAnswer(origin, msg);
    // A replaced client's late answer is dropped, never handed to the new one.
    if (client && origin.gen === clientGen) sendClient({ ...msg, id: origin.id });
    return;
  }
  if (isRequest(msg)) {
    pendingServerRequests.set(msg.id, line);
    if (client) client.write(`${line}\n`);
    return;
  }
  if (isNotification(msg)) deliver(line);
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

function statusResult() {
  return {
    agent: NAME,
    cwd: CWD,
    ready: Boolean(initResult),
    child: child ? { pid: child.pid ?? null, startedAt: new Date(childStartedAt).toISOString() } : null,
    loaded: [...loadedSessions],
    running: [...runningTurns.keys()],
    pendingRequests: pendingServerRequests.size,
    backlogDropped,
  };
}

function onClientMessage(gen, msg) {
  if (gen !== clientGen) return;
  if (isNotification(msg)) {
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
    if (msg.method === '_mymu/status') {
      sendClient({ jsonrpc: '2.0', id: msg.id, result: statusResult() });
      return;
    }
    const sessionId = typeof msg.params?.sessionId === 'string' ? msg.params.sessionId : null;
    const upstreamId = nextUpstreamId;
    nextUpstreamId += 1;
    upstreamIds.set(upstreamId, { gen, id: msg.id, method: msg.method, sessionId });
    if (msg.method === 'session/prompt' && sessionId) {
      runningTurns.set(sessionId, (runningTurns.get(sessionId) || 0) + 1);
    }
    if (!writeChild({ ...msg, id: upstreamId })) {
      upstreamIds.delete(upstreamId);
      const error = { code: -32603, message: 'The Antigravity process is restarting' };
      if (msg.method === 'session/prompt' && sessionId) turnEnded(sessionId, { error });
      sendClient({ jsonrpc: '2.0', id: msg.id, error });
    }
    return;
  }
  if (isResponse(msg)) {
    // An answer to an agent request (a permission decision).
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
  // What happened while nobody was connected, oldest first, then the requests
  // nobody has answered yet (permission prompts opened while MyMu was away, or
  // that the replaced client never answered).
  const missed = backlog;
  backlog = [];
  backlogBytes = 0;
  for (const line of missed) socket.write(`${line}\n`);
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
    mode: MODE,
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
