// /clear on a live agent leaves a `conversation_reset` in the relay stream.
//  - live: the reset frame renders the "Conversation cleared" row and a
//    `complete` at once (sender and every other viewer), and closes the turn;
//  - waitForConversationReset: resolves with the NEW reset only;
//  - history: cut at the newest reset (the marker renders as the divider).
import assert from 'node:assert/strict';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { mkdtempSync } from 'node:fs';
import { after, before, test } from 'node:test';
import type { AddressInfo } from 'node:net';

import { WebSocketServer, type WebSocket } from 'ws';

type RelayEvent = Record<string, unknown>;
const eventsBySession = new Map<string, RelayEvent[]>();
const socketsBySession = new Map<string, WebSocket>();
let rosterRows: Array<Record<string, unknown>> = [];

const server = http.createServer((req, res) => {
  const url = req.url || '';
  if (url.startsWith('/v1/code/sessions')) {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ data: rosterRows, next_cursor: null }));
    return;
  }
  const sessionId = /\/v1\/sessions\/([^/]+)\/events/.exec(url)?.[1] || '';
  const all = eventsBySession.get(sessionId) || [];
  const afterId = new URL(url, 'http://x').searchParams.get('after_id');
  const start = afterId ? all.findIndex((e) => e.uuid === afterId) + 1 : 0;
  const data = all.slice(start);
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ data, has_more: false, last_id: data.at(-1)?.uuid ?? afterId }));
});
const wss = new WebSocketServer({ server });
wss.on('connection', (socket, req) => {
  const sessionId = /\/ws\/([^/]+)\/subscribe/.exec(req.url || '')?.[1] || '';
  socketsBySession.set(sessionId, socket);
});

let rc: typeof import('../../../remote-control/rc-client.js');
let sessions: typeof import('../services/sessions.service.js');

before(async () => {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  process.env.RC_BASE_URL = `http://127.0.0.1:${port}`;
  process.env.RC_ACCOUNTS = JSON.stringify([{ label: 'test', token: 'tok', orgUuid: 'org' }]);
  process.env.RC_EVENTS_CACHE_DIR = mkdtempSync(path.join(os.tmpdir(), 'rc-reset-events-'));
  // Keep the roster off this machine's real OpenCode/Codex registrations.
  process.env.OC_REGISTRY_DIR = mkdtempSync(path.join(os.tmpdir(), 'rc-reset-oc-'));
  process.env.CX_REGISTRY_DIR = mkdtempSync(path.join(os.tmpdir(), 'rc-reset-cx-'));
  process.env.DATABASE_PATH = path.join(mkdtempSync(path.join(os.tmpdir(), 'rc-reset-db-')), 'auth.db');
  rc = await import('../../../remote-control/rc-client.js');
  sessions = await import('../services/sessions.service.js');
});

