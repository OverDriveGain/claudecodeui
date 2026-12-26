// Live Kimi Code agents in server/remote-control/km-client.js, run against a
// local mock `kimi web` (KAP REST + /api/v1/ws).
//  - ids: kms_<agent>_<uuid> <-> session_<uuid>, agent names may hold `_`.
//  - roster: one row per registration, leaf = newest session in the agent's cwd,
//    running/awaiting from activity/pending_interaction; the bearer token is sent.
//  - history: turns flattened oldest-first, bookkeeping user rows hidden.
//  - drive: model pick -> profile, prompt PUT, live deltas -> stream_delta,
//    turn.ended -> complete (+ push preview); a TUI-locked session says so.
//  - interactions: approval/question -> permission_request, answers posted back.
//  - active model: the session's own setting, a fresh pick reads 'pending'.
import assert from 'node:assert/strict';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { after, before, beforeEach, test } from 'node:test';
import type { AddressInfo } from 'node:net';

import { WebSocketServer, type WebSocket as WsSocket } from 'ws';

const TOKEN = 'tok-123';
const CWD = '/home/tenant/work';
const UUID = '2d1fef62-0b1e-4c55-9a3e-6f2f0c1a9b10';
const KIMI_ID = `session_${UUID}`;
const SID = `kms_my_agent_${UUID}`;

type Json = Record<string, unknown>;
const requests: Array<{ method: string; path: string; body: Json | null; auth: string | undefined }> = [];
let sessions: Json[] = [];
let turns: Json[] = [];
let promptError: { code: number; msg: string } | null = null;
let agentModel = 'kimi/k2';
const subscribers = new Set<WsSocket>();

const ok = (data: unknown) => JSON.stringify({ code: 0, msg: 'success', data, request_id: 'r' });

const server = http.createServer((req, res) => {
  const url = new URL(req.url || '/', 'http://x');
  let raw = '';
  req.on('data', (c) => { raw += c; });
  req.on('end', () => {
    const body = raw ? JSON.parse(raw) : null;
    requests.push({ method: req.method || '', path: url.pathname + url.search, body, auth: req.headers.authorization });
    res.setHeader('content-type', 'application/json');
    if (req.headers.authorization !== `Bearer ${TOKEN}`) { res.statusCode = 401; res.end('{}'); return; }
    const p = url.pathname;
    if (req.method === 'GET' && p === '/api/v1/sessions') { res.end(ok({ items: sessions, has_more: false })); return; }
    if (req.method === 'GET' && p === `/api/v1/sessions/${KIMI_ID}/agents/main/turns`) {
      res.end(ok({ turns, has_more: false }));
      return;
    }
    if (req.method === 'GET' && p === '/api/v1/models') {
      res.end(ok({ items: [{ provider: 'managed:kimi', model: 'kimi/k2', display_name: 'Kimi K2', max_context_size: 1, support_efforts: ['low', 'high'] }] }));
      return;
    }
    if (req.method === 'POST' && p === `/api/v1/sessions/${KIMI_ID}/profile`) {
      const model = (body?.agent_config as Json | undefined)?.model;
      if (model === 'kimi/refused') { res.end(JSON.stringify({ code: 40001, msg: 'unknown model alias', data: null, request_id: 'r' })); return; }
      if (typeof model === 'string') agentModel = model;
      res.end(ok({}));
      broadcast({ type: 'agent', session_id: KIMI_ID, agent_id: 'main', status: 'idle', model: agentModel, permission_mode: 'manual', plan_mode: false, compacting: false, swarm_mode: false, tower_mode: false, profile_revision: Date.now() });
      return;
    }
    if (req.method === 'PUT' && p.startsWith(`/api/v1/sessions/${KIMI_ID}/prompts/`)) {
      if (promptError) { res.end(JSON.stringify({ code: promptError.code, msg: promptError.msg, data: null, request_id: 'r' })); return; }
      res.end(ok({ prompt_id: p.split('/').pop(), status: 'running', accepted_as: 'turn', turn_id: 't1' }));
      return;
    }
    if (req.method === 'POST') { res.end(ok({ outcome: 'approved' })); return; } // :cancel, interactions
    res.statusCode = 404;
    res.end('{}');
  });
});

