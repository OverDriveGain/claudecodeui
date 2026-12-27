// vb-client.js — live-attach engine for Mistral Vibe agents (sibling of km-client.js).
//
// A Vibe agent is a `vibe-app-server` (stock binary) owned by a small broker,
// scripts/vibe-agent-broker.mjs. The app-server speaks newline-delimited
// JSON-RPC 2.0 over stdio and owns ONE attached root session per connection,
// so the broker holds that stdio (outliving MyMu restarts) and exposes it on a
// loopback TCP port: NDJSON, first line `{"token":"…"}`, one client at a time.
// The protocol is Vibe's app-server protocol (vibe/app_server/protocol.py):
// camelCase fields, unknown fields rejected, error `code` is a STRING
// (`conflict`, `unauthorized`, `not_found`, …).
//
// One registration = one agent; its sessions are the app-server's sessions in
// the agent's cwd. The MyMu session id is `vbs_<agent>_<uuid>` — Vibe session
// ids are hyphenated UUIDs (never `_`), so the LAST underscore splits agent
// from session. `vbs_<agent>_none` is an agent with no session yet.
//
// Discovery is registration-only (same philosophy as the other engines): the
// broker writes VB_REGISTRY_DIR (default ~/.cloudcli/vibe-agents):
//
//   <name>.json  { "name": "...", "port": 4900, "host": "127.0.0.1",
//                  "cwd": "/home/tenant/work", "user": "tenant",
//                  "token": "<secret>", "pid": 1234, "startedAt": "…" }
//
// The registration must stay owner-only (0600): the token is the only gate on
// a loopback port.
//
// Attachment: the app-server streams live events only for its attached root.
// Driving a session that isn't attached resumes it first (`session/resume`),
// which moves the agent's attachment to it. Reading history never attaches
// (`session/read` is passive), so viewing a session never steals the agent.
//
// Sharing with a terminal: a session the `vibe` TUI holds is leased by that
// process; the app-server refuses it with `conflict` + harnessCode
// `session_busy`, and we say so instead of forcing a takeover.
//
// Approvals/questions arrive as server→client `callback/call` REQUESTS: we
// acknowledge delivery at once (`{callbackId, accepted: true}`) and send the
// answer later through `callback/result`. An unwatched one is simply left open
// (the server keeps it; the broker re-delivers it to the next client).

import fs from 'fs';
import fsp from 'fs/promises';
import net from 'net';
import path from 'path';
import os from 'os';
import crypto from 'crypto';

import { mappedForeignUsers, cloudcliRegistryForUserSync } from '@/modules/mymu/index.js';

import { createNormalizedMessage } from '../shared/utils.js';

import { armTurnNotify, noteTurnNotifyFrame } from './turn-notify.js';
import { noteNeedsInputFrame, rememberWatcher } from './needs-input-notify.js';
import { createHeldPicks } from './held-picks.js';
import { recordAgentLimit } from '@/modules/agent-activity/index.js';
import { rememberPlaceholderTarget, resolvePlaceholderId } from './placeholder-targets.js';

const VB_PREFIX = 'vbs_';
const REGISTRY_DIR = () =>
  process.env.VB_REGISTRY_DIR || path.join(os.homedir(), '.cloudcli', 'vibe-agents');
const CACHE_DIR = () =>
  process.env.VB_EVENTS_CACHE_DIR || path.join(os.homedir(), '.cache', 'ccui-vb-events');

const VB_RPC_TIMEOUT_MS = 15000;
const VB_TURN_RPC_TIMEOUT_MS = 30000;
const VB_CONNECT_TIMEOUT_MS = 4000;
const VB_RECONNECT_BASE_MS = 1000;
const VB_RECONNECT_CAP_MS = 30 * 1000;
const VB_CACHE_FLUSH_MS = 2000;
const VB_HISTORY_PAGE = 500;
const VB_HISTORY_MAX_PAGES = 5;
const VB_ROSTER_PAGE = 20;
const REPLAY_BUFFER_MAX = 500;
const WS_OPEN_RAW = 1;
const PROVIDER = 'vibe';
const CALLBACK_KINDS = new Set(['approval', 'user_input']);

// ── id scheme ────────────────────────────────────────────────────────────────

export function isVbSessionId(id) {
  return typeof id === 'string' && id.startsWith(VB_PREFIX);
}

/** `vbs_<agent>_<uuid>` → { agent, session (vibe id), tail } (null if malformed). */
export function parseVbId(id) {
  if (!isVbSessionId(id)) return null;
  const rest = id.slice(VB_PREFIX.length);
  const idx = rest.lastIndexOf('_');
  if (idx <= 0 || idx === rest.length - 1) return null;
  const tail = rest.slice(idx + 1);
  return { agent: rest.slice(0, idx), tail, session: tail };
}

/** vibe session id (hyphenated uuid) → `vbs_<agent>_<uuid>`. */
export function makeVbId(agentName, vibeSessionId) {
  return `${VB_PREFIX}${agentName}_${String(vibeSessionId || 'none')}`;
}

// ── registry ─────────────────────────────────────────────────────────────────

function readTokenFile(file) {
  if (typeof file !== 'string' || !file) return null;
  try { return fs.readFileSync(file, 'utf8').trim() || null; } catch { return null; }
}

/** Normalize one registration object into a roster-ready reg (null if invalid). */
function rawToVbReg(raw, fallbackName) {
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
    token: token || null,
    startedAt: typeof raw.startedAt === 'string' ? raw.startedAt : null,
  };
}

// Same short cache as the other engines: every lookup would otherwise re-run
// the cross-user (sudo/su) scan.
const REG_CACHE_MS = 3000;
let vbRegCache = { at: 0, regs: [] };

/**
 * Every vibe registration reachable from this instance: the service user's own
 * ~/.cloudcli/vibe-agents PLUS each mapped foreign user's. The service user's
 * own entry wins on a name collision.
 * Consumers: rc.service / incoming-files (roster, attachment landing).
 */
export function listVbRegistrations() {
  const now = Date.now();
  if (now - vbRegCache.at < REG_CACHE_MS) return vbRegCache.regs;

  const byName = new Map();
  const dir = REGISTRY_DIR();
  let names = [];
  try { names = fs.readdirSync(dir).filter((f) => f.endsWith('.json')); } catch { names = []; }
  for (const f of names) {
    try {
      const raw = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
      const reg = rawToVbReg(raw, path.basename(f, '.json'));
      if (reg) byName.set(reg.name, reg);
    } catch { /* skip unreadable/foreign file */ }
  }
  try {
    for (const user of mappedForeignUsers()) {
      for (const raw of cloudcliRegistryForUserSync(user, 'vibe-agents')) {
        const reg = rawToVbReg(raw);
        if (reg && !byName.has(reg.name)) byName.set(reg.name, reg);
      }
    }
  } catch { /* cross-user scan is best-effort */ }

  vbRegCache = { at: now, regs: [...byName.values()] };
  return vbRegCache.regs;
}

