// MyMu relay connector: lets the MyMu app reach this server through a relay
// with end-to-end encryption, paired by QR. The relay address is a setting;
// anyone can run their own relay.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { WebSocket } from 'ws';

import { appConfigDb, getConnection, getDatabasePath, userDb } from '@/modules/database/index.js';

import { Connector } from './protocol/connector.js';
import { generateKeypair } from './protocol/noise.js';
import { b64u, unb64u, keyId } from './protocol/util.js';
import { dispatchHttp, dispatchWs } from './dispatch.js';


// The default relay. Both values are settings (Settings → Mobile app, admin) and
// can be preset with MYMU_RELAY_HOST / MYMU_RELAY_PIN.
export const DEFAULT_RELAY_HOST = process.env.MYMU_RELAY_HOST || 'relay.mymultibrain.app';
// Fingerprint of the hosted relay's signing key (public). The computer refuses any relay that cannot prove it.
export const DEFAULT_RELAY_PIN = process.env.MYMU_RELAY_PIN || 'xyxx6kjl3fhss3qzaaiv4xdzoq';

let connector = null, app = null, wss = null, lastEvent = null;
const listeners = new Set();

function db() {
  const d = getConnection();
  d.exec(`CREATE TABLE IF NOT EXISTS relay_devices (
    device_id TEXT PRIMARY KEY, dpub TEXT NOT NULL, user_id INTEGER NOT NULL, username TEXT, name TEXT, platform TEXT, app_version TEXT,
    token_hash TEXT NOT NULL, p TEXT NOT NULL, kp TEXT NOT NULL, created_at INTEGER, last_seen INTEGER, status TEXT NOT NULL)`);
  return d;
}
const toRec = (r) => r && ({ deviceId: r.device_id, dpub: r.dpub, userId: r.user_id, username: r.username, name: r.name, platform: r.platform, appVersion: r.app_version, tokenHash: r.token_hash, p: r.p, kp: r.kp, createdAt: r.created_at, lastSeen: r.last_seen, status: r.status });
const deviceStore = {
  list: () => db().prepare('SELECT * FROM relay_devices').all().map(toRec),
  get: (id) => toRec(db().prepare('SELECT * FROM relay_devices WHERE device_id=?').get(id)),
  put: (r) => db().prepare(`INSERT INTO relay_devices(device_id,dpub,user_id,username,name,platform,app_version,token_hash,p,kp,created_at,last_seen,status) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)
    ON CONFLICT(device_id) DO UPDATE SET name=excluded.name, app_version=excluded.app_version, last_seen=excluded.last_seen, status=excluded.status`)
    .run(r.deviceId, r.dpub, r.userId, r.username, r.name, r.platform, r.appVersion || '', r.tokenHash, r.p, r.kp, r.createdAt, r.lastSeen, r.status),
  delete: (id) => db().prepare('DELETE FROM relay_devices WHERE device_id=?').run(id),
};