after(async () => {
  for (const client of wss.clients) client.terminate();
  wss.close();
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

const ts = (offsetMs = 0) => new Date(Date.now() + offsetMs).toISOString();
const user = (uuid: string, text: string): RelayEvent => ({
  uuid, type: 'user', message: { role: 'user', content: text }, created_at: ts(-5000), timestamp: ts(-5000),
});
const assistantText = (uuid: string, text: string): RelayEvent => ({
  uuid, type: 'assistant', message: { role: 'assistant', model: 'claude-opus-5-5', content: [{ type: 'text', text }] }, created_at: ts(-4000),
});
const result = (uuid: string): RelayEvent => ({ uuid, type: 'result', subtype: 'success', created_at: ts(-3000) });
const reset = (uuid: string, offsetMs = 0): RelayEvent => ({
  uuid, type: 'conversation_reset', new_conversation_id: uuid, trigger: 'clear', created_at: ts(offsetMs),
});
const clearRecords = (prefix: string): RelayEvent[] => [
  { uuid: `${prefix}-caveat`, type: 'user', isSynthetic: true, message: { role: 'user', content: '<local-command-caveat>The command below was run directly in Claude Code.</local-command-caveat>' }, created_at: ts() },
  { uuid: `${prefix}-cmd`, type: 'user', message: { role: 'user', content: '<command-name>/clear</command-name>\n<command-message>clear</command-message>\n<command-args></command-args>' }, created_at: ts() },
  { uuid: `${prefix}-res`, type: 'result', subtype: 'success', num_turns: 0, created_at: ts() },
];

const normalize = (raw: unknown, sessionId: string) =>
  sessions.sessionsService.normalizeMessage('claude', raw, sessionId);

test('live: a conversation_reset frame renders the divider row + complete for every viewer', async () => {
  const sid = 'cse_live_reset';
  eventsBySession.set(sid, [user('u1', 'hello'), assistantText('a1', 'hi'), result('r1')]);
  const framesA: Array<Record<string, unknown>> = [];
  const framesB: Array<Record<string, unknown>> = [];
  const writerA = { send: (f: Record<string, unknown>) => framesA.push(f), readyState: 1 };
  const writerB = { send: (f: Record<string, unknown>) => framesB.push(f), readyState: 1 };
  await rc.attachSession(sid, writerA, normalize);
  await rc.attachSession(sid, writerB, normalize);
  for (let i = 0; i < 50 && !socketsBySession.get(sid); i++) await new Promise((r) => setTimeout(r, 10));
  const socket = socketsBySession.get(sid);
  assert.ok(socket);
  socket.send(JSON.stringify(reset('conv-live')));
  await new Promise((r) => setTimeout(r, 100));
  for (const frames of [framesA, framesB]) {
    const row = frames.find((f) => f.kind === 'system');
    assert.ok(row, 'divider row emitted');
    assert.equal(row.content, 'Conversation cleared');
    assert.equal(row.id, 'conv-live');
    assert.equal(row.isSystemNotice, true);
    assert.ok(frames.some((f) => f.kind === 'complete'), 'complete emitted without waiting for the result');
  }
  rc.detachSession(sid);
});

test('waitForConversationReset: ignores the pre-existing reset, resolves with the new one, null on timeout', async () => {
  const sid = 'cse_wait_reset';
  eventsBySession.set(sid, [user('u1', 'x'), result('r1'), reset('conv-old', -60_000)]);
  const before = await rc.getLatestConversationReset(sid);
  assert.equal(before?.conversationId, 'conv-old');
  const startedAt = Date.now();
  assert.equal(await rc.waitForConversationReset(sid, { afterUuid: before?.uuid ?? null, sinceMs: startedAt, timeoutMs: 600 }), null);
  setTimeout(() => {
    eventsBySession.set(sid, [...(eventsBySession.get(sid) || []), reset('conv-new'), ...clearRecords('n')]);
  }, 200);
  const got = await rc.waitForConversationReset(sid, { afterUuid: before?.uuid ?? null, sinceMs: startedAt, timeoutMs: 3000 });
  assert.equal(got?.conversationId, 'conv-new');

  // A stale cache must not pass an OLD reset off as new when no snapshot existed.
  const sid2 = 'cse_wait_stale';
  eventsBySession.set(sid2, [reset('conv-ancient', -10 * 60_000)]);
  assert.equal(await rc.waitForConversationReset(sid2, { afterUuid: null, sinceMs: Date.now(), timeoutMs: 600 }), null);
});

test('history: cut at the newest conversation_reset, which renders as the divider', async () => {
  const sid = 'cse_history_reset';
  rosterRows = [{ id: sid, title: 'probe', connection_status: 'connected', status: 'active', worker_status: 'idle', created_at: ts(-60_000), last_event_at: ts() }];
  eventsBySession.set(sid, [
    user('u1', 'first question'), assistantText('a1', 'first answer'), result('r1'),
    reset('conv-1', -2000), ...clearRecords('c1'),
    user('u2', 'second question'), assistantText('a2', 'second answer'), result('r2'),
    reset('conv-2', -1000), ...clearRecords('c2'),
    user('u3', 'after clear'), assistantText('a3', 'fresh answer'), result('r3'),
  ]);
  const history = await sessions.sessionsService.fetchHistory(sid, {});
  const visible = history.messages.map((m) => `${m.kind}:${String((m as { content?: unknown }).content ?? '')}`);
  assert.equal(visible[0], 'system:Conversation cleared');
  assert.equal(history.messages[0].id, 'conv-2');
  assert.ok(!visible.some((v) => v.includes('first') || v.includes('second')), `pre-clear rows dropped: ${visible.join(' | ')}`);
  assert.ok(visible.some((v) => v.includes('after clear')));
  assert.ok(visible.some((v) => v.includes('fresh answer')));
  assert.ok(!visible.some((v) => v.includes('/clear') || v.includes('Caveat') || v.includes('local-command')), 'command records stay hidden');
  assert.equal(history.hasMore, false);
});

const textOf = (f: Record<string, unknown>) => String(f.content ?? '');
const waitForSocket = async (sid: string) => {
  for (let i = 0; i < 50 && !socketsBySession.get(sid); i++) await new Promise((r) => setTimeout(r, 10));
  const socket = socketsBySession.get(sid);
  assert.ok(socket);
  return socket;
};

test('missed reset: a /clear the socket never streamed still empties the replay buffer', async () => {
  const sid = 'cse_missed_reset';
  eventsBySession.set(sid, [user('u1', 'old question'), assistantText('a1', 'old answer'), result('r1')]);
  const framesA: Array<Record<string, unknown>> = [];
  await rc.attachSession(sid, { send: (f: Record<string, unknown>) => framesA.push(f) }, normalize);
  const socket = await waitForSocket(sid);
  // A turn streams live (buffered for replay) but never ends on the socket.
  socket.send(JSON.stringify(user('u2', 'cleared question')));
  socket.send(JSON.stringify(assistantText('a2', 'cleared answer')));
  await new Promise((r) => setTimeout(r, 100));
  // The /clear lands in the relay, but the (stale) socket never delivers it.
  const startedAt = Date.now();
  const snapshot = await rc.getLatestConversationReset(sid);
  setTimeout(() => {
    eventsBySession.set(sid, [...(eventsBySession.get(sid) || []), user('u2', 'cleared question'),
      assistantText('a2', 'cleared answer'), reset('conv-missed'), ...clearRecords('m')]);
  }, 100);
  const got = await rc.waitForConversationReset(sid, { afterUuid: snapshot?.uuid ?? null, sinceMs: startedAt, timeoutMs: 3000 });
  assert.equal(got?.conversationId, 'conv-missed');
  assert.ok(framesA.some((f) => f.kind === 'system' && f.id === 'conv-missed'), 'viewer gets the divider');
  // A keepalive re-subscribe must not resurrect the cleared turn.
  const framesB: Array<Record<string, unknown>> = [];
  await rc.attachSession(sid, { send: (f: Record<string, unknown>) => framesB.push(f) }, normalize);
  assert.ok(!framesB.some((f) => textOf(f).includes('cleared')), `no pre-clear replay: ${framesB.map(textOf).join(' | ')}`);
  assert.ok(framesB.some((f) => f.kind === 'complete'), 'turn-end still replayed');
  rc.detachSession(sid);
});

test('top-up across a /clear: the recovered gap is cut at the reset', async () => {
  const sid = 'cse_topup_reset';
  eventsBySession.set(sid, [user('u1', 'first question'), assistantText('a1', 'first answer'), result('r1')]);
  await rc.getSessionEventsCached(sid); // warm cache = pre-attach baseline
  eventsBySession.set(sid, [...(eventsBySession.get(sid) || []),
    user('u2', 'gap question'), assistantText('a2', 'gap answer'), result('r2'),
    reset('conv-gap'), ...clearRecords('g')]);
  const frames: Array<Record<string, unknown>> = [];
  await rc.attachSession(sid, { send: (f: Record<string, unknown>) => frames.push(f) }, normalize);
  for (let i = 0; i < 50 && !frames.some((f) => f.kind === 'complete'); i++) await new Promise((r) => setTimeout(r, 20));
  assert.ok(frames.some((f) => f.kind === 'system' && f.id === 'conv-gap'), 'divider emitted');
  assert.ok(!frames.some((f) => textOf(f).includes('gap ')), `pre-clear rows not emitted: ${frames.map(textOf).join(' | ')}`);
  rc.detachSession(sid);
});

test('one writer per socket: re-subscribing the same socket does not duplicate frames', async () => {
  const sid = 'cse_writer_dedupe';
  eventsBySession.set(sid, [result('r0')]);
  const raw = { readyState: 1, sent: [] as unknown[] };
  const wrap = () => ({ ws: raw, send: (f: unknown) => raw.sent.push(f) });
  await rc.attachSession(sid, wrap(), normalize);
  await rc.attachSession(sid, wrap(), normalize);
  await rc.attachSession(sid, wrap(), normalize);
  const socket = await waitForSocket(sid);
  raw.sent.length = 0;
  socket.send(JSON.stringify(assistantText('a-once', 'exactly once')));
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(raw.sent.filter((f) => (f as Record<string, unknown>).id === 'a-once_0' || textOf(f as Record<string, unknown>) === 'exactly once').length, 1);
  rc.detachSession(sid);
});
