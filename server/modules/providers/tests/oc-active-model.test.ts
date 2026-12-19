// Live OpenCode agent model reporting in server/remote-control/oc-client.js,
// run against a local mock `opencode serve`.
//  - A: getOcActiveModel reads the agent's own messages (assistant
//    providerID/modelID; an unanswered prompt with another model = 'pending'),
//    and null — never a catalog guess — when the session says nothing.
//  - B: a pick held by setOcSessionModel reads 'pending' and rides on the next
//    prompt_async that carries no model of its own.
import assert from 'node:assert/strict';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { after, before, beforeEach, test } from 'node:test';
import type { AddressInfo } from 'node:net';

type Row = { info: Record<string, unknown>; parts: unknown[] };

let rows: Row[] = [];
const prompts: Array<Record<string, unknown>> = [];

const reply = (at: number, providerID: string, modelID: string): Row => ({
  info: { id: `msg_a${at}`, role: 'assistant', time: { created: at }, providerID, modelID },
  parts: [],
});
const prompt = (at: number, providerID: string, modelID: string): Row => ({
  info: { id: `msg_u${at}`, role: 'user', time: { created: at }, model: { providerID, modelID } },
  parts: [],
});

const server = http.createServer((req, res) => {
  const url = new URL(req.url || '/', 'http://x');
  if (req.method === 'GET' && url.pathname === '/session/ses_one/message') {
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify(rows));
    return;
  }
  if (req.method === 'POST' && url.pathname === '/session/ses_one/prompt_async') {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => { prompts.push(JSON.parse(body)); res.statusCode = 204; res.end(); });
    return;
  }
  res.statusCode = 404;
  res.end('{}');
});

const SID = 'ocs_mock-ds_ses_one';
let oc: typeof import('@/remote-control/oc-client.js');
/** One model-less (or explicit-model) send, the way oc-channel calls it. */
const send = (command: string, model?: string) => oc.driveOcSession({
  ws: null, sessionId: SID, command, normalize: () => [], model, effort: undefined, onTurnComplete: undefined,
});

before(async () => {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  const regDir = mkdtempSync(path.join(os.tmpdir(), 'oc-reg-'));
  writeFileSync(path.join(regDir, 'mock-ds.json'), JSON.stringify({ name: 'mock-ds', port, host: '127.0.0.1' }));
  process.env.OC_REGISTRY_DIR = regDir;
  process.env.OC_EVENTS_CACHE_DIR = mkdtempSync(path.join(os.tmpdir(), 'oc-cache-'));
  oc = await import('@/remote-control/oc-client.js');
});

after(() => {
  server.closeAllConnections();
  server.close();
});

beforeEach(() => {
  rows = [];
  prompts.length = 0;
  oc.setOcSessionModel(SID, 'default');
});

test('A: the newest reply names the model the agent runs', async () => {
  rows = [prompt(1, 'deepseek', 'deepseek-v4-pro'), reply(2, 'deepseek', 'deepseek-v4-pro')];
  assert.deepEqual(await oc.getOcActiveModel(SID), {
    model: 'deepseek/deepseek-v4-pro', modelId: 'deepseek/deepseek-v4-pro', source: 'agent',
  });
});

test('A: an unanswered prompt with another model reads pending; the same model reads agent', async () => {
  rows = [reply(2, 'deepseek', 'deepseek-v4-pro'), prompt(3, 'moonshot', 'kimi-k3')];
  assert.deepEqual(await oc.getOcActiveModel(SID), {
    model: 'moonshot/kimi-k3', modelId: null, source: 'pending',
  });
  rows = [reply(2, 'deepseek', 'deepseek-v4-pro'), prompt(3, 'deepseek', 'deepseek-v4-pro')];
  assert.equal((await oc.getOcActiveModel(SID))?.source, 'agent');
});

test('A: nothing known → null, never a catalog default', async () => {
  rows = [];
  assert.equal(await oc.getOcActiveModel(SID), null);
  assert.equal(await oc.getOcActiveModel('ocs_unregistered_ses_x'), null);
});

test('B: a held pick reads pending and rides on the next model-less prompt', async () => {
  rows = [reply(Date.now() - 1000, 'deepseek', 'deepseek-v4-pro')];
  oc.setOcSessionModel(SID, 'deepseek/deepseek-v4-flash');
  assert.deepEqual(await oc.getOcActiveModel(SID), {
    model: 'deepseek/deepseek-v4-flash', modelId: null, source: 'pending',
  });

  await send('hi');
  assert.deepEqual(prompts[0]?.model, { providerID: 'deepseek', modelID: 'deepseek-v4-flash' });

  // Consumed: the next prompt carries no model, and the agent's rows rule again.
  await send('again');
  assert.equal(prompts[1]?.model, undefined);
  assert.equal((await oc.getOcActiveModel(SID))?.model, 'deepseek/deepseek-v4-pro');
});

test('B: a send with its own pick wins over a held one', async () => {
  oc.setOcSessionModel(SID, 'deepseek/deepseek-v4-flash');
  await send('hi', 'moonshot/kimi-k3');
  assert.deepEqual(prompts[0]?.model, { providerID: 'moonshot', modelID: 'kimi-k3' });
});
