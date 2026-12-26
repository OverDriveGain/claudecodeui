// km-client.js — live-attach engine for Kimi Code agents (sibling of cx-client.js).
//
// Attaches to each agent's own `kimi web` server (stock binary, nothing added
// to the tenant or to kimi). The protocol is KAP ("Kimi Agent Protocol",
// 1.0.0, kimi >= 2.7): REST under /api/v1/* plus one websocket at /api/v1/ws,
// both behind `Authorization: Bearer <token>`, schema-documented by the server
// itself (GET /openapi.json, GET /asyncapi.json, GET /api/v1/kap.md).
//
// One registered server = one agent; its sessions are the server's sessions
// whose cwd is the agent's cwd. The MyMu session id encodes the routing:
// `kms_<agent>_<uuid>` where the kimi session id is `session_<uuid>` — the
// `session_` part is dropped on the way out and re-added on the way in, so the
// LAST underscore always splits agent from session (uuids never contain `_`).
//
// Discovery is registration-only (same philosophy as the other engines): the
// spawn launcher starts `kimi web --port <p>` and drops a JSON registration
// file into KM_REGISTRY_DIR (default ~/.cloudcli/kimi-agents):
//
//   <name>.json  { "name": "...", "port": 4800, "host": "127.0.0.1",
//                  "cwd": "/home/tenant/work", "user": "tenant",
//                  "token": "<bearer>" }          (or "tokenFile": "/path")
//
// The registration must stay owner-only (0600): any local user can reach a
// loopback port, the token is the only gate.
//
// Sharing with a terminal: KAP servers are multi-client, so the human can use
// the server's own web UI (`kimi web`) or `kimi rc` alongside MyMu. The plain
// `kimi` TUI is standalone and holds an exclusive lock on its session — the
// server answers 40931 and we say so instead of forcing a takeover (Kimi's own
// docs: both processes then write until idle).
//
// Robustness mirrors cx-client: ws reconnect with backoff (+ resubscribe),
// per-session replay buffer, multi-writer fan-out, debounced history refresh
// into a MyMu-side item cache (~/.cache/ccui-km-events), so a dead agent still
// shows its transcript.
//
// Interactions (approval / question) are server state, not blocking rpc: any
// client may answer, they expire on their own, and an unwatched one is left
// for the terminal/web UI instead of being declined.

import fs from 'fs';
import fsp from 'fs/promises';
import path from 'path';
import os from 'os';
import crypto from 'crypto';
import { WebSocket } from 'ws';
import { createNormalizedMessage } from '../shared/utils.js';
import { armTurnNotify, noteTurnNotifyFrame } from './turn-notify.js';
import { noteNeedsInputFrame, rememberWatcher } from './needs-input-notify.js';
import { mappedForeignUsers, cloudcliRegistryForUserSync } from '@/modules/mymu/index.js';
import { createHeldPicks } from './held-picks.js';
import { rememberPlaceholderTarget, resolvePlaceholderId } from './placeholder-targets.js';

const KM_PREFIX = 'kms_';
const KIMI_SESSION_PREFIX = 'session_';
const REGISTRY_DIR = () =>
  process.env.KM_REGISTRY_DIR || path.join(os.homedir(), '.cloudcli', 'kimi-agents');
const CACHE_DIR = () =>
  process.env.KM_EVENTS_CACHE_DIR || path.join(os.homedir(), '.cache', 'ccui-km-events');

const KM_HTTP_TIMEOUT_MS = 8000;
const KM_CONNECT_TIMEOUT_MS = 4000;
const KM_RECONNECT_BASE_MS = 1000;
const KM_RECONNECT_CAP_MS = 30 * 1000;
const KM_CACHE_FLUSH_MS = 2000;
const KM_HISTORY_PAGE = 200;
const KM_HISTORY_MAX_PAGES = 5;
const KM_AGENT_STATE_WAIT_MS = 2000;
const REPLAY_BUFFER_MAX = 500;
const WS_OPEN_RAW = 1;
const PROVIDER = 'kimi';
const MAIN_AGENT = 'main';

// KAP error codes worth a human sentence.
const KM_SESSION_LOCKED = 40931;
const KM_SESSION_BUSY = 40901;
const KM_NOT_FOUND = 40401;

// ── id scheme ────────────────────────────────────────────────────────────────

export function isKmSessionId(id) {
  return typeof id === 'string' && id.startsWith(KM_PREFIX);
}

/** `kms_<agent>_<uuid>` → { agent, session (kimi id) , tail } (null if malformed). */
export function parseKmId(id) {
  if (!isKmSessionId(id)) return null;
  const rest = id.slice(KM_PREFIX.length);
  const idx = rest.lastIndexOf('_');
  if (idx <= 0 || idx === rest.length - 1) return null;
  const tail = rest.slice(idx + 1);
  return {
    agent: rest.slice(0, idx),
    tail,
    session: tail === 'none' ? 'none' : `${KIMI_SESSION_PREFIX}${tail}`,
  };
}

/** kimi session id (`session_<uuid>`) → `kms_<agent>_<uuid>`. */
export function makeKmId(agentName, kimiSessionId) {
  const raw = String(kimiSessionId || 'none');
  const tail = raw.startsWith(KIMI_SESSION_PREFIX) ? raw.slice(KIMI_SESSION_PREFIX.length) : raw;
  return `${KM_PREFIX}${agentName}_${tail}`;
}

// ── registry ─────────────────────────────────────────────────────────────────

function readTokenFile(file) {
  if (typeof file !== 'string' || !file) return null;
  try { return fs.readFileSync(file, 'utf8').trim() || null; } catch { return null; }
}