const wss = new WebSocketServer({ server, path: '/api/v1/ws' });
wss.on('connection', (socket, req) => {
  if (req.headers.authorization !== `Bearer ${TOKEN}`) { socket.close(1008); return; }
  socket.on('message', (data) => {
    const m = JSON.parse(data.toString());
    if (m.type !== 'subscribe') return;
    subscribers.add(socket);
    socket.send(JSON.stringify({ type: 'response', request_id: m.request_id, code: 0 }));
    socket.send(JSON.stringify({ type: 'agent', session_id: m.session_id, agent_id: 'main', status: 'idle', model: agentModel, permission_mode: 'manual', plan_mode: false, compacting: false, swarm_mode: false, tower_mode: false, profile_revision: Date.now() }));
    socket.send(JSON.stringify({ type: 'turns', session_id: m.session_id, agent_id: 'main', turns, has_more: false }));
  });
  socket.on('close', () => subscribers.delete(socket));
});

function broadcast(frame: Json) {
  const text = JSON.stringify({ event_created_at: new Date().toISOString(), ...frame });
  for (const s of subscribers) s.send(text);
}

const tick = (ms = 60) => new Promise((r) => setTimeout(r, ms));

let km: typeof import('@/remote-control/km-client.js');

function fakeWriter() {
  const frames: Array<Record<string, any>> = [];
  return { frames, writer: { send: (f: Record<string, any>) => { frames.push(f); } } };
}

const userItem = (id: string, text: string, origin = 'user') => ({
  type: 'user_message', item_id: id, status: 'ended', created_at: '', prompt_ids: [], placement: 'opener',
  origin: { kind: origin }, text, attachments: [], skills: [],
});
const assistantItem = (id: string, text: string) => ({
  type: 'assistant_message', item_id: id, status: 'ended', created_at: '', text, debug: { model: 'kimi/k2' },
});

before(async () => {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  const regDir = mkdtempSync(path.join(os.tmpdir(), 'km-reg-'));
  writeFileSync(path.join(regDir, 'my_agent.json'), JSON.stringify({ name: 'my_agent', port, host: '127.0.0.1', cwd: CWD, token: TOKEN }));
  process.env.KM_REGISTRY_DIR = regDir;
  process.env.KM_EVENTS_CACHE_DIR = mkdtempSync(path.join(os.tmpdir(), 'km-cache-'));
  km = await import('@/remote-control/km-client.js');
});

after(() => {
  for (const c of wss.clients) c.terminate();
  wss.close();
  server.closeAllConnections();
  server.close();
});

beforeEach(() => {
  requests.length = 0;
  promptError = null;
  sessions = [];
  turns = [];
});

test('ids: kms_<agent>_<uuid> maps to the kimi session id and back', () => {
  assert.deepEqual(km.parseKmId(SID), { agent: 'my_agent', tail: UUID, session: KIMI_ID });
  assert.equal(km.makeKmId('my_agent', KIMI_ID), SID);
  assert.equal(km.parseKmId('kms_x_none')?.session, 'none');
  assert.equal(km.parseKmId('cxs_a_b'), null);
  assert.equal(km.parseKmId('kms_noagent'), null);
});

