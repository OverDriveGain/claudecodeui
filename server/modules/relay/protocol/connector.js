// Connector core (design §5, §6, §7.3): the computer side of the protocol,
// free of any server framework. The host application supplies persistence
// (`store`) and a `handler` that serves each authenticated stream.
import { blake2s } from '@noble/hashes/blake2s';
import { Handshake, Transport } from './noise.js';
import { openLink } from './link.js';
import { Mux } from './mux.js';
import { PROTOCOL_VERSION, PROLOGUE_PAIR, PROLOGUE_E2E, F, encodeFrame, buildPairingLink, derivePushKey, sealPush, collapseTag, ProtoError } from './wire.js';
import { keyId, b64u, unb64u, unhex, hex, utf8, fromUtf8, randomBytes, equal } from './util.js';

export const INVITATION_TTL = 5 * 60_000, PAIR_TIMEOUT = 60_000;
const BACKOFF = [1000, 2000, 5000, 10000, 30000];
export const hashToken = (token) => hex(blake2s(utf8(token)));

/**
 * opts:
 *   relayHost   "relay.example.com" (or host:port)      insecure: use ws:// (development only)
 *   pin         relay Rs fingerprint                     WebSocket: ws-compatible constructor
 *   key         { priv, pub } static X25519 key C        name: computer name shown on the phone
 *   instanceId, serverVersion
 *   store       { list(), get(deviceId), put(rec), delete(deviceId) }   (sync)
 *               rec = { deviceId, dpub, userId, username, name, platform, tokenHash, p, kp, createdAt, lastSeen, status: 'pending'|'active' }
 *   handler(stream, ctx)   ctx = { deviceId, userId, username, device }
 *   onEvent(name, data)    'paired' | 'removed' | 'link' | 'relay_error'
 */
export class Connector {
  constructor(opts) {
    this.o = opts; this.key = opts.key; this.computerId = keyId(opts.key.pub);
    this.link = null; this.stopped = true; this.attempt = 0;
    this.invitations = new Map(); // iB64 -> { tHash, userId, username, expiresAt, used }
    this.channels = new Map();    // sidHex -> pairing channel or session
    this.info = { connected: false, plan: null, limits: null, usage: null, error: null };
    this.emit = opts.onEvent || (() => {});
  }
  get url() { return `${this.o.insecure ? 'ws' : 'wss'}://${this.o.relayHost}/link`; }

  start() { if (!this.stopped) return; this.stopped = false; this.connect(); }
  stop() { this.stopped = true; clearTimeout(this.retry); if (this.link) this.link.close(); this.teardown(); }
  teardown() {
    for (const ch of this.channels.values()) ch.mux?.close('relay_unavailable');
    this.channels.clear(); this.link = null; this.info.connected = false;
  }
  async connect() {
    if (this.stopped) return;
    try {
      const link = await openLink({
        url: this.url, WebSocket: this.o.WebSocket, pin: this.o.pin, role: 'computer', key: this.key,
        onControl: (m) => this.onControl(m), onData: (sid, bytes) => this.onData(sid, bytes),
        onClose: () => { this.teardown(); this.emit('link', { connected: false }); this.schedule(); },
      });
      this.link = link; this.attempt = 0;
      Object.assign(this.info, { connected: true, plan: link.welcome.plan, limits: link.welcome.limits, usage: link.welcome.usage, error: null });
      // Reconciliation (§7.1): our active list is the truth; the relay tells us who left meanwhile.
      const active = this.o.store.list().filter((d) => d.status === 'active').map((d) => d.deviceId);
      const r = await link.call({ t: 'reconcile', devices: active });
      for (const id of r.gone || []) this.forget(id, 'unpaired');
      this.emit('link', { connected: true });
    } catch (e) {
      this.info.error = e.code || 'relay_unavailable';
      this.emit('relay_error', { code: this.info.error });
      if (this.link) { this.link.close(); this.teardown(); }
      this.schedule();
    }
  }
  schedule() {
    if (this.stopped) return;
    clearTimeout(this.retry);
    this.retry = setTimeout(() => this.connect(), BACKOFF[Math.min(this.attempt++, BACKOFF.length - 1)]);
    this.retry.unref?.();
  }