/** Normalize one registration object into a roster-ready reg (null if invalid). */
function rawToKmReg(raw, fallbackName) {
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

// Same short cache as cx-client: every lookup would otherwise re-run the
// cross-user (sudo/su) scan.
const REG_CACHE_MS = 3000;
let kmRegCache = { at: 0, regs: [] };

/**
 * Every kimi registration reachable from this instance: the service user's own
 * ~/.cloudcli/kimi-agents PLUS each mapped foreign user's. The service user's
 * own entry wins on a name collision.
 */
export function listKmRegistrations() {
  const now = Date.now();
  if (now - kmRegCache.at < REG_CACHE_MS) return kmRegCache.regs;

  const byName = new Map();
  const dir = REGISTRY_DIR();
  let names = [];
  try { names = fs.readdirSync(dir).filter((f) => f.endsWith('.json')); } catch { names = []; }
  for (const f of names) {
    try {
      const raw = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
      const reg = rawToKmReg(raw, path.basename(f, '.json'));
      if (reg) byName.set(reg.name, reg);
    } catch { /* skip unreadable/foreign file */ }
  }
  try {
    for (const user of mappedForeignUsers()) {
      for (const raw of cloudcliRegistryForUserSync(user, 'kimi-agents')) {
        const reg = rawToKmReg(raw);
        if (reg && !byName.has(reg.name)) byName.set(reg.name, reg);
      }
    }
  } catch { /* cross-user scan is best-effort */ }

  kmRegCache = { at: now, regs: [...byName.values()] };
  return kmRegCache.regs;
}

function registration(agentName) {
  return listKmRegistrations().find((r) => r.name === agentName) || null;
}

export function isKmConfigured() {
  return listKmRegistrations().length > 0;
}

// ── REST ─────────────────────────────────────────────────────────────────────

class KmError extends Error {
  constructor(message, code) {
    super(message);
    this.code = code;
  }
}

/** One KAP REST call. Resolves `data`; rejects KmError(code) on a non-zero envelope. */
async function kmHttp(agentName, method, apiPath, body, { timeout = KM_HTTP_TIMEOUT_MS } = {}) {
  const reg = registration(agentName);
  if (!reg) throw new KmError(`kimi agent "${agentName}" is not registered on this host`, 0);
  const headers = { Accept: 'application/json' };
  if (reg.token) headers.Authorization = `Bearer ${reg.token}`;
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  let res;
  try {
    res = await fetch(`http://${reg.host}:${reg.port}${apiPath}`, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(timeout),
    });
  } catch (err) {
    throw new KmError(`kimi agent "${agentName}" unreachable: ${err?.message || err}`, 0);
  }
  if (res.status === 401 || res.status === 403) {
    throw new KmError(`kimi agent "${agentName}" rejected the registration token (HTTP ${res.status})`, res.status);
  }
  let json = null;
  try { json = await res.json(); } catch { /* non-JSON */ }
  if (!json || typeof json !== 'object') {
    throw new KmError(`kimi ${method} ${apiPath}: HTTP ${res.status}`, res.status);
  }
  if (json.code !== 0) {
    throw new KmError(json.msg || `kimi error ${json.code}`, json.code);
  }
  return json.data;
}

/** Human sentence for a failed send/command. */
function describeKmError(err) {
  if (err?.code === KM_SESSION_LOCKED) {
    return 'This Kimi session is open in a terminal (`kimi` holds its lock). Close it there, or use the agent\'s web UI, then send again.';
  }
  if (err?.code === KM_SESSION_BUSY) return 'The agent is busy with another request. Try again in a moment.';
  if (err?.code === KM_NOT_FOUND) return 'The agent no longer has this session.';
  return err?.message || String(err);
}

// ── websocket (one per agent, shared by its sessions) ────────────────────────

// agentName -> { ws, alive, pending:Map(request_id -> {resolve,reject,timer}),
//                sessions:Set<kmsId>, subscribed:Set<kimiSessionId>, retries,
//                reconnectTimer, connectPromise }
const kmConns = new Map();
const rosterErrors = new Map(); // agentName -> message (last probe failure)

function connState(agentName) {
  let s = kmConns.get(agentName);
  if (!s) {
    s = {
      ws: null, alive: false, pending: new Map(), sessions: new Set(),
      subscribed: new Set(), retries: 0, reconnectTimer: null, connectPromise: null,
    };
    kmConns.set(agentName, s);
  }
  return s;
}

function failAllPending(state, reason) {
  for (const [, p] of state.pending) {
    clearTimeout(p.timer);
    p.reject(new Error(reason));
  }
  state.pending.clear();
}

function ensureConn(agentName) {
  const state = connState(agentName);
  if (state.alive) return Promise.resolve(state);
  if (state.connectPromise) return state.connectPromise;
  const reg = registration(agentName);
  if (!reg) return Promise.reject(new Error(`kimi agent "${agentName}" is not registered on this host`));

  state.connectPromise = new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://${reg.host}:${reg.port}/api/v1/ws`, {
      handshakeTimeout: KM_CONNECT_TIMEOUT_MS,
      headers: reg.token ? { Authorization: `Bearer ${reg.token}` } : {},
    });
    let settled = false;
    const fail = (err) => {
      if (!settled) { settled = true; state.connectPromise = null; reject(err); }
    };
    ws.on('unexpected-response', (_req, res) => {
      fail(new Error(`kimi agent "${agentName}" refused the websocket (HTTP ${res.statusCode})`));
      try { ws.terminate(); } catch { /* already gone */ }
    });
    ws.on('error', (err) => {
      state.alive = false;
      failAllPending(state, `kimi agent "${agentName}" connection error: ${err.message}`);
      fail(err);
      scheduleReconnect(agentName, state);
    });
    ws.on('close', () => {
      state.alive = false;
      state.subscribed.clear();
      failAllPending(state, `kimi agent "${agentName}" connection closed`);
      fail(new Error('connection closed'));
      scheduleReconnect(agentName, state);
    });
    ws.on('message', (raw) => {
      let msg;
      try { msg = JSON.parse(raw.toString()); } catch { return; }
      handleKmFrame(agentName, state, msg);
    });
    ws.on('open', () => {
      state.ws = ws;
      state.alive = true;
      state.retries = 0;
      state.connectPromise = null;
      settled = true;
      resolve(state);
      // A (re)opened socket starts with no subscriptions: restore the watched
      // ones (the server sends a fresh `turns` page, which refreshes the cache).
      for (const sid of state.sessions) {
        const parsed = parseKmId(sid);
        if (parsed && parsed.session !== 'none') void subscribe(agentName, parsed.session).catch(() => {});
      }
    });
  });
  return state.connectPromise;
}

