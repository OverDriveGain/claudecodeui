#!/usr/bin/env node
// Fake `vibe-app-server` for vibe-agent-broker.test.ts: newline-delimited
// JSON-RPC 2.0 on stdio, a handful of test methods, no model, no network.
//  initialize      -> serverInfo + processId (counted)
//  initialized     -> counted
//  fake/stats      -> { initializeCount, initializedCount, pid }
//  fake/echo       -> { params }
//  fake/slow       -> { params } after params.ms
//  fake/callback   -> sends a server REQUEST `callback/call`; the client's
//                     answer is reported back as notification `fake/answered`
//  fake/notify     -> a notification `fake/note`
//  fake/exit       -> the process exits (the broker restarts it)
let buf = '';
let initializeCount = 0;
let initializedCount = 0;
let nextServerId = 100;
const serverRequests = new Set();
const send = (msg) => process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...msg })}\n`);

process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buf += chunk;
  let idx;
  while ((idx = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, idx);
    buf = buf.slice(idx + 1);
    if (line.trim()) handle(JSON.parse(line));
  }
});
process.stdin.on('end', () => process.exit(0));
process.on('SIGTERM', () => process.exit(0));

function handle(msg) {
  if (msg.method === undefined) {
    if (serverRequests.delete(msg.id)) send({ method: 'fake/answered', params: { id: msg.id, result: msg.result ?? null } });
    return;
  }
  if (msg.method === 'initialized') { initializedCount += 1; return; }
  const reply = (result) => send({ id: msg.id, result });
  switch (msg.method) {
    case 'initialize':
      initializeCount += 1;
      reply({ serverInfo: { name: 'fake-vibe', version: '0' }, protocolVersion: 1, processId: process.pid });
      return;
    case 'fake/stats':
      reply({ initializeCount, initializedCount, pid: process.pid });
      return;
    case 'fake/echo':
      reply({ params: msg.params ?? null });
      return;
    case 'fake/slow':
      setTimeout(() => reply({ params: msg.params ?? null }), msg.params?.ms ?? 200);
      return;
    case 'fake/callback': {
      const id = nextServerId;
      nextServerId += 1;
      serverRequests.add(id);
      send({ id, method: 'callback/call', params: { callback: { callbackId: msg.params?.callbackId ?? `cb${id}` } } });
      reply({ requested: id });
      return;
    }
    case 'fake/notify':
      send({ method: 'fake/note', params: msg.params ?? {} });
      reply({});
      return;
    case 'fake/exit':
      process.exit(3);
      return;
    default:
      send({ id: msg.id, error: { code: 'method_not_found', message: msg.method } });
  }
}
