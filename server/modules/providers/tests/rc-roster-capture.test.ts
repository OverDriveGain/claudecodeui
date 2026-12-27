// A live agent must not read as "not allowed" because of a passing relay quirk.
// Incident (2026-12-27, twice): a send to an agent was refused by its own host
// 14 s after that host had typed the previous message into it. The roster had
// just been fetched successfully — without that session, because Claude Code
// had rewritten the session's title for a few seconds and the capture policy
// matches titles. Also covered: a listing cut short mid-paging, and a server
// that has not managed to fetch any listing yet.
import assert from 'node:assert/strict';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { mkdtempSync } from 'node:fs';
import { after, before, test } from 'node:test';
import type { AddressInfo } from 'node:net';

type Row = { id: string; title: string; connection_status: string; status: string; last_event_at: string };
const row = (id: string, title: string): Row => ({
  id, title, connection_status: 'connected', status: 'active', last_event_at: '2026-01-01T00:00:00Z',
});

let mode: 'down' | 'ok' | 'page2-fails' = 'down';
let rows: Row[] = [];
const usage = (input: number, extra: Record<string, unknown> = {}) => ({
  type: 'assistant', uuid: `u-${input}`, message: { usage: { input_tokens: input, cache_read_input_tokens: 1000, output_tokens: 10 } }, ...extra,
});
const events: Record<string, unknown[]> = {
  cse_a: [usage(500), usage(700), usage(9000, { parent_tool_use_id: 'toolu_sub' })],
  cse_cleared: [usage(500), { type: 'conversation_reset', uuid: 'r-1' }],
};

const relay = http.createServer((req, res) => {
  const url = req.url || '';
  if (url.startsWith('/v1/code/sessions')) {
    if (mode === 'down') { res.writeHead(503); res.end('unavailable'); return; }
    res.setHeader('content-type', 'application/json');
    if (mode === 'page2-fails') {
      if (url.includes('cursor=')) { res.writeHead(500); res.end('boom'); return; }
      res.end(JSON.stringify({ data: [row('cse_other', 'alpha-other')], next_cursor: 'p2' }));
      return;
    }
    res.end(JSON.stringify({ data: rows, next_cursor: null }));
    return;
  }
  const m = /^\/v1\/sessions\/([^/]+)\/events/.exec(url);
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ data: (m && !url.includes('after_id=') && events[m[1]]) || [], has_more: false, last_id: m && events[m[1]] ? 'last' : null }));
});

let rcService: typeof import('../../../services/rc.service.js');
let tokens: typeof import('../../agent-tokens/index.js');

before(async () => {
  await new Promise<void>((resolve) => relay.listen(0, '127.0.0.1', resolve));
  process.env.RC_BASE_URL = `http://127.0.0.1:${(relay.address() as AddressInfo).port}`;
  process.env.RC_ACCOUNTS = JSON.stringify([{ label: 'test', token: 'tok', orgUuid: 'org' }]);
  process.env.RC_EVENTS_CACHE_DIR = mkdtempSync(path.join(os.tmpdir(), 'rc-capture-events-'));
  process.env.RC_FETCH_TIMEOUT_MS = '2000';
  process.env.RC_AGENT_ALLOW = 'alpha*,cleared';
  process.env.RC_AGENT_DENY = 'private*';
  process.env.CONTEXT_WINDOW = '160000';
  process.env.RC_ROW_GRACE_MS = '1000';
  for (const engine of ['OC', 'CX', 'KM', 'VB']) {
    process.env[`${engine}_REGISTRY_DIR`] = mkdtempSync(path.join(os.tmpdir(), `rc-capture-${engine}-`));
    process.env[`${engine}_EVENTS_CACHE_DIR`] = mkdtempSync(path.join(os.tmpdir(), `rc-capture-${engine}-ev-`));
  }
  rcService = await import('../../../services/rc.service.js');
  tokens = await import('../../agent-tokens/index.js');
});