function scheduleReconnect(agentName, state) {
  if (state.reconnectTimer) return;
  if (state.sessions.size === 0) return; // nobody watching — reopen lazily on next use
  const delay = Math.min(KM_RECONNECT_CAP_MS, KM_RECONNECT_BASE_MS * 2 ** Math.min(state.retries, 8));
  state.retries += 1;
  state.reconnectTimer = setTimeout(() => {
    state.reconnectTimer = null;
    ensureConn(agentName).catch(() => { /* retried by the next close/error */ });
  }, delay);
  state.reconnectTimer.unref?.(); // never the reason a process stays up
}

/** Send one ws command and resolve on its `response` frame (code 0). */
function wsCommand(state, type, fields) {
  return new Promise((resolve, reject) => {
    if (!state.ws || state.ws.readyState !== WS_OPEN_RAW) {
      reject(new Error(`kimi ${type}: connection not open`));
      return;
    }
    const requestId = crypto.randomUUID();
    const timer = setTimeout(() => {
      state.pending.delete(requestId);
      reject(new Error(`kimi ${type} timed out`));
    }, KM_HTTP_TIMEOUT_MS);
    state.pending.set(requestId, { resolve, reject, timer });
    try {
      state.ws.send(JSON.stringify({ type, request_id: requestId, ...fields }));
    } catch (err) {
      clearTimeout(timer);
      state.pending.delete(requestId);
      reject(err);
    }
  });
}

/** Subscribe the agent's connection to one kimi session (idempotent). */
async function subscribe(agentName, kimiSessionId) {
  const state = await ensureConn(agentName);
  if (state.subscribed.has(kimiSessionId)) return state;
  await wsCommand(state, 'subscribe', { session_id: kimiSessionId });
  state.subscribed.add(kimiSessionId);
  return state;
}

// ── roster ───────────────────────────────────────────────────────────────────

export function getKmAccountErrors() {
  return [...rosterErrors.entries()].map(([label, message]) => ({ label: `kimi:${label}`, status: 0, message }));
}

/** The agent's sessions, newest first — scoped to its cwd (one server can see a
 *  whole KIMI_CODE_HOME's sessions across workspaces). */
async function listAgentSessions(reg) {
  const data = await kmHttp(reg.name, 'GET', '/api/v1/sessions?page_size=50&archived=false&sort=updated_at_desc');
  const items = Array.isArray(data?.items) ? data.items : [];
  return items.filter((s) => !reg.cwd || s?.cwd === reg.cwd || s?.workspace_root === reg.cwd);
}

/**
 * One roster row per registered agent, shaped like rc-client's listAgents rows.
 * The leaf session is the most recently updated one; offline servers fall back
 * to the newest cached session so history stays reachable.
 */
