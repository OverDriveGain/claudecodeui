// Live Mistral Vibe agents in server/remote-control/vb-client.js, run against a
// mock broker (loopback TCP, NDJSON, `{"token"}` first line, then the
// vibe-app-server JSON-RPC protocol).
//  - ids: vbs_<agent>_<uuid> <-> the vibe session uuid; agent names may hold `_`.
//  - roster: one row per registration, leaf = newest root session in the cwd,
//    running/awaiting from the session status; the token line is sent first.
//  - history: session/read entries, harness/system rows hidden, effects -> tool_use.
//  - drive: resume (attach) -> model write -> turn/start; append patches stream
//    as stream_delta, turn/completed -> complete (+ push preview); a busy agent
//    queues via session/turn/enqueue; a TUI-held session and a missing key fail
//    with readable reasons.
//  - callbacks: callback/call is acknowledged, shown as permission_request /
//    AskUserQuestion, and answered through callback/result.
//  - active model: the session's own model; a fresh pick reads 'pending'.
import assert from 'node:assert/strict';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { after, before, beforeEach, test } from 'node:test';
import type { AddressInfo } from 'node:net';

const TOKEN = 'tok-vibe';
const CWD = '/home/tenant/work';
const UUID = '2d1fef62-0b1e-4c55-9a3e-6f2f0c1a9b10';
const SID = `vbs_my_agent_${UUID}`;

type Json = Record<string, any>;
const calls: Array<{ method: string; params: Json }> = [];
const acks: Json[] = [];
const firstLines: Json[] = [];
let sessions: Json[] = [];
let history: Json[] = [];
let sessionModel: string | null = null;
let turnStartError: Json | null = null;
let resumeError: Json | null = null;
let activeCallbacks: Json[] = [];
const sockets = new Set<net.Socket>();

const send = (sock: net.Socket, msg: Json) => sock.write(`${JSON.stringify({ jsonrpc: '2.0', ...msg })}\n`);
const notifyAll = (method: string, params: Json) => {
  for (const s of sockets) send(s, { method, params: { eventId: 1, emittedAt: 0, sessionId: UUID, ...params } });
};

const publicSession = (over: Json = {}) => ({
  id: UUID, title: null, preview: '', status: { type: 'idle' }, createdAt: 1, updatedAt: 2, cwd: CWD,
  model: sessionModel, ...over,
});
const stateOf = () => ({
  format: 'vibe.public-session-state/v1', eventId: 3, session: publicSession(), history, historyBeforeCursor: null, turns: [],
  activeCallbacks,
});

function handle(sock: net.Socket, msg: Json) {
  if (msg.method === undefined) { acks.push(msg); return; }
  if (msg.id === undefined) return; // `initialized`
  calls.push({ method: msg.method, params: msg.params });
  const reply = (result: Json) => send(sock, { id: msg.id, result });
  const fail = (error: Json) => send(sock, { id: msg.id, error });
  switch (msg.method) {
    case 'initialize': reply({ serverInfo: { name: 'vibe-app-server', version: '3.2.7' }, protocolVersion: 1 }); return;
    case 'session/list': reply({ items: sessions, nextCursor: null, previousCursor: null }); return;
    case 'session/read': reply({ eventId: 3, state: stateOf() }); return;
    case 'session/resume':
      if (resumeError) { fail(resumeError); return; }
      reply({ eventId: 3, state: stateOf(), runtimeGeneration: 'g1' });
      return;
    case 'config/read':
      // With a sessionId: that session's runtime config (attached session only).
      if (msg.params.sessionId && msg.params.sessionId !== UUID) { fail({ code: 'not_found', message: 'Session not found' }); return; }
      reply({ config: {
        activeModel: { alias: msg.params.sessionId ? (sessionModel ?? 'mistral-large-4-0') : 'mistral-large-4-0' },
        models: [{ name: 'mistral-large-4-0', alias: 'mistral-large-4-0', displayName: 'Mistral Large 4', thinking: 'high', thinkingLevels: ['low', 'medium', 'high'] }],
      } });
      return;
    case 'config/model/write':
      // Applied a moment later, so a read right after a pick still sees the old model.
      setTimeout(() => {
        sessionModel = msg.params.modelAlias ?? sessionModel;
        reply({});
        notifyAll('session/updated', { patch: [{ op: 'replace', path: '/model', value: sessionModel }] });
      }, 150);
      return;
    case 'turn/start':
      if (turnStartError) { fail(turnStartError); return; }
      reply({ eventId: 4, turn: { id: 't9', sessionId: UUID, status: 'in_progress', startedAt: 1 }, runtimeGeneration: 'g1' });
      return;
    case 'session/turn/enqueue': reply({ queueItemId: 'q1', waits: true }); return;
    default: reply({ accepted: true, eventId: 5 }); // callback/result, turn/interrupt, …
  }
}

