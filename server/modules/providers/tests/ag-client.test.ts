// Live Google Antigravity agents: server/remote-control/ag-client.js through
// the REAL broker (scripts/antigravity-agent-broker.mjs) holding a fake
// `agy acp` (fixtures/fake-agy.mjs: Agent Client Protocol v1 on stdio, no model).
//  - ids: ags_<agent>_<session>; agent names may hold `_`.
//  - roster: placeholder before the first turn, then the newest conversation;
//    running while a turn is open.
//  - a turn: session/new → prompt → thought, tool call, streamed reply, end;
//    the end comes from the broker's `_mymu/turn_ended`, not the request.
//  - history: the rows this server saved; a conversation it never saw is read
//    by `session/load` (replay) after the agent process restarted.
//  - approvals: session/request_permission → permission_request → the option
//    the agent offered; abort cancels the turn.
//  - model / thinking level: the session's own settings, written through
//    session/set_config_option; a pick for a session not open yet is held.
//  - a signed-out agent: listed, with the reason, and a send says what to do.
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, before, test } from 'node:test';

const here = path.dirname(fileURLToPath(import.meta.url));
const BROKER = path.resolve(here, '../../../../scripts/antigravity-agent-broker.mjs');
const FAKE = path.join(here, 'fixtures', 'fake-agy.mjs');

type Json = Record<string, any>;

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-engine-'));
const registry = path.join(tmp, 'registry');
const cwd = path.join(tmp, 'work');
fs.mkdirSync(cwd);
const stateFile = path.join(tmp, 'agy-state.json');
const brokers: ChildProcess[] = [];

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function until(cond: () => boolean | Promise<boolean>, what: string, ms = 8000) {
  const deadline = Date.now() + ms;
  while (!(await cond())) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await sleep(25);
  }
}

function startBroker(name: string, env: Json = {}, extra: string[] = []) {
  const proc = spawn(process.execPath, [BROKER, '--name', name, '--cwd', cwd, '--registry', registry, '--agy', FAKE, ...extra], {
    env: { ...process.env, FAKE_AGY_STATE: stateFile, ...env },
    stdio: ['ignore', 'ignore', 'ignore'],
  });
  brokers.push(proc);
  return proc;
}

// The engine is plain JS (inferred param types are too strict for partial calls).
let ag: any;

function fakeWriter() {
  const frames: Json[] = [];
  return { frames, writer: { send: (f: Json) => { frames.push(f); } } };
}

const kinds = (frames: Json[]) => frames.map((f) => f.kind);

before(async () => {
  process.env.AG_REGISTRY_DIR = registry;
  process.env.AG_EVENTS_CACHE_DIR = path.join(tmp, 'cache');
  startBroker('my_agent');
  startBroker('signed-out', { FAKE_AGY_SIGNED_OUT: '1', FAKE_AGY_STATE: path.join(tmp, 'other.json') });
  await until(() => fs.existsSync(path.join(registry, 'my_agent.json')) && fs.existsSync(path.join(registry, 'signed-out.json')), 'registrations');
  ag = await import('@/remote-control/ag-client.js');
});

after(async () => {
  ag.resetAgEngineForTests();
  for (const b of brokers) b.kill('SIGTERM');
  await sleep(100);
});

test('ids: ags_<agent>_<session> maps to the ACP session id and back', () => {
  assert.deepEqual(ag.parseAgId('ags_my_agent_abc-1'), { agent: 'my_agent', tail: 'abc-1', session: 'abc-1' });
  assert.equal(ag.makeAgId('my_agent', 'abc-1'), 'ags_my_agent_abc-1');
  assert.equal(ag.parseAgId('ags_x_none')?.session, 'none');
  assert.equal(ag.parseAgId('vbs_a_b'), null);
  assert.equal(ag.parseAgId('ags_noagent'), null);
});