export async function listKmAgents() {
  const rows = [];
  for (const reg of listKmRegistrations()) {
    try {
      const sessions = await listAgentSessions(reg);
      rosterErrors.delete(reg.name);
      const leaf = sessions[0] || null;
      const awaiting = Boolean(leaf?.pending_interaction && leaf.pending_interaction !== 'none');
      rows.push({
        id: makeKmId(reg.name, leaf ? leaf.id : 'none'),
        title: reg.name,
        connected: true,
        active: true,
        running: Boolean(leaf && (leaf.activity === 'turn' || awaiting)),
        awaiting,
        repo: reg.cwd || leaf?.cwd || null,
        lastEventAt: leaf?.updated_at || reg.startedAt || undefined,
        createdAt: leaf?.created_at || undefined,
        account: undefined,
        provider: PROVIDER,
      });
    } catch (err) {
      rosterErrors.set(reg.name, err?.message || String(err));
      const cached = newestCachedSession(reg.name);
      rows.push({
        id: makeKmId(reg.name, cached || 'none'),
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

export async function getKmSessionCwd(requestedId) {
  const sessionId = resolvePlaceholderId(requestedId);
  const parsed = parseKmId(sessionId);
  if (!parsed) return null;
  const reg = registration(parsed.agent);
  if (!reg) return null;
  if (reg.cwd) return reg.cwd;
  if (parsed.session === 'none') return null;
  try {
    const s = await kmHttp(parsed.agent, 'GET', `/api/v1/sessions/${encodeURIComponent(parsed.session)}`);
    return (typeof s?.cwd === 'string' && s.cwd) || null;
  } catch { return null; }
}

// ── history items + MyMu-side cache ──────────────────────────────────────────
//
// Rows are raw KAP Item objects flattened turn-by-turn (oldest first), from
// GET .../agents/main/turns. The cache file IS the offline history.

function cacheFile(agentName, tail) {
  return path.join(CACHE_DIR(), `${agentName}__${tail}.json`);
}

function newestCachedSession(agentName) {
  try {
    const files = fs.readdirSync(CACHE_DIR()).filter((f) => f.startsWith(`${agentName}__`) && f.endsWith('.json'));
    if (files.length === 0) return null;
    files.sort((a, b) => fs.statSync(path.join(CACHE_DIR(), b)).mtimeMs - fs.statSync(path.join(CACHE_DIR(), a)).mtimeMs);
    return KIMI_SESSION_PREFIX + files[0].slice(`${agentName}__`.length, -'.json'.length);
  } catch { return null; }
}

async function saveItems(agentName, tail, items) {
  try {
    await fsp.mkdir(CACHE_DIR(), { recursive: true });
    const tmp = cacheFile(agentName, tail) + '.tmp';
    await fsp.writeFile(tmp, JSON.stringify(items));
    await fsp.rename(tmp, cacheFile(agentName, tail));
  } catch { /* cache is best-effort */ }
}

async function loadItems(agentName, tail) {
  try { return JSON.parse(await fsp.readFile(cacheFile(agentName, tail), 'utf8')); } catch { return []; }
}

function flattenTurns(turns) {
  const items = [];
  const ordered = [...(Array.isArray(turns) ? turns : [])].sort((a, b) => Number(a?.ordinal ?? 0) - Number(b?.ordinal ?? 0));
  for (const turn of ordered) {
    for (const item of Array.isArray(turn?.items) ? turn.items : []) {
      if (item && typeof item === 'object') items.push(item);
    }
  }
  return items;
}

/** Full Item rows for a session — live when reachable (refreshing the cache), else cached. */
export async function getKmSessionRows(requestedId) {
  const sessionId = resolvePlaceholderId(requestedId);
  const parsed = parseKmId(sessionId);
  if (!parsed || parsed.session === 'none') return [];
  if (registration(parsed.agent)) {
    try {
      const base = `/api/v1/sessions/${encodeURIComponent(parsed.session)}/agents/${MAIN_AGENT}/turns?page_size=${KM_HISTORY_PAGE}`;
      let turns = [];
      let before = null;
      for (let page = 0; page < KM_HISTORY_MAX_PAGES; page += 1) {
        const data = await kmHttp(parsed.agent, 'GET', before === null ? base : `${base}&before_ordinal=${before}`);
        const pageTurns = Array.isArray(data?.turns) ? data.turns : [];
        turns = pageTurns.concat(turns);
        if (!data?.has_more || pageTurns.length === 0) break;
        before = Math.min(...pageTurns.map((t) => Number(t?.ordinal ?? 0)));
      }
      const items = flattenTurns(turns);
      void saveItems(parsed.agent, parsed.tail, items);
      return items;
    } catch { /* offline → cache below */ }
  }
  return loadItems(parsed.agent, parsed.tail);
}

// ── item translation ─────────────────────────────────────────────────────────
//
// One KAP Item → GUI frames. Used for BOTH history rows and live item frames,
// so a live agent and its reloaded transcript look the same.

// Only prompts a person (or something acting for them) typed show as user rows;
// retries, hooks and system injections are bookkeeping.
const VISIBLE_USER_ORIGINS = new Set(['user', 'skill', 'plugin_command', 'cron', 'goal']);

function toolInputOf(item) {
  if (item.input !== undefined && item.input !== null) return item.input;
  if (typeof item.input_text === 'string' && item.input_text) {
    try { return JSON.parse(item.input_text); } catch { return { input: item.input_text }; }
  }
  return {};
}

/** Translate one Item into zero or more normalized frames. */
export function translateKmItem(item, sessionId) {
  if (!item || typeof item !== 'object') return [];
  const id = item.item_id || crypto.randomUUID();
  // The item's own creation time: without it every reloaded history row was
  // stamped with the moment it was read, so the chat showed false send times.
  const createdAt = typeof item.created_at === 'string' && !Number.isNaN(Date.parse(item.created_at))
    ? item.created_at
    : undefined;
  const base = { id, sessionId, provider: PROVIDER, ...(createdAt ? { timestamp: createdAt } : {}) };
  switch (item.type) {
    case 'user_message': {
      const origin = item.origin?.kind || 'user';
      if (!VISIBLE_USER_ORIGINS.has(origin)) return [];
      const text = typeof item.text === 'string' ? item.text : '';
      if (!text.trim()) return [];
      return [createNormalizedMessage({ ...base, kind: 'text', role: 'user', content: text })];
    }
    case 'assistant_message': {
      const text = typeof item.text === 'string' ? item.text : '';
      if (!text.trim()) return [];
      const model = item.debug?.model;
      return [createNormalizedMessage({
        ...base, kind: 'text', role: 'assistant', content: text,
        ...(typeof model === 'string' && model ? { model } : {}),
      })];
    }
    case 'reasoning': {
      const text = typeof item.text === 'string' ? item.text : '';
      if (!text.trim()) return [];
      return [createNormalizedMessage({ ...base, kind: 'thinking', content: text })];
    }
    case 'tool_call':
      return [createNormalizedMessage({
        ...base,
        kind: 'tool_use',
        toolName: item.name || 'Tool',
        toolInput: toolInputOf(item),
        toolId: id,
        output: typeof item.output === 'string' ? item.output : undefined,
        error: typeof item.error === 'string' && item.error ? item.error : undefined,
        status: item.status === 'ended' ? (item.outcome || 'completed') : (item.stage || 'running'),
      })];
    default:
      return []; // notification / compaction / fork markers — no GUI shape
  }
}

/** Normalize cached/live Item rows into GUI messages (history path). */
export function normalizeKmItems(rows, sessionId) {
  const out = [];
  for (const row of Array.isArray(rows) ? rows : []) out.push(...translateKmItem(row, sessionId));
  return out;
}

// ── live sessions: writers, replay ───────────────────────────────────────────

// sessionId(kms_…) -> entry { writers, replayBuffer, turnOpen, dirtyTimer,
//                             itemTypes:Map(item_id -> type), agentState, agentRevision }
const activeKmSessions = new Map();
// requestKey `km:<agent>:<interaction_id>` -> { agent, kimiSession, interactionId, kind, questions, sessionId }
const pendingKmInteractions = new Map();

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
  let entry = activeKmSessions.get(sessionId);
  if (!entry && create) {
    entry = {
      writers: new Set(), replayBuffer: [], turnOpen: false, dirtyTimer: null,
      itemTypes: new Map(), agentState: null, agentRevision: -1, agentWaiters: [],
    };
    activeKmSessions.set(sessionId, entry);
  }
  return entry;
}

function markDirty(sessionId) {
  const entry = activeKmSessions.get(sessionId);
  if (!entry || !parseKmId(sessionId) || entry.dirtyTimer) return;
  entry.dirtyTimer = setTimeout(() => {
    entry.dirtyTimer = null;
    void getKmSessionRows(sessionId); // fetch-and-save
  }, KM_CACHE_FLUSH_MS);
  entry.dirtyTimer.unref?.();
}

// ── incoming frame routing ───────────────────────────────────────────────────

function handleKmFrame(agentName, state, msg) {
  if (!msg || typeof msg.type !== 'string') return;
  if (msg.type === 'ping') {
    try { state.ws.send(JSON.stringify({ type: 'pong' })); } catch { /* conn died */ }
    return;
  }
  if (msg.type === 'response') {
    const p = state.pending.get(msg.request_id);
    if (!p) return;
    state.pending.delete(msg.request_id);
    clearTimeout(p.timer);
    if (msg.code === 0) p.resolve(msg);
    else p.reject(new KmError(msg.msg || `kimi error ${msg.code}`, msg.code));
    return;
  }
  // Only the main agent's conversation is the chat; side agents (btw, swarm
  // members) are not shown.
  if (!msg.session_id || (msg.agent_id && msg.agent_id !== MAIN_AGENT)) return;
  const sessionId = makeKmId(agentName, msg.session_id);
  const entry = activeKmSessions.get(sessionId);
  if (!entry) return;
  handleSessionFrame(agentName, sessionId, entry, msg);
}

function applyAgentState(entry, msg) {
  const rev = Number.isFinite(msg.profile_revision) ? msg.profile_revision : null;
  if (rev !== null && rev < entry.agentRevision) return; // older settings — keep ours
  if (rev !== null) entry.agentRevision = rev;
  entry.agentState = {
    model: typeof msg.model === 'string' && msg.model ? msg.model : null,
    missingModel: msg.missing_model || null,
    thinking: msg.thinking || null,
    permissionMode: msg.permission_mode || null,
    planMode: Boolean(msg.plan_mode),
    status: msg.status || null,
  };
  const waiters = entry.agentWaiters || [];
  entry.agentWaiters = [];
  for (const w of waiters) w();
}

function interactionToFrame(agentName, sessionId, msg) {
  const requestId = `km:${agentName}:${msg.interaction_id}`;
  if (msg.kind === 'question') {
    const questions = (Array.isArray(msg.request?.questions) ? msg.request.questions : []).map((q) => ({
      question: q.question,
      header: q.header || undefined,
      multiSelect: Boolean(q.multi_select),
      options: (Array.isArray(q.options) ? q.options : []).map((o) => ({ label: o.label, description: o.description || '' })),
    }));
    return {
      requestId,
      frame: createNormalizedMessage({
        kind: 'permission_request', requestId, toolName: 'AskUserQuestion',
        input: { questions }, sessionId, provider: PROVIDER,
      }),
    };
  }
  const req = msg.request || {};
  return {
    requestId,
    frame: createNormalizedMessage({
      kind: 'permission_request', requestId, toolName: req.tool_name || 'tool',
      input: { action: req.action, ...(req.tool_input_display !== undefined ? { display: req.tool_input_display } : {}) },
      sessionId, provider: PROVIDER,
    }),
  };
}

function dropPendingInteraction(entry, sessionId, requestId) {
  if (!pendingKmInteractions.has(requestId)) return;
  pendingKmInteractions.delete(requestId);
  if (Array.isArray(entry.replayBuffer)) {
    entry.replayBuffer = entry.replayBuffer.filter((f) => f?.requestId !== requestId);
  }
  fanOut(entry, createNormalizedMessage({ kind: 'permission_cancelled', requestId, sessionId, provider: PROVIDER }));
}

function handleSessionFrame(agentName, sessionId, entry, msg) {
  switch (msg.type) {
    case 'agent':
      applyAgentState(entry, msg);
      return;

    case 'turns':
      // Subscribe snapshot (also after a reconnect): history, not live output.
      for (const turn of Array.isArray(msg.turns) ? msg.turns : []) {
        for (const item of Array.isArray(turn?.items) ? turn.items : []) {
          if (item?.item_id) entry.itemTypes.set(item.item_id, item.type);
        }
        if (turn?.status === 'running') entry.turnOpen = true;
      }
      markDirty(sessionId);
      return;

    case 'turn.started':
      entry.turnOpen = true;
      fanOut(entry, { type: 'session-status', sessionId, isProcessing: true });
      return;

    case 'turn.ended': {
      const turn = msg.turn || {};
      // A corrected turn.ended is re-sent for an already-ended turn — only the
      // first one closes the open turn.
      if (!entry.turnOpen) { markDirty(sessionId); return; }
      entry.turnOpen = false;
      markDirty(sessionId);
      const failed = turn.outcome === 'failed';
      if (failed) {
        emitFrame(entry, createNormalizedMessage({
          kind: 'error', sessionId, provider: PROVIDER,
          content: turn.error?.message || 'Kimi turn failed',
        }));
      }
      entry.replayBuffer = [];
      emitFrame(entry, createNormalizedMessage({
        kind: 'complete', exitCode: failed ? 1 : 0, sessionId, provider: PROVIDER,
        ...(turn.outcome === 'interrupted' ? { aborted: true } : {}),
      }));
      return;
    }

    case 'item.started':
    case 'item.ended': {
      const item = msg.item;
      if (!item?.item_id) return;
      entry.itemTypes.set(item.item_id, item.type);
      entry.turnOpen = true;
      if (msg.type === 'item.ended') markDirty(sessionId);
      for (const frame of translateKmItem(item, sessionId)) emitFrame(entry, frame);
      return;
    }

    case 'item.delta': {
      const type = entry.itemTypes.get(msg.item_id);
      if (msg.field !== 'text' || typeof msg.delta !== 'string') return;
      entry.turnOpen = true;
      if (type === 'assistant_message') {
        fanOut(entry, createNormalizedMessage({
          id: msg.item_id, sessionId, provider: PROVIDER, kind: 'stream_delta', content: msg.delta,
        }));
      } else if (type === 'reasoning') {
        fanOut(entry, createNormalizedMessage({
          id: msg.item_id, sessionId, provider: PROVIDER, kind: 'thinking', content: msg.delta,
        }));
      }
      return;
    }

    case 'interaction': {
      const parsed = parseKmId(sessionId);
      const requestId = `km:${agentName}:${msg.interaction_id}`;
      if (msg.status === 'ended') {
        dropPendingInteraction(entry, sessionId, requestId);
        return;
      }
      if (msg.status !== 'pending' || pendingKmInteractions.has(requestId)) return;
      const { frame } = interactionToFrame(agentName, sessionId, msg);
      pendingKmInteractions.set(requestId, {
        agent: agentName,
        kimiSession: parsed?.session,
        interactionId: msg.interaction_id,
        kind: msg.kind,
        questions: Array.isArray(msg.request?.questions) ? msg.request.questions : [],
        sessionId,
      });
      // Nobody watching: leave it pending — the terminal/web UI can still
      // answer it and it expires server-side.
      emitFrame(entry, frame);
      return;
    }

    case 'notice':
      if (msg.level === 'error') {
        emitFrame(entry, createNormalizedMessage({
          kind: 'error', sessionId, provider: PROVIDER,
          content: [msg.title, msg.detail].filter(Boolean).join(': ') || 'Kimi reported an error',
        }));
      }
      return;

    case 'turns.failed':
      emitFrame(entry, createNormalizedMessage({
        kind: 'error', sessionId, provider: PROVIDER,
        content: `Kimi could not load this conversation: ${msg.msg || msg.code || 'unknown error'}`,
      }));
      return;

    default:
      // item.updated / item.removed / turn.updated / queue / todo / context /
      // goal / task.* — no GUI shape (the final item.ended carries the result).
      if (msg.type === 'item.updated' && msg.set?.stage === 'awaiting_approval') entry.turnOpen = true;
  }
}

// ── public engine surface (mirrors cx-client) ────────────────────────────────

/** Attach the GUI writer to a session's live stream and replay the open turn's frames. */
export async function attachKmSession(sessionId, ws) {
  const parsed = parseKmId(sessionId);
  if (!parsed) throw new Error(`not a kimi session id: ${sessionId}`);
  const entry = sessionEntry(sessionId, { create: true });
  if (ws) {
    for (const w of entry.writers) {
      if (w.ws && ws.ws && w.ws === ws.ws) entry.writers.delete(w);
    }
    entry.writers.add(ws);
    rememberWatcher(entry, ws);
  }
  connState(parsed.agent).sessions.add(sessionId);
  if (parsed.session !== 'none') {
    await subscribe(parsed.agent, parsed.session).catch(() => { /* offline: cached history */ });
  }
  if (ws && entry.replayBuffer) {
    for (const frame of entry.replayBuffer) {
      try { ws.send(frame); } catch { break; }
    }
  }
}

// ── active model ─────────────────────────────────────────────────────────────

/** Composer picks applied through POST active-model, until the agent reports them. */
const pickedKmModels = createHeldPicks(CACHE_DIR);

// A pick is held under the id it was made for; a client still on the agent's
// placeholder id made it for the real session (see placeholder-targets.js).
function heldPickKm(sessionId) {
  return pickedKmModels.get(sessionId) || pickedKmModels.get(resolvePlaceholderId(sessionId)) || null;
}
function dropHeldPickKm(sessionId) {
  pickedKmModels.delete(sessionId);
  pickedKmModels.delete(resolvePlaceholderId(sessionId));
}

function waitForAgentState(entry) {
  if (entry.agentState) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, KM_AGENT_STATE_WAIT_MS);
    entry.agentWaiters.push(() => { clearTimeout(timer); resolve(); });
  });
}

/** The agent's own settings for one session (subscribing if needed). */
async function readAgentState(sessionId) {
  const parsed = parseKmId(sessionId);
  if (!parsed || parsed.session === 'none' || !registration(parsed.agent)) return null;
  const entry = sessionEntry(sessionId, { create: true });
  connState(parsed.agent).sessions.add(sessionId);
  try { await subscribe(parsed.agent, parsed.session); } catch { return entry.agentState; }
  await waitForAgentState(entry);
  return entry.agentState;
}

/**
 * Which model a live Kimi agent runs, for GET active-model: the session's own
 * `model` setting (a model alias such as `kimi-code/k3`). A pick not yet
 * reported reads 'pending'.
 * Never the catalog default: null when nothing is known.
 * @returns {Promise<{ model: string, modelId: string | null, source: 'agent' | 'pending' } | null>}
 */
export async function getKmActiveModel(requestedId) {
  const sessionId = resolvePlaceholderId(requestedId);
  if (!parseKmId(sessionId)) return null;
  const state = await readAgentState(sessionId).catch(() => null);
  const seen = state?.model || null;
  const picked = pickedKmModels.get(sessionId) || null;
  if (picked && picked.model !== seen) return { model: picked.model, modelId: null, source: 'pending' };
  if (picked) pickedKmModels.delete(sessionId);
  return seen ? { model: seen, modelId: seen, source: 'agent' } : null;
}

/** Apply a session setting now (KAP profile update). */
async function setAgentConfig(parsed, agentConfig) {
  return kmHttp(parsed.agent, 'POST', `/api/v1/sessions/${encodeURIComponent(parsed.session)}/profile`, {
    agent_config: agentConfig,
  });
}

/**
 * Hold a composer pick and apply it to the session now ('default' only drops a
 * held pick — the agent keeps its own setting). Kimi switches models live, so
 * the pick reads 'pending' until the session reports it.
 *
 * Resolves only once the agent answered the write: `applied` is true when the
 * session took it, false when there is no session yet (the pick rides on the
 * first turn). A refused or failed write resolves `ok: false` with the agent's
 * reason and holds nothing — it used to be reported as applied and only logged.
 * @returns {Promise<{ ok: boolean, applied?: boolean, error?: string }>}
 */
export async function setKmSessionModel(requestedId, model) {
  const sessionId = resolvePlaceholderId(requestedId);
  const parsed = parseKmId(sessionId);
  if (!parsed) return { ok: false, error: 'Not a Kimi agent session.' };
  if (!model || model === 'default') {
    pickedKmModels.delete(sessionId);
    return { ok: true, applied: false };
  }
  if (parsed.session === 'none') {
    pickedKmModels.set(sessionId, { model, at: Date.now() });
    return { ok: true, applied: false };
  }
  try {
    await setAgentConfig(parsed, { model });
  } catch (err) {
    console.warn('[km] model switch failed', { sessionId, error: err.message });
    return { ok: false, error: `The Kimi agent did not accept the model: ${err.message}` };
  }
  pickedKmModels.set(sessionId, { model, at: Date.now() });
  return { ok: true, applied: true };
}

/**
 * Models the agent's server offers. The value is the model ALIAS (`model`, e.g.
 * `kimi-code/k3`): that is what a session's `model` setting holds and reports,
 * not `provider/model` (provider is a catalog id like `managed:kimi-code`).
 */
export async function listKmModels(agentName) {
  const reg = agentName ? registration(agentName) : listKmRegistrations()[0];
  if (!reg) return [];
  const data = await kmHttp(reg.name, 'GET', '/api/v1/models');
  return (Array.isArray(data?.items) ? data.items : []).filter((m) => typeof m?.model === 'string' && m.model).map((m) => ({
    value: m.model,
    label: m.display_name || m.model,
    efforts: Array.isArray(m.support_efforts) ? m.support_efforts : [],
    defaultEffort: m.default_effort || null,
  }));
}

// ── slash commands ───────────────────────────────────────────────────────────

function infoFrame(sessionId, text) {
  return createNormalizedMessage({ kind: 'text', role: 'assistant', content: text, sessionId, provider: PROVIDER });
}

function completeFrame(sessionId, exitCode = 0) {
  return createNormalizedMessage({ kind: 'complete', exitCode, sessionId, provider: PROVIDER });
}

/** A new kimi session in the agent's cwd → its kimi id. */
async function createKimiSession(reg) {
  const data = await kmHttp(reg.name, 'POST', '/api/v1/sessions', reg.cwd ? { workspace_root: reg.cwd } : {});
  return data?.id || null;
}

async function handleKmSlashCommand({ ws, sessionId, parsed, name }) {
  const say = (text, exitCode = 0) => {
    if (!ws) return;
    ws.send(infoFrame(sessionId, text));
    ws.send(completeFrame(sessionId, exitCode));
  };

  if (name === 'new' || name === 'clear') {
    try {
      const newId = await createKimiSession(registration(parsed.agent));
      say(newId
        ? 'Started a fresh session for this agent. Reopen the agent from the sidebar to continue in it (this view stays on the old conversation).'
        : 'Session created, but the server returned no id.');
    } catch (err) {
      say(`Couldn't start a new session: ${describeKmError(err)}`, 1);
    }
    return;
  }

  if (name === 'compact' || name === 'summarize') {
    if (parsed.session === 'none') { say('Nothing to compact yet.', 1); return; }
    try {
      await kmHttp(parsed.agent, 'POST', `/api/v1/sessions/${encodeURIComponent(parsed.session)}:compact`, {});
      say('Compacting the conversation…');
    } catch (err) {
      say(`Couldn't compact: ${describeKmError(err)}`, 1);
    }
    return;
  }

  if (name === 'abort' || name === 'stop') {
    abortKmSession(sessionId);
    say('Abort sent.');
    return;
  }

  if (name === 'help' || name === 'commands') {
    say('Available commands:\n/new (alias /clear) — fresh session · /compact — summarize context · /abort — interrupt');
    return;
  }

  say(`Unknown kimi command /${name}. Built-ins: /new /clear /compact /abort /help.`, 1);
}

// A client that is still on the agent's placeholder id (`…_none`) after its
// first turn must continue THAT session: starting another one per message
// split the conversation and lost its context. placeholder id → real id.

/** Send one user turn to the agent's session. */
export async function driveKmSession({ ws, sessionId, command, model: sentModel, effort, onTurnComplete }) {
  const parsed = parseKmId(sessionId);
  if (!parsed) throw new Error(`not a kimi session id: ${sessionId}`);
  const reg = registration(parsed.agent);
  const fail = (reason) => {
    if (!ws) return;
    ws.send(createNormalizedMessage({ kind: 'error', content: reason, sessionId, provider: PROVIDER }));
    ws.send(createNormalizedMessage({ kind: 'complete', exitCode: 1, sessionId, provider: PROVIDER }));
  };
  if (!reg) { fail(`Agent "${parsed.agent}" is not registered on this host.`); return; }
  await attachKmSession(sessionId, ws);
  if (ws) ws.send(createNormalizedMessage({ kind: 'session_created', newSessionId: sessionId, sessionId, provider: PROVIDER }));

  const slash = /^\/([A-Za-z0-9:_-]+)[ \t]*([\s\S]*)$/.exec((command || '').trim());
  if (slash) {
    await handleKmSlashCommand({ ws, sessionId, parsed, name: slash[1].toLowerCase() });
    return;
  }

  const notifyEntry = sessionEntry(sessionId, { create: true });
  armTurnNotify(notifyEntry, onTurnComplete, command);
  // A send's own concrete pick wins; else a pick held from POST active-model.
  const model = (typeof sentModel === 'string' && sentModel) ? sentModel : heldPickKm(sessionId)?.model;
  // Permission posture is NOT overridable from the chat (same as the Codex and
  // OpenCode engines): it belongs to the agent's own launch config.
  const agentConfig = {
    ...(typeof model === 'string' && model ? { model } : {}),
    ...(typeof effort === 'string' && effort ? { thinking: effort } : {}),
  };
  try {
    let target = parsed;
    let entry = notifyEntry;
    if (parsed.session === 'none') {
      // Registered agent with no session yet: create one and drive it. The GUI
      // stays on the placeholder id for this turn; the roster leaf rotates to
      // the real session on its next refresh.
      const known = parseKmId(resolvePlaceholderId(sessionId));
      const kimiId = (known && known.session !== 'none' ? known.session : null) || await createKimiSession(reg);
      if (!kimiId) { fail('The agent could not start a session.'); notifyEntry.turnNotify = null; return; }
      const realId = makeKmId(parsed.agent, kimiId);
      rememberPlaceholderTarget(sessionId, realId);
      activeKmSessions.set(realId, notifyEntry); // live frames keyed by the real id reach this writer
      connState(parsed.agent).sessions.add(realId);
      target = parseKmId(realId);
      await subscribe(parsed.agent, kimiId);
      if (ws) ws.send(createNormalizedMessage({ kind: 'session_created', newSessionId: realId, sessionId, provider: PROVIDER }));
    }
    if (Object.keys(agentConfig).length > 0) await setAgentConfig(target, agentConfig);
    const promptId = `mymu-${crypto.randomUUID()}`;
    await kmHttp(parsed.agent, 'PUT',
      `/api/v1/sessions/${encodeURIComponent(target.session)}/prompts/${promptId}`,
      { content: [{ type: 'text', text: command || '' }] },
      { timeout: 30000 });
    dropHeldPickKm(sessionId);
    entry.turnOpen = true;
  } catch (err) {
    notifyEntry.turnNotify = null;
    fail(`Message not delivered to kimi agent "${parsed.agent}": ${describeKmError(err)}`);
  }
}

/** Build KAP question answers from the GUI's AskUserQuestion answers (keyed by question text). */
function kimiAnswers(questions, answers) {
  const out = {};
  for (const q of questions) {
    const raw = answers && typeof answers === 'object' ? answers[q.question] : undefined;
    if (typeof raw !== 'string' || !raw.trim()) { out[q.id] = { kind: 'skipped' }; continue; }
    const labels = raw.split(',').map((s) => s.trim()).filter(Boolean);
    const options = Array.isArray(q.options) ? q.options : [];
    const ids = labels.map((l) => options.find((o) => o.label === l)?.id).filter(Boolean);
    const other = labels.filter((l) => !options.some((o) => o.label === l)).join(', ');
    if (q.multi_select) {
      if (ids.length > 0 && other) out[q.id] = { kind: 'multi_with_other', option_ids: ids, other_text: other };
      else if (ids.length > 0) out[q.id] = { kind: 'multi', option_ids: ids };
      else out[q.id] = { kind: 'other', text: raw.trim() };
    } else if (ids.length > 0 && !other) {
      out[q.id] = { kind: 'single', option_id: ids[0] };
    } else {
      out[q.id] = { kind: 'other', text: raw.trim() };
    }
  }
  return out;
}

/** Answer an approval/question. Returns false when the id isn't a km prompt. */
export function resolveKmPermission(requestId, decision) {
  if (typeof requestId !== 'string' || !requestId.startsWith('km:')) return false;
  const pending = pendingKmInteractions.get(requestId);
  if (!pending) return true; // ours but already answered/expired — swallow
  pendingKmInteractions.delete(requestId);
  let body;
  if (pending.kind === 'question') {
    body = decision?.allow
      ? { kind: 'question', answers: kimiAnswers(pending.questions, decision?.updatedInput?.answers) }
      : { kind: 'question', dismissed: true };
  } else {
    body = {
      kind: 'approval',
      decision: decision?.allow ? 'approved' : 'rejected',
      ...(decision?.allow && decision?.rememberEntry ? { scope: 'session' } : {}),
      ...(!decision?.allow && typeof decision?.message === 'string' && decision.message ? { feedback: decision.message } : {}),
    };
  }
  void kmHttp(pending.agent, 'POST',
    `/api/v1/sessions/${encodeURIComponent(pending.kimiSession)}/interactions/${encodeURIComponent(pending.interactionId)}`,
    body)
    .catch((err) => console.warn('[km] answer failed', { requestId, error: err.message }));
  const entry = activeKmSessions.get(pending.sessionId);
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

/** Cancel the running turn. Returns true if the cancel was dispatched. */
export function abortKmSession(requestedId) {
  const sessionId = resolvePlaceholderId(requestedId);
  const parsed = parseKmId(sessionId);
  if (!parsed || parsed.session === 'none' || !registration(parsed.agent)) return false;
  void kmHttp(parsed.agent, 'POST', `/api/v1/sessions/${encodeURIComponent(parsed.session)}:cancel`, {})
    .catch((err) => console.warn('[km] abort failed', { sessionId, error: err.message }));
  return true;
}

export function isActiveKmSession(sessionId) {
  return activeKmSessions.has(sessionId);
}