  // ---- invitations (§5.1) ----
  async createInvitation(userId, username) {
    if (!this.link) throw new ProtoError('relay_unavailable');
    for (const [k, inv] of this.invitations) {
      if (inv.expiresAt < Date.now() - 60_000) this.invitations.delete(k);
      else if (inv.userId === userId && !inv.used) { this.invitations.delete(k); this.link.sendControl({ t: 'invite_cancel', i: k }); } // a new code cancels the previous unused one
    }
    const t = randomBytes(16), i = randomBytes(16), iKey = b64u(i), expiresAt = Date.now() + INVITATION_TTL;
    await this.link.call({ t: 'invite_register', i: iKey, exp: expiresAt }); // the relay learns I and the expiry, never T
    this.invitations.set(iKey, { tHash: hex(blake2s(t)), userId, username, expiresAt, used: false });
    const fields = { h: this.o.relayHost, r: this.o.pin, c: this.computerId, k: this.key.pub, i, t, n: this.o.name };
    return { link: buildPairingLink(fields), appLink: buildPairingLink(fields, { scheme: true }), expiresAt, i: iKey };
  }

  // ---- devices ----
  devices(userId = null) { return this.o.store.list().filter((d) => d.status === 'active' && (userId == null || d.userId === userId)); }
  async revoke(deviceId) {
    this.forget(deviceId, 'revoked');
    if (this.link) await this.link.call({ t: 'revoke', deviceId }).catch(() => {}); // offline: reconciliation does it on reconnect
  }
  forget(deviceId, reason) {
    const rec = this.o.store.get(deviceId);
    this.o.store.delete(deviceId);
    for (const [sid, ch] of this.channels) if (ch.deviceId === deviceId) { ch.mux?.close(reason); this.channels.delete(sid); }
    if (rec) this.emit('removed', { device: rec, reason });
  }

  // ---- push (§7.3) ----
  /** note: { title, body, kind, sessionId?, flowId? }; sent to every active device of the user. */
  async notify(userId, note, { priority = 'normal' } = {}) {
    if (!this.link) return [];
    const out = [];
    for (const d of this.devices(userId)) {
      const kp = unb64u(d.kp);
      const msg = { t: 'push', p: d.p, sealed: b64u(sealPush(kp, d.p, note)), collapse: collapseTag(kp, note.sessionId || note.flowId || note.kind || ''), priority };
      out.push(this.link.call(msg).then(() => ({ deviceId: d.deviceId, ok: true }), (e) => ({ deviceId: d.deviceId, ok: false, code: e.code })));
    }
    return Promise.all(out);
  }
  async usage() { if (!this.link) throw new ProtoError('relay_unavailable'); const r = await this.link.call({ t: 'usage' }); this.info.usage = { bytes: r.bytes, limit: r.limit, throttled: r.throttled }; this.info.plan = r.plan; return this.info.usage; }
  async relayDevices() { if (!this.link) return []; return (await this.link.call({ t: 'devices' })).devices; }

  // ---- relay traffic ----
  onControl(m) {
    if (m.t === 'invite_open') return this.channels.set(m.sid, { kind: 'pair', sid: m.sid, i: m.i, deviceId: m.deviceId, opened: Date.now() });
    if (m.t === 'open') {
      const rec = this.o.store.get(m.deviceId);
      if (!rec || rec.status !== 'active') return this.link.sendControl({ t: 'close', sid: m.sid, reason: 'not_paired' });
      return this.channels.set(m.sid, { kind: 'session', sid: m.sid, deviceId: m.deviceId, rec });
    }
    if (m.t === 'close') { const ch = this.channels.get(m.sid); if (ch) { ch.mux?.close(m.reason || 'closed'); clearTimeout(ch.timer); this.channels.delete(m.sid); } return; }
    if (m.t === 'device_unpaired') return this.forget(m.deviceId, 'unpaired');
    if (m.t === 'error') { this.info.error = m.code; this.emit('relay_error', { code: m.code }); }
  }
  onData(sid, bytes) {
    const ch = this.channels.get(sid);
    if (!ch) return;
    try {
      if (ch.transport) return ch.mux ? ch.mux.receive(ch.transport.open(bytes)) : undefined;
      if (ch.kind === 'pair') this.pairStep(ch, bytes); else this.sessionStart(ch, bytes);
    } catch (e) { this.dropChannel(ch, 'protocol_error'); }
  }
  sendRaw(ch, bytes) { if (this.link) this.link.sendData(unhex(ch.sid), bytes); }
  dropChannel(ch, reason) {
    ch.mux?.close(reason); clearTimeout(ch.timer); this.channels.delete(ch.sid);
    if (this.link) this.link.sendControl({ t: 'close', sid: ch.sid, reason });
  }