test('rows: a thought and the reply of one step share the agent\'s message id but not the row id', () => {
  const rows: Json[] = [];
  ag.applyAgUpdate(rows, { sessionUpdate: 'agent_thought_chunk', messageId: 'step-11', content: { type: 'text', text: 'Waiting.' } });
  ag.applyAgUpdate(rows, { sessionUpdate: 'agent_message_chunk', messageId: 'step-11', content: { type: 'text', text: 'Got ' } });
  ag.applyAgUpdate(rows, { sessionUpdate: 'agent_message_chunk', messageId: 'step-11', content: { type: 'text', text: 'it.' } });
  ag.applyAgUpdate(rows, { sessionUpdate: 'agent_message_chunk', messageId: 'step-13', content: { type: 'text', text: '\n\nDone.' } });
  assert.deepEqual(rows.map((r) => [r.t, r.id, r.text]), [
    ['thought', 'step-11-thought', 'Waiting.'],
    ['assistant', 'step-11', 'Got it.'],
    ['assistant', 'step-13', '\n\nDone.'],
  ]);
  const frames = ag.normalizeAgRows(rows, 'ags_a_b');
  assert.equal(new Set(frames.map((f: Json) => f.id)).size, 3);
  assert.equal(frames[2].content, 'Done.', 'the blank lines a reply starts with after a tool call are dropped');
});

test('registration: 0600, carries the launch mode; the roster opens a conversation for an agent that has none', async () => {
  const reg = JSON.parse(fs.readFileSync(path.join(registry, 'my_agent.json'), 'utf8'));
  assert.equal(fs.statSync(path.join(registry, 'my_agent.json')).mode & 0o777, 0o600);
  assert.equal(reg.mode, 'default');
  assert.ok(reg.token.length > 20);
  const rows = await ag.listAgAgents();
  const mine = rows.find((r: Json) => r.title === 'my_agent');
  assert.match(mine.id, /^ags_my_agent_conv-/, 'listed under a real id before its first turn');
  assert.equal((await ag.listAgAgents()).find((r: Json) => r.title === 'my_agent').id, mine.id, 'the same one on every refresh');
  assert.equal(mine.connected, true);
  assert.equal(mine.running, false);
  assert.equal(mine.provider, 'antigravity');
  assert.equal(mine.repo, cwd);
});

let realId = '';

test('first turn: opens a conversation, streams thought / tool / reply, ends on the broker\'s turn end', async () => {
  const { frames, writer } = fakeWriter();
  let pushed: Json | null = null;
  await ag.driveAgSession({
    ws: writer, sessionId: 'ags_my_agent_none', command: 'hello there',
    onTurnComplete: (info: Json) => { pushed = info; },
  });
  await until(() => frames.some((f) => f.kind === 'complete'), 'turn end');
  const created = frames.filter((f) => f.kind === 'session_created').map((f) => f.newSessionId);
  assert.equal(created[0], 'ags_my_agent_none');
  realId = created[1];
  assert.match(realId, /^ags_my_agent_conv-/);
  assert.equal((await ag.listAgAgents()).find((r: Json) => r.title === 'my_agent').id, realId, 'a client still on the placeholder lands on the listed conversation');

  const thinking = frames.find((f) => f.kind === 'thinking');
  assert.equal(thinking?.content, 'Thinking about it.');
  const tools = frames.filter((f) => f.kind === 'tool_use');
  assert.deepEqual(tools.map((t) => t.status), ['running', 'completed']);
  assert.equal(tools[1].output, 'a.txt\nb.txt');
  assert.equal(tools[1].toolInput.command, 'ls');
  const deltas = frames.filter((f) => f.kind === 'stream_delta');
  assert.equal(deltas.map((d) => d.content).join(''), 'You said: hello there');
  const finalText = frames.find((f) => f.kind === 'text' && f.role === 'assistant');
  assert.equal(finalText?.content, 'You said: hello there');
  assert.equal(finalText?.id, deltas[0].id, 'the whole message replaces its own stream');
  const complete = frames.find((f) => f.kind === 'complete');
  assert.equal(complete?.exitCode, 0);
  assert.ok(kinds(frames).indexOf('text') < kinds(frames).indexOf('complete'));
  assert.ok(pushed, 'the turn-complete notifier fired');

  // A client still on the placeholder id reads the conversation its message made.
  const viaPlaceholder = ag.normalizeAgRows(await ag.getAgSessionRows('ags_my_agent_none'), realId);
  assert.deepEqual(viaPlaceholder.filter((m: Json) => m.kind === 'text').map((m: Json) => [m.role, m.content]), [
    ['user', 'hello there'],
    ['assistant', 'You said: hello there'],
  ]);
  assert.deepEqual(await ag.getAgTokenUsage(realId), { usedTokens: 1234, contextWindow: 1000000 });
});