test('roster: the newest session in the agent cwd is the leaf; token is sent', async () => {
  sessions = [
    { id: 'session_aaaa', cwd: '/elsewhere', updated_at: '2026-12-20T10:00:00Z', activity: 'turn', pending_interaction: 'none' },
    { id: KIMI_ID, cwd: CWD, updated_at: '2026-12-20T09:00:00Z', activity: 'idle', pending_interaction: 'approval' },
  ];
  const rows = await km.listKmAgents();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].id, SID);
  assert.equal(rows[0].title, 'my_agent');
  assert.equal(rows[0].running, true, 'an open approval keeps the turn running');
  assert.equal(rows[0].awaiting, true);
  assert.equal(rows[0].provider, 'kimi');
  assert.ok(requests.every((r) => r.auth === `Bearer ${TOKEN}`));
});

test('history: turns flatten oldest-first and bookkeeping prompts stay hidden', async () => {
  turns = [
    { turn_id: 't2', ordinal: 1, items: [userItem('u2', 'retry me', 'retry'), assistantItem('a2', 'second')] },
    { turn_id: 't1', ordinal: 0, items: [userItem('u1', 'hello'), assistantItem('a1', 'first')] },
  ];
  const rows = await km.getKmSessionRows(SID);
  const msgs = km.normalizeKmItems(rows, SID) as Array<Record<string, any>>;
  assert.deepEqual(msgs.map((m) => [m.role ?? m.kind, m.content]), [
    ['user', 'hello'], ['assistant', 'first'], ['assistant', 'second'],
  ]);
  assert.equal(msgs[1].model, 'kimi/k2');
});

test('drive: model pick goes to the profile, then the prompt; live frames stream and complete', async () => {
  const { frames, writer } = fakeWriter();
  const completed: string[] = [];
  await km.driveKmSession({
    ws: writer, sessionId: SID, command: 'do it', model: 'kimi/k2-turbo', effort: undefined,
    onTurnComplete: (preview: string) => { completed.push(preview); },
  });
  const profile = requests.find((r) => r.path.endsWith('/profile'));
  const put = requests.find((r) => r.method === 'PUT');
  assert.deepEqual(profile?.body, { agent_config: { model: 'kimi/k2-turbo' } });
  assert.deepEqual(put?.body, { content: [{ type: 'text', text: 'do it' }] });
  assert.ok(requests.indexOf(profile!) < requests.indexOf(put!), 'settings land before the prompt');
  assert.match(put!.path, /\/prompts\/mymu-[0-9a-f-]+$/);

  broadcast({ type: 'turn.started', session_id: KIMI_ID, agent_id: 'main', turn: { turn_id: 't9', status: 'running' } });
  broadcast({ type: 'item.started', session_id: KIMI_ID, agent_id: 'main', turn_id: 't9', item: { ...assistantItem('a9', ''), status: 'running' } });
  broadcast({ type: 'item.delta', session_id: KIMI_ID, agent_id: 'main', turn_id: 't9', item_id: 'a9', field: 'text', delta: 'Do' });
  broadcast({ type: 'item.delta', session_id: KIMI_ID, agent_id: 'side', turn_id: 'x', item_id: 'a9', field: 'text', delta: 'IGNORED' });
  broadcast({ type: 'item.ended', session_id: KIMI_ID, agent_id: 'main', turn_id: 't9', item: assistantItem('a9', 'Done.') });
  broadcast({ type: 'turn.ended', session_id: KIMI_ID, agent_id: 'main', turn: { turn_id: 't9', status: 'ended', outcome: 'completed' } });
  await tick();

  assert.ok(frames.some((f) => f.kind === 'stream_delta' && f.content === 'Do'));
  assert.ok(!frames.some((f) => f.content === 'IGNORED'), 'side agents are not the chat');
  assert.ok(frames.some((f) => f.kind === 'text' && f.role === 'assistant' && f.content === 'Done.'));
  assert.ok(frames.some((f) => f.kind === 'complete' && f.exitCode === 0));
  assert.deepEqual(completed, ['Done.']);
});

