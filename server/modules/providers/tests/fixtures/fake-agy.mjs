#!/usr/bin/env node
// A stand-in for `agy acp` (Agent Client Protocol v1 on stdio, no model), for
// the broker and engine tests. Behaviour is steered by the prompt text:
//   "ask"     the turn asks for permission before its tool call
//   "hang"    the turn never ends by itself (ends on session/cancel)
//   "fail"    the prompt is answered with a JSON-RPC error
//   "slow"    the reply comes 400 ms after the tool call
//   anything  thought → tool call → two reply chunks → usage → end_turn
// FAKE_AGY_SIGNED_OUT=1 answers every session call with -32000.
// FAKE_AGY_STATE=<file> persists conversations across restarts (session/load).
import fs from 'node:fs';

const STATE_FILE = process.env.FAKE_AGY_STATE || null;
const SIGNED_OUT = process.env.FAKE_AGY_SIGNED_OUT === '1';

let store = { sessions: {} }; // id -> { cwd, updatedAt, model, effort, mode, turns: [{user, reply}] }
if (STATE_FILE) {
  try { store = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')); } catch { /* fresh */ }
}
const persist = () => { if (STATE_FILE) fs.writeFileSync(STATE_FILE, JSON.stringify(store)); };

const loaded = new Set();
const running = new Map(); // sessionId -> { id (rpc), cancelled }
const permissionWaiters = new Map(); // rpc id -> resolve
let nextRequestId = 1;
let toolSeq = 0;
let counter = Object.keys(store.sessions).length;

const send = (msg) => process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...msg })}\n`);
const update = (sessionId, body) => send({ method: 'session/update', params: { sessionId, update: body } });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const configOptions = (s) => [
  {
    id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: s.model,
    options: [
      { value: 'gemini-3-pro', name: 'Gemini 3 Pro' },
      { value: 'gemini-3-flash', name: 'Gemini 3 Flash' },
    ],
  },
  {
    id: 'thought_level', name: 'Thinking', category: 'thought_level', type: 'select', currentValue: s.effort,
    options: [{ value: 'low', name: 'Low' }, { value: 'medium', name: 'Medium' }, { value: 'high', name: 'High' }],
  },
  {
    id: 'mode', name: 'Mode', category: 'mode', type: 'select', currentValue: s.mode,
    options: [
      { value: 'default', name: 'Default' }, { value: 'accept-edits', name: 'Accept edits' },
      { value: 'auto', name: 'Auto' }, { value: 'plan', name: 'Plan' },
    ],
  },
];

async function runTurn(rpcId, sessionId, text) {
  const s = store.sessions[sessionId];
  const turn = { cancelled: false };
  toolSeq += 1;
  const callId = `call-${toolSeq}`;
  running.set(sessionId, turn);
  const end = (stopReason) => {
    running.delete(sessionId);
    s.updatedAt = new Date().toISOString();
    persist();
    send({ id: rpcId, result: { stopReason } });
  };
  if (text.includes('fail')) {
    running.delete(sessionId);
    send({ id: rpcId, error: { code: -32603, message: 'model backend unavailable' } });
    return;
  }
  update(sessionId, { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Thinking about it.' } });
  if (text.includes('ask')) {
    const id = `perm-${nextRequestId}`;
    nextRequestId += 1;
    const outcome = await new Promise((resolve) => {
      permissionWaiters.set(id, resolve);
      send({
        id,
        method: 'session/request_permission',
        params: {
          sessionId,
          toolCall: { toolCallId: callId, title: 'Run `ls`', kind: 'execute', rawInput: { command: 'ls' } },
          options: [
            { optionId: 'yes', name: 'Allow once', kind: 'allow_once' },
            { optionId: 'always', name: 'Always allow', kind: 'allow_always' },
            { optionId: 'no', name: 'Deny', kind: 'reject_once' },
          ],
        },
      });
    });
    if (turn.cancelled || outcome?.outcome === 'cancelled') { end('cancelled'); return; }
    if (outcome?.optionId === 'no') {
      update(sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Not allowed, stopping.' } });
      s.turns.push({ user: text, reply: 'Not allowed, stopping.' });
      end('end_turn');
      return;
    }
  }
  update(sessionId, { sessionUpdate: 'tool_call', toolCallId: callId, title: 'Run `ls`', kind: 'execute', status: 'pending', rawInput: { command: 'ls' } });
  update(sessionId, { sessionUpdate: 'tool_call_update', toolCallId: callId, status: 'in_progress' });
  if (text.includes('hang')) {
    while (!turn.cancelled) await sleep(20);
    end('cancelled');
    return;
  }
  update(sessionId, {
    sessionUpdate: 'tool_call_update', toolCallId: callId, status: 'completed',
    content: [{ type: 'content', content: { type: 'text', text: 'a.txt\nb.txt' } }],
  });
  update(sessionId, { sessionUpdate: 'plan', entries: [{ content: 'List files', priority: 'medium', status: 'completed' }] });
  if (text.includes('slow')) await sleep(400);
  const reply = `You said: ${text}`;
  update(sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: reply.slice(0, 9) } });
  await sleep(10);
  update(sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: reply.slice(9) } });
  update(sessionId, { sessionUpdate: 'usage_update', used: 1234, size: 1000000 });
  s.turns.push({ user: text, reply });
  end('end_turn');
}

function handle(msg) {
  if (msg.method === undefined) {
    // An answer to one of our requests (a permission decision).
    const resolve = permissionWaiters.get(msg.id);
    if (resolve) { permissionWaiters.delete(msg.id); resolve(msg.result?.outcome ?? { outcome: 'cancelled' }); }
    return;
  }
  const params = msg.params || {};
  if (msg.id === undefined || msg.id === null) {
    if (msg.method === 'session/cancel') {
      const turn = running.get(params.sessionId);
      if (turn) turn.cancelled = true;
      for (const [id, resolve] of permissionWaiters) { permissionWaiters.delete(id); resolve({ outcome: 'cancelled' }); }
    }
    return;
  }
  const reply = (result) => send({ id: msg.id, result });
  const fail = (code, message) => send({ id: msg.id, error: { code, message } });
  if (msg.method === 'initialize') {
    reply({
      protocolVersion: 1,
      agentCapabilities: {
        loadSession: true,
        promptCapabilities: { image: true, audio: true, embeddedContext: true },
        sessionCapabilities: { resume: {}, close: {}, load: {}, list: {}, fork: {} },
      },
      agentInfo: { name: 'Antigravity ACP Server', version: 'fake' },
      authMethods: [{ id: 'oauth-personal', name: 'Continue with Google' }],
    });
    return;
  }
  if (SIGNED_OUT) { fail(-32000, 'Authentication required'); return; }
  switch (msg.method) {
    case 'session/new': {
      counter += 1;
      const sessionId = `conv-${String(counter).padStart(4, '0')}-${process.pid}`;
      store.sessions[sessionId] = { cwd: params.cwd, updatedAt: new Date().toISOString(), model: 'gemini-3-pro', effort: 'medium', mode: 'default', turns: [] };
      loaded.add(sessionId);
      persist();
      reply({ sessionId, configOptions: configOptions(store.sessions[sessionId]) });
      return;
    }
    case 'session/list': {
      const sessions = Object.entries(store.sessions)
        .filter(([, s]) => !params.cwd || s.cwd === params.cwd)
        .filter(([, s]) => s.turns.length > 0)
        .map(([sessionId, s]) => ({ sessionId, cwd: s.cwd, title: s.turns[0]?.user ?? null, updatedAt: s.updatedAt }));
      reply({ sessions, nextCursor: null });
      return;
    }
    case 'session/load': {
      const s = store.sessions[params.sessionId];
      if (!s) { fail(-32002, 'Session not found'); return; }
      for (const turn of s.turns) {
        update(params.sessionId, { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: turn.user } });
        update(params.sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: turn.reply } });
      }
      loaded.add(params.sessionId);
      reply({ configOptions: configOptions(s) });
      return;
    }
    case 'session/resume': {
      const s = store.sessions[params.sessionId];
      if (!s) { fail(-32002, 'Session not found'); return; }
      loaded.add(params.sessionId);
      reply({ configOptions: configOptions(s) });
      return;
    }
    case 'session/set_config_option': {
      const s = store.sessions[params.sessionId];
      if (!s || !loaded.has(params.sessionId)) { fail(-32002, 'Session not found'); return; }
      const key = { model: 'model', thought_level: 'effort', mode: 'mode' }[params.configId];
      if (!key) { fail(-32602, `Unknown option ${params.configId}`); return; }
      if (!configOptions(s).find((o) => o.id === params.configId).options.some((o) => o.value === params.value)) {
        fail(-32602, `Unknown value ${params.value}`);
        return;
      }
      s[key] = params.value;
      persist();
      reply({ configOptions: configOptions(s) });
      return;
    }
    case 'session/prompt': {
      const s = store.sessions[params.sessionId];
      if (!s || !loaded.has(params.sessionId)) { fail(-32002, 'Session not found'); return; }
      const text = (params.prompt || []).map((b) => b.text || '').join('');
      void runTurn(msg.id, params.sessionId, text);
      return;
    }
    default:
      fail(-32601, `Method not found: ${msg.method}`);
  }
}

let buf = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buf += chunk;
  let idx;
  while ((idx = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, idx).trim();
    buf = buf.slice(idx + 1);
    if (line) handle(JSON.parse(line));
  }
});
process.stdin.on('end', () => process.exit(0));