test('roster: the conversation is the leaf once it has a turn', async () => {
  const rows = await ag.listAgAgents();
  const mine = rows.find((r: Json) => r.title === 'my_agent');
  assert.equal(mine.id, realId);
  assert.equal(mine.running, false);
});

test('model and thinking level: read from the session, written through set_config_option, held for a session not open yet', async () => {
  const models = await ag.listAgModels('my_agent');
  assert.deepEqual(models.map((m: Json) => m.value), ['gemini-3-pro', 'gemini-3-flash']);
  assert.deepEqual(models[0].efforts, ['low', 'medium', 'high']);
  assert.equal(models[0].defaultEffort, 'medium');
  assert.deepEqual(await ag.getAgActiveModel(realId), { model: 'gemini-3-pro', modelId: 'gemini-3-pro', source: 'agent' });

  assert.deepEqual(await ag.setAgSessionModel(realId, 'gemini-3-flash'), { ok: true, applied: true });
  assert.deepEqual(await ag.getAgActiveModel(realId), { model: 'gemini-3-flash', modelId: 'gemini-3-flash', source: 'agent' });

  const refused = await ag.setAgSessionModel(realId, 'no-such-model');
  assert.equal(refused.ok, false);
  assert.match(refused.error, /did not accept the model/);

  // A conversation the agent cannot open: the pick waits for its next turn.
  assert.deepEqual(await ag.setAgSessionModel('ags_my_agent_conv-unknown', 'gemini-3-pro'), { ok: true, applied: false });
  assert.deepEqual(await ag.getAgActiveModel('ags_my_agent_conv-unknown'), { model: 'gemini-3-pro', modelId: null, source: 'pending' });
  await ag.setAgSessionModel('ags_my_agent_conv-unknown', 'default');

  // A send's effort pick is written before the prompt.
  const { frames, writer } = fakeWriter();
  await ag.driveAgSession({ ws: writer, sessionId: realId, command: 'again', effort: 'high' });
  await until(() => frames.some((f) => f.kind === 'complete'), 'second turn end');
  assert.equal((await ag.listAgModels('my_agent'))[0].defaultEffort, 'high');
});

test('approval: shown as a permission request, answered with the option the agent offered', async () => {
  const { frames, writer } = fakeWriter();
  await ag.driveAgSession({ ws: writer, sessionId: realId, command: 'ask first' });
  await until(() => frames.some((f) => f.kind === 'permission_request'), 'permission request');
  const request = frames.find((f) => f.kind === 'permission_request') as Json;
  assert.match(request.requestId, /^ag:my_agent:/);
  assert.equal(request.input.command, 'ls');
  assert.equal(request.input.description, 'Run `ls`');
  const rows = await ag.listAgAgents();
  const mine = rows.find((r: Json) => r.title === 'my_agent');
  assert.equal(mine.awaiting, true);
  assert.equal(mine.running, true);

  assert.equal(ag.resolveAgPermission('vb:other:1', { allow: true }), false, 'not ours');
  assert.equal(ag.resolveAgPermission(request.requestId, { allow: true }), true);
  await until(() => frames.some((f) => f.kind === 'complete'), 'turn end after allow');
  assert.ok(frames.some((f) => f.kind === 'permission_cancelled' && f.requestId === request.requestId));
  assert.ok(frames.some((f) => f.kind === 'tool_use' && f.status === 'completed'));
});