export function getInstanceId() {
  let id = appConfigDb.get('instance_id');
  if (!id) { id = crypto.randomUUID(); appConfigDb.set('instance_id', id); }
  return id;
}
function serverVersion() {
  // package.json sits two or three levels above, depending on source or built layout
  for (let dir = path.dirname(fileURLToPath(import.meta.url)), i = 0; i < 6; i++, dir = path.dirname(dir)) {
    try { const pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')); if (pkg.version && pkg.name) return pkg.version; } catch { /* keep looking */ }
  }
  return '0.0.0';
}

/** The computer key C lives next to the database, readable by the owner only. */
function computerKey() {
  const file = path.join(path.dirname(getDatabasePath()), 'mymu-relay.key');
  try { return generateKeypair(unb64u(fs.readFileSync(file, 'utf8').trim())); } catch { /* first start */ }
  const kp = generateKeypair();
  fs.writeFileSync(file, b64u(kp.priv) + '\n', { mode: 0o600 });
  fs.chmodSync(file, 0o600);
  return kp;
}

export function getSettings() {
  const host = appConfigDb.get('relay_host') || DEFAULT_RELAY_HOST;
  const envOn = process.env.MYMU_RELAY === '1' || process.env.MYMU_RELAY === 'true';
  const stored = appConfigDb.get('relay_enabled');
  return {
    enabled: stored == null ? envOn : stored === '1',
    host,
    pin: appConfigDb.get('relay_pin') || DEFAULT_RELAY_PIN,
    insecure: /^(127\.0\.0\.1|localhost|10\.|192\.168\.)/.test(host) && process.env.MYMU_RELAY_INSECURE === '1', // plain ws:// for local development only
    name: appConfigDb.get('relay_computer_name') || os.hostname(),
    isDefault: !appConfigDb.get('relay_host'),
  };
}
export function saveSettings({ enabled, host, pin, name }) {
  if (typeof enabled === 'boolean') appConfigDb.set('relay_enabled', enabled ? '1' : '0');
  if (typeof host === 'string') appConfigDb.set('relay_host', host.trim().replace(/^wss?:\/\//, '').replace(/\/.*$/, ''));
  if (typeof pin === 'string') appConfigDb.set('relay_pin', pin.trim().toLowerCase());
  if (typeof name === 'string' && name.trim()) appConfigDb.set('relay_computer_name', name.trim().slice(0, 64));
  restart();
}

function wsUser(user) {
  return { userId: user.id, username: user.username, agent_allow: user.agent_allow, agent_deny: user.agent_deny, linux_user: user.linux_user, account_owner: user.account_owner, model_deny: user.model_deny };
}

export function startRelayConnector(deps) {
  if (deps) { app = deps.app; wss = deps.wss; }
  const s = getSettings();
  if (!s.enabled || !app) return null;
  if (!s.host || !s.pin) { lastEvent = { name: 'relay_error', code: 'not_configured' }; return null; }
  connector = new Connector({
    relayHost: s.host, insecure: s.insecure, pin: s.pin, WebSocket, key: computerKey(), name: s.name,
    instanceId: getInstanceId(), serverVersion: serverVersion(), store: deviceStore,
    handler: (stream, ctx) => {
      const user = userDb.getUserById(ctx.userId);
      if (!user) { stream.respond(401, {}); if (stream.kind === 'http') stream.end().catch(() => {}); return; }
      if (stream.kind === 'ws') dispatchWs(wss, stream, ctx, wsUser(user)); else dispatchHttp(app, stream, { ...ctx, plan: connector?.info.limits });
    },
    onEvent: (name, data) => {
      lastEvent = { name, ...data, at: Date.now() };
      if (name === 'paired') console.log(`[relay] paired: ${data.device.name} (${data.device.platform}) as ${data.device.username}`);
      if (name === 'removed') console.log(`[relay] removed: ${data.device.name} (${data.reason})`);
      if (name === 'relay_error') console.warn('[relay]', data.code);
      for (const l of listeners) { try { l(name, data); } catch { /* listener's problem */ } }
    },
  });
  connector.start();
  console.log(`[relay] connector on: ${s.host} as "${s.name}" (computer ${connector.computerId})`);
  return connector;
}
export function stopRelayConnector() { if (connector) connector.stop(); connector = null; }
function restart() { stopRelayConnector(); startRelayConnector(); }
export function onRelayEvent(fn) { listeners.add(fn); return () => listeners.delete(fn); }

export function relayStatus() {
  const s = getSettings();
  return {
    enabled: s.enabled, host: s.host, pin: s.pin, isDefaultRelay: s.isDefault, computerName: s.name,
    configured: Boolean(s.host && s.pin),
    connected: Boolean(connector?.info.connected),
    computerId: connector?.computerId || null,
    plan: connector?.info.plan || null, usage: connector?.info.usage || null, limits: connector?.info.limits || null,
    error: connector?.info.connected ? null : (connector?.info.error || (s.enabled && !(s.host && s.pin) ? 'not_configured' : null)),
  };
}

export async function createInvitation(user) {
  if (!connector) throw Object.assign(new Error('Phone access is off'), { code: getSettings().enabled ? 'relay_unavailable' : 'disabled' });
  return connector.createInvitation(user.id, user.username);
}

export async function listDevices(user) {
  const all = deviceStore.list().filter((d) => d.status === 'active' && (user.account_owner || d.userId === user.id));
  let remote = [];
  try { remote = connector ? await connector.relayDevices() : []; } catch { /* relay away: show what we know */ }
  const byId = new Map(remote.map((r) => [r.deviceId, r]));
  return all.map((d) => {
    const r = byId.get(d.deviceId);
    return { deviceId: d.deviceId, name: d.name, platform: d.platform, username: d.username, own: d.userId === user.id, pairedAt: d.createdAt,
      lastSeen: Math.max(d.lastSeen || 0, r?.lastSeen || 0), online: Boolean(r?.online), notifications: r ? r.pushType !== 'none' : null };
  });
}
export async function revokeDevice(user, deviceId) {
  const d = deviceStore.get(deviceId);
  if (!d || (!user.account_owner && d.userId !== user.id)) return false;
  if (connector) await connector.revoke(deviceId); else deviceStore.delete(deviceId); // offline: reconciliation tells the relay on reconnect
  return true;
}
export async function refreshUsage() { try { return connector ? await connector.usage() : null; } catch { return null; } }

/** Notification channel: seal and send to every paired device of the user. */
export function relayHasDevices(userId) { return Boolean(connector) && connector.devices(userId).length > 0; }
export async function sendRelayPush(userId, alert) {
  if (!connector) return { attempted: 0, sent: 0 };
  const note = { title: alert.title, body: alert.body, kind: alert.kind || 'activity' };
  for (const k of ['sessionId', 'projectId', 'flowId', 'stepId']) if (alert[k]) note[k] = alert[k];
  const priority = alert.kind === 'needs_input' ? 'high' : 'normal';
  if (alert.collapseId === null) note.nonce = crypto.randomBytes(4).toString('hex'); // must not collapse with the session's next push
  const res = await connector.notify(userId, note, { priority });
  const result = { attempted: res.length, sent: res.filter((r) => r.ok).length, failed: res.filter((r) => !r.ok).map((r) => r.code) };
  if (result.attempted) console.log(`[relay] push (${note.kind}): ${result.sent}/${result.attempted} accepted${result.failed.length ? ', failed: ' + result.failed.join(',') : ''}`); // never the content
  return result;
}
export { keyId };