const server = net.createServer((sock) => {
  sock.setEncoding('utf8');
  let buf = '';
  let authed = false;
  sock.on('error', () => {});
  sock.on('close', () => sockets.delete(sock));
  sock.on('data', (chunk: string) => {
    buf += chunk;
    let idx;
    while ((idx = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, idx);
      buf = buf.slice(idx + 1);
      const msg = JSON.parse(line);
      if (!authed) {
        firstLines.push(msg);
        if (msg.token !== TOKEN) { sock.destroy(); return; }
        authed = true;
        sockets.add(sock);
        continue;
      }
      handle(sock, msg);
    }
  });
});

const tick = (ms = 60) => new Promise((r) => setTimeout(r, ms));

/** Poll until `cond` holds: the mock and the client share one event loop. */
async function until(cond: () => boolean | Promise<boolean>, what: string, ms = 5000) {
  const deadline = Date.now() + ms;
  while (!(await cond())) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await tick(20);
  }
}

let vb: typeof import('@/remote-control/vb-client.js');

function fakeWriter() {
  const frames: Array<Record<string, any>> = [];
  return { frames, writer: { send: (f: Record<string, any>) => { frames.push(f); } } };
}

const msgEntry = (id: string, role: string, text: string, over: Json = {}) => ({
  type: 'message', id, sessionId: UUID, createdAt: 1, updatedAt: 1, generationStatus: 'completed',
  role, content: [{ type: 'text', text }], ...over,
});

before(async () => {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  const regDir = mkdtempSync(path.join(os.tmpdir(), 'vb-reg-'));
  writeFileSync(path.join(regDir, 'my_agent.json'), JSON.stringify({ name: 'my_agent', port, host: '127.0.0.1', cwd: CWD, token: TOKEN }));
  process.env.VB_REGISTRY_DIR = regDir;
  process.env.VB_EVENTS_CACHE_DIR = mkdtempSync(path.join(os.tmpdir(), 'vb-cache-'));
  vb = await import('@/remote-control/vb-client.js');
});

after(() => {
  for (const s of sockets) s.destroy();
  server.close();
});

beforeEach(() => {
  calls.length = 0;
  turnStartError = null;
  resumeError = null;
  sessions = [];
  history = [];
});

test('ids: vbs_<agent>_<uuid> maps to the vibe session id and back', () => {
  assert.deepEqual(vb.parseVbId(SID), { agent: 'my_agent', tail: UUID, session: UUID });
  assert.equal(vb.makeVbId('my_agent', UUID), SID);
  assert.equal(vb.parseVbId('vbs_x_none')?.session, 'none');
  assert.equal(vb.parseVbId('kms_a_b'), null);
  assert.equal(vb.parseVbId('vbs_noagent'), null);
});

test('roster: newest root session in the cwd is the leaf; the token line goes first', async () => {
  sessions = [
    publicSession({ id: 'aaaaaaaa-0000-4000-8000-000000000000', parentSessionId: UUID, status: { type: 'running', activeTurnId: 'x' } }),
    publicSession({ status: { type: 'blocked', activeTurnId: 't1', callbackId: 'c1', reason: 'approval' }, updatedAt: Date.parse('2026-12-20T10:00:00Z') }),
  ];
  const rows = await vb.listVbAgents();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].id, SID);
  assert.equal(rows[0].title, 'my_agent');
  assert.equal(rows[0].running, true, 'an open approval keeps the turn running');
  assert.equal(rows[0].awaiting, true);
  assert.equal(rows[0].provider, 'vibe');
  assert.equal(rows[0].lastEventAt, '2026-12-20T10:00:00.000Z');
  assert.deepEqual(firstLines[0], { token: TOKEN });
  assert.deepEqual(calls.find((c) => c.method === 'session/list')?.params, { limit: 20, cwd: CWD });
});