test('denied approval: the agent is told no and says so', async () => {
  const { frames, writer } = fakeWriter();
  await ag.driveAgSession({ ws: writer, sessionId: realId, command: 'ask again' });
  await until(() => frames.some((f) => f.kind === 'permission_request'), 'permission request');
  const request = frames.find((f) => f.kind === 'permission_request') as Json;
  ag.resolveAgPermission(request.requestId, { allow: false });
  await until(() => frames.some((f) => f.kind === 'complete'), 'turn end after deny');
  assert.ok(frames.some((f) => f.kind === 'text' && f.content === 'Not allowed, stopping.'));
});

test('abort: session/cancel ends the turn as aborted and closes its tool call', async () => {
  const { frames, writer } = fakeWriter();
  await ag.driveAgSession({ ws: writer, sessionId: realId, command: 'hang please' });
  await until(() => frames.some((f) => f.kind === 'tool_use'), 'tool call');
  assert.equal((await ag.listAgAgents()).find((r: Json) => r.title === 'my_agent').running, true);
  assert.equal(ag.abortAgSession(realId), true);
  await until(() => frames.some((f) => f.kind === 'complete'), 'aborted turn end');
  const complete = frames.find((f) => f.kind === 'complete') as Json;
  assert.equal(complete.aborted, true);
  assert.equal(frames.filter((f) => f.kind === 'tool_use').at(-1)?.status, 'cancelled');
});

test('a failed turn: the reason, then an end with exit code 1', async () => {
  const { frames, writer } = fakeWriter();
  await ag.driveAgSession({ ws: writer, sessionId: realId, command: 'fail now' });
  await until(() => frames.some((f) => f.kind === 'complete'), 'failed turn end');
  assert.equal(frames.find((f) => f.kind === 'error')?.content, 'model backend unavailable');
  assert.equal(frames.find((f) => f.kind === 'complete')?.exitCode, 1);
});

test('a late viewer gets the open turn replayed; a second writer sees the rest live', async () => {
  const first = fakeWriter();
  await ag.driveAgSession({ ws: first.writer, sessionId: realId, command: 'ask the late one' });
  await until(() => first.frames.some((f) => f.kind === 'permission_request'), 'permission request');
  const late = fakeWriter();
  await ag.attachAgSession(realId, late.writer);
  const replayed = late.frames.find((f) => f.kind === 'permission_request') as Json;
  assert.ok(replayed, 'the open approval is replayed to a viewer that opens later');
  ag.resolveAgPermission(replayed.requestId, { allow: true, rememberEntry: true });
  await until(() => late.frames.some((f) => f.kind === 'complete'), 'turn end for the late viewer');
  assert.ok(first.frames.some((f) => f.kind === 'complete'));
});

test('a MyMu restart in the middle of a turn: the open approval comes back, and the turn end still arrives', async () => {
  const before = fakeWriter();
  await ag.driveAgSession({ ws: before.writer, sessionId: realId, command: 'ask across a restart' });
  await until(() => before.frames.some((f) => f.kind === 'permission_request'), 'permission request');
  // The server process goes away: its connection closes, its memory is gone. The broker keeps the agent.
  ag.resetAgEngineForTests();
  await sleep(100);

  const after = fakeWriter();
  await ag.attachAgSession(realId, after.writer);
  await until(() => after.frames.some((f) => f.kind === 'permission_request'), 're-delivered permission request');
  assert.equal((await ag.listAgAgents()).find((r: Json) => r.title === 'my_agent').running, true, 'the broker says the turn is still running');
  const request = after.frames.find((f) => f.kind === 'permission_request') as Json;
  ag.resolveAgPermission(request.requestId, { allow: true });
  await until(() => after.frames.some((f) => f.kind === 'complete'), 'turn end after the restart');
  assert.ok(after.frames.some((f) => f.kind === 'text' && f.content === 'You said: ask across a restart'));
  assert.equal((await ag.listAgAgents()).find((r: Json) => r.title === 'my_agent').running, false);
});