function registration(agentName) {
  return listVbRegistrations().find((r) => r.name === agentName) || null;
}

export function isVbConfigured() {
  return listVbRegistrations().length > 0;
}

// ── errors ───────────────────────────────────────────────────────────────────

class VbError extends Error {
  constructor(message, code, data) {
    super(message);
    this.code = code;
    this.data = data;
  }
}

/** Human sentence for a failed send/command. */
function describeVbError(err) {
  const harnessCode = err?.data && typeof err.data === 'object' ? err.data.harnessCode : null;
  if (harnessCode === 'session_busy') {
    return 'This Vibe session is open in a terminal (`vibe` holds it). Close it there, then send again.';
  }
  if (err?.code === 'unauthorized' && (err?.data?.env_key || /API_KEY/.test(err?.message || ''))) {
    return 'The agent has no Mistral credential (MISTRAL_API_KEY is not set for its vibe-app-server). Sign the agent in, then send again.';
  }
  if (err?.code === 'not_found') return 'The agent no longer has this session.';
  if (err?.code === 'conflict' && /compaction/i.test(err?.message || '')) {
    return 'The agent is compacting this conversation. Try again in a moment.';
  }
  return err?.message || String(err);
}

// PublicTurn.error codes (TurnErrorCode) that need a person, not a retry.
const CREDENTIAL_TURN_ERRORS = new Set(['invalid_api_key', 'sign_in_expired', 'credential_unavailable']);

/** Human sentence for a failed turn's PublicError. */
function describeTurnError(error) {
  if (CREDENTIAL_TURN_ERRORS.has(error?.code)) {
    return `The agent's Mistral credential was refused (${error.code}). Sign the agent in again, then retry.`;
  }
  if (error?.code === 'usage_limit') return 'The Mistral account has no credit left; retrying will not help until credit is added.';
  return error?.message || 'Vibe turn failed';
}

// ── connection (one per agent, NDJSON JSON-RPC through the broker) ──────────

// agentName -> { sock, alive, pending:Map(id -> {resolve,reject,timer}), nextId,
//                sessions:Set<vbsId>, attached:string|null (vibe id), retries,
//                reconnectTimer, connectPromise }
const vbConns = new Map();
const rosterErrors = new Map(); // agentName -> message (last probe failure)

function connState(agentName) {
  let s = vbConns.get(agentName);
  if (!s) {
    s = {
      sock: null, alive: false, pending: new Map(), nextId: 1, sessions: new Set(),
      attached: null, created: null, retries: 0, reconnectTimer: null, connectPromise: null,
    };
    vbConns.set(agentName, s);
  }
  return s;
}

function failAllPending(state, reason) {
  for (const [, p] of state.pending) {
    clearTimeout(p.timer);
    p.reject(new VbError(reason, 'disconnected'));
  }
  state.pending.clear();
}

function writeLine(state, msg) {
  if (!state.sock || state.sock.destroyed) throw new VbError('vibe agent connection not open', 'disconnected');
  state.sock.write(`${JSON.stringify(msg)}\n`);
}