after(async () => {
  relay.closeAllConnections();
  await new Promise<void>((resolve) => relay.close(() => resolve()));
});

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const refresh = () => rcService.listRemoteAgents({ force: true });

test('before any listing was fetched the verdict is "unavailable", not "not allowed"', async () => {
  assert.equal(await rcService.checkAgentCapture('cse_a'), 'roster_unavailable');
  assert.equal(await rcService.isAgentCaptureAllowed('cse_a'), false);
});

test('a fetched roster decides: policy titles in, others out', async () => {
  mode = 'ok';
  rows = [row('cse_a', 'alpha'), row('cse_b', 'beta'), row('cse_cleared', 'cleared')];
  const list = await refresh();
  assert.deepEqual(list.map((a) => a.id).sort(), ['cse_a', 'cse_cleared']);
  assert.equal(await rcService.checkAgentCapture('cse_a'), 'allowed');
  assert.equal(await rcService.checkAgentCapture('cse_b'), 'not_listed');
});

test('a session whose title is rewritten keeps its name and stays drivable', async () => {
  rows = [row('cse_a', 'Asking a question'), row('cse_b', 'Asking a question'), row('cse_cleared', 'cleared')];
  const list = await refresh();
  assert.equal(list.find((a) => a.id === 'cse_a')?.title, 'alpha', 'shown under the name that passed the policy');
  assert.equal(await rcService.checkAgentCapture('cse_a'), 'allowed');
  assert.equal(await rcService.checkAgentCapture('cse_b'), 'not_listed', 'a session that never passed gains nothing');
  assert.equal((await rcService.getRemoteAgentState('cse_a'))?.title, 'alpha');
});

test('a rename to an explicitly denied title hides the session at once', async () => {
  rows = [row('cse_a', 'private notes'), row('cse_cleared', 'cleared')];
  await refresh();
  assert.equal(await rcService.checkAgentCapture('cse_a'), 'not_listed');
  rows = [row('cse_a', 'alpha'), row('cse_cleared', 'cleared')];
  await refresh();
  assert.equal(await rcService.checkAgentCapture('cse_a'), 'allowed');
});

test('a listing cut short mid-paging does not replace the last good roster', async () => {
  mode = 'page2-fails';
  const list = await refresh();
  assert.deepEqual(list.map((a) => a.id).sort(), ['cse_a', 'cse_cleared'], 'the truncated page was not adopted');
  assert.equal(await rcService.checkAgentCapture('cse_a'), 'allowed');
  mode = 'ok';
});

test('a session the relay leaves out of one listing is kept for a short grace', async () => {
  rows = [row('cse_cleared', 'cleared')]; // cse_a vanished from an otherwise fine listing
  const list = await refresh();
  assert.ok(list.some((a) => a.id === 'cse_a'), 'carried over as last seen');
  assert.equal(await rcService.checkAgentCapture('cse_a'), 'allowed');
  await sleep(1300); // RC_ROW_GRACE_MS=1000 in this file
  await refresh();
  assert.equal(await rcService.checkAgentCapture('cse_a'), 'not_listed', 'after the grace the listing is believed');
  rows = [row('cse_a', 'alpha'), row('cse_cleared', 'cleared')];
});

test('the roster refresh seeds token figures in the background', async () => {
  await refresh();
  await sleep(300);
  // Newest MAIN-thread usage: 700 + 1000 cached + 10 out. The subagent row is not the agent's context.
  assert.deepEqual(tokens.getAgentTokenUsage('cse_a'), { usedTokens: 1710, contextWindow: 160000 });
  assert.deepEqual(tokens.getAgentTokenUsage('cse_cleared'), { usedTokens: 0, contextWindow: 160000 }, 'cleared and not yet answered');
  assert.deepEqual(tokens.getAgentTokenUsage('cse_unknown'), { usedTokens: null, contextWindow: null });
});