test('history: entries translate; harness-written user rows, drafts and callbacks stay hidden', async () => {
  history = [
    msgEntry('u1', 'user', 'hello', { source: 'turn_start' }),
    msgEntry('n1', 'user', 'internal note', { source: 'harness' }),
    { type: 'reasoning', id: 'r1', sessionId: UUID, createdAt: 1, updatedAt: 1, generationStatus: 'completed', text: 'thinking…' },
    {
      type: 'effect', id: 'e1', sessionId: UUID, createdAt: 1, updatedAt: 1, generationStatus: 'completed', title: 'bash',
      detail: { kind: 'shell', toolName: 'bash', display: {}, input: { command: 'ls' } },
      state: { status: 'completed', outputText: 'a\nb', display: {} },
    },
    { type: 'callback', id: 'c1', sessionId: UUID, createdAt: 1, updatedAt: 1, generationStatus: 'completed', callbackId: 'c1', title: 'x', detail: { kind: 'approval' }, state: { status: 'answered' } },
    msgEntry('a1', 'assistant', 'first', { source: 'harness', outcome: { type: 'committed' } }),
    msgEntry('a0', 'assistant', 'dropped draft', { outcome: { type: 'discarded', cause: 'retry' } }),
  ];
  const rows = await vb.getVbSessionRows(SID);
  const msgs = vb.normalizeVbEntries(rows, SID) as Array<Record<string, any>>;
  assert.deepEqual(msgs.map((m) => [m.role ?? m.kind, m.content ?? m.toolName]), [
    ['user', 'hello'], ['thinking', 'thinking…'], ['tool_use', 'bash'], ['assistant', 'first'],
  ]);
  assert.deepEqual(msgs[2].toolInput, { command: 'ls' });
  assert.equal(msgs[2].output, 'a\nb');
  const read = calls.find((c) => c.method === 'session/read');
  assert.deepEqual(read?.params, { sessionId: UUID, history: { limit: 500, direction: 'backward' }, turns: { limit: 1 } });
});

test('drive: attach, model pick, turn/start; appended text streams and the turn completes', async () => {
  const { frames, writer } = fakeWriter();
  const completed: string[] = [];
  await vb.driveVbSession({
    ws: writer, sessionId: SID, command: 'do it', model: 'devstral-2', effort: undefined,
    onTurnComplete: (preview: string) => { completed.push(preview); },
  });
  const methods = calls.map((c) => c.method);
  const resume = methods.indexOf('session/resume');
  const write = methods.indexOf('config/model/write');
  const start = methods.indexOf('turn/start');
  assert.ok(resume >= 0 && resume < write && write < start, `order: ${methods.join(',')}`);
  assert.deepEqual(calls[resume].params, { sessionId: UUID, agentConfig: { cwd: CWD }, historyLimit: 1 });
  assert.deepEqual(calls[write].params, { sessionId: UUID, modelAlias: 'devstral-2', sessionOnly: true });
  assert.equal(calls[start].params.sessionId, UUID);
  assert.deepEqual(calls[start].params.message, [{ type: 'text', text: 'do it' }]);
  assert.match(calls[start].params.deliveryId, /^mymu-[0-9a-f-]+$/);

  notifyAll('turn/started', { turn: { id: 't9', sessionId: UUID, status: 'in_progress', startedAt: 1 } });
  notifyAll('history/entryAdded', { turnId: 't9', entry: msgEntry('a9', 'assistant', 'Do', { generationStatus: 'in_progress', updatedAt: 1 }) });
  notifyAll('history/entryUpdated', { turnId: 't9', entryId: 'a9', patch: [{ op: 'append', path: '/content/0/text', value: 'ne.' }] });
  notifyAll('history/entryUpdated', { turnId: 't9', entryId: 'a9', patch: [{ op: 'replace', path: '/generationStatus', value: 'completed' }] });
  notifyAll('turn/completed', { turn: { id: 't9', sessionId: UUID, status: 'completed', startedAt: 1, completedAt: 2 } });
  await until(() => frames.some((f) => f.kind === 'complete'), 'turn complete');

  assert.deepEqual(frames.filter((f) => f.kind === 'stream_delta').map((f) => f.content), ['Do', 'ne.']);
  assert.ok(frames.some((f) => f.kind === 'text' && f.role === 'assistant' && f.content === 'Done.'));
  assert.ok(frames.some((f) => f.kind === 'complete' && f.exitCode === 0));
  assert.deepEqual(completed, ['Done.']);
});