/** One JSON-RPC request over the open connection. Rejects VbError(code) on an error reply. */
function rawRpc(state, method, params, timeout = VB_RPC_TIMEOUT_MS) {
  return new Promise((resolve, reject) => {
    const id = state.nextId;
    state.nextId += 1;
    const timer = setTimeout(() => {
      state.pending.delete(id);
      reject(new VbError(`vibe ${method} timed out`, 'timeout'));
    }, timeout);
    timer.unref?.();
    state.pending.set(id, { resolve, reject, timer, method });
    try {
      writeLine(state, { jsonrpc: '2.0', id, method, params: params || {} });
    } catch (err) {
      clearTimeout(timer);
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
  if (!reg) return Promise.reject(new VbError(`vibe agent "${agentName}" is not registered on this host`, 'not_registered'));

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
      fail(new VbError(`vibe agent "${agentName}" unreachable: connect timed out`, 'unreachable'));
      sock.destroy();
    }, VB_CONNECT_TIMEOUT_MS);
    connectTimer.unref?.();
    sock.on('error', (err) => {
      fail(new VbError(`vibe agent "${agentName}" unreachable: ${err.message}`, 'unreachable'));
    });
    sock.on('close', () => {
      clearTimeout(connectTimer);
      const wasCurrent = state.sock === sock;
      if (wasCurrent) {
        state.sock = null;
        state.alive = false;
        state.attached = null;
        failAllPending(state, `vibe agent "${agentName}" connection closed`);
      }
      // The broker closes a socket whose token it rejects, before any reply.
      fail(new VbError(`vibe agent "${agentName}" closed the connection (wrong token or broker restarting)`, 'unreachable'));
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
        handleVbMessage(agentName, state, msg);
      }
    });
    sock.on('connect', () => {
      state.sock = sock;
      sock.write(`${JSON.stringify({ token: reg.token || '' })}\n`);
      // The broker answers `initialize` from its cached handshake.
      rawRpc(state, 'initialize', {
        clientInfo: { name: 'mymu', version: '1' },
        capabilities: { callbackKinds: [...CALLBACK_KINDS] },
      }, VB_CONNECT_TIMEOUT_MS)
        .then(() => {
          clearTimeout(connectTimer);
          try { writeLine(state, { jsonrpc: '2.0', method: 'initialized', params: {} }); } catch { /* closed */ }
          state.alive = true;
          state.retries = 0;
          state.connectPromise = null;
          settled = true;
          resolve(state);
          // A fresh connection knows nothing of what streamed while we were
          // away: refresh the cache of every watched session.
          for (const sid of state.sessions) markDirty(sid);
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
  const delay = Math.min(VB_RECONNECT_CAP_MS, VB_RECONNECT_BASE_MS * 2 ** Math.min(state.retries, 8));
  state.retries += 1;
  state.reconnectTimer = setTimeout(() => {
    state.reconnectTimer = null;
    ensureConn(agentName).catch(() => { /* retried by the next close */ });
  }, delay);
  state.reconnectTimer.unref?.(); // never the reason a process stays up
}

/** One request to an agent's app-server, connecting first if needed. */
async function vbRpc(agentName, method, params, timeout) {
  const state = await ensureConn(agentName);
  return rawRpc(state, method, params, timeout);
}

// ── incoming message routing ─────────────────────────────────────────────────

function handleVbMessage(agentName, state, msg) {
  if (!msg || typeof msg !== 'object') return;
  // Response to one of ours.
  if (msg.method === undefined && msg.id !== undefined) {
    const p = state.pending.get(msg.id);
    if (!p) return;
    state.pending.delete(msg.id);
    clearTimeout(p.timer);
    if (msg.error) {
      const e = msg.error;
      p.reject(new VbError(e.message || `vibe error ${e.code}`, e.code, e.data));
    } else {
      p.resolve(msg.result ?? {});
    }
    return;
  }
  if (typeof msg.method !== 'string') return;
  // Server → client request.
  if (msg.id !== undefined && msg.id !== null) {
    handleServerRequest(agentName, state, msg);
    return;
  }
  const params = msg.params && typeof msg.params === 'object' ? msg.params : {};
  if (typeof params.sessionId !== 'string') return;
  const sessionId = makeVbId(agentName, params.sessionId);
  // Live events only flow for the attached root.
  if (msg.method === 'turn/started' || msg.method === 'session/snapshot') state.attached = params.sessionId;
  const entry = activeVbSessions.get(sessionId);
  if (!entry) return;
  handleSessionNotification(sessionId, entry, msg.method, params);
}

function handleServerRequest(agentName, state, msg) {
  const reply = (body) => {
    try { writeLine(state, { jsonrpc: '2.0', id: msg.id, ...body }); } catch { /* closed */ }
  };
  if (msg.method !== 'callback/call') {
    // Client tools, hooks, spawn: none advertised, so none expected.
    reply({ error: { code: 'method_not_found', message: `MyMu does not handle ${msg.method}` } });
    return;
  }
  const cb = msg.params?.callback;
  if (!cb || typeof cb.callbackId !== 'string' || typeof cb.sessionId !== 'string') {
    reply({ error: { code: 'invalid_params', message: 'callback/call without a callback' } });
    return;
  }
  // Acknowledge delivery now; the answer goes through callback/result later.
  reply({ result: { callbackId: cb.callbackId, accepted: true } });
  openCallback(agentName, cb);
}

// ── roster ───────────────────────────────────────────────────────────────────

export function getVbAccountErrors() {
  return [...rosterErrors.entries()].map(([label, message]) => ({ label: `vibe:${label}`, status: 0, message }));
}

/** The agent's root sessions in its cwd, newest first. */
async function listAgentSessions(reg) {
  const data = await vbRpc(reg.name, 'session/list', {
    limit: VB_ROSTER_PAGE,
    ...(reg.cwd ? { cwd: reg.cwd } : {}),
  });
  const items = Array.isArray(data?.items) ? data.items : [];
  return items.filter((s) => s && !s.parentSessionId && (!reg.cwd || !s.cwd || s.cwd === reg.cwd));
}

/**
 * One roster row per registered agent, shaped like rc-client's listAgents rows.
 * The leaf session is the most recently updated one; offline agents fall back
 * to the newest cached session so history stays reachable.
 * Consumer: rc.service listRemoteAgents.
 */
export async function listVbAgents() {
  const rows = [];
  for (const reg of listVbRegistrations()) {
    try {
      const sessions = await listAgentSessions(reg);
      rosterErrors.delete(reg.name);
      // A session /new just started isn't saved (nor listed) until its first
      // turn runs: while it is still the agent's attached root, it is the leaf.
      const conn = vbConns.get(reg.name);
      if (conn?.created && conn.attached === conn.created && !sessions.some((s) => s.id === conn.created)) {
        sessions.unshift({ id: conn.created, status: { type: 'idle' }, cwd: reg.cwd });
      }
      const leaf = sessions[0] || null;
      const status = leaf?.status?.type;
      const awaiting = Boolean(leaf && (status === 'blocked' || leaf.awaitingAnswer));
      rows.push({
        id: makeVbId(reg.name, leaf ? leaf.id : 'none'),
        title: reg.name,
        connected: true,
        active: true,
        running: Boolean(leaf && (status === 'running' || awaiting)),
        awaiting,
        repo: reg.cwd || leaf?.cwd || null,
        lastEventAt: leaf?.updatedAt ? new Date(leaf.updatedAt).toISOString() : (reg.startedAt || undefined),
        createdAt: leaf?.createdAt ? new Date(leaf.createdAt).toISOString() : undefined,
        account: undefined,
        provider: PROVIDER,
      });
    } catch (err) {
      rosterErrors.set(reg.name, err?.message || String(err));
      const cached = newestCachedSession(reg.name);
      rows.push({
        id: makeVbId(reg.name, cached || 'none'),
        title: reg.name,
        connected: false,
        active: false,
        running: false,
        repo: reg.cwd,
        lastEventAt: reg.startedAt || undefined,
        provider: PROVIDER,
      });
    }
  }
  return rows;
}

/** Consumer: rc.service getRemoteAgentCwd. */
export async function getVbSessionCwd(requestedId) {
  const sessionId = resolvePlaceholderId(requestedId);
  const parsed = parseVbId(sessionId);
  if (!parsed) return null;
  const reg = registration(parsed.agent);
  if (!reg) return null;
  if (reg.cwd) return reg.cwd;
  if (parsed.session === 'none') return null;
  try {
    const data = await vbRpc(parsed.agent, 'session/read', { sessionId: parsed.session, history: null, turns: null });
    return (typeof data?.state?.session?.cwd === 'string' && data.state.session.cwd) || null;
  } catch { return null; }
}

// ── history entries + MyMu-side cache ────────────────────────────────────────
//
// Rows are raw PublicHistoryEntry objects, oldest first, from session/read.
// The cache file IS the offline history.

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

async function saveEntries(agentName, tail, entries) {
  try {
    await fsp.mkdir(CACHE_DIR(), { recursive: true });
    const tmp = cacheFile(agentName, tail) + '.tmp';
    await fsp.writeFile(tmp, JSON.stringify(entries));
    await fsp.rename(tmp, cacheFile(agentName, tail));
  } catch { /* cache is best-effort */ }
}

async function loadEntries(agentName, tail) {
  try { return JSON.parse(await fsp.readFile(cacheFile(agentName, tail), 'utf8')); } catch { return []; }
}

/** One passive session/read (never attaches). */
async function readSession(parsed, { historyLimit = VB_HISTORY_PAGE, cursor = null } = {}) {
  return vbRpc(parsed.agent, 'session/read', {
    sessionId: parsed.session,
    history: { limit: historyLimit, direction: 'backward', ...(cursor ? { cursor } : {}) },
    turns: { limit: 1 },
  });
}

/**
 * Full history rows for a session — live when reachable (refreshing the
 * cache), else cached. Consumer: providers sessions.service (history route).
 */
export async function getVbSessionRows(requestedId) {
  const sessionId = resolvePlaceholderId(requestedId);
  const parsed = parseVbId(sessionId);
  if (!parsed || parsed.session === 'none') return [];
  if (registration(parsed.agent)) {
    try {
      let entries = [];
      let cursor = null;
      for (let page = 0; page < VB_HISTORY_MAX_PAGES; page += 1) {
        const data = await readSession(parsed, { cursor });
        const state = data?.state || {};
        const pageEntries = Array.isArray(state.history) ? state.history : [];
        entries = pageEntries.concat(entries);
        cursor = state.historyBeforeCursor || null;
        if (!cursor || pageEntries.length === 0) break;
      }
      void saveEntries(parsed.agent, parsed.tail, entries);
      return entries;
    } catch { /* offline → cache below */ }
  }
  return loadEntries(parsed.agent, parsed.tail);
}

// ── entry translation ────────────────────────────────────────────────────────
//
// One PublicHistoryEntry → GUI frames. Used for BOTH history rows and live
// entries, so a live agent and its reloaded transcript look the same.

function messageText(entry) {
  const blocks = Array.isArray(entry?.content) ? entry.content : [];
  return blocks.filter((b) => b?.type === 'text' && typeof b.text === 'string').map((b) => b.text).join('\n\n');
}

const TERMINAL_EFFECT = new Set(['completed', 'failed', 'cancelled', 'skipped']);

/** Translate one history entry into zero or more normalized frames. */
export function translateVbEntry(entry, sessionId) {
  if (!entry || typeof entry !== 'object') return [];
  const id = entry.id || crypto.randomUUID();
  const base = { id, sessionId, provider: PROVIDER };
  switch (entry.type) {
    case 'message': {
      // System rows and user rows the harness wrote itself are bookkeeping;
      // injected turns create no user entry at all. (Assistant replies carry
      // `source: "harness"` too — those are the answer, keep them.)
      if (entry.role === 'system' || (entry.role === 'user' && entry.source === 'harness')) return [];
      if (entry.outcome?.type === 'discarded') return [];
      const text = messageText(entry);
      if (!text.trim()) return [];
      if (entry.role === 'user') return [createNormalizedMessage({ ...base, kind: 'text', role: 'user', content: text })];
      return [createNormalizedMessage({ ...base, kind: 'text', role: 'assistant', content: text })];
    }
    case 'reasoning': {
      if (entry.outcome?.type === 'discarded') return [];
      const text = typeof entry.text === 'string' ? entry.text : '';
      if (!text.trim()) return [];
      return [createNormalizedMessage({ ...base, kind: 'thinking', content: text })];
    }
    case 'effect': {
      const st = entry.state || {};
      const detail = entry.detail || {};
      const output = typeof st.outputText === 'string' && st.outputText ? st.outputText
        : (typeof st.output === 'string' ? st.output : undefined);
      return [createNormalizedMessage({
        ...base,
        kind: 'tool_use',
        toolName: detail.toolName || entry.title || 'Tool',
        toolInput: detail.input && typeof detail.input === 'object' ? detail.input : (detail.input ?? {}),
        toolId: id,
        output,
        error: st.status === 'failed' ? (st.error?.message || 'failed') : undefined,
        status: st.status || 'running',
      })];
    }
    default:
      return []; // callback / checkpoint / notice / agent_result — no GUI shape
  }
}

/** Normalize cached/live entry rows into GUI messages (history path). */
export function normalizeVbEntries(rows, sessionId) {
  const out = [];
  for (const row of Array.isArray(rows) ? rows : []) out.push(...translateVbEntry(row, sessionId));
  return out;
}

// ── JSON patch (the subset the app-server sends: add/append/replace/remove) ──

function decodePointer(p) {
  return String(p).split('/').slice(1).map((s) => s.replace(/~1/g, '/').replace(/~0/g, '~'));
}

/** Apply patch ops to a plain object in place; unknown/odd paths are skipped. */
function applyPatch(target, ops) {
  for (const op of Array.isArray(ops) ? ops : []) {
    const keys = decodePointer(op.path || '');
    if (keys.length === 0) continue;
    let parent = target;
    for (const k of keys.slice(0, -1)) {
      if (parent == null || typeof parent !== 'object') { parent = null; break; }
      parent = parent[Array.isArray(parent) ? Number(k) : k];
    }
    if (parent == null || typeof parent !== 'object') continue;
    const last = keys[keys.length - 1];
    const key = Array.isArray(parent) ? (last === '-' ? parent.length : Number(last)) : last;
    if (op.op === 'append') {
      const cur = parent[key];
      if (typeof cur === 'string') parent[key] = cur + String(op.value ?? '');
      else if (Array.isArray(cur)) cur.push(op.value);
      else parent[key] = op.value;
    } else if (op.op === 'add' && Array.isArray(parent)) {
      parent.splice(key, 0, op.value);
    } else if (op.op === 'add' || op.op === 'replace') {
      parent[key] = op.value;
    } else if (op.op === 'remove') {
      if (Array.isArray(parent)) parent.splice(key, 1); else delete parent[key];
    }
  }
  return target;
}

// ── live sessions: writers, replay ───────────────────────────────────────────

// sessionId(vbs_…) -> entry { writers, replayBuffer, turnOpen, activeTurnId,
//                             dirtyTimer, entries:Map(entryId -> entry), model }
const activeVbSessions = new Map();
// requestKey `vb:<agent>:<callbackId>` -> { agent, vibeSession, callbackId, kind, questions, choices, sessionId }
const pendingVbCallbacks = new Map();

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
  let entry = activeVbSessions.get(sessionId);
  if (!entry && create) {
    entry = {
      writers: new Set(), replayBuffer: [], turnOpen: false, activeTurnId: null,
      dirtyTimer: null, entries: new Map(), status: {},
    };
    activeVbSessions.set(sessionId, entry);
  }
  return entry;
}

function markDirty(sessionId) {
  const entry = activeVbSessions.get(sessionId);
  if (!entry || !parseVbId(sessionId) || entry.dirtyTimer) return;
  entry.dirtyTimer = setTimeout(() => {
    entry.dirtyTimer = null;
    void getVbSessionRows(sessionId); // fetch-and-save
  }, VB_CACHE_FLUSH_MS);
  entry.dirtyTimer.unref?.();
}

/** Track the session status (idle / running / blocked + activeTurnId). */
function adoptStatus(entry, status) {
  if (!status || typeof status !== 'object') return;
  entry.status = { ...status };
  if (status.type === 'running' || status.type === 'blocked') {
    entry.turnOpen = true;
    entry.activeTurnId = status.activeTurnId || entry.activeTurnId;
  } else if (status.type) {
    entry.activeTurnId = null;
  }
}

/** Adopt what a snapshot / read says about the session. */
function adoptState(entry, state) {
  if (state && typeof state === 'object') adoptStatus(entry, state.session?.status);
}

function emitEntry(entry, sessionId, historyEntry) {
  for (const frame of translateVbEntry(historyEntry, sessionId)) emitFrame(entry, frame);
}

function handleSessionNotification(sessionId, entry, method, params) {
  switch (method) {
    case 'session/snapshot':
      adoptState(entry, params.state);
      markDirty(sessionId);
      return;

    case 'session/updated': {
      // Patches over PublicSession (status, title, usage…): only the status matters here.
      const ops = (params.patch || []).filter((op) => typeof op?.path === 'string' && op.path.startsWith('/status'));
      if (ops.length > 0) adoptStatus(entry, applyPatch({ status: { ...entry.status } }, ops).status);
      return;
    }

    case 'turn/started':
      entry.turnOpen = true;
      entry.activeTurnId = params.turn?.id || entry.activeTurnId;
      fanOut(entry, { type: 'session-status', sessionId, isProcessing: true });
      return;

    case 'turn/completed': {
      const turn = params.turn || {};
      entry.activeTurnId = null;
      entry.entries.clear(); // the turn's entries are settled; history refresh has them
      markDirty(sessionId);
      if (!entry.turnOpen) return; // already closed (e.g. a repeat)
      entry.turnOpen = false;
      const failed = turn.status === 'failed';
      // The provider account ran out of credit: a limit with no reset time,
      // lifted by the next turn that succeeds. The message did reach the agent.
      if (failed && turn.error?.code === 'usage_limit') {
        recordAgentLimit(sessionId, { kind: 'credit' });
        emitFrame(entry, createNormalizedMessage({ kind: 'status', sendState: 'failed', reason: 'usage_limit', sessionId, provider: PROVIDER }));
      } else if (turn.status === 'completed') {
        recordAgentLimit(sessionId, null);
      }
      if (failed) {
        emitFrame(entry, createNormalizedMessage({
          kind: 'error', sessionId, provider: PROVIDER,
          content: describeTurnError(turn.error),
        }));
      }
      emitFrame(entry, createNormalizedMessage({
        kind: 'complete', exitCode: failed ? 1 : 0, sessionId, provider: PROVIDER,
        ...(turn.status === 'interrupted' ? { aborted: true } : {}),
      }));
      // The turn is over: nothing to replay, and a stale `complete` must never
      // reach the next send's writer (it would end that turn's loader at once).
      entry.replayBuffer = [];
      return;
    }

    case 'history/entryAdded': {
      const he = params.entry;
      if (!he?.id) return;
      entry.turnOpen = true;
      entry.entries.set(he.id, structuredClone(he));
      if (he.type === 'message' && he.role === 'assistant' && he.generationStatus === 'in_progress') {
        // Stream the first chunk; the completed entry carries the whole text.
        const text = messageText(he);
        if (text) fanOut(entry, createNormalizedMessage({ id: he.id, sessionId, provider: PROVIDER, kind: 'stream_delta', content: text }));
        return;
      }
      if (he.type === 'reasoning' && he.generationStatus === 'in_progress') return; // shown once complete
      if (he.type === 'callback') return; // arrives as callback/call
      markDirty(sessionId);
      emitEntry(entry, sessionId, he);
      return;
    }

    case 'history/entryUpdated': {
      const he = entry.entries.get(params.entryId);
      if (!he) { markDirty(sessionId); return; }
      const wasEffectStatus = he.state?.status;
      const wasDone = he.generationStatus === 'completed';
      applyPatch(he, params.patch);
      entry.turnOpen = true;
      if (he.type === 'message' && he.role === 'assistant') {
        for (const op of params.patch || []) {
          if (op.op === 'append' && /^\/content\/\d+\/text$/.test(op.path) && typeof op.value === 'string') {
            fanOut(entry, createNormalizedMessage({ id: he.id, sessionId, provider: PROVIDER, kind: 'stream_delta', content: op.value }));
          }
        }
      }
      const nowDone = he.generationStatus === 'completed';
      if (he.type === 'effect') {
        // Re-emit on a status change (running -> completed …), not on output chunks.
        if (he.state?.status !== wasEffectStatus) emitEntry(entry, sessionId, he);
        if (TERMINAL_EFFECT.has(he.state?.status)) markDirty(sessionId);
        return;
      }
      if (nowDone && !wasDone) {
        markDirty(sessionId);
        if (he.type === 'message' || he.type === 'reasoning') emitEntry(entry, sessionId, he);
      }
      return;
    }

    case 'session/compacted':
    case 'session/contextCleared':
      markDirty(sessionId);
      return;

    default:
      // turn/queueUpdated, session/statsUpdated, artifacts/*, … — no GUI shape.
  }
}

// ── approvals and questions ──────────────────────────────────────────────────

function callbackToFrame(requestId, sessionId, cb) {
  const detail = cb.detail || {};
  if (detail.kind === 'user_input') {
    const questions = (Array.isArray(detail.request?.questions) ? detail.request.questions : []).map((q) => ({
      question: q.question,
      header: q.header || undefined,
      multiSelect: Boolean(q.multiSelect),
      options: (Array.isArray(q.options) ? q.options : []).map((o) => ({ label: o.label, description: o.description || '' })),
    }));
    return createNormalizedMessage({
      kind: 'permission_request', requestId, toolName: 'AskUserQuestion',
      input: { questions }, sessionId, provider: PROVIDER,
    });
  }
  const effect = detail.effect || {};
  return createNormalizedMessage({
    kind: 'permission_request', requestId, toolName: effect.toolName || cb.title || 'tool',
    input: {
      ...(effect.input && typeof effect.input === 'object' ? effect.input : { input: effect.input }),
      ...(detail.reason ? { reason: detail.reason } : {}),
    },
    sessionId, provider: PROVIDER,
  });
}

/** A callback/call arrived (or was re-delivered): surface it once. */
function openCallback(agentName, cb) {
  const detail = cb.detail || {};
  if (!CALLBACK_KINDS.has(detail.kind)) return;
  if (cb.state && cb.state.status && cb.state.status !== 'open') return;
  const requestId = `vb:${agentName}:${cb.callbackId}`;
  if (pendingVbCallbacks.has(requestId)) return; // re-delivery
  const sessionId = makeVbId(agentName, cb.sessionId);
  pendingVbCallbacks.set(requestId, {
    agent: agentName,
    vibeSession: cb.sessionId,
    callbackId: cb.callbackId,
    kind: detail.kind,
    questions: Array.isArray(detail.request?.questions) ? detail.request.questions : [],
    choices: Array.isArray(detail.choices) ? detail.choices : [],
    sessionId,
  });
  // Kept in the replay buffer even with nobody watching: the next viewer sees
  // it; until then the server keeps the callback open.
  const entry = sessionEntry(sessionId, { create: true });
  entry.turnOpen = true;
  emitFrame(entry, callbackToFrame(requestId, sessionId, cb));
}

/** Vibe user_input answers from the GUI's AskUserQuestion answers (keyed by question text). */
function vibeAnswers(questions, answers) {
  const out = [];
  for (const q of questions) {
    const raw = answers && typeof answers === 'object' ? answers[q.question] : undefined;
    if (typeof raw !== 'string' || !raw.trim()) continue;
    const labels = raw.split(',').map((s) => s.trim()).filter(Boolean);
    const options = Array.isArray(q.options) ? q.options : [];
    const isOther = labels.some((l) => !options.some((o) => o.label === l));
    out.push({ question: q.question, answer: raw.trim(), isOther });
  }
  return out;
}

/** Pick the approval answer the callback offers (only offered choices are valid). */
function approvalDecision(choices, decision) {
  const offered = (t) => choices.length === 0 || choices.includes(t);
  if (decision?.allow) {
    if (decision?.rememberEntry && offered('approve_for_session')) return 'approve_for_session';
    return 'approve';
  }
  return offered('deny') ? 'deny' : 'cancel_turn';
}

/**
 * Answer an approval/question. Returns false when the id isn't a vb prompt.
 * Consumer: server/index.ts relay mux (resolveRemotePermission).
 */
export function resolveVbPermission(requestId, decision) {
  if (typeof requestId !== 'string' || !requestId.startsWith('vb:')) return false;
  const pending = pendingVbCallbacks.get(requestId);
  if (!pending) return true; // ours but already answered/expired — swallow
  pendingVbCallbacks.delete(requestId);
  let output;
  if (pending.kind === 'user_input') {
    const answers = decision?.allow ? vibeAnswers(pending.questions, decision?.updatedInput?.answers) : [];
    output = { type: 'user_input', result: { answers, cancelled: !decision?.allow || answers.length === 0 } };
  } else {
    output = {
      type: 'approval',
      decision: { type: approvalDecision(pending.choices, decision) },
      ...(!decision?.allow && typeof decision?.message === 'string' && decision.message ? { feedback: decision.message } : {}),
    };
  }
  void vbRpc(pending.agent, 'callback/result', {
    sessionId: pending.vibeSession,
    result: { callbackId: pending.callbackId, output },
  }).catch((err) => console.warn('[vb] answer failed', { requestId, error: err.message }));
  const entry = activeVbSessions.get(pending.sessionId);
  if (entry) {
    if (Array.isArray(entry.replayBuffer)) {
      entry.replayBuffer = entry.replayBuffer.filter((f) => f?.requestId !== requestId);
    }
    fanOut(entry, createNormalizedMessage({
      kind: 'permission_cancelled', requestId, sessionId: pending.sessionId, provider: PROVIDER,
    }));
  }
  return true;
}

// ── public engine surface (mirrors km-client) ────────────────────────────────

/**
 * Attach the GUI writer to a session's live stream and replay the open turn's
 * frames. Never moves the agent's attachment (see header).
 * Consumer: vb-channel (subscribe + drive).
 */
export async function attachVbSession(sessionId, ws) {
  const parsed = parseVbId(sessionId);
  if (!parsed) throw new Error(`not a vibe session id: ${sessionId}`);
  const entry = sessionEntry(sessionId, { create: true });
  if (ws) {
    for (const w of entry.writers) {
      if (w.ws && ws.ws && w.ws === ws.ws) entry.writers.delete(w);
    }
    entry.writers.add(ws);
    rememberWatcher(entry, ws);
  }
  connState(parsed.agent).sessions.add(sessionId);
  // Connecting lets the broker re-deliver approvals nobody acknowledged; ones a
  // previous MyMu process acknowledged but never answered are still open in
  // the session state (activeCallbacks): surface those too.
  if (parsed.session !== 'none') {
    try {
      const data = await readSession(parsed, { historyLimit: 1 });
      adoptState(entry, data?.state);
      for (const cb of Array.isArray(data?.state?.activeCallbacks) ? data.state.activeCallbacks : []) {
        openCallback(parsed.agent, cb);
      }
    } catch { /* offline: cached history */ }
  }
  if (ws && entry.replayBuffer) {
    for (const frame of entry.replayBuffer) {
      try { ws.send(frame); } catch { break; }
    }
  }
}

/**
 * Make `parsed.session` the agent's attached root (resume it) unless it already
 * is. Returns the session state the server answered with (or null).
 */
async function ensureAttached(parsed, entry) {
  const state = await ensureConn(parsed.agent);
  if (state.attached === parsed.session) return null;
  const reg = registration(parsed.agent);
  const data = await rawRpc(state, 'session/resume', {
    sessionId: parsed.session,
    agentConfig: reg?.cwd ? { cwd: reg.cwd } : {},
    historyLimit: 1,
  }, VB_TURN_RPC_TIMEOUT_MS);
  state.attached = parsed.session;
  if (entry) adoptState(entry, data?.state);
  return data?.state || null;
}

// ── active model ─────────────────────────────────────────────────────────────

/** Composer picks not yet reported by the session. */
const pickedVbModels = createHeldPicks(CACHE_DIR);

// A pick is held under the id it was made for; a client still on the agent's
// placeholder id made it for the real session (see placeholder-targets.js).
function heldPickVb(sessionId) {
  return pickedVbModels.get(sessionId) || pickedVbModels.get(resolvePlaceholderId(sessionId)) || null;
}
function dropHeldPickVb(sessionId) {
  pickedVbModels.delete(sessionId);
  pickedVbModels.delete(resolvePlaceholderId(sessionId));
}

const aliasOf = (cfg) => {
  const alias = cfg?.config?.activeModel?.alias;
  return typeof alias === 'string' && alias ? alias : null;
};

/**
 * The model a session runs. The attached session's runtime config is the
 * truth (`config/read {sessionId}` — a pick lands there once the turn is idle,
 * while PublicSession.model keeps the session's saved model); else the
 * session's saved model; else (`model: null` = follows the default) the
 * agent's current default, which IS what it runs.
 */
async function readSessionModel(parsed) {
  try {
    const live = aliasOf(await vbRpc(parsed.agent, 'config/read', { sessionId: parsed.session }));
    if (live) return live;
  } catch { /* not the attached session (not_found) */ }
  const data = await readSession(parsed, { historyLimit: 1 });
  const model = data?.state?.session?.model;
  if (typeof model === 'string' && model) return model;
  const reg = registration(parsed.agent);
  return aliasOf(await vbRpc(parsed.agent, 'config/read', reg?.cwd ? { cwd: reg.cwd } : {}));
}

/**
 * Which model a live Vibe agent runs, for GET active-model: the session's own
 * model alias (e.g. `mistral-large-4-0`). A pick not yet reported reads 'pending'.
 * Never a catalog guess: null when nothing is known.
 * Consumer: providers live-harness / provider-models services.
 * @returns {Promise<{ model: string, modelId: string | null, source: 'agent' | 'pending' } | null>}
 */
export async function getVbActiveModel(requestedId) {
  const sessionId = resolvePlaceholderId(requestedId);
  const parsed = parseVbId(sessionId);
  if (!parsed || !registration(parsed.agent)) return null;
  const picked = pickedVbModels.get(sessionId) || null;
  // No session yet: nothing to read, but a pick held for the first turn is
  // still the answer (it used to read as "unknown", so the picker forgot it).
  if (parsed.session === 'none') {
    return picked ? { model: picked.model, modelId: null, source: 'pending' } : null;
  }
  const seen = await readSessionModel(parsed).catch(() => null);
  if (picked && picked.model !== seen) return { model: picked.model, modelId: null, source: 'pending' };
  if (picked) pickedVbModels.delete(sessionId);
  return seen ? { model: seen, modelId: seen, source: 'agent' } : null;
}

/** Session-scoped model/effort write (`config/model/write`, never the user's default). */
async function writeSessionModel(parsed, { model, effort }) {
  return vbRpc(parsed.agent, 'config/model/write', {
    sessionId: parsed.session,
    ...(model ? { modelAlias: model } : {}),
    ...(effort ? { reasoningEffort: effort } : {}),
    sessionOnly: true,
  });
}

/**
 * Hold a composer pick and apply it to the session now when it is the agent's
 * attached session ('default' only drops a held pick). A session that isn't
 * attached gets it right before its next turn. Reads 'pending' until reported.
 * Consumer: providers live-harness / provider-models services.
 */
export async function setVbSessionModel(requestedId, model) {
  const sessionId = resolvePlaceholderId(requestedId);
  const parsed = parseVbId(sessionId);
  if (!parsed) return { ok: false, error: 'Not a Vibe agent session.' };
  if (!model || model === 'default') {
    pickedVbModels.delete(sessionId);
    return { ok: true, applied: false };
  }
  // Only the attached session can be written now; any other one takes the
  // pick right before its next turn (held, `applied: false`).
  if (parsed.session === 'none' || connState(parsed.agent).attached !== parsed.session) {
    pickedVbModels.set(sessionId, { model, at: Date.now() });
    return { ok: true, applied: false };
  }
  // Resolve once the agent answered: a refused write used to be reported as
  // applied and only logged.
  try {
    await writeSessionModel(parsed, { model });
  } catch (err) {
    console.warn('[vb] model switch failed', { sessionId, error: err.message });
    return { ok: false, error: `The Vibe agent did not accept the model: ${err.message}` };
  }
  pickedVbModels.set(sessionId, { model, at: Date.now() });
  return { ok: true, applied: true };
}

/**
 * Models the agent's app-server offers (config/read). The value is the model
 * ALIAS: what `config/model/write` takes and a session's `model` reports.
 * Consumer: providers live-harness service (model picker, auth status).
 */
export async function listVbModels(agentName) {
  const reg = agentName ? registration(agentName) : listVbRegistrations()[0];
  if (!reg) return [];
  const data = await vbRpc(reg.name, 'config/read', reg.cwd ? { cwd: reg.cwd } : {});
  const models = Array.isArray(data?.config?.models) ? data.config.models : [];
  return models.filter((m) => typeof m?.alias === 'string' && m.alias).map((m) => ({
    value: m.alias,
    label: m.displayName || m.alias,
    efforts: Array.isArray(m.thinkingLevels) ? m.thinkingLevels.filter((l) => l !== 'off') : [],
    defaultEffort: typeof m.thinking === 'string' && m.thinking !== 'off' ? m.thinking : null,
  }));
}

/**
 * Whether the agent's app-server holds a credential for its provider
 * (`setup/status` → `hasApiKey`). A keyless agent still lists models, so the
 * model list alone can't stand in for "logged in".
 * Consumer: providers live-harness service (auth status).
 */
export async function hasVbCredential(agentName) {
  const reg = agentName ? registration(agentName) : listVbRegistrations()[0];
  if (!reg) return false;
  const data = await vbRpc(reg.name, 'setup/status', {});
  return Boolean(data?.hasApiKey);
}

// ── slash commands ───────────────────────────────────────────────────────────

function infoFrame(sessionId, text) {
  return createNormalizedMessage({ kind: 'text', role: 'assistant', content: text, sessionId, provider: PROVIDER });
}

function completeFrame(sessionId, exitCode = 0) {
  return createNormalizedMessage({ kind: 'complete', exitCode, sessionId, provider: PROVIDER });
}

/** A new vibe session in the agent's cwd → its vibe id (it becomes the attached root). */
async function createVibeSession(reg) {
  const state = await ensureConn(reg.name);
  const data = await rawRpc(state, 'session/start', {
    agentConfig: reg.cwd ? { cwd: reg.cwd } : {},
  }, VB_TURN_RPC_TIMEOUT_MS);
  const id = data?.state?.session?.id || null;
  if (id) {
    state.attached = id;
    state.created = id;
  }
  return id;
}

async function handleVbSlashCommand({ ws, sessionId, parsed, name }) {
  const say = (text, exitCode = 0) => {
    if (!ws) return;
    ws.send(infoFrame(sessionId, text));
    ws.send(completeFrame(sessionId, exitCode));
  };

  if (name === 'new' || name === 'clear') {
    try {
      const newId = await createVibeSession(registration(parsed.agent));
      say(newId
        ? 'Started a fresh session for this agent. Reopen the agent from the sidebar to continue in it (this view stays on the old conversation).'
        : 'Session created, but the server returned no id.');
    } catch (err) {
      say(`Couldn't start a new session: ${describeVbError(err)}`, 1);
    }
    return;
  }

  if (name === 'compact' || name === 'summarize') {
    if (parsed.session === 'none') { say('Nothing to compact yet.', 1); return; }
    try {
      await ensureAttached(parsed, sessionEntry(sessionId, { create: true }));
      // The reply only comes once the summary is written; don't hold the chat.
      void vbRpc(parsed.agent, 'session/compact', { sessionId: parsed.session }, 10 * 60 * 1000)
        .then(() => markDirty(sessionId))
        .catch((err) => console.warn('[vb] compact failed', { sessionId, error: err.message }));
      say('Compacting the conversation…');
    } catch (err) {
      say(`Couldn't compact: ${describeVbError(err)}`, 1);
    }
    return;
  }

  if (name === 'abort' || name === 'stop') {
    say(abortVbSession(sessionId) ? 'Abort sent.' : 'No running turn to abort.');
    return;
  }

  if (name === 'help' || name === 'commands') {
    say('Available commands:\n/new (alias /clear) — fresh session · /compact — summarize context · /abort — interrupt');
    return;
  }

  say(`Unknown vibe command /${name}. Built-ins: /new /clear /compact /abort /help.`, 1);
}

const textInput = (text) => [{ type: 'text', text: text || '' }];

/**
 * Start a turn, or queue the message behind the running one. Verified against
 * vibe-app-server 3.2.7:
 *  - busy: `turn/start` → conflict, harnessCode `turn_conflict`;
 *  - an interrupted/failed turn left queued prompts: the queue is PAUSED and
 *    `turn/start` → conflict, harnessCode `turn_queue_pending`;
 *  - `session/turn/enqueue` queues one user entry as its own future turn
 *    (run at once when the session is idle and the queue isn't paused);
 *  - `session/turn/queue/resume` unpauses (older queued prompts run first);
 *  - a session that isn't the attached root → `not_found`.
 */
async function startOrQueue(parsed, entry, command, key) {
  const enqueue = () => vbRpc(parsed.agent, 'session/turn/enqueue', {
    sessionId: parsed.session,
    idempotencyKey: key,
    entries: [{ role: 'user', content: textInput(command) }],
  }, VB_TURN_RPC_TIMEOUT_MS);
  if (entry.activeTurnId) { await enqueue(); return; }
  const start = () => vbRpc(parsed.agent, 'turn/start', {
    sessionId: parsed.session,
    message: textInput(command),
    deliveryId: key,
  }, VB_TURN_RPC_TIMEOUT_MS);
  let res;
  try {
    res = await start();
  } catch (err) {
    const harnessCode = err?.data?.harnessCode;
    if (err?.code === 'not_found') {
      // The agent's attachment moved under us (app-server restart, another
      // client): attach again and retry once.
      connState(parsed.agent).attached = null;
      await ensureAttached(parsed, entry);
      res = await start();
    } else if (err?.code === 'conflict' && harnessCode === 'turn_conflict') {
      await enqueue();
      return;
    } else if (err?.code === 'conflict' && harnessCode === 'turn_queue_pending') {
      // A new send means "carry on": queue it and unpause the queue.
      await enqueue();
      await vbRpc(parsed.agent, 'session/turn/queue/resume', { sessionId: parsed.session });
      return;
    } else {
      throw err;
    }
  }
  if (res?.turn?.id) entry.activeTurnId = res.turn.id;
}

// A client that is still on the agent's placeholder id (`…_none`) after its
// first turn must continue THAT session: starting another one per message
// split the conversation and lost its context. placeholder id → real id.

/**
 * Send one user turn to the agent's session. Idle → `turn/start`; a running
 * turn (or a pending queue) → `session/turn/enqueue`, so the message runs as
 * its own next turn instead of being dropped.
 * Consumer: vb-channel queryVbChannel.
 */
export async function driveVbSession({ ws, sessionId, command, model: sentModel, effort, onTurnComplete }) {
  const parsed = parseVbId(sessionId);
  if (!parsed) throw new Error(`not a vibe session id: ${sessionId}`);
  const reg = registration(parsed.agent);
  const fail = (reason) => {
    if (!ws) return;
    ws.send(createNormalizedMessage({ kind: 'error', content: reason, sessionId, provider: PROVIDER }));
    ws.send(createNormalizedMessage({ kind: 'complete', exitCode: 1, sessionId, provider: PROVIDER }));
  };
  if (!reg) { fail(`Agent "${parsed.agent}" is not registered on this host.`); return; }
  await attachVbSession(sessionId, ws);
  if (ws) ws.send(createNormalizedMessage({ kind: 'session_created', newSessionId: sessionId, sessionId, provider: PROVIDER }));

  const slash = /^\/([A-Za-z0-9:_-]+)[ \t]*([\s\S]*)$/.exec((command || '').trim());
  if (slash) {
    await handleVbSlashCommand({ ws, sessionId, parsed, name: slash[1].toLowerCase() });
    return;
  }

  const notifyEntry = sessionEntry(sessionId, { create: true });
  armTurnNotify(notifyEntry, onTurnComplete, command);
  // A send's own concrete pick wins; else a pick held from POST active-model.
  const model = (typeof sentModel === 'string' && sentModel) ? sentModel : heldPickVb(sessionId)?.model;
  // Permission posture is NOT overridable from the chat (same as the other
  // engines): it belongs to the agent's own launch config.
  try {
    let target = parsed;
    if (parsed.session === 'none') {
      // Registered agent with no session yet: create one and drive it. The GUI
      // stays on the placeholder id for this turn; the roster leaf rotates to
      // the real session on its next refresh.
      const known = parseVbId(resolvePlaceholderId(sessionId));
      const knownVibeId = known && known.session !== 'none' ? known.session : null;
      const vibeId = knownVibeId || await createVibeSession(reg);
      if (!vibeId) { fail('The agent could not start a session.'); notifyEntry.turnNotify = null; return; }
      const realId = makeVbId(parsed.agent, vibeId);
      rememberPlaceholderTarget(sessionId, realId);
      activeVbSessions.set(realId, notifyEntry); // live frames keyed by the real id reach this writer
      connState(parsed.agent).sessions.add(realId);
      target = parseVbId(realId);
      if (ws) ws.send(createNormalizedMessage({ kind: 'session_created', newSessionId: realId, sessionId, provider: PROVIDER }));
      if (knownVibeId) await ensureAttached(target, notifyEntry);
    } else {
      await ensureAttached(target, notifyEntry);
    }
    // A model pick on a busy session lands once its turn ends (verified).
    if (model || effort) await writeSessionModel(target, { model, effort });
    await startOrQueue(target, notifyEntry, command, `mymu-${crypto.randomUUID()}`);
    dropHeldPickVb(sessionId);
    notifyEntry.turnOpen = true;
  } catch (err) {
    notifyEntry.turnNotify = null;
    fail(`Message not delivered to vibe agent "${parsed.agent}": ${describeVbError(err)}`);
  }
}

/**
 * Interrupt the running turn. Returns true if the interrupt was dispatched.
 * Consumer: server/index.ts relay mux, vb-channel.
 */
export function abortVbSession(requestedId) {
  const sessionId = resolvePlaceholderId(requestedId);
  const parsed = parseVbId(sessionId);
  if (!parsed || parsed.session === 'none' || !registration(parsed.agent)) return false;
  const entry = activeVbSessions.get(sessionId);
  const run = async () => {
    let turnId = entry?.activeTurnId || null;
    if (!turnId) {
      const data = await readSession(parsed, { historyLimit: 1 });
      const status = data?.state?.session?.status || {};
      turnId = status.activeTurnId || null;
    }
    if (!turnId) return;
    await vbRpc(parsed.agent, 'turn/interrupt', { sessionId: parsed.session, expectedTurnId: turnId });
  };
  void run().catch((err) => console.warn('[vb] abort failed', { sessionId, error: err.message }));
  return true;
}

/** Consumer: vb-channel isVbSession. */
export function isActiveVbSession(sessionId) {
  return activeVbSessions.has(sessionId);
}
