// Stream multiplexer for one e2e session: HTTP requests and WebSockets as
// streams of frames, with incremental flow control. See ../PROTOCOL.md §4.
import { F, FLAG, MAX_FRAME_PAYLOAD, encodeFrame, decodeFrame, ProtoError } from './wire.js';
import { utf8, fromUtf8, u32be, readU32, concat, randomBytes, hex } from './util.js';

export const SESSION_WINDOW = 4 * 1024 * 1024;
export const STREAM_WINDOW = 256 * 1024;
export const MAX_STREAMS = 20;
export const MAX_TRANSFER = 50 * 1024 * 1024;
const EMPTY = new Uint8Array(0);

class Queue { // async queue with end/error
  constructor() { this.items = []; this.waiters = []; this.ended = false; this.error = null; }
  push(v) { const w = this.waiters.shift(); if (w) w.resolve({ value: v, done: false }); else this.items.push(v); }
  end() { this.ended = true; for (const w of this.waiters.splice(0)) w.resolve({ value: undefined, done: true }); }
  fail(e) { this.error = e; for (const w of this.waiters.splice(0)) w.reject(e); }
  next() {
    if (this.items.length) return Promise.resolve({ value: this.items.shift(), done: false });
    if (this.error) return Promise.reject(this.error);
    if (this.ended) return Promise.resolve({ value: undefined, done: true });
    return new Promise((resolve, reject) => this.waiters.push({ resolve, reject }));
  }
}

export class Stream {
  constructor(mux, id, kind) {
    this.mux = mux; this.id = id; this.kind = kind; this.req = null;
    this.sendWin = STREAM_WINDOW; this.recvWin = STREAM_WINDOW;
    this.in = new Queue(); this.localEnd = false; this.remoteEnd = false; this.dead = false;
    this.received = 0; this.sent = 0;
    this.wsOpen = false; this.msgParts = null; this.msgBinary = false; this.msgLen = 0;
    this.onmessage = null; this.onclose = null; this.onreset = null;
    this._res = null; // client: pending response resolver
  }
  /** Incoming HTTP body as an async iterable of Uint8Array. Credit returns as chunks are read. */
  body() {
    const self = this;
    return { [Symbol.asyncIterator]() { return { next: async () => {
      const r = await self.in.next();
      if (!r.done && r.value.length) self.mux._credit(self, r.value.length);
      return r;
    } }; } };
  }
  async bytes() { const parts = []; for await (const c of this.body()) parts.push(c); return concat(...parts); }
  // --- sending ---
  respond(status, headers = {}) {
    if (this.dead) return;
    this.mux._send(encodeFrame(F.RES, this.id, 0, utf8(JSON.stringify({ status, headers }))));
    if (this.kind === 'ws') { if (status === 101) this.wsOpen = true; else this._finish(); }
  }
  async write(bytes) { await this.mux._sendData(this, bytes, 0, false); }
  async end(bytes = EMPTY) { if (this.localEnd) return; await this.mux._sendData(this, bytes, 0, true); this.localEnd = true; this._maybeDone(); }
  /** WebSocket message (string = text, bytes = binary). */
  async sendMessage(data) {
    if (!this.wsOpen || this.dead) throw new ProtoError('ws_not_open');
    const binary = typeof data !== 'string';
    await this.mux._sendData(this, binary ? data : utf8(data), binary ? FLAG.BINARY : 0, false, true);
  }
  closeWs(code = 1000, reason = '') {
    if (this.dead) return;
    const r = utf8(reason).subarray(0, 120);
    const p = new Uint8Array(2 + r.length); new DataView(p.buffer).setUint16(0, code); p.set(r, 2);
    this.mux._send(encodeFrame(F.CLOSE, this.id, 0, p));
    const wasOpen = this.wsOpen; this.wsOpen = false;
    if (this.closeReceived) this._finish(); else { this.closeSent = true; if (wasOpen) setTimeout(() => this._finish(), 5000).unref?.(); }
  }
  reset(code = 'cancelled') {
    if (this.dead) return;
    this.mux._send(encodeFrame(F.RESET, this.id, 0, utf8(code)));
    this._fail(new ProtoError(code));
  }
  _maybeDone() { if (this.kind === 'http' && this.localEnd && this.remoteEnd) this._finish(); }
  _finish() { if (this.dead) return; this.dead = true; this.wsOpen = false; this.in.end(); this.mux._drop(this); }
  _fail(err) {
    if (this.dead) return;
    this.dead = true; const wasWs = this.wsOpen; this.wsOpen = false;
    this.in.fail(err); this.mux._drop(this);
    if (this._res) { this._res.reject(err); this._res = null; }
    if (this.onreset) this.onreset(err);
    if (wasWs && this.onclose) this.onclose(1006, err.code || 'reset');
  }
}

