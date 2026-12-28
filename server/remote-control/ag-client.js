// @ts-nocheck
// ag-client.js — MyMu's live engine for Google Antigravity CLI agents.
//
// Sibling of vb-client.js: same public surface, same frontend contract. It
// attaches to an agent's `agy acp` process through the per-agent broker
// (scripts/antigravity-agent-broker.mjs), which owns the stdio, outlives MyMu
// and writes one registration file per agent into a shared registry dir.
//
// Session id scheme: `ags_<agent>_<session>` where <session> is the agent's
// own ACP session id (its conversation id). An agent with no session yet is
// `ags_<agent>_none`.
//
// Protocol: the Agent Client Protocol, version 1 — newline-delimited JSON-RPC
// 2.0. Checked against agy 1.6.4 (`initialize`: loadSession, session
// capabilities list / load / resume / close / fork, image + audio + embedded
// context prompts, auth methods oauth-personal / gemini-api-key /
// agent-platform; every session call answers -32000 "Authentication required"
// until the agent's Linux user has signed in with `agy login`).
//
// What shapes this engine:
//   - A turn is ONE `session/prompt` request; its response is the end of the
//     turn. The broker turns that response into a `_mymu/turn_ended`
//     notification, so this engine never waits on the request itself and a
//     MyMu restart in the middle of a turn still sees the turn end.
//   - There is no passive "read this session": history comes back only as the
//     `session/update` replay of `session/load`. So this engine keeps its own
//     rows per session (replay first, live updates after) and saves them; the
//     saved rows ARE the history MyMu serves, also while the agent is offline.
//   - Approvals arrive as agent→client `session/request_permission` REQUESTS
//     and are answered with one of the options the agent offered.

import fs from 'fs';
import fsp from 'fs/promises';
import net from 'net';
import path from 'path';
import os from 'os';
import crypto from 'crypto';

import { mappedForeignUsers, cloudcliRegistryForUserSync } from '@/modules/mymu/index.js';
import { recordAgentLimit, recordAgentTodos } from '@/modules/agent-activity/index.js';
import { recordAgentTokenUsage } from '@/modules/agent-tokens/index.js';

import { createNormalizedMessage } from '../shared/utils.js';

import { armTurnNotify, noteTurnNotifyFrame } from './turn-notify.js';
import { noteNeedsInputFrame, rememberWatcher } from './needs-input-notify.js';
import { createHeldPicks } from './held-picks.js';
import { rememberPlaceholderTarget, resolvePlaceholderId } from './placeholder-targets.js';

const AG_PREFIX = 'ags_';
const REGISTRY_DIR = () =>
  process.env.AG_REGISTRY_DIR || path.join(os.homedir(), '.cloudcli', 'antigravity-agents');
const CACHE_DIR = () =>
  process.env.AG_EVENTS_CACHE_DIR || path.join(os.homedir(), '.cache', 'ccui-ag-events');

const AG_RPC_TIMEOUT_MS = 15000;
const AG_LOAD_TIMEOUT_MS = 90 * 1000;
const AG_CONNECT_TIMEOUT_MS = 4000;
const AG_RECONNECT_BASE_MS = 1000;
const AG_RECONNECT_CAP_MS = 30 * 1000;
const AG_CACHE_FLUSH_MS = 2000;
const AG_ROSTER_PAGES = 3;
const REPLAY_BUFFER_MAX = 500;
const MAX_ROWS = 5000;
const WS_OPEN_RAW = 1;
const PROVIDER = 'antigravity';

const ERR_AUTH_REQUIRED = -32000;
const ERR_NOT_FOUND = -32002;

// ── id scheme ────────────────────────────────────────────────────────────────

export function isAgSessionId(id) {
  return typeof id === 'string' && id.startsWith(AG_PREFIX);
}

/** `ags_<agent>_<session>` → { agent, session, tail } (null if malformed). */
export function parseAgId(id) {
  if (!isAgSessionId(id)) return null;
  const rest = id.slice(AG_PREFIX.length);
  const idx = rest.lastIndexOf('_');
  if (idx <= 0 || idx === rest.length - 1) return null;
  const tail = rest.slice(idx + 1);
  return { agent: rest.slice(0, idx), tail, session: tail };
}

/** ACP session id → `ags_<agent>_<session>`. */
export function makeAgId(agentName, acpSessionId) {
  return `${AG_PREFIX}${agentName}_${String(acpSessionId || 'none')}`;
}

// ── registry ─────────────────────────────────────────────────────────────────

function readTokenFile(file) {
  if (typeof file !== 'string' || !file) return null;
  try { return fs.readFileSync(file, 'utf8').trim() || null; } catch { return null; }
}

/** Normalize one registration object into a roster-ready reg (null if invalid). */
function rawToAgReg(raw, fallbackName) {
  if (!raw || typeof raw !== 'object') return null;
  const name = String(raw.name || fallbackName || '').trim();
  const port = Number.parseInt(raw.port, 10);
  if (!name || !Number.isFinite(port)) return null;
  const token = (typeof raw.token === 'string' && raw.token.trim()) || readTokenFile(raw.tokenFile);
  return {
    name,
    port,
    host: typeof raw.host === 'string' && raw.host ? raw.host : '127.0.0.1',
    cwd: typeof raw.cwd === 'string' ? raw.cwd : null,
    user: typeof raw.user === 'string' ? raw.user : null,
    mode: typeof raw.mode === 'string' && raw.mode ? raw.mode : 'default',
    token: token || null,
    startedAt: typeof raw.startedAt === 'string' ? raw.startedAt : null,
  };
}

// Same short cache as the other engines: every lookup would otherwise re-run
// the cross-user (sudo/su) scan.
const REG_CACHE_MS = 3000;
let agRegCache = { at: 0, regs: [] };

/**
 * Every Antigravity registration reachable from this instance: the service
 * user's own ~/.cloudcli/antigravity-agents PLUS each mapped foreign user's.
 * The service user's own entry wins on a name collision.
 * Consumers: rc.service / incoming-files (roster, attachment landing).
 */
export function listAgRegistrations() {
  const now = Date.now();
  if (now - agRegCache.at < REG_CACHE_MS) return agRegCache.regs;

  const byName = new Map();
  const dir = REGISTRY_DIR();
  let names = [];
  try { names = fs.readdirSync(dir).filter((f) => f.endsWith('.json')); } catch { names = []; }
  for (const f of names) {
    try {
      const raw = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
      const reg = rawToAgReg(raw, path.basename(f, '.json'));
      if (reg) byName.set(reg.name, reg);
    } catch { /* skip unreadable/foreign file */ }
  }
  try {
    for (const user of mappedForeignUsers()) {
      for (const raw of cloudcliRegistryForUserSync(user, 'antigravity-agents')) {
        const reg = rawToAgReg(raw);
        if (reg && !byName.has(reg.name)) byName.set(reg.name, reg);
      }
    }
  } catch { /* cross-user scan is best-effort */ }

  agRegCache = { at: now, regs: [...byName.values()] };
  return agRegCache.regs;
}

function registration(agentName) {
  return listAgRegistrations().find((r) => r.name === agentName) || null;
}

export function isAgConfigured() {
  return listAgRegistrations().length > 0;
}

// ── errors ───────────────────────────────────────────────────────────────────

class AgError extends Error {
  constructor(message, code, data) {
    super(message);
    this.code = code;
    this.data = data;
  }
}

const SIGN_IN_HINT = 'The agent is not signed in to Antigravity. Run `agy login` as the agent\'s Linux user, then send again.';

const isAuthError = (err) => err?.code === ERR_AUTH_REQUIRED || /authentication required|not signed in/i.test(err?.message || '');

const isQuotaError = (err) => /quota|rate limit|resource[_ ]exhausted|usage limit|\b429\b/i.test(err?.message || '');

/** Human sentence for a failed call or turn. */
function describeAgError(err) {
  if (isAuthError(err)) return SIGN_IN_HINT;
  if (err?.code === ERR_NOT_FOUND) return 'The agent no longer has this conversation.';
  if (isQuotaError(err)) return `The Antigravity account has reached its usage limit (${err.message}).`;
  return err?.message || String(err);
}

// ── connection (one per agent, NDJSON JSON-RPC through the broker) ──────────

// agentName -> { sock, alive, pending:Map(id -> {resolve,reject,timer}), nextId,
//                sessions:Set<agsId>, loaded:Set<acp id>, prepared:string|null,
//                retries, reconnectTimer, connectPromise, init }
const agConns = new Map();
const rosterErrors = new Map(); // agentName -> message (last probe failure)