test('drive: a busy agent queues the message; the attached session is not resumed again', async () => {
  turnStartError = { code: 'conflict', message: 'A turn is already running: tX', data: { harnessCode: 'turn_conflict', details: { active_turn_id: 'tX' } } };
  const { frames, writer } = fakeWriter();
  await vb.driveVbSession({ ws: writer, sessionId: SID, command: 'next', model: undefined, effort: undefined, onTurnComplete: undefined });
  assert.ok(!calls.some((c) => c.method === 'session/resume'), 'already the attached root');
  const enqueue = calls.find((c) => c.method === 'session/turn/enqueue');
  assert.deepEqual(enqueue?.params.entries, [{ role: 'user', content: [{ type: 'text', text: 'next' }] }]);
  assert.ok(!calls.some((c) => c.method === 'session/turn/queue/resume'));
  assert.ok(!frames.some((f) => f.kind === 'error'));

  // After an interrupt the queue is paused: a new send queues and unpauses it.
  calls.length = 0;
  turnStartError = { code: 'conflict', message: 'Resume queued turns before starting a direct turn', data: { harnessCode: 'turn_queue_pending' } };
  await vb.driveVbSession({ ws: writer, sessionId: SID, command: 'carry on', model: undefined, effort: undefined, onTurnComplete: undefined });
  assert.deepEqual(calls.map((c) => c.method).slice(-2), ['session/turn/enqueue', 'session/turn/queue/resume']);
});

test('drive: a TUI-held session and a missing key fail with readable reasons', async () => {
  turnStartError = { code: 'conflict', message: 'Session is already open', data: { harnessCode: 'session_busy' } };
  const a = fakeWriter();
  await vb.driveVbSession({ ws: a.writer, sessionId: SID, command: 'hi', model: undefined, effort: undefined, onTurnComplete: undefined });
  assert.match(a.frames.find((f) => f.kind === 'error')?.content || '', /open in a terminal/);
  assert.ok(a.frames.some((f) => f.kind === 'complete' && f.exitCode === 1));

  turnStartError = { code: 'unauthorized', message: 'Missing MISTRAL_API_KEY environment variable for mistral provider', data: { provider: 'mistral', env_key: 'MISTRAL_API_KEY' } };
  const b = fakeWriter();
  await vb.driveVbSession({ ws: b.writer, sessionId: SID, command: 'hi', model: undefined, effort: undefined, onTurnComplete: undefined });
  assert.match(b.frames.find((f) => f.kind === 'error')?.content || '', /no Mistral credential/);
});

test('callbacks: acknowledged at once, shown in the GUI, answered via callback/result', async () => {
  const { frames, writer } = fakeWriter();
  await vb.attachVbSession(SID, writer);
  const approval = {
    type: 'callback', id: 'ca', sessionId: UUID, createdAt: 1, updatedAt: 1, generationStatus: 'in_progress',
    callbackId: 'cb-approve', title: 'bash', state: { status: 'open' },
    detail: { kind: 'approval', effect: { kind: 'shell', toolName: 'bash', display: {}, input: { command: 'rm -rf build' } }, choices: ['approve', 'approve_for_session', 'deny', 'cancel_turn'], reason: 'deletes files' },
  };
  const question = {
    type: 'callback', id: 'cq', sessionId: UUID, createdAt: 1, updatedAt: 1, generationStatus: 'in_progress',
    callbackId: 'cb-ask', title: 'ask', state: { status: 'open' },
    detail: { kind: 'user_input', request: { questions: [{ question: 'Which?', header: 'Pick', options: [{ label: 'A' }, { label: 'B' }] }] } },
  };
  for (const s of sockets) {
    send(s, { id: 501, method: 'callback/call', params: { callback: approval } });
    send(s, { id: 502, method: 'callback/call', params: { callback: question } });
    send(s, { id: 503, method: 'callback/call', params: { callback: approval } }); // re-delivery
  }
  await until(() => acks.filter((a) => a.id >= 501).length === 3, 'three acknowledgements');
  assert.deepEqual(acks.filter((a) => a.id >= 501).map((a) => [a.id, a.result]), [
    [501, { callbackId: 'cb-approve', accepted: true }],
    [502, { callbackId: 'cb-ask', accepted: true }],
    [503, { callbackId: 'cb-approve', accepted: true }],
  ]);
  const prompts = frames.filter((f) => f.kind === 'permission_request');
  assert.equal(prompts.length, 2, 'a re-delivered callback shows once');
  const ap = prompts.find((f) => f.toolName === 'bash')!;
  const q = prompts.find((f) => f.toolName === 'AskUserQuestion')!;
  assert.deepEqual(ap.input, { command: 'rm -rf build', reason: 'deletes files' });
  assert.equal(q.input.questions[0].options[1].label, 'B');

  assert.equal(vb.resolveVbPermission(ap.requestId, { allow: true, rememberEntry: true }), true);
  assert.equal(vb.resolveVbPermission(q.requestId, { allow: true, updatedInput: { answers: { 'Which?': 'B' } } }), true);
  await until(() => calls.filter((c) => c.method === 'callback/result').length === 2, 'two answers');
  const results = calls.filter((c) => c.method === 'callback/result');
  assert.deepEqual(results.find((r) => r.params.result.callbackId === 'cb-approve')?.params, {
    sessionId: UUID, result: { callbackId: 'cb-approve', output: { type: 'approval', decision: { type: 'approve_for_session' } } },
  });
  assert.deepEqual(results.find((r) => r.params.result.callbackId === 'cb-ask')?.params.result.output, {
    type: 'user_input', result: { answers: [{ question: 'Which?', answer: 'B', isOther: false }], cancelled: false },
  });
  assert.ok(frames.some((f) => f.kind === 'permission_cancelled' && f.requestId === ap.requestId));
  assert.equal(vb.resolveVbPermission('rc:other', { allow: true }), false, 'not ours');
});