  pairStep(ch, bytes) {
    const hs = new Handshake({ pattern: 'IK', initiator: false, prologue: PROLOGUE_PAIR, s: this.key });
    const first = JSON.parse(fromUtf8(hs.read(bytes)));
    const dpub = hs.rs, deviceId = keyId(dpub), inv = this.invitations.get(ch.i);
    let error = null;
    if (deviceId !== ch.deviceId) error = 'bad_request';
    else if (first.v !== PROTOCOL_VERSION) error = 'version_unsupported';
    else if (!inv || inv.expiresAt < Date.now()) error = 'invitation_expired';
    else if (inv.used) error = 'invitation_used';
    else { let t; try { t = unb64u(first.t); } catch { t = new Uint8Array(0); } if (!equal(unhex(inv.tHash), blake2s(t))) error = 'invitation_expired'; }
    if (inv && !error) inv.used = true; // single use, whatever happens next
    if (error) { this.sendRaw(ch, hs.write(utf8(JSON.stringify({ error, v: PROTOCOL_VERSION, side: 'server' })))); return this.dropChannel(ch, error); }
    const token = b64u(randomBytes(32)), p = b64u(randomBytes(16));
    const reply = { token, v: PROTOCOL_VERSION, serverVersion: this.o.serverVersion, instanceId: this.o.instanceId, username: inv.username, p };
    const msg2 = hs.write(utf8(JSON.stringify(reply)));
    const split = hs.split();
    ch.transport = new Transport(split);
    const rec = {
      deviceId, dpub: b64u(dpub), userId: inv.userId, username: inv.username, name: String(first.name || 'Phone').slice(0, 64),
      platform: ['ios', 'android'].includes(first.platform) ? first.platform : 'other', appVersion: String(first.appVersion || ''),
      tokenHash: hashToken(token), p, kp: b64u(derivePushKey(split.hash)), createdAt: Date.now(), lastSeen: Date.now(), status: 'pending',
    };
    this.o.store.put(rec);
    this.sendRaw(ch, msg2);
    const finish = (ok, code) => {
      clearTimeout(ch.timer);
      if (!this.channels.has(ch.sid)) return;
      if (ok) { rec.status = 'active'; this.o.store.put(rec); }
      else { this.o.store.delete(deviceId); if (this.link) this.link.call({ t: 'revoke', deviceId }).catch(() => {}); } // rollback (§5.1 step 8)
      try { this.sendRaw(ch, ch.transport.seal(encodeFrame(F.PAIRED, 0, 0, utf8(JSON.stringify(ok ? { ok: true } : { ok: false, error: code }))))); } catch {}
      if (ok) this.emit('paired', { device: rec });
      setTimeout(() => this.dropChannel(ch, ok ? 'paired' : code), 500).unref?.();
    };
    ch.timer = setTimeout(() => finish(false, 'timeout'), PAIR_TIMEOUT);
    ch.timer.unref?.();
    this.link.call({ t: 'pair_record', deviceId, dpub: rec.dpub, p, platform: rec.platform }).then(() => finish(true), (e) => finish(false, e.code || 'relay_unavailable'));
  }

  sessionStart(ch, bytes) {
    const rec = ch.rec;
    const hs = new Handshake({ pattern: 'KK', initiator: false, prologue: PROLOGUE_E2E, s: this.key, rs: unb64u(rec.dpub) });
    const first = JSON.parse(fromUtf8(hs.read(bytes)));
    if (first.v !== PROTOCOL_VERSION) {
      this.sendRaw(ch, hs.write(utf8(JSON.stringify({ error: 'version_unsupported', v: PROTOCOL_VERSION, side: first.v > PROTOCOL_VERSION ? 'server' : 'app' }))));
      return this.dropChannel(ch, 'version_unsupported');
    }
    this.sendRaw(ch, hs.write(utf8(JSON.stringify({ v: PROTOCOL_VERSION, serverVersion: this.o.serverVersion }))));
    ch.transport = new Transport(hs.split());
    rec.lastSeen = Date.now(); if (first.appVersion) rec.appVersion = String(first.appVersion); this.o.store.put(rec);
    ch.mux = new Mux({
      isClient: false,
      send: (frame) => this.sendRaw(ch, ch.transport.seal(frame)),
      onStream: (stream) => {
        const h = stream.req.headers || {};
        const lower = {}; for (const k of Object.keys(h)) lower[k.toLowerCase()] = h[k];
        delete lower.cookie; // cookies are dropped (§6)
        stream.req.headers = lower;
        // The token must belong to the device record of THIS session's key.
        const m = /^Bearer (.+)$/.exec(lower.authorization || '');
        const live = this.o.store.get(rec.deviceId);
        if (!m || !live || live.status !== 'active' || hashToken(m[1]) !== live.tokenHash) {
          const body = utf8(JSON.stringify({ error: 'unauthorized' }));
          stream.respond(401, { 'content-type': 'application/json', 'content-length': String(body.length) });
          if (stream.kind === 'http') stream.end(body).catch(() => {});
          return;
        }
        this.o.handler(stream, { deviceId: rec.deviceId, userId: rec.userId, username: rec.username, device: live });
      },
    });
  }
}