function connState(agentName) {
  let s = agConns.get(agentName);
  if (!s) {
    s = {
      sock: null, alive: false, pending: new Map(), nextId: 1, sessions: new Set(),
      loaded: new Set(), prepared: null, retries: 0, reconnectTimer: null, connectPromise: null,
      init: null, signedOut: false,
    };
    agConns.set(agentName, s);
  }
  return s;
}

function failAllPending(state, reason) {
  for (const [, p] of state.pending) {
    clearTimeout(p.timer);
    p.reject(new AgError(reason, 'disconnected'));
  }
  state.pending.clear();
}

function writeLine(state, msg) {
  if (!state.sock || state.sock.destroyed) throw new AgError('antigravity agent connection not open', 'disconnected');
  state.sock.write(`${JSON.stringify(msg)}\n`);
}

/**
 * One JSON-RPC request over the open connection. Rejects AgError(code) on an
 * error reply. `timeout: 0` waits for as long as the connection lives.
 */
function rawRpc(state, method, params, timeout = AG_RPC_TIMEOUT_MS) {
  return new Promise((resolve, reject) => {
    const id = state.nextId;
    state.nextId += 1;
    const timer = timeout > 0 ? setTimeout(() => {
      state.pending.delete(id);
      reject(new AgError(`antigravity ${method} timed out`, 'timeout'));
    }, timeout) : null;
    timer?.unref?.();
    state.pending.set(id, { resolve, reject, timer, method });
    try {
      writeLine(state, { jsonrpc: '2.0', id, method, params: params || {} });
    } catch (err) {
      if (timer) clearTimeout(timer);
      state.pending.delete(id);
      reject(err);
    }
  });
}