test('abort interrupts the active turn by id', async () => {
  notifyAll('turn/started', { turn: { id: 't10', sessionId: UUID, status: 'in_progress', startedAt: 1 } });
  await tick(100);
  assert.equal(vb.abortVbSession(SID), true);
  await until(() => calls.some((c) => c.method === 'turn/interrupt'), 'interrupt');
  assert.deepEqual(calls.find((c) => c.method === 'turn/interrupt')?.params, { sessionId: UUID, expectedTurnId: 't10' });
});

test('active model: the session\'s own model; a fresh pick is pending until reported', async () => {
  // The drive test above pinned devstral-2 on the session.
  assert.deepEqual(await vb.getVbActiveModel(SID), { model: 'devstral-2', modelId: 'devstral-2', source: 'agent' });
  assert.equal(vb.setVbSessionModel(SID, 'mistral-large-4-0'), true);
  assert.equal((await vb.getVbActiveModel(SID))?.source, 'pending');
  // Attached session: written now, reported once the agent applied it.
  await until(async () => (await vb.getVbActiveModel(SID))?.source === 'agent', 'pick reported');
  assert.deepEqual(await vb.getVbActiveModel(SID), { model: 'mistral-large-4-0', modelId: 'mistral-large-4-0', source: 'agent' });
  sessionModel = null; // follows the default -> the agent's active model
  assert.equal((await vb.getVbActiveModel(SID))?.model, 'mistral-large-4-0');
  const models = await vb.listVbModels('my_agent');
  assert.deepEqual(models[0], { value: 'mistral-large-4-0', label: 'Mistral Large 4', efforts: ['low', 'medium', 'high'], defaultEffort: 'high' });
});

test('attach: an approval a previous MyMu acknowledged but never answered is recovered', async () => {
  activeCallbacks = [{
    type: 'callback', id: 'old', sessionId: UUID, createdAt: 1, updatedAt: 1, generationStatus: 'in_progress',
    callbackId: 'cb-left-open', title: 'Approve bash', state: { status: 'open' },
    detail: { kind: 'approval', effect: { kind: 'shell', toolName: 'bash', display: {}, input: { command: 'make' } }, choices: ['approve', 'deny'] },
  }];
  const { frames, writer } = fakeWriter();
  await vb.attachVbSession(SID, writer);
  activeCallbacks = [];
  const prompt = frames.find((f) => f.kind === 'permission_request');
  assert.equal(prompt?.requestId, 'vb:my_agent:cb-left-open');
  assert.equal(vb.resolveVbPermission(prompt!.requestId, { allow: false, message: 'not now' }), true);
  await until(() => calls.some((c) => c.method === 'callback/result'), 'answer');
  assert.deepEqual(calls.find((c) => c.method === 'callback/result')?.params.result.output, {
    type: 'approval', decision: { type: 'deny' }, feedback: 'not now',
  });
});
