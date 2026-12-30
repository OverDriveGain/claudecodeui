// Agent identity registry: a publisher binds a relay session id to an agent
// name, and the roster (rc.service) names that session by the binding instead of
// its self-rewritten title — before capture policy and dedup — while sessions
// without a binding keep today's title behaviour. Runs rc.service against a
// local mock relay and the real router.
import assert from 'node:assert/strict';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { chmodSync, mkdtempSync, writeFileSync } from 'node:fs';
import { after, before, beforeEach, test } from 'node:test';
import type { AddressInfo } from 'node:net';

import express from 'express';

const now = new Date().toISOString();
const old = new Date(Date.now() - 3600_000).toISOString();
// Relay roster (most-recent-first like the real API).
const relayRows = [
  // The live hmap process — Claude Code retitled it while a question card is open.
  { id: 'cse_live', title: 'Asking a question', connection_status: 'connected', status: 'active', worker_status: 'idle', last_event_at: now, created_at: now },
  // A dead hmap session that still carries the name and still reports connected+active.
  { id: 'cse_zombie', title: 'hmap', connection_status: 'connected', status: 'active', worker_status: 'idle', last_event_at: old, created_at: old },
  // An agent that does not publish.
  { id: 'cse_papers', title: 'papers', connection_status: 'connected', status: 'active', worker_status: 'idle', last_event_at: old, created_at: old },
  // A session the deployment policy hides by title.
  { id: 'cse_denied', title: 'acme2-secret', connection_status: 'connected', status: 'active', worker_status: 'idle', last_event_at: old, created_at: old },
  // Two tenants' agents for the scoped-token cases.
  { id: 'cse_acme', title: 'acme-one', connection_status: 'connected', status: 'active', worker_status: 'idle', last_event_at: old, created_at: old },
  { id: 'cse_other', title: 'other-one', connection_status: 'connected', status: 'active', worker_status: 'idle', last_event_at: old, created_at: old },
];

const relay = http.createServer((req, res) => {
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end((req.url || '').startsWith('/v1/code/sessions')
    ? JSON.stringify({ data: relayRows, next_cursor: null })
    : JSON.stringify({ data: [], has_more: false, last_id: null }));
});

const app = express();
app.use(express.json());
const api = http.createServer(app);
let apiBase = '';

const ACME = 'a'.repeat(40);
const OTHER = 'o'.repeat(40);
const tokensFile = path.join(mkdtempSync(path.join(os.tmpdir(), 'agent-identity-tokens-')), 'tokens.json');
const scopedConfig = [
  { label: 'acme', token: ACME, names: ['acme-*'] },
  { label: 'other', token: OTHER, names: ['OTHER-*'] }, // globs are case-insensitive
];
function writeTokens(config: unknown, mode = 0o600): void {
  writeFileSync(tokensFile, JSON.stringify(config));
  chmodSync(tokensFile, mode);
}

let rc: typeof import('../../../services/rc.service.js');
let registry: typeof import('../services/agent-identity-registry.service.js');

before(async () => {
  await new Promise<void>((resolve) => relay.listen(0, '127.0.0.1', resolve));
  process.env.RC_BASE_URL = `http://127.0.0.1:${(relay.address() as AddressInfo).port}`;
  process.env.RC_ACCOUNTS = JSON.stringify([{ label: 'test', token: 'tok', orgUuid: 'org' }]);
  process.env.RC_EVENTS_CACHE_DIR = mkdtempSync(path.join(os.tmpdir(), 'agent-identity-events-'));
  // The roster also merges the other live harnesses' registrations — point them
  // at empty dirs so the test never attaches to real local agents.
  for (const engine of ['OC', 'CX', 'KM', 'VB']) {
    process.env[`${engine}_REGISTRY_DIR`] = mkdtempSync(path.join(os.tmpdir(), `agent-identity-${engine}-`));
    process.env[`${engine}_EVENTS_CACHE_DIR`] = mkdtempSync(path.join(os.tmpdir(), `agent-identity-${engine}-ev-`));
  }
  process.env.RC_AGENT_ALLOW = 'hmap,papers,acme2-*,acme-*,other-*';
  process.env.RC_AGENT_DENY = 'acme2-*';
  process.env.RC_IDENTITY_TOKEN = 'secret-token';
  process.env.RC_IDENTITY_TOKENS_FILE = tokensFile;
  rc = await import('../../../services/rc.service.js');
  registry = await import('../services/agent-identity-registry.service.js');
  const { agentIdentityRoutes } = await import('../index.js');
  app.use('/api/agent-identity', agentIdentityRoutes);
  await new Promise<void>((resolve) => api.listen(0, '127.0.0.1', resolve));
  apiBase = `http://127.0.0.1:${(api.address() as AddressInfo).port}/api/agent-identity`;
});