function ensureConn(agentName) {
  const state = connState(agentName);
  if (state.alive) return Promise.resolve(state);
  if (state.connectPromise) return state.connectPromise;
  const reg = registration(agentName);
  if (!reg) return Promise.reject(new AgError(`antigravity agent "${agentName}" is not registered on this host`, 'not_registered'));

  state.connectPromise = new Promise((resolve, reject) => {
    const sock = net.connect({ host: reg.host, port: reg.port });
    sock.setEncoding('utf8');
    sock.unref(); // never the reason a process stays up
    let settled = false;
    let buf = '';
    const fail = (err) => {
      if (!settled) { settled = true; state.connectPromise = null; reject(err); }
    };
    const connectTimer = setTimeout(() => {
      fail(new AgError(`antigravity agent "${agentName}" unreachable: connect timed out`, 'unreachable'));
      sock.destroy();
    }, AG_CONNECT_TIMEOUT_MS);
    connectTimer.unref?.();
    sock.on('error', (err) => {
      fail(new AgError(`antigravity agent "${agentName}" unreachable: ${err.message}`, 'unreachable'));
    });
    sock.on('close', () => {
      clearTimeout(connectTimer);
      const wasCurrent = state.sock === sock;
      if (wasCurrent) {
        state.sock = null;
        state.alive = false;
        failAllPending(state, `antigravity agent "${agentName}" connection closed`);
        // Open approvals belonged to this connection; the broker re-delivers
        // the ones still unanswered when we are back.
        dropPermissionsOf(agentName);
      }
      // The broker closes a socket whose token it rejects, before any reply.
      fail(new AgError(`antigravity agent "${agentName}" closed the connection (wrong token or broker restarting)`, 'unreachable'));
      if (wasCurrent || !settled) scheduleReconnect(agentName, state);
    });
    sock.on('data', (chunk) => {
      buf += chunk;
      let idx;
      while ((idx = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (!line) continue;
        let msg;
        try { msg = JSON.parse(line); } catch { continue; }
        try { handleAgMessage(agentName, state, msg); } catch (err) {
          console.warn('[ag] message handling failed', { agent: agentName, error: err?.message });
        }
      }
    });
    sock.on('connect', () => {
      state.sock = sock;
      sock.write(`${JSON.stringify({ token: reg.token || '' })}\n`);
      // The broker answers `initialize` from its cached handshake, then says
      // which sessions the agent process holds and which have a turn running.
      rawRpc(state, 'initialize', {
        protocolVersion: 1,
        clientInfo: { name: 'mymu', version: '1' },
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
      }, AG_CONNECT_TIMEOUT_MS)
        .then((init) => {
          state.init = init;
          return rawRpc(state, '_mymu/status', {}, AG_CONNECT_TIMEOUT_MS);
        })
        .then((status) => {
          clearTimeout(connectTimer);
          adoptBrokerStatus(agentName, state, status);
          state.alive = true;
          state.retries = 0;
          state.connectPromise = null;
          settled = true;
          resolve(state);
        })
        .catch((err) => {
          fail(err);
          sock.destroy();
        });
    });
  });
  return state.connectPromise;
}

function scheduleReconnect(agentName, state) {
  if (state.reconnectTimer) return;
  if (state.sessions.size === 0) return; // nobody watching — reopen lazily on next use
  const delay = Math.min(AG_RECONNECT_CAP_MS, AG_RECONNECT_BASE_MS * 2 ** Math.min(state.retries, 8));
  state.retries += 1;
  state.reconnectTimer = setTimeout(() => {
    state.reconnectTimer = null;
    ensureConn(agentName).catch(() => { /* retried by the next close */ });
  }, delay);
  state.reconnectTimer.unref?.(); // never the reason a process stays up
}

/** One request to an agent, connecting first if needed. */
async function agRpc(agentName, method, params, timeout) {
  const state = await ensureConn(agentName);
  try {
    const result = await rawRpc(state, method, params, timeout);
    if (method.startsWith('session/')) state.signedOut = false;
    return result;
  } catch (err) {
    if (isAuthError(err)) state.signedOut = true;
    throw err;
  }
}

/** What the broker knows that this process may have missed while it was away. */
function adoptBrokerStatus(agentName, state, status) {
  const loaded = Array.isArray(status?.loaded) ? status.loaded.filter((s) => typeof s === 'string') : [];
  const running = new Set(Array.isArray(status?.running) ? status.running : []);
  state.loaded = new Set(loaded);
  if (state.prepared && !state.loaded.has(state.prepared)) state.prepared = null;
  for (const [sessionId, entry] of activeAgSessions) {
    const parsed = parseAgId(sessionId);
    if (!parsed || parsed.agent !== agentName) continue;
    const isRunning = running.has(parsed.session);
    if (entry.turnOpen && !isRunning) closeTurn(sessionId, entry, {}); // ended while we were away, end frame lost
    else if (isRunning) entry.turnOpen = true;
  }
  for (const acpId of running) {
    const entry = sessionEntry(makeAgId(agentName, acpId), { create: true });
    entry.turnOpen = true;
  }
}

// ── rows: the MyMu-side history ──────────────────────────────────────────────
//
// One row per chat item, oldest first:
//   { t: 'user' | 'assistant' | 'thought', id, text, mid? }
//   { t: 'tool', id (toolCallId), title, name, kind, status, input, output }
// Built by the same reducer from a `session/load` replay and from live
// updates, so a live agent and its reloaded transcript look the same.

function cacheFile(agentName, tail) {
  return path.join(CACHE_DIR(), `${agentName}__${tail}.json`);
}

function newestCachedSession(agentName) {
  try {
    const files = fs.readdirSync(CACHE_DIR()).filter((f) => f.startsWith(`${agentName}__`) && f.endsWith('.json'));
    if (files.length === 0) return null;
    files.sort((a, b) => fs.statSync(path.join(CACHE_DIR(), b)).mtimeMs - fs.statSync(path.join(CACHE_DIR(), a)).mtimeMs);
    return files[0].slice(`${agentName}__`.length, -'.json'.length);
  } catch { return null; }
}

async function saveSession(agentName, tail, entry) {
  try {
    await fsp.mkdir(CACHE_DIR(), { recursive: true });
    const tmp = `${cacheFile(agentName, tail)}.${process.pid}.tmp`;
    await fsp.writeFile(tmp, JSON.stringify({
      rows: entry.rows, config: entry.config, usage: entry.usage, title: entry.title, savedAt: Date.now(),
    }));
    await fsp.rename(tmp, cacheFile(agentName, tail));
  } catch { /* cache is best-effort */ }
}

async function loadSaved(agentName, tail) {
  try {
    const raw = JSON.parse(await fsp.readFile(cacheFile(agentName, tail), 'utf8'));
    if (Array.isArray(raw)) return { rows: raw };
    return raw && typeof raw === 'object' && Array.isArray(raw.rows) ? raw : null;
  } catch { return null; }
}

/** Text of one ACP content block (text and embedded text resources; links by name). */
function blockText(block) {
  if (!block || typeof block !== 'object') return '';
  if (block.type === 'text' && typeof block.text === 'string') return block.text;
  if (block.type === 'resource' && typeof block.resource?.text === 'string') return block.resource.text;
  if (block.type === 'resource_link') return `[${block.title || block.name || block.uri || 'file'}]`;
  if (block.type === 'image') return '[image]';
  if (block.type === 'audio') return '[audio]';
  return '';
}

/** Readable text of a tool call's `content` array (text blocks and diffs). */
function toolContentText(content) {
  const parts = [];
  for (const c of Array.isArray(content) ? content : []) {
    if (c?.type === 'content') {
      const text = blockText(c.content);
      if (text) parts.push(text);
    } else if (c?.type === 'diff' && typeof c.path === 'string') {
      parts.push(`${c.oldText == null ? 'Created' : 'Edited'} ${c.path}`);
    }
  }
  return parts.join('\n');
}

const stringify = (value) => {
  if (value === undefined || value === null) return '';
  if (typeof value === 'string') return value;
  try { return JSON.stringify(value, null, 2); } catch { return String(value); }
};

// Rows carry the time this server first saw them, strictly increasing so a
// replayed conversation keeps its order when a client sorts by time.
let lastStampMs = 0;
function stamp() {
  lastStampMs = Math.max(Date.now(), lastStampMs + 1);
  return new Date(lastStampMs).toISOString();
}

const CHUNK_KINDS = {
  user_message_chunk: 'user',
  agent_message_chunk: 'assistant',
  agent_thought_chunk: 'thought',
};

/**
 * Apply one `session/update` payload to `rows` (mutated). Returns what changed:
 *   { row, delta }            text appended to a message row (new or open)
 *   { row, tool: true }       a tool row was added or changed
 *   null                      nothing a chat shows (plan, usage, config, …)
 */
export function applyAgUpdate(rows, update) {
  if (!update || typeof update !== 'object') return null;
  const kind = update.sessionUpdate;
  const role = CHUNK_KINDS[kind];
  if (role) {
    const delta = blockText(update.content);
    if (!delta) return null;
    const mid = typeof update.messageId === 'string' && update.messageId ? update.messageId : null;
    const last = rows[rows.length - 1];
    // Chunks of one message share its messageId; without one, consecutive
    // chunks of the same role are one message.
    if (last && last.t === role && !last.done && (mid ? last.mid === mid : !last.mid)) {
      last.text += delta;
      return { row: last, delta };
    }
    if (last) last.done = true;
    // The agent numbers its steps, and a thought and the reply of one step share
    // that id: the row id adds the role so the two never collide in a client.
    const rowId = !mid ? crypto.randomUUID() : (role === 'assistant' ? mid : `${mid}-${role}`);
    const row = { t: role, id: rowId, ...(mid ? { mid } : {}), text: delta, at: stamp() };
    rows.push(row);
    return { row, delta, isNew: true };
  }
  if (kind === 'tool_call' || kind === 'tool_call_update') {
    const id = typeof update.toolCallId === 'string' ? update.toolCallId : null;
    if (!id) return null;
    let row = null;
    for (let i = rows.length - 1; i >= 0 && !row; i -= 1) {
      if (rows[i].t === 'tool' && rows[i].id === id) row = rows[i];
    }
    const before = row ? row.status : null;
    if (!row) {
      const last = rows[rows.length - 1];
      if (last) last.done = true;
      row = { t: 'tool', id, title: '', name: null, kind: 'other', status: 'pending', input: null, output: '', at: stamp() };
      rows.push(row);
    }
    if (typeof update.title === 'string' && update.title) row.title = update.title;
    if (typeof update.name === 'string' && update.name) row.name = update.name;
    if (typeof update.kind === 'string' && update.kind) row.kind = update.kind;
    if (typeof update.status === 'string' && update.status) row.status = update.status;
    if (update.rawInput !== undefined && update.rawInput !== null) row.input = update.rawInput;
    if (Array.isArray(update.locations) && update.locations.length > 0) row.locations = update.locations;
    const text = Array.isArray(update.content) ? toolContentText(update.content) : '';
    if (text) row.output = text;
    else if (update.rawOutput !== undefined && update.rawOutput !== null && !row.output) row.output = stringify(update.rawOutput);
    return { row, tool: true, statusChanged: (TOOL_STATUS[before] || null) !== (TOOL_STATUS[row.status] || 'running') };
  }
  return null;
}

const TOOL_DONE = new Set(['completed', 'failed', 'cancelled']);
const TOOL_STATUS = { pending: 'running', in_progress: 'running', completed: 'completed', failed: 'failed', cancelled: 'cancelled' };

/** Translate one row into zero or more normalized GUI frames. */
export function translateAgRow(row, sessionId) {
  if (!row || typeof row !== 'object') return [];
  const base = { id: row.id || crypto.randomUUID(), sessionId, provider: PROVIDER, ...(row.at ? { timestamp: row.at } : {}) };
  switch (row.t) {
    case 'user':
      return row.text?.trim() ? [createNormalizedMessage({ ...base, kind: 'text', role: 'user', content: row.text })] : [];
    case 'assistant':
      // A reply that continues after a tool call starts with blank lines.
      return row.text?.trim() ? [createNormalizedMessage({ ...base, kind: 'text', role: 'assistant', content: row.text.replace(/^\s*\n/, '') })] : [];
    case 'thought':
      return row.text?.trim() ? [createNormalizedMessage({ ...base, kind: 'thinking', content: row.text })] : [];
    case 'tool': {
      const input = row.input && typeof row.input === 'object' && !Array.isArray(row.input)
        ? row.input
        : (row.input === null || row.input === undefined ? {} : { input: row.input });
      return [createNormalizedMessage({
        ...base,
        kind: 'tool_use',
        toolName: row.name || row.title || row.kind || 'Tool',
        toolInput: row.title && row.name && !('description' in input) ? { description: row.title, ...input } : input,
        toolId: row.id,
        output: row.output || undefined,
        error: row.status === 'failed' ? (row.output || 'failed') : undefined,
        status: TOOL_STATUS[row.status] || 'running',
        // A finished call carries its result, so a client that derives "still
        // running" from a missing result (the web UI) sees it end.
        ...(TOOL_DONE.has(row.status)
          ? { toolResult: { content: row.output || (row.status === 'cancelled' ? 'Stopped before it finished.' : ''), isError: row.status === 'failed' } }
          : {}),
      })];
    }
    default:
      return [];
  }
}

/** Normalize saved/live rows into GUI messages (history path). */
export function normalizeAgRows(rows, sessionId) {
  const out = [];
  for (const row of Array.isArray(rows) ? rows : []) out.push(...translateAgRow(row, sessionId));
  return out;
}

// ── live sessions: writers, replay ───────────────────────────────────────────

// sessionId(ags_…) -> entry { writers, replayBuffer, turnOpen, rows, rowsReady,
//                             loading:null|[], config, usage, title, dirtyTimer }
const activeAgSessions = new Map();
// requestKey `ag:<agent>:<n>` -> { agent, rpcId, acpSession, options, sessionId }
const pendingAgPermissions = new Map();
let permissionSeq = 0;

function liveWriters(entry) {
  if (!entry) return [];
  if (!entry.writers) entry.writers = new Set();
  for (const w of entry.writers) {
    const raw = w && w.ws;
    if (raw && typeof raw.readyState === 'number' && raw.readyState !== WS_OPEN_RAW) entry.writers.delete(w);
  }
  return [...entry.writers];
}

function fanOut(entry, frame) {
  for (const w of liveWriters(entry)) {
    try { w.send(frame); } catch { /* pruned next emit */ }
  }
}

function pushReplayFrame(entry, frame) {
  if (!entry.replayBuffer) entry.replayBuffer = [];
  entry.replayBuffer.push(frame);
  if (entry.replayBuffer.length > REPLAY_BUFFER_MAX) entry.replayBuffer.shift();
}

function emitFrame(entry, frame) {
  noteTurnNotifyFrame(entry, frame);
  noteNeedsInputFrame(entry, frame);
  pushReplayFrame(entry, frame);
  fanOut(entry, frame);
}

function sessionEntry(sessionId, { create = false } = {}) {
  let entry = activeAgSessions.get(sessionId);
  if (!entry && create) {
    entry = {
      writers: new Set(), replayBuffer: [], turnOpen: false,
      rows: [], rowsReady: false, readyPromise: null, loading: null,
      config: null, usage: null, title: null, dirtyTimer: null, sentTexts: [],
    };
    activeAgSessions.set(sessionId, entry);
  }
  return entry;
}

function markDirty(sessionId) {
  const entry = activeAgSessions.get(sessionId);
  const parsed = parseAgId(sessionId);
  if (!entry || !parsed || parsed.session === 'none' || entry.dirtyTimer) return;
  entry.dirtyTimer = setTimeout(() => {
    entry.dirtyTimer = null;
    // The saved rows first: updates can arrive (from the broker's backlog)
    // before anyone opened this session, and saving only those would drop
    // the conversation that is on disk.
    void ensureRows(sessionId, entry).then(() => {
      if (entry.rows.length > MAX_ROWS) entry.rows.splice(0, entry.rows.length - MAX_ROWS);
      return saveSession(parsed.agent, parsed.tail, entry);
    });
  }, AG_CACHE_FLUSH_MS);
  entry.dirtyTimer.unref?.();
}

/** Rows from disk, once per entry (a row that streamed in meanwhile is kept after them). */
function ensureRows(sessionId, entry) {
  if (entry.rowsReady) return Promise.resolve();
  if (entry.readyPromise) return entry.readyPromise;
  const parsed = parseAgId(sessionId);
  entry.readyPromise = (async () => {
    const saved = parsed && parsed.session !== 'none' ? await loadSaved(parsed.agent, parsed.tail) : null;
    if (saved && !entry.rowsReady) {
      // Rows that streamed in before this read: a tool call that is already
      // saved keeps its saved place and fields and takes what the update added.
      const fresh = new Map(entry.rows.map((r) => [r.id, r]));
      const merged = [];
      for (const row of saved.rows) {
        if (!row) continue;
        const update = fresh.get(row.id);
        if (update) {
          for (const [key, value] of Object.entries(update)) {
            if (value === null || value === '' || key === 'at') continue;
            // More chunks of a message that was already saved continue its text.
            row[key] = key === 'text' && row.t !== 'tool' ? `${row.text || ''}${value}` : value;
          }
          fresh.delete(row.id);
        }
        merged.push(row);
      }
      entry.rows = merged.concat(entry.rows.filter((r) => fresh.has(r.id)));
      if (!entry.config && saved.config) entry.config = saved.config;
      if (!entry.usage && saved.usage) entry.usage = saved.usage;
      if (!entry.title && saved.title) entry.title = saved.title;
      for (const row of saved.rows) if (row) row.done = true;
    }
    entry.rowsReady = true;
    entry.readyPromise = null;
  })();
  return entry.readyPromise;
}

// ── session settings the agent reports (model, thinking level, mode) ────────

/** Adopt `configOptions` / `modes` / `models` from a session answer or update. */
function adoptConfig(entry, source) {
  if (!source || typeof source !== 'object') return;
  const config = entry.config || (entry.config = {});
  if (Array.isArray(source.configOptions)) config.options = source.configOptions;
  if (source.modes && typeof source.modes === 'object') config.modes = source.modes;
  if (source.models && typeof source.models === 'object') config.models = source.models;
}

const optionOf = (config, category) =>
  (Array.isArray(config?.options) ? config.options : []).find((o) => o?.category === category || o?.id === category) || null;

/** Flat `{value, name}` choices of a select option (groups flattened). */
function optionChoices(option) {
  const out = [];
  for (const item of Array.isArray(option?.options) ? option.options : []) {
    if (item && Array.isArray(item.options)) {
      for (const sub of item.options) if (sub && typeof sub.value === 'string') out.push(sub);
    } else if (item && typeof item.value === 'string') out.push(item);
  }
  return out;
}

/** The model a session's settings name, or null. */
function configModel(config) {
  const option = optionOf(config, 'model');
  if (option && typeof option.currentValue === 'string' && option.currentValue) return option.currentValue;
  const legacy = config?.models?.currentModelId;
  return typeof legacy === 'string' && legacy ? legacy : null;
}

function configEffort(config) {
  const option = optionOf(config, 'thought_level');
  return option && typeof option.currentValue === 'string' && option.currentValue ? option.currentValue : null;
}

/** Catalogue rows (value / label / efforts) from a session's settings. */
function configModels(config) {
  const efforts = optionChoices(optionOf(config, 'thought_level')).map((c) => c.value);
  const defaultEffort = configEffort(config);
  const option = optionOf(config, 'model');
  const choices = option
    ? optionChoices(option).map((c) => ({ value: c.value, label: c.name || c.value }))
    : (Array.isArray(config?.models?.availableModels) ? config.models.availableModels : [])
      .filter((m) => typeof m?.modelId === 'string' && m.modelId)
      .map((m) => ({ value: m.modelId, label: m.name || m.modelId }));
  return choices.map((c) => ({ ...c, efforts, defaultEffort }));
}

// The last catalogue each agent reported, so the picker has models before a
// session is open (and while the agent is offline). In memory + one file.
const agentCatalogs = new Map(); // agentName -> config

function catalogFile(agentName) {
  return path.join(CACHE_DIR(), `${agentName}__catalog.json`);
}

function rememberCatalog(agentName, config) {
  if (!config || configModels(config).length === 0) return;
  agentCatalogs.set(agentName, config);
  void (async () => {
    try {
      await fsp.mkdir(CACHE_DIR(), { recursive: true });
      await fsp.writeFile(catalogFile(agentName), JSON.stringify(config));
    } catch { /* best-effort */ }
  })();
}

function knownCatalog(agentName) {
  if (agentCatalogs.has(agentName)) return agentCatalogs.get(agentName);
  try {
    const config = JSON.parse(fs.readFileSync(catalogFile(agentName), 'utf8'));
    agentCatalogs.set(agentName, config);
    return config;
  } catch { return null; }
}

/** Write one session setting; the answer carries every option's new state. */
async function writeConfigOption(parsed, entry, category, value) {
  const option = optionOf(entry.config, category);
  if (option) {
    const result = await agRpc(parsed.agent, 'session/set_config_option', {
      sessionId: parsed.session, configId: option.id, value,
    });
    if (Array.isArray(result?.configOptions)) adoptConfig(entry, result);
    else option.currentValue = value;
  } else if (category === 'model') {
    await agRpc(parsed.agent, 'session/set_model', { sessionId: parsed.session, modelId: value });
    if (entry.config?.models) entry.config.models.currentModelId = value;
  } else if (category === 'mode') {
    await agRpc(parsed.agent, 'session/set_mode', { sessionId: parsed.session, modeId: value });
    if (entry.config?.modes) entry.config.modes.currentModeId = value;
  } else {
    throw new AgError(`The agent offers no "${category}" setting.`, 'unsupported');
  }
  rememberCatalog(parsed.agent, entry.config);
}

/** The mode a session is in, or null when the agent did not say. */
function configMode(config) {
  const option = optionOf(config, 'mode');
  if (option && typeof option.currentValue === 'string') return option.currentValue;
  const legacy = config?.modes?.currentModeId;
  return typeof legacy === 'string' ? legacy : null;
}

/** Put the session in the agent's registered permission mode (launch setting). */
async function applyLaunchMode(parsed, entry) {
  const want = registration(parsed.agent)?.mode || 'default';
  const current = configMode(entry.config);
  if (current === want) return;
  // Unknown current mode + the default wanted: a fresh session already is in it.
  if (current === null && want === 'default') return;
  try {
    await writeConfigOption(parsed, entry, 'mode', want);
  } catch (err) {
    console.warn('[ag] could not set the permission mode', { agent: parsed.agent, mode: want, error: err.message });
  }
}

// ── making a session usable in the agent process ─────────────────────────────

/**
 * Make the agent process hold `parsed.session` (a restart of the process, or a
 * conversation it never opened, needs `session/load`). The load replays the
 * whole conversation, which replaces our saved rows: the agent is the truth.
 */
async function ensureLoaded(sessionId, parsed, entry) {
  const state = await ensureConn(parsed.agent);
  await ensureRows(sessionId, entry);
  const reg = registration(parsed.agent);
  if (state.loaded.has(parsed.session)) {
    // Held by the process, but this server does not know its settings (it
    // restarted before saving them): `session/resume` answers them, no replay.
    if (!entry.config && !entry.resumeTried) {
      entry.resumeTried = true;
      try {
        adoptConfig(entry, await rawRpc(state, 'session/resume', {
          sessionId: parsed.session, cwd: reg?.cwd || os.homedir(), mcpServers: [],
        }, AG_LOAD_TIMEOUT_MS));
        rememberCatalog(parsed.agent, entry.config);
        markDirty(sessionId);
      } catch (err) {
        console.warn('[ag] could not read the session settings', { sessionId, error: err.message });
      }
    }
    return;
  }
  if (entry.loadPromise) { await entry.loadPromise; return; }
  entry.loadPromise = (async () => {
    entry.loading = [];
    try {
      const result = await rawRpc(state, 'session/load', {
        sessionId: parsed.session,
        cwd: reg?.cwd || os.homedir(),
        mcpServers: [],
      }, AG_LOAD_TIMEOUT_MS);
      state.loaded.add(parsed.session);
      state.signedOut = false;
      adoptConfig(entry, result);
      rememberCatalog(parsed.agent, entry.config);
      if (entry.loading.length > 0) {
        for (const row of entry.loading) row.done = true;
        entry.rows = entry.loading;
      }
      await applyLaunchMode(parsed, entry);
      markDirty(sessionId);
    } catch (err) {
      if (isAuthError(err)) state.signedOut = true;
      throw err;
    } finally {
      entry.loading = null;
      entry.loadPromise = null;
    }
  })();
  await entry.loadPromise;
}

/** A new session in the agent's cwd → its ACP id. */
async function createSession(reg) {
  const state = await ensureConn(reg.name);
  let result;
  try {
    result = await rawRpc(state, 'session/new', { cwd: reg.cwd || os.homedir(), mcpServers: [] }, AG_LOAD_TIMEOUT_MS);
  } catch (err) {
    if (isAuthError(err)) state.signedOut = true;
    throw err;
  }
  const acpId = typeof result?.sessionId === 'string' ? result.sessionId : null;
  if (!acpId) return null;
  state.signedOut = false;
  state.loaded.add(acpId);
  const sessionId = makeAgId(reg.name, acpId);
  const entry = sessionEntry(sessionId, { create: true });
  entry.rowsReady = true;
  adoptConfig(entry, result);
  rememberCatalog(reg.name, entry.config);
  await applyLaunchMode(parseAgId(sessionId), entry);
  return acpId;
}

/**
 * The session an agent with none yet will use for its first turn. Opened ahead
 * of that turn too, because a session is the only place the agent says which
 * models it offers.
 */
async function preparedSession(reg) {
  const state = await ensureConn(reg.name);
  if (state.prepared && state.loaded.has(state.prepared)) return state.prepared;
  if (state.preparing) return state.preparing;
  state.preparing = createSession(reg).then((acpId) => {
    state.prepared = acpId;
    return acpId;
  }).finally(() => { state.preparing = null; });
  return state.preparing;
}

// ── incoming message routing ─────────────────────────────────────────────────

function handleAgMessage(agentName, state, msg) {
  if (!msg || typeof msg !== 'object') return;
  // Response to one of ours.
  if (msg.method === undefined && msg.id !== undefined) {
    const p = state.pending.get(msg.id);
    if (!p) return;
    state.pending.delete(msg.id);
    if (p.timer) clearTimeout(p.timer);
    if (msg.error) {
      const e = msg.error;
      p.reject(new AgError(e.message || `antigravity error ${e.code}`, e.code, e.data));
    } else {
      p.resolve(msg.result ?? {});
    }
    return;
  }
  if (typeof msg.method !== 'string') return;
  // Agent → client request.
  if (msg.id !== undefined && msg.id !== null) {
    handleAgentRequest(agentName, state, msg);
    return;
  }
  const params = msg.params && typeof msg.params === 'object' ? msg.params : {};
  if (typeof params.sessionId !== 'string') return;
  const sessionId = makeAgId(agentName, params.sessionId);
  if (msg.method === 'session/update') {
    // Kept for every session, watched or not: there is no other way to read it later.
    handleSessionUpdate(sessionId, sessionEntry(sessionId, { create: true }), params.update);
  } else if (msg.method === '_mymu/turn_ended') {
    const entry = sessionEntry(sessionId, { create: true });
    if (Number(params.remaining) > 0) return; // a steering prompt is still running
    closeTurn(sessionId, entry, params);
  }
}

function handleAgentRequest(agentName, state, msg) {
  const reply = (body) => {
    try { writeLine(state, { jsonrpc: '2.0', id: msg.id, ...body }); } catch { /* closed */ }
  };
  if (msg.method !== 'session/request_permission') {
    // File and terminal access are not advertised, so none is expected.
    reply({ error: { code: -32601, message: `MyMu does not handle ${msg.method}` } });
    return;
  }
  const params = msg.params || {};
  if (typeof params.sessionId !== 'string' || !Array.isArray(params.options)) {
    reply({ error: { code: -32602, message: 'session/request_permission without a session or options' } });
    return;
  }
  openPermission(agentName, msg.id, params);
}

/** Finish the message rows that were streaming: each becomes one whole frame. */
function settleOpenRows(sessionId, entry) {
  for (let i = entry.rows.length - 1; i >= 0; i -= 1) {
    const row = entry.rows[i];
    if (row.t === 'tool') continue;
    if (row.done) break;
    row.done = true;
    if (row.t === 'user') {
      // The agent echoing a prompt MyMu sent itself: the bubble is already there.
      const text = row.text.trim();
      const at = entry.sentTexts.findIndex((sent) => sent === text || (sent && (text.endsWith(sent) || text.startsWith(sent))));
      if (at >= 0) {
        entry.sentTexts.splice(at, 1);
        entry.rows.splice(i, 1);
        continue;
      }
    }
    for (const frame of translateAgRow(row, sessionId)) emitFrame(entry, frame);
  }
}

function handleSessionUpdate(sessionId, entry, update) {
  if (!update || typeof update !== 'object') return;
  // A `session/load` in flight: these are the conversation's past, not a turn.
  if (entry.loading) {
    applyAgUpdate(entry.loading, update);
    adoptSideUpdate(sessionId, entry, update, { replay: true });
    return;
  }
  const kind = update.sessionUpdate;
  if (CHUNK_KINDS[kind]) {
    // A chunk that starts another message closes the one that was streaming.
    const last = entry.rows[entry.rows.length - 1];
    const mid = typeof update.messageId === 'string' && update.messageId ? update.messageId : null;
    const continues = last && last.t === CHUNK_KINDS[kind] && !last.done && (mid ? last.mid === mid : !last.mid);
    if (!continues) settleOpenRows(sessionId, entry);
    const change = applyAgUpdate(entry.rows, update);
    if (!change) return;
    entry.turnOpen = true;
    if (change.row.t === 'assistant') {
      fanOut(entry, createNormalizedMessage({ id: change.row.id, sessionId, provider: PROVIDER, kind: 'stream_delta', content: change.delta }));
    }
    markDirty(sessionId);
    return;
  }
  if (kind === 'tool_call' || kind === 'tool_call_update') {
    settleOpenRows(sessionId, entry);
    const change = applyAgUpdate(entry.rows, update);
    if (!change) return;
    entry.turnOpen = true;
    if (kind === 'tool_call' || change.statusChanged) {
      for (const frame of translateAgRow(change.row, sessionId)) emitFrame(entry, frame);
    }
    markDirty(sessionId);
    return;
  }
  adoptSideUpdate(sessionId, entry, update, { replay: false });
}

/** Updates that are not chat rows: task list, context usage, settings, title. */
function adoptSideUpdate(sessionId, entry, update, { replay }) {
  switch (update.sessionUpdate) {
    case 'plan':
      if (Array.isArray(update.entries)) {
        recordAgentTodos(sessionId, update.entries.map((e) => ({ text: String(e?.content ?? ''), status: String(e?.status ?? '') })));
      }
      return;
    case 'usage_update': {
      const used = Number(update.used);
      const size = Number(update.size);
      if (!Number.isFinite(used)) return;
      entry.usage = { used, size: Number.isFinite(size) && size > 0 ? size : null };
      recordAgentTokenUsage(sessionId, { usedTokens: used, contextWindow: entry.usage.size });
      if (!replay) markDirty(sessionId);
      return;
    }
    case 'config_option_update':
      adoptConfig(entry, update);
      rememberCatalog(parseAgId(sessionId)?.agent, entry.config);
      return;
    case 'current_mode_update':
      if (typeof update.currentModeId === 'string') {
        const config = entry.config || (entry.config = {});
        const option = optionOf(config, 'mode');
        if (option) option.currentValue = update.currentModeId;
        config.modes = { ...(config.modes || {}), currentModeId: update.currentModeId };
      }
      return;
    case 'session_info_update':
      if (typeof update.title === 'string') entry.title = update.title;
      return;
    default:
      // available_commands_update, notices, … — no GUI shape.
  }
}

const STOP_REASON_NOTES = {
  max_tokens: 'The reply was cut off: the model reached its output limit.',
  max_turn_requests: 'The agent stopped: it reached its limit of model requests for one turn.',
  refusal: 'The model declined to continue this turn.',
};

/** The turn is over (`_mymu/turn_ended`, or the broker says nothing runs any more). */
function closeTurn(sessionId, entry, params) {
  settleOpenRows(sessionId, entry);
  // Tool calls the agent never finished reporting are over too.
  for (const row of entry.rows) {
    if (row.t === 'tool' && (row.status === 'pending' || row.status === 'in_progress')) {
      row.status = params?.error || params?.stopReason === 'cancelled' ? 'cancelled' : 'completed';
      for (const frame of translateAgRow(row, sessionId)) emitFrame(entry, frame);
    }
  }
  dropPermissionsOf(parseAgId(sessionId)?.agent, sessionId);
  markDirty(sessionId);
  const wasOpen = entry.turnOpen;
  entry.turnOpen = false;
  entry.sentTexts = [];
  const error = params?.error || null;
  const stopReason = params?.stopReason || null;
  if (error) {
    if (isQuotaError(error)) {
      recordAgentLimit(sessionId, { kind: 'usage' });
      emitFrame(entry, createNormalizedMessage({ kind: 'status', sendState: 'failed', reason: 'usage_limit', sessionId, provider: PROVIDER }));
    }
    emitFrame(entry, createNormalizedMessage({ kind: 'error', sessionId, provider: PROVIDER, content: describeAgError(error) }));
  } else if (stopReason && stopReason !== 'cancelled') {
    recordAgentLimit(sessionId, null);
    if (STOP_REASON_NOTES[stopReason]) {
      emitFrame(entry, createNormalizedMessage({ kind: 'error', sessionId, provider: PROVIDER, content: STOP_REASON_NOTES[stopReason] }));
    }
  }
  if (!wasOpen && !error) return; // already closed (a repeat)
  emitFrame(entry, createNormalizedMessage({
    kind: 'complete', exitCode: error ? 1 : 0, sessionId, provider: PROVIDER,
    ...(stopReason === 'cancelled' ? { aborted: true } : {}),
  }));
  // The turn is over: nothing to replay, and a stale `complete` must never
  // reach the next send's writer (it would end that turn's loader at once).
  entry.replayBuffer = [];
}

// ── approvals ────────────────────────────────────────────────────────────────

function permissionFrame(requestId, sessionId, params) {
  const call = params.toolCall && typeof params.toolCall === 'object' ? params.toolCall : {};
  const raw = call.rawInput;
  const input = raw && typeof raw === 'object' && !Array.isArray(raw) ? { ...raw } : (raw === undefined || raw === null ? {} : { input: raw });
  if (call.title && !('description' in input)) input.description = call.title;
  const detail = toolContentText(call.content);
  if (detail && !('details' in input)) input.details = detail;
  return createNormalizedMessage({
    kind: 'permission_request', requestId,
    toolName: call.name || call.title || call.kind || 'tool',
    input, sessionId, provider: PROVIDER,
  });
}

/** A `session/request_permission` arrived (or was re-delivered): surface it once. */
function openPermission(agentName, rpcId, params) {
  for (const pending of pendingAgPermissions.values()) {
    if (pending.agent === agentName && pending.rpcId === rpcId) return; // re-delivery
  }
  permissionSeq += 1;
  const requestId = `ag:${agentName}:${permissionSeq}`;
  const sessionId = makeAgId(agentName, params.sessionId);
  pendingAgPermissions.set(requestId, {
    agent: agentName, rpcId, acpSession: params.sessionId, options: params.options, sessionId,
  });
  // Kept in the replay buffer even with nobody watching: the next viewer sees
  // it; until then the agent waits.
  const entry = sessionEntry(sessionId, { create: true });
  entry.turnOpen = true;
  settleOpenRows(sessionId, entry);
  emitFrame(entry, permissionFrame(requestId, sessionId, params));
}

/** Forget open approvals (connection lost / turn over) and take them off screen. */
function dropPermissionsOf(agentName, onlySessionId = null) {
  if (!agentName) return;
  for (const [requestId, pending] of pendingAgPermissions) {
    if (pending.agent !== agentName) continue;
    if (onlySessionId && pending.sessionId !== onlySessionId) continue;
    pendingAgPermissions.delete(requestId);
    const entry = activeAgSessions.get(pending.sessionId);
    if (!entry) continue;
    entry.replayBuffer = (entry.replayBuffer || []).filter((f) => f?.requestId !== requestId);
    fanOut(entry, createNormalizedMessage({ kind: 'permission_cancelled', requestId, sessionId: pending.sessionId, provider: PROVIDER }));
  }
}

/** The option to answer with (only offered ones are valid), or null = cancel. */
function pickOption(options, decision) {
  const byKind = (kind) => options.find((o) => o?.kind === kind) || null;
  if (decision?.allow) {
    return (decision?.rememberEntry && byKind('allow_always')) || byKind('allow_once') || byKind('allow_always');
  }
  return byKind('reject_once') || byKind('reject_always');
}

/**
 * Answer an approval. Returns false when the id isn't an Antigravity prompt.
 * Consumer: server/index.ts relay mux (resolveRemotePermission).
 */
export function resolveAgPermission(requestId, decision) {
  if (typeof requestId !== 'string' || !requestId.startsWith('ag:')) return false;
  const pending = pendingAgPermissions.get(requestId);
  if (!pending) return true; // ours but already answered/expired — swallow
  pendingAgPermissions.delete(requestId);
  // `decision.cancelled` (a stopped turn) is the protocol's own "cancelled", not a refusal.
  const option = decision?.cancelled ? null : pickOption(pending.options, decision);
  const outcome = option ? { outcome: 'selected', optionId: option.optionId } : { outcome: 'cancelled' };
  const state = agConns.get(pending.agent);
  try {
    writeLine(state, { jsonrpc: '2.0', id: pending.rpcId, result: { outcome } });
  } catch (err) {
    console.warn('[ag] answer failed', { requestId, error: err.message });
  }
  const entry = activeAgSessions.get(pending.sessionId);
  if (entry) {
    entry.replayBuffer = (entry.replayBuffer || []).filter((f) => f?.requestId !== requestId);
    fanOut(entry, createNormalizedMessage({
      kind: 'permission_cancelled', requestId, sessionId: pending.sessionId, provider: PROVIDER,
    }));
  }
  return true;
}

// ── roster ───────────────────────────────────────────────────────────────────

export function getAgAccountErrors() {
  return [...rosterErrors.entries()].map(([label, message]) => ({ label: `antigravity:${label}`, status: 0, message }));
}

/** The agent's conversations in its cwd, newest first. */
async function listAgentSessions(reg) {
  let sessions = [];
  let cursor = null;
  for (let page = 0; page < AG_ROSTER_PAGES; page += 1) {
    const data = await agRpc(reg.name, 'session/list', { ...(reg.cwd ? { cwd: reg.cwd } : {}), ...(cursor ? { cursor } : {}) });
    sessions = sessions.concat(Array.isArray(data?.sessions) ? data.sessions : []);
    cursor = typeof data?.nextCursor === 'string' && data.nextCursor ? data.nextCursor : null;
    if (!cursor) break;
  }
  const stamp = (s) => Date.parse(s?.updatedAt || '') || 0;
  return sessions
    .filter((s) => s && typeof s.sessionId === 'string' && (!reg.cwd || !s.cwd || s.cwd === reg.cwd))
    .sort((a, b) => stamp(b) - stamp(a));
}

/**
 * One roster row per registered agent, shaped like rc-client's listAgents rows.
 * The leaf is the session with a turn running, else the most recently updated
 * one; an agent that can't be reached (or isn't signed in) falls back to the
 * newest saved session so its history stays reachable.
 * Consumer: rc.service listRemoteAgents.
 */
export async function listAgAgents() {
  const rows = [];
  for (const reg of listAgRegistrations()) {
    const fallback = (connected) => ({
      id: makeAgId(reg.name, newestCachedSession(reg.name) || 'none'),
      title: reg.name,
      connected,
      active: connected,
      running: false,
      repo: reg.cwd,
      lastEventAt: reg.startedAt || undefined,
      provider: PROVIDER,
    });
    try {
      const state = await ensureConn(reg.name);
      let sessions;
      try {
        sessions = await listAgentSessions(reg);
      } catch (err) {
        if (!isAuthError(err)) throw err;
        // The broker runs but the agent's Linux user has not signed in.
        rosterErrors.set(reg.name, SIGN_IN_HINT);
        rows.push(fallback(true));
        continue;
      }
      rosterErrors.delete(reg.name);
      const openTurn = (acpId) => Boolean(activeAgSessions.get(makeAgId(reg.name, acpId))?.turnOpen);
      const awaitingOf = (acpId) => [...pendingAgPermissions.values()].some((p) => p.agent === reg.name && p.acpSession === acpId);
      // An agent with no conversation gets one opened now, so it is listed
      // under a real id from the start: a client then never has to follow a
      // placeholder to the session its first message created.
      if (sessions.length === 0 && !state.prepared) {
        try { await preparedSession(reg); } catch { /* listed as `…_none`; the first send opens it */ }
      }
      // A session opened ahead of its first turn isn't listed by the agent yet.
      if (state.prepared && !sessions.some((s) => s.sessionId === state.prepared)) {
        sessions.unshift({ sessionId: state.prepared, cwd: reg.cwd });
      }
      const leaf = sessions.find((s) => openTurn(s.sessionId)) || sessions[0] || null;
      const awaiting = Boolean(leaf && awaitingOf(leaf.sessionId));
      rows.push({
        id: makeAgId(reg.name, leaf ? leaf.sessionId : 'none'),
        title: reg.name,
        connected: true,
        active: true,
        running: Boolean(leaf && (openTurn(leaf.sessionId) || awaiting)),
        awaiting,
        repo: reg.cwd || leaf?.cwd || null,
        lastEventAt: leaf?.updatedAt || reg.startedAt || undefined,
        account: undefined,
        provider: PROVIDER,
      });
    } catch (err) {
      rosterErrors.set(reg.name, err?.message || String(err));
      rows.push(fallback(false));
    }
  }
  return rows;
}

/** Consumer: rc.service getRemoteAgentCwd. */
export async function getAgSessionCwd(requestedId) {
  const parsed = parseAgId(resolvePlaceholderId(requestedId));
  if (!parsed) return null;
  return registration(parsed.agent)?.cwd || null;
}

/**
 * Full history rows for a session: what this server has seen and saved; a
 * conversation it has never seen is loaded from the agent (the load replays
 * it). Consumer: providers sessions.service (history route).
 */
export async function getAgSessionRows(requestedId) {
  const sessionId = resolvePlaceholderId(requestedId);
  const parsed = parseAgId(sessionId);
  if (!parsed || parsed.session === 'none') return [];
  const entry = sessionEntry(sessionId, { create: true });
  await ensureRows(sessionId, entry);
  if (entry.rows.length === 0 && registration(parsed.agent)) {
    try { await ensureLoaded(sessionId, parsed, entry); } catch { /* offline or signed out: nothing to show */ }
  }
  return entry.rows;
}

/**
 * Context tokens in use for a session, as the agent last reported them
 * (`usage_update`); null fields when it has not. Consumer: rc.service (roster
 * token figure).
 */
export async function getAgTokenUsage(requestedId) {
  const sessionId = resolvePlaceholderId(requestedId);
  const parsed = parseAgId(sessionId);
  if (!parsed || parsed.session === 'none') return null;
  const entry = sessionEntry(sessionId, { create: true });
  await ensureRows(sessionId, entry);
  return entry.usage ? { usedTokens: entry.usage.used, contextWindow: entry.usage.size ?? null } : null;
}

// ── public engine surface (mirrors vb-client) ────────────────────────────────

/**
 * Attach the GUI writer to a session's live stream and replay the open turn's
 * frames. Consumer: ag-channel (subscribe + drive).
 */
export async function attachAgSession(sessionId, ws) {
  const parsed = parseAgId(sessionId);
  if (!parsed) throw new Error(`not an antigravity session id: ${sessionId}`);
  const entry = sessionEntry(sessionId, { create: true });
  if (ws) {
    for (const w of entry.writers) {
      if (w.ws && ws.ws && w.ws === ws.ws) entry.writers.delete(w);
    }
    entry.writers.add(ws);
    rememberWatcher(entry, ws);
  }
  connState(parsed.agent).sessions.add(sessionId);
  // Connecting makes the broker hand over what happened while nobody watched,
  // approvals nobody answered included.
  try { await ensureConn(parsed.agent); } catch { /* offline: saved history */ }
  if (ws && entry.replayBuffer) {
    for (const frame of entry.replayBuffer) {
      try { ws.send(frame); } catch { break; }
    }
  }
}

// ── active model ─────────────────────────────────────────────────────────────

/** Composer picks not yet taken by a session. */
const pickedAgModels = createHeldPicks(CACHE_DIR);

function heldPickAg(sessionId) {
  return pickedAgModels.get(sessionId) || pickedAgModels.get(resolvePlaceholderId(sessionId)) || null;
}
function dropHeldPickAg(sessionId) {
  pickedAgModels.delete(sessionId);
  pickedAgModels.delete(resolvePlaceholderId(sessionId));
}

/**
 * Which model a live Antigravity agent runs, for GET active-model: the model
 * the session's own settings name. A pick the session has not taken yet reads
 * 'pending'. Never a catalogue guess: null when nothing is known.
 * Consumer: providers live-harness / provider-models services.
 * @returns {Promise<{ model: string, modelId: string | null, source: 'agent' | 'pending' } | null>}
 */
export async function getAgActiveModel(requestedId) {
  const sessionId = resolvePlaceholderId(requestedId);
  const parsed = parseAgId(sessionId);
  if (!parsed || !registration(parsed.agent)) return null;
  const picked = pickedAgModels.get(sessionId) || null;
  let seen = null;
  if (parsed.session !== 'none') {
    const entry = sessionEntry(sessionId, { create: true });
    await ensureRows(sessionId, entry);
    seen = configModel(entry.config);
  } else {
    // No session yet: the one opened ahead of the first turn is what will run.
    const prepared = agConns.get(parsed.agent)?.prepared;
    seen = prepared ? configModel(activeAgSessions.get(makeAgId(parsed.agent, prepared))?.config) : null;
  }
  if (picked && picked.model !== seen) return { model: picked.model, modelId: null, source: 'pending' };
  if (picked) pickedAgModels.delete(sessionId);
  return seen ? { model: seen, modelId: seen, source: 'agent' } : null;
}

/**
 * Write a composer pick to the session ('default' only drops a held pick). A
 * session the agent cannot open right now keeps the pick for its next turn and
 * reads 'pending' until then.
 * Consumer: providers live-harness / provider-models services.
 */
export async function setAgSessionModel(requestedId, model) {
  const sessionId = resolvePlaceholderId(requestedId);
  const parsed = parseAgId(sessionId);
  if (!parsed) return { ok: false, error: 'Not an Antigravity agent session.' };
  if (!model || model === 'default') {
    pickedAgModels.delete(sessionId);
    return { ok: true, applied: false };
  }
  const entry = parsed.session === 'none' ? null : sessionEntry(sessionId, { create: true });
  // A conversation the agent process does not hold yet is opened for the
  // write; when that is not possible now (agent offline, signed out), the
  // pick waits for the conversation's next turn.
  if (entry) {
    try { await ensureLoaded(sessionId, parsed, entry); } catch { /* held below */ }
  }
  if (!entry || !agConns.get(parsed.agent)?.loaded.has(parsed.session)) {
    pickedAgModels.set(sessionId, { model, at: Date.now() });
    return { ok: true, applied: false };
  }
  try {
    await writeConfigOption(parsed, entry, 'model', model);
  } catch (err) {
    console.warn('[ag] model switch failed', { sessionId, error: err.message });
    return { ok: false, error: `The Antigravity agent did not accept the model: ${describeAgError(err)}` };
  }
  markDirty(sessionId);
  return { ok: true, applied: true };
}

/**
 * Models the agent offers. Antigravity only says so inside a session, so this
 * answers from the newest session settings the agent reported and, when there
 * are none yet, opens the session the agent's first turn will use.
 * Consumer: providers live-harness service (model picker, auth status).
 */
export async function listAgModels(agentName) {
  const reg = agentName ? registration(agentName) : listAgRegistrations()[0];
  if (!reg) return [];
  const state = agConns.get(reg.name);
  // A session the process holds right now is the freshest answer.
  for (const acpId of state?.loaded || []) {
    const models = configModels(activeAgSessions.get(makeAgId(reg.name, acpId))?.config);
    if (models.length > 0) return models;
  }
  const known = configModels(knownCatalog(reg.name));
  if (known.length > 0) return known;
  const acpId = await preparedSession(reg);
  return acpId ? configModels(activeAgSessions.get(makeAgId(reg.name, acpId))?.config) : [];
}

/**
 * Whether the agent's Linux user is signed in to Antigravity: every session
 * call answers "Authentication required" until `agy login` was done.
 * Consumer: providers live-harness service (auth status).
 */
export async function hasAgCredential(agentName) {
  const reg = agentName ? registration(agentName) : listAgRegistrations()[0];
  if (!reg) return false;
  try {
    await agRpc(reg.name, 'session/list', reg.cwd ? { cwd: reg.cwd } : {});
    return true;
  } catch (err) {
    if (isAuthError(err)) return false;
    throw err;
  }
}

// ── slash commands ───────────────────────────────────────────────────────────

function infoFrame(sessionId, text) {
  return createNormalizedMessage({ kind: 'text', role: 'assistant', content: text, sessionId, provider: PROVIDER });
}

function completeFrame(sessionId, exitCode = 0) {
  return createNormalizedMessage({ kind: 'complete', exitCode, sessionId, provider: PROVIDER });
}

async function handleAgSlashCommand({ ws, sessionId, parsed, name }) {
  const say = (text, exitCode = 0) => {
    if (!ws) return;
    ws.send(infoFrame(sessionId, text));
    ws.send(completeFrame(sessionId, exitCode));
  };

  if (name === 'new' || name === 'clear') {
    try {
      const state = connState(parsed.agent);
      state.prepared = null;
      const acpId = await preparedSession(registration(parsed.agent));
      say(acpId
        ? 'Started a fresh conversation for this agent. Reopen the agent from the sidebar to continue in it (this view stays on the old conversation).'
        : 'The agent answered without a conversation id.', acpId ? 0 : 1);
    } catch (err) {
      say(`Couldn't start a new conversation: ${describeAgError(err)}`, 1);
    }
    return;
  }

  if (name === 'abort' || name === 'stop') {
    say(abortAgSession(sessionId) ? 'Abort sent.' : 'No running turn to abort.');
    return;
  }

  if (name === 'help' || name === 'commands') {
    say('Available commands:\n/new (alias /clear) — fresh conversation · /abort — interrupt');
    return;
  }

  say(`Unknown antigravity command /${name}. Built-ins: /new /clear /abort /help.`, 1);
}

/**
 * Send one user turn to the agent's session (`session/prompt`). A prompt sent
 * while a turn runs steers that turn. The request's answer is the end of the
 * turn, which reaches this engine as `_mymu/turn_ended`; nothing waits on it here.
 * Consumer: ag-channel queryAgChannel.
 */
export async function driveAgSession({ ws, sessionId, command, model: sentModel, effort, onTurnComplete }) {
  const parsed = parseAgId(sessionId);
  if (!parsed) throw new Error(`not an antigravity session id: ${sessionId}`);
  const reg = registration(parsed.agent);
  const fail = (reason) => {
    if (!ws) return;
    ws.send(createNormalizedMessage({ kind: 'error', content: reason, sessionId, provider: PROVIDER }));
    ws.send(createNormalizedMessage({ kind: 'complete', exitCode: 1, sessionId, provider: PROVIDER }));
  };
  if (!reg) { fail(`Agent "${parsed.agent}" is not registered on this host.`); return; }
  await attachAgSession(sessionId, ws);
  if (ws) ws.send(createNormalizedMessage({ kind: 'session_created', newSessionId: sessionId, sessionId, provider: PROVIDER }));

  const slash = /^\/([A-Za-z0-9:_-]+)[ \t]*$/.exec((command || '').trim());
  if (slash && ['new', 'clear', 'abort', 'stop', 'help', 'commands'].includes(slash[1].toLowerCase())) {
    await handleAgSlashCommand({ ws, sessionId, parsed, name: slash[1].toLowerCase() });
    return;
  }

  let entry = sessionEntry(sessionId, { create: true });
  // A send's own concrete pick wins; else a pick held from POST active-model.
  const model = (typeof sentModel === 'string' && sentModel) ? sentModel : heldPickAg(sessionId)?.model;
  let delivered = false;
  try {
    let target = parsed;
    let realId = sessionId;
    if (parsed.session === 'none') {
      // Registered agent with no session yet: use the one opened ahead of the
      // first turn (or open it now). The GUI stays on the placeholder id for
      // this turn; the roster leaf rotates to the real session on its next refresh.
      const known = parseAgId(resolvePlaceholderId(sessionId));
      const acpId = known && known.session !== 'none' ? known.session : await preparedSession(reg);
      if (!acpId) { fail('The agent could not start a conversation.'); return; }
      realId = makeAgId(parsed.agent, acpId);
      rememberPlaceholderTarget(sessionId, realId);
      // One entry under both ids: live frames keyed by the real id reach this writer.
      const real = sessionEntry(realId, { create: true });
      for (const w of entry.writers) real.writers.add(w);
      activeAgSessions.set(sessionId, real);
      entry = real;
      connState(parsed.agent).sessions.add(realId);
      target = parseAgId(realId);
      if (ws) ws.send(createNormalizedMessage({ kind: 'session_created', newSessionId: realId, sessionId, provider: PROVIDER }));
    }
    armTurnNotify(entry, onTurnComplete, command);
    await ensureLoaded(realId, target, entry);
    if (model && model !== configModel(entry.config)) await writeConfigOption(target, entry, 'model', model);
    if (effort && effort !== configEffort(entry.config)) {
      try {
        await writeConfigOption(target, entry, 'thought_level', effort);
      } catch (err) {
        console.warn('[ag] thinking level not applied', { sessionId, effort, error: err.message });
      }
    }
    const text = command || '';
    entry.rows.push({ t: 'user', id: `mymu-${crypto.randomUUID()}`, text, done: true, at: stamp() });
    entry.sentTexts.push(text.trim());
    const state = await ensureConn(target.agent);
    // The answer is the END of the turn: errors that come back at once (not
    // signed in, unknown session) arrive as `_mymu/turn_ended` like any other end.
    rawRpc(state, 'session/prompt', { sessionId: target.session, prompt: [{ type: 'text', text }] }, 0)
      .catch(() => { /* reported through _mymu/turn_ended, or the connection closed */ });
    delivered = true;
    dropHeldPickAg(sessionId);
    entry.turnOpen = true;
    // Saved at once, not on the flush timer: the agent does not echo the
    // prompt, so a server restart in the next two seconds would lose it.
    void saveSession(target.agent, target.tail, entry);
  } catch (err) {
    if (!delivered) {
      entry.turnNotify = null;
      fail(`Message not delivered to antigravity agent "${parsed.agent}": ${describeAgError(err)}`);
    }
  }
}

/**
 * Interrupt the running turn (`session/cancel`): the agent stops its model and
 * tool calls and ends the turn as cancelled. Returns true if it was dispatched.
 * Consumer: server/index.ts relay mux, ag-channel.
 */
export function abortAgSession(requestedId) {
  const sessionId = resolvePlaceholderId(requestedId);
  const parsed = parseAgId(sessionId);
  if (!parsed || parsed.session === 'none' || !registration(parsed.agent)) return false;
  const state = agConns.get(parsed.agent);
  if (!state?.alive) return false;
  // The protocol wants every open approval of the turn answered as cancelled.
  for (const [requestId, pending] of pendingAgPermissions) {
    if (pending.sessionId === sessionId) resolveAgPermission(requestId, { cancelled: true });
  }
  try {
    writeLine(state, { jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: parsed.session } });
  } catch (err) {
    console.warn('[ag] abort failed', { sessionId, error: err.message });
    return false;
  }
  return true;
}

/** Consumer: ag-channel isAgSession. */
export function isActiveAgSession(sessionId) {
  return activeAgSessions.has(sessionId);
}

/** Test seam: forget every connection, session and pick held in memory. */
export function resetAgEngineForTests() {
  for (const state of agConns.values()) {
    if (state.reconnectTimer) clearTimeout(state.reconnectTimer);
    state.sessions.clear();
    state.sock?.destroy();
  }
  agConns.clear();
  for (const entry of activeAgSessions.values()) if (entry.dirtyTimer) clearTimeout(entry.dirtyTimer);
  activeAgSessions.clear();
  pendingAgPermissions.clear();
  agentCatalogs.clear();
  rosterErrors.clear();
  agRegCache = { at: 0, regs: [] };
}