export class Mux {
  /**
   * send(frameBytes): deliver one plaintext frame to the peer (the caller encrypts).
   * isClient: the app side (opens streams). onStream(stream): server side, called on REQ.
   */
  constructor({ send, isClient, onStream = null, maxStreams = MAX_STREAMS }) {
    this.sendRaw = send; this.isClient = isClient; this.onStream = onStream; this.maxStreams = maxStreams;
    this.streams = new Map(); this.nextId = 1; this.closed = false;
    this.sendWin = SESSION_WINDOW; this.recvWin = SESSION_WINDOW;
    this.waiters = []; this.pings = new Map(); this.onPaired = null;
  }
  _send(frame) { if (!this.closed) this.sendRaw(frame); }
  _drop(s) { this.streams.delete(s.id); this._wake(); }
  _wake() { for (const w of this.waiters.splice(0)) w(); }
  _credit(stream, n) {
    if (this.closed) return;
    this.recvWin += n; this._send(encodeFrame(F.WINDOW, 0, 0, u32be(n)));
    if (!stream.dead) { stream.recvWin += n; this._send(encodeFrame(F.WINDOW, stream.id, 0, u32be(n))); }
  }
  async _sendData(stream, bytes, baseFlags, fin, message = false) {
    if (stream.dead || this.closed) throw new ProtoError('stream_closed');
    if (stream.localEnd) throw new ProtoError('stream_ended');
    // One writer at a time per stream so message fragments never interleave.
    const prev = stream.lock || Promise.resolve();
    let release; stream.lock = new Promise((r) => (release = r));
    await prev.catch(() => {});
    try {
      let o = 0, first = true;
      do {
        while (!stream.dead && !this.closed && bytes.length - o > 0 && (stream.sendWin <= 0 || this.sendWin <= 0)) await new Promise((r) => this.waiters.push(r));
        if (stream.dead || this.closed) throw new ProtoError('stream_closed');
        const n = Math.min(bytes.length - o, MAX_FRAME_PAYLOAD, Math.max(stream.sendWin, 0), Math.max(this.sendWin, 0));
        const last = o + n >= bytes.length;
        let flags = baseFlags;
        if (message) { if (first) flags |= FLAG.MSG_START; if (last) flags |= FLAG.MSG_END; }
        if (fin && last) flags |= FLAG.FIN;
        stream.sendWin -= n; this.sendWin -= n; stream.sent += n;
        this._send(encodeFrame(F.DATA, stream.id, flags, bytes.subarray(o, o + n)));
        o += n; first = false;
      } while (o < bytes.length);
    } finally { release(); }
  }

  // ---- client API ----
  _open(kind, method, path, headers, fin) {
    if (this.closed) throw new ProtoError('session_closed');
    const s = new Stream(this, this.nextId, kind); this.nextId += 2;
    this.streams.set(s.id, s);
    const res = new Promise((resolve, reject) => (s._res = { resolve, reject }));
    this._send(encodeFrame(F.REQ, s.id, fin ? FLAG.FIN : 0, utf8(JSON.stringify({ kind, method, path, headers }))));
    if (fin) s.localEnd = true;
    return { s, res };
  }
  /** HTTP request. body: Uint8Array | string | AsyncIterable<Uint8Array> | null. */
  async request({ method = 'GET', path, headers = {}, body = null }) {
    const hasBody = body != null && !(body.length === 0);
    const { s, res } = this._open('http', method, path, headers, !hasBody);
    if (hasBody) {
      (async () => {
        if (typeof body === 'string') body = utf8(body);
        if (body instanceof Uint8Array) await s.end(body);
        else { for await (const c of body) await s.write(c); await s.end(); }
      })().catch((e) => s.reset(e.code || 'cancelled'));
    }
    const head = await res;
    return { status: head.status, headers: head.headers || {}, body: s.body(), bytes: () => s.bytes(), text: async () => fromUtf8(await s.bytes()), stream: s };
  }
  /** WebSocket. Resolves with the open stream (sendMessage / onmessage / closeWs / onclose). */
  async websocket({ path, headers = {} }) {
    const { s, res } = this._open('ws', 'GET', path, headers, false);
    const head = await res;
    if (head.status !== 101) { s._finish(); throw new ProtoError('ws_rejected', { status: head.status }); }
    s.wsOpen = true;
    return s;
  }
  ping() {
    const nonce = randomBytes(8);
    return new Promise((resolve, reject) => { this.pings.set(hex(nonce), resolve); this._send(encodeFrame(F.PING, 0, 0, nonce)); setTimeout(() => reject(new ProtoError('ping_timeout')), 15000).unref?.(); });
  }