test('drive: a session locked by the kimi TUI fails with a readable reason', async () => {
  promptError = { code: 40931, msg: 'session locked' };
  const { frames, writer } = fakeWriter();
  await km.driveKmSession({ ws: writer, sessionId: SID, command: 'hi', model: undefined, effort: undefined, onTurnComplete: undefined });
  const err = frames.find((f) => f.kind === 'error');
  assert.match(err?.content || '', /open in a terminal/);
  assert.ok(frames.some((f) => f.kind === 'complete' && f.exitCode === 1));
});

test('interactions: approvals and questions reach the GUI and answers go back', async () => {
  const { frames, writer } = fakeWriter();
  await km.attachKmSession(SID, writer);
  broadcast({
    type: 'interaction', session_id: KIMI_ID, agent_id: 'main', interaction_id: 'ia1', status: 'pending', kind: 'approval',
    request: { tool_name: 'Shell', action: 'run ls', tool_input_display: 'ls -la', expires_at: '' },
  });
  broadcast({
    type: 'interaction', session_id: KIMI_ID, agent_id: 'main', interaction_id: 'iq1', status: 'pending', kind: 'question',
    request: { questions: [{ id: 'q_0', question: 'Which?', options: [{ id: 'opt_0_0', label: 'A' }, { id: 'opt_0_1', label: 'B' }] }] },
  });
  await tick();
  const approval = frames.find((f) => f.kind === 'permission_request' && f.toolName === 'Shell');
  const question = frames.find((f) => f.kind === 'permission_request' && f.toolName === 'AskUserQuestion');
  assert.deepEqual(approval?.input, { action: 'run ls', display: 'ls -la' });
  assert.equal(question?.input.questions[0].options[1].label, 'B');

  assert.equal(km.resolveKmPermission(approval!.requestId, { allow: true, rememberEntry: true }), true);
  assert.equal(km.resolveKmPermission(question!.requestId, { allow: true, updatedInput: { answers: { 'Which?': 'B' } } }), true);
  await tick();
  const answers = requests.filter((r) => r.path.includes('/interactions/'));
  assert.deepEqual(answers.find((r) => r.path.endsWith('/ia1'))?.body, { kind: 'approval', decision: 'approved', scope: 'session' });
  assert.deepEqual(answers.find((r) => r.path.endsWith('/iq1'))?.body, {
    kind: 'question', answers: { q_0: { kind: 'single', option_id: 'opt_0_1' } },
  });
  assert.equal(km.resolveKmPermission('rc:other', { allow: true }), false, 'not ours');
});

test('active model: the session setting; a fresh pick is pending until reported', async () => {
  // The drive test above switched the session to k2-turbo.
  assert.deepEqual(await km.getKmActiveModel(SID), { model: 'kimi/k2-turbo', modelId: 'kimi/k2-turbo', source: 'agent' });
  // Answers only after the agent took the write.
  assert.deepEqual(await km.setKmSessionModel(SID, 'kimi/k2'), { ok: true, applied: true });
  await tick(); // profile applied -> agent frame with the new model
  assert.deepEqual(await km.getKmActiveModel(SID), { model: 'kimi/k2', modelId: 'kimi/k2', source: 'agent' });
  // A refused write is reported and holds nothing: the agent's model stands.
  const refused = await km.setKmSessionModel(SID, 'kimi/refused');
  assert.equal(refused.ok, false);
  assert.match(refused.error ?? '', /unknown model alias/);
  assert.deepEqual(await km.getKmActiveModel(SID), { model: 'kimi/k2', modelId: 'kimi/k2', source: 'agent' });
  // No session yet: nothing to write, the pick is held for the first turn.
  assert.deepEqual(await km.setKmSessionModel('kms_my_agent_none', 'kimi/k2'), { ok: true, applied: false });
  assert.deepEqual(await km.setKmSessionModel('kms_my_agent_none', 'default'), { ok: true, applied: false });
  const models = await km.listKmModels('my_agent');
  assert.deepEqual(models[0], { value: 'kimi/k2', label: 'Kimi K2', efforts: ['low', 'high'], defaultEffort: null });
});