after(async () => {
  relay.closeAllConnections();
  api.closeAllConnections();
  await new Promise<void>((resolve) => relay.close(() => resolve()));
  await new Promise<void>((resolve) => api.close(() => resolve()));
});

beforeEach(() => {
  registry.clearAgentIdentities();
  process.env.RC_IDENTITY_TOKEN = 'secret-token';
  writeTokens({ tokens: scopedConfig });
});

const publish = (body: unknown, token = 'secret-token') =>
  fetch(apiBase, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    body: JSON.stringify(body),
  });

const binding = (name: string, sessionId: string) => ({
  name, session_id: sessionId, local_session_id: 'u-1', pid: 4242, host: 'h', user: 'dev',
  cwd: '/tmp', connected: true, active: true, title: name, ts: Math.floor(Date.now() / 1000),
});

test('no binding: exactly the title behaviour (zombie wins, retitled live session is filtered out)', async () => {
  const agents = await rc.listRemoteAgents({ force: true });
  const hmap = agents.find((a) => a.title === 'hmap');
  assert.equal(hmap?.id, 'cse_zombie');
  assert.equal(hmap?.nameSource, undefined);
  assert.ok(!agents.some((a) => a.id === 'cse_live'), 'the "Asking a question" session is not an agent');
  assert.equal(await rc.isAgentCaptureAllowed('cse_live'), false);
  assert.deepEqual(agents.map((a) => a.title).sort(), ['acme-one', 'hmap', 'other-one', 'papers']);
});

test('a fresh binding names the session, beats same-titled sessions, keeps them reachable', async () => {
  const res = await publish(binding('hmap', 'cse_live'));
  assert.equal(res.status, 200);
  const body = (await res.json()) as Record<string, any>;
  assert.equal(body.ok, true);
  assert.equal(body.name, 'hmap');

  const agents = await rc.listRemoteAgents({ force: true });
  const hmap = agents.filter((a) => a.title === 'hmap');
  assert.equal(hmap.length, 1, 'one leaf per agent');
  assert.equal(hmap[0].id, 'cse_live');
  assert.equal(hmap[0].nameSource, 'identity');
  assert.equal(hmap[0].connected, true);
  // Capture + state lookups follow the binding…
  assert.equal(await rc.isAgentCaptureAllowed('cse_live'), true);
  assert.equal((await rc.getRemoteAgentState('cse_live'))?.title, 'hmap');
  // …and the same-titled zombie is still an "other session" of hmap.
  assert.equal(await rc.isAgentCaptureAllowed('cse_zombie'), true);
  assert.equal((await rc.getRemoteAgentState('cse_zombie'))?.title, 'hmap');
  // The non-publishing agent is untouched.
  assert.equal(agents.find((a) => a.title === 'papers')?.nameSource, undefined);
  assert.equal(rc.isRelaySessionListed('cse_live'), true);
});

test('binding beats a more drivable same-titled session (that session IS the agent)', async () => {
  relayRows[0].status = 'archived';
  try {
    await publish(binding('hmap', 'cse_live'));
    const agents = await rc.listRemoteAgents({ force: true });
    const hmap = agents.find((a) => a.title === 'hmap');
    assert.equal(hmap?.id, 'cse_live');
    assert.equal(hmap?.connected, false, 'state still comes from the relay');
  } finally {
    relayRows[0].status = 'active';
  }
});

test('the session_ id form binds the cse_ listing row', async () => {
  await publish(binding('hmap', 'session_live'));
  const agents = await rc.listRemoteAgents({ force: true });
  assert.equal(agents.find((a) => a.title === 'hmap')?.id, 'cse_live');
});

test('a binding for an unknown session id is never applied', async () => {
  const res = await publish(binding('hmap', 'cse_ghost'));
  await rc.listRemoteAgents({ force: true });
  const again = await publish(binding('hmap', 'cse_ghost'));
  assert.equal(((await again.json()) as { listed: boolean | null }).listed, false);
  assert.equal(res.status, 200);
  const agents = await rc.listRemoteAgents({ force: true });
  assert.ok(!agents.some((a) => a.id === 'cse_ghost'));
  assert.equal(agents.find((a) => a.title === 'hmap')?.id, 'cse_zombie', 'falls back to title behaviour');
});