  // ---- incoming ----
  receive(bytes) {
    if (this.closed) return;
    const f = decodeFrame(bytes);
    switch (f.type) {
      case F.PING: return this._send(encodeFrame(F.PONG, 0, 0, f.payload));
      case F.PONG: { const k = hex(f.payload), r = this.pings.get(k); if (r) { this.pings.delete(k); r(); } return; }
      case F.PAIRED: if (this.onPaired) this.onPaired(JSON.parse(fromUtf8(f.payload))); return;
      case F.WINDOW: {
        const n = readU32(f.payload);
        if (f.streamId === 0) this.sendWin += n; else { const s = this.streams.get(f.streamId); if (s) s.sendWin += n; }
        return this._wake();
      }
      case F.REQ: return this._onReq(f);
    }
    const s = this.streams.get(f.streamId);
    if (!s) { if (f.type === F.DATA) this._creditSessionOnly(f.payload.length); return; } // late frame for a finished stream
    switch (f.type) {
      case F.RES: {
        const head = JSON.parse(fromUtf8(f.payload));
        if (s._res) { s._res.resolve(head); s._res = null; }
        return;
      }
      case F.DATA: return this._onData(s, f);
      case F.CLOSE: {
        const code = f.payload.length >= 2 ? new DataView(f.payload.buffer, f.payload.byteOffset).getUint16(0) : 1005;
        const reason = fromUtf8(f.payload.subarray(2));
        s.closeReceived = true;
        if (!s.closeSent) s.closeWs(code, ''); else s._finish();
        if (s.onclose) s.onclose(code, reason);
        return;
      }
      case F.RESET: return s._fail(new ProtoError(fromUtf8(f.payload) || 'reset'));
    }
  }
  _creditSessionOnly(n) { if (n) { this._send(encodeFrame(F.WINDOW, 0, 0, u32be(n))); } }
  _onReq(f) {
    if (this.isClient || this.streams.has(f.streamId)) return;
    if (this.streams.size >= this.maxStreams) return this._send(encodeFrame(F.RESET, f.streamId, 0, utf8('too_many_streams')));
    let req; try { req = JSON.parse(fromUtf8(f.payload)); } catch { return this._send(encodeFrame(F.RESET, f.streamId, 0, utf8('bad_request'))); }
    const s = new Stream(this, f.streamId, req.kind === 'ws' ? 'ws' : 'http'); s.req = req;
    this.streams.set(s.id, s);
    if (f.flags & FLAG.FIN) { s.remoteEnd = true; s.in.end(); }
    try { this.onStream(s); } catch (e) { s.reset('internal_error'); }
  }
  _onData(s, f) {
    const n = f.payload.length;
    s.recvWin -= n; this.recvWin -= n;
    if (s.recvWin < 0 || this.recvWin < 0) { this.recvWin += n; return s.reset('flow_control'); }
    if (s.kind === 'ws') {
      this._credit(s, n); // messages are assembled here, so credit returns at once
      if (f.flags & FLAG.MSG_START) { s.msgParts = []; s.msgLen = 0; s.msgBinary = !!(f.flags & FLAG.BINARY); }
      if (!s.msgParts) return;
      s.msgParts.push(Uint8Array.from(f.payload)); s.msgLen += n;
      if (s.msgLen > MAX_TRANSFER) return s.reset('too_large');
      if (f.flags & FLAG.MSG_END) {
        const whole = concat(...s.msgParts); s.msgParts = null;
        if (s.onmessage) s.onmessage(s.msgBinary ? whole : fromUtf8(whole), s.msgBinary);
      }
      return;
    }
    s.received += n;
    if (s.received > MAX_TRANSFER) { this.recvWin += n; return s.reset('too_large'); }
    if (n) s.in.push(Uint8Array.from(f.payload));
    if (f.flags & FLAG.FIN) { s.remoteEnd = true; s.in.end(); s._maybeDone(); }
  }
  close(code = 'session_closed') {
    if (this.closed) return;
    const err = new ProtoError(code);
    for (const s of [...this.streams.values()]) s._fail(err);
    this.closed = true; this._wake();
  }
}