test('a turn that ended while MyMu was away: its reply and its end come from what the broker kept', async () => {
  const before = fakeWriter();
  await ag.driveAgSession({ ws: before.writer, sessionId: realId, command: 'slow one, nobody watching' });
  await until(() => before.frames.some((f) => f.kind === 'tool_use'), 'tool call');
  // The server process goes away before the reply; the turn ends with no client connected.
  ag.resetAgEngineForTests();
  await sleep(700);
  assert.ok(!before.frames.some((f) => f.kind === 'complete'), 'the old connection never saw the end');

  const after = fakeWriter();
  await ag.attachAgSession(realId, after.writer);
  const rows = ag.normalizeAgRows(await ag.getAgSessionRows(realId), realId);
  assert.equal(rows.filter((m: Json) => m.kind === 'text' && m.role === 'assistant').at(-1)?.content, 'You said: slow one, nobody watching');
  assert.equal(rows.filter((m: Json) => m.kind === 'text' && m.role === 'user').at(-1)?.content, 'slow one, nobody watching', 'the prompt was saved when it was sent');
  assert.equal((await ag.listAgAgents()).find((r: Json) => r.title === 'my_agent').running, false, 'the turn is known to be over');
});

test('history survives an agent restart: a conversation this server never saw is read by session/load', async () => {
  // Forget everything this process knows, and the saved rows.
  ag.resetAgEngineForTests();
  fs.rmSync(path.join(tmp, 'cache'), { recursive: true, force: true });
  // Restart the agent side: a new broker + agy process, same conversations on disk.
  const old = brokers[0];
  old.kill('SIGTERM');
  await until(() => !fs.existsSync(path.join(registry, 'my_agent.json')), 'old registration removed');
  startBroker('my_agent', {}, ['--mode', 'accept-edits']);
  await until(() => fs.existsSync(path.join(registry, 'my_agent.json')), 'new registration');
  await sleep(3100); // registration cache

  const messages = ag.normalizeAgRows(await ag.getAgSessionRows(realId), realId);
  const texts = messages.filter((m: Json) => m.kind === 'text').map((m: Json) => [m.role, m.content]);
  assert.deepEqual(texts.slice(0, 2), [['user', 'hello there'], ['assistant', 'You said: hello there']]);
  assert.ok(texts.length >= 6);

  // A pick for a conversation the new process had not opened yet opens it and is written at once.
  ag.resetAgEngineForTests();
  assert.deepEqual(await ag.setAgSessionModel(realId, 'gemini-3-pro'), { ok: true, applied: true });
  assert.deepEqual(await ag.getAgActiveModel(realId), { model: 'gemini-3-pro', modelId: 'gemini-3-pro', source: 'agent' });

  // The reloaded session takes the launch mode of the new registration, and the next turn works.
  const { frames, writer } = fakeWriter();
  await ag.driveAgSession({ ws: writer, sessionId: realId, command: 'after restart' });
  await until(() => frames.some((f) => f.kind === 'complete'), 'turn after restart');
  assert.equal(frames.find((f) => f.kind === 'text' && f.role === 'assistant')?.content, 'You said: after restart');
  const state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  assert.equal(state.sessions[realId.slice('ags_my_agent_'.length)].mode, 'accept-edits');
});

test('a signed-out agent: listed with the reason, no credential, and a send says what to do', async () => {
  const rows = await ag.listAgAgents();
  const row = rows.find((r: Json) => r.title === 'signed-out');
  assert.equal(row.id, 'ags_signed-out_none');
  assert.equal(row.connected, true);
  assert.match(ag.getAgAccountErrors().find((e: Json) => e.label === 'antigravity:signed-out')?.message ?? '', /agy login/);
  assert.equal(await ag.hasAgCredential('signed-out'), false);
  assert.equal(await ag.hasAgCredential('my_agent'), true);

  const { frames, writer } = fakeWriter();
  await ag.driveAgSession({ ws: writer, sessionId: 'ags_signed-out_none', command: 'hi' });
  const error = frames.find((f) => f.kind === 'error') as Json;
  assert.match(error.content, /^Message not delivered to antigravity agent "signed-out": .*agy login/);
  assert.equal(frames.at(-1)?.kind, 'complete');
  assert.equal(frames.at(-1)?.exitCode, 1);
});