test('capture policy applies to the bound name (deny still wins)', async () => {
  await publish(binding('acme2-leak', 'cse_papers'));
  const agents = await rc.listRemoteAgents({ force: true });
  assert.ok(!agents.some((a) => a.id === 'cse_papers'), 'denied by RC_AGENT_DENY under its bound name');
  assert.equal(await rc.isAgentCaptureAllowed('cse_papers'), false);
});

test('auth: unset token → 503, wrong/missing token → 401, bad body → 400', async () => {
  assert.equal((await publish(binding('hmap', 'cse_live'), 'nope')).status, 401);
  const missing = await fetch(apiBase, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
  assert.equal(missing.status, 401);
  assert.equal((await publish({ name: 'hmap', session_id: '../etc' })).status, 400);
  assert.equal((await publish({ session_id: 'cse_live' })).status, 400);
  delete process.env.RC_IDENTITY_TOKEN;
  process.env.RC_IDENTITY_TOKENS_FILE = '';
  try {
    assert.equal((await publish(binding('hmap', 'cse_live'))).status, 503);
  } finally {
    process.env.RC_IDENTITY_TOKENS_FILE = tokensFile;
  }
  assert.equal(registry.listAgentIdentities().length, 0, 'nothing stored on rejected requests');
});

test('GET lists fresh bindings with their listed state', async () => {
  await publish(binding('hmap', 'cse_live'));
  await rc.listRemoteAgents({ force: true });
  const res = await fetch(apiBase, { headers: { authorization: 'Bearer secret-token' } });
  const body = (await res.json()) as Record<string, any>;
  assert.equal(body.bindings.length, 1);
  assert.equal(body.bindings[0].name, 'hmap');
  assert.equal(body.bindings[0].listed, true);
});

test('registry: TTL expiry, newest binding per session, name cleaning', () => {
  const t0 = 1_000_000;
  const parsed = registry.parseAgentIdentityPayload({ name: '/hmap ', session_id: 'cse_x' }, t0);
  assert.ok(parsed.ok);
  if (!parsed.ok) return;
  assert.equal(parsed.binding.name, 'hmap');
  registry.recordAgentIdentity(parsed.binding, null);
  assert.equal(registry.getAgentIdentity('session_x', undefined, t0 + 1000)?.name, 'hmap');
  assert.equal(registry.getAgentIdentity('cse_x', undefined, t0 + 5 * 60_000), null, 'expired after the 5 min TTL');
  const renamed = registry.parseAgentIdentityPayload({ name: 'hmap2', session_id: 'cse_x' }, t0 + 2000);
  if (renamed.ok) registry.recordAgentIdentity(renamed.binding, null);
  assert.equal(registry.getAgentIdentity('cse_x', undefined, t0 + 3000)?.name, 'hmap2');
  assert.equal(registry.parseAgentIdentityPayload({ name: 'a\nb', session_id: 'cse_x' }).ok, false);
});

// ---------------------------------------------------------------------------
// Scoped publisher tokens (RC_IDENTITY_TOKENS_FILE)

const getAs = async (token: string) =>
  (await (await fetch(apiBase, { headers: { authorization: `Bearer ${token}` } })).json()) as { bindings: Array<Record<string, any>> };

test('scoped: a name outside the token globs is refused (403) and never stored', async () => {
  const res = await publish(binding('hmap', 'cse_acme'), ACME);
  assert.equal(res.status, 403);
  assert.equal(((await res.json()) as { reason: string }).reason, 'name_out_of_scope');
  assert.equal(registry.listAgentIdentities().length, 0);
});

test('scoped: binds its own session (title matches its globs) and keeps it through a retitle', async () => {
  await rc.listRemoteAgents({ force: true });
  const res = await publish(binding('acme-renamed', 'cse_acme'), ACME);
  assert.equal(res.status, 200);
  let agents = await rc.listRemoteAgents({ force: true });
  const bound = agents.find((a) => a.id === 'cse_acme');
  assert.equal(bound?.title, 'acme-renamed');
  assert.equal(bound?.nameSource, 'identity');
  // Claude retitles the session — the claim sticks, so the binding still applies.
  relayRows[4].title = 'Asking a question';
  try {
    agents = await rc.listRemoteAgents({ force: true });
    assert.equal(agents.find((a) => a.id === 'cse_acme')?.title, 'acme-renamed');
    const again = (await (await publish(binding('acme-renamed', 'cse_acme'), ACME)).json()) as Record<string, unknown>;
    assert.equal(again.claimed, true);
  } finally {
    relayRows[4].title = 'acme-one';
  }
});

test('scoped: cannot hijack another tenant\'s session under its own prefix', async () => {
  // acme binds other's session as "acme-steal": stored (name is in scope) but never applied.
  const steal = await publish(binding('acme-steal', 'cse_other'), ACME);
  assert.equal(steal.status, 200);
  assert.equal(((await steal.json()) as { claimed: boolean }).claimed, false);
  let agents = await rc.listRemoteAgents({ force: true });
  assert.ok(!agents.some((a) => a.title === 'acme-steal'));
  assert.equal(agents.find((a) => a.id === 'cse_other')?.title, 'other-one');
  // The rightful publisher binds it — its own binding applies despite the squatter's.
  assert.equal((await publish(binding('other-renamed', 'cse_other'), OTHER)).status, 200);
  agents = await rc.listRemoteAgents({ force: true });
  assert.equal(agents.find((a) => a.id === 'cse_other')?.title, 'other-renamed');
  // Now claimed by "other": acme's further posts for it are refused.
  const refused = await publish(binding('acme-steal', 'cse_other'), ACME);
  assert.equal(refused.status, 403);
  assert.equal(((await refused.json()) as { reason: string }).reason, 'session_claimed');
});

test('scoped: GET shows only the token\'s own bindings; shared token sees all', async () => {
  await publish(binding('acme-one', 'cse_acme'), ACME);
  await publish(binding('other-one', 'cse_other'), OTHER);
  await publish(binding('hmap', 'cse_live'));
  await rc.listRemoteAgents({ force: true });
  const acme = await getAs(ACME);
  assert.deepEqual(acme.bindings.map((b) => b.name), ['acme-one']);
  assert.equal(acme.bindings[0].publisher, 'acme');
  assert.equal(acme.bindings[0].applied, true);
  const shared = await getAs('secret-token');
  assert.deepEqual(shared.bindings.map((b) => b.name).sort(), ['acme-one', 'hmap', 'other-one']);
});

test('scoped: shared token keeps working; a shared binding outranks a scoped one', async () => {
  await rc.listRemoteAgents({ force: true });
  await publish(binding('acme-scoped', 'cse_acme'), ACME);
  await publish(binding('acme-admin', 'cse_acme'));
  const agents = await rc.listRemoteAgents({ force: true });
  assert.equal(agents.find((a) => a.id === 'cse_acme')?.title, 'acme-admin');
});

test('scoped: file must be 0600 — a group/world-readable file disables scoped tokens only', async () => {
  writeTokens({ tokens: scopedConfig }, 0o644);
  assert.equal((await publish(binding('acme-one', 'cse_acme'), ACME)).status, 401);
  assert.equal((await publish(binding('hmap', 'cse_live'))).status, 200, 'shared token unaffected');
  // Scoped-only deployment (no shared token) is enabled by the file alone.
  writeTokens({ tokens: scopedConfig });
  delete process.env.RC_IDENTITY_TOKEN;
  assert.equal((await publish(binding('acme-one', 'cse_acme'), ACME)).status, 200);
  assert.equal((await publish(binding('hmap', 'cse_live'), 'secret-token')).status, 401);
});

test('scoped: invalid config fails closed; revoking a token un-applies its bindings', async () => {
  writeTokens({ tokens: [{ label: 'acme', token: 'short', names: ['acme-*'] }] });
  assert.equal((await publish(binding('acme-one', 'cse_acme'), ACME)).status, 401);
  writeTokens([{ label: 'acme', token: ACME, names: ['acme-*'] }]); // bare array form
  await rc.listRemoteAgents({ force: true });
  assert.equal((await publish(binding('acme-x', 'cse_acme'), ACME)).status, 200);
  assert.equal((await rc.listRemoteAgents({ force: true })).find((a) => a.id === 'cse_acme')?.title, 'acme-x');
  writeTokens({ tokens: [{ label: 'other', token: OTHER, names: ['other-*'] }] });
  assert.equal((await rc.listRemoteAgents({ force: true })).find((a) => a.id === 'cse_acme')?.title, 'acme-one');
});
