// A client link to the relay (used by the connector and by the phone):
// hello check, Noise IK, envelopes, control request/response, keep-alive.
import { Handshake, Transport } from './noise.js';
import { verifyHello, PROLOGUE_RELAY, PROTOCOL_VERSION, encodeControl, encodeData, decodeEnvelope, ENV_DATA, ProtoError } from './wire.js';
import { utf8, fromUtf8, hex } from './util.js';

export const PING_INTERVAL = 25000, DEAD_AFTER = 60000;

/**
 * opts: { url, WebSocket (ws-compatible constructor), pin (Rs fingerprint), role, key {priv,pub},
 *         onControl(msg), onData(sidHex, bytes), onClose(err) }
 * Resolves once the IK handshake is done; `.welcome` holds the relay's reply payload.
 */
export function openLink(opts) {
  return new Promise((resolve, reject) => {
    const ws = new opts.WebSocket(opts.url);
    ws.binaryType = 'arraybuffer';
    const link = { ws, transport: null, welcome: null, closed: false, pending: new Map(), nextId: 1, last: Date.now() };
    let hs = null, settled = false, timer = null;
    const fail = (err) => {
      if (link.closed) return; link.closed = true;
      clearInterval(timer);
      try { ws.close(); } catch {}
      for (const p of link.pending.values()) p.reject(err);
      link.pending.clear();
      if (!settled) { settled = true; reject(err); } else if (opts.onClose) opts.onClose(err);
    };
    link.close = () => fail(new ProtoError('closed'));
    link.sendControl = (msg) => { if (!link.closed) ws.send(link.transport.seal(encodeControl(msg))); };
    link.sendData = (sid, bytes) => { if (!link.closed) ws.send(link.transport.seal(encodeData(sid, bytes))); };
    /** Control request answered by the relay with {t:'ack'|'error', id}. */
    link.call = (msg, timeout = 15000) => new Promise((res, rej) => {
      if (link.closed) return rej(new ProtoError('relay_unavailable'));
      const id = link.nextId++;
      const t = setTimeout(() => { link.pending.delete(id); rej(new ProtoError('timeout')); }, timeout);
      link.pending.set(id, { resolve: (v) => { clearTimeout(t); res(v); }, reject: (e) => { clearTimeout(t); rej(e); } });
      link.sendControl({ ...msg, id });
    });
    const onMessage = (raw) => {
      link.last = Date.now();
      try {
        if (!hs) {
          const hello = JSON.parse(typeof raw === 'string' ? raw : fromUtf8(new Uint8Array(raw)));
          const rPub = verifyHello(hello, opts.pin);
          hs = new Handshake({ pattern: 'IK', initiator: true, prologue: PROLOGUE_RELAY, s: opts.key, rs: rPub });
          ws.send(hs.write(utf8(JSON.stringify({ role: opts.role, v: PROTOCOL_VERSION }))));
          return;
        }
        const bytes = new Uint8Array(raw);
        if (!link.transport) {
          const reply = JSON.parse(fromUtf8(hs.read(bytes)));
          if (!reply.ok) throw new ProtoError(reply.error || 'relay_refused', reply);
          link.transport = new Transport(hs.split()); link.welcome = reply;
          timer = setInterval(() => {
            if (Date.now() - link.last > DEAD_AFTER) return fail(new ProtoError('relay_unavailable'));
            link.sendControl({ t: 'ping' });
          }, PING_INTERVAL);
          timer.unref?.();
          settled = true; resolve(link);
          return;
        }
        const env = decodeEnvelope(link.transport.open(bytes));
        if (env.type === ENV_DATA) return opts.onData && opts.onData(hex(env.sid), env.bytes);
        const m = env.msg;
        if (m.t === 'pong') return;
        if ((m.t === 'ack' || m.t === 'error') && m.id && link.pending.has(m.id)) {
          const p = link.pending.get(m.id); link.pending.delete(m.id);
          return m.t === 'ack' ? p.resolve(m) : p.reject(new ProtoError(m.code, m));
        }
        if (opts.onControl) opts.onControl(m);
      } catch (e) { fail(e instanceof ProtoError ? e : new ProtoError('link_error', { cause: e })); }
    };
    // ws (Node) and browser-style sockets both work.
    const toBytes = (d) => (d instanceof ArrayBuffer ? d : ArrayBuffer.isView(d) ? d.buffer.slice(d.byteOffset, d.byteOffset + d.byteLength) : d);
    const down = () => fail(new ProtoError('relay_unavailable'));
    if (ws.on) { ws.on('message', (d, isBinary) => onMessage(isBinary ? toBytes(d) : d.toString())); ws.on('close', down); ws.on('error', down); }
    else { ws.onmessage = (e) => onMessage(e.data); ws.onclose = down; ws.onerror = down; }
  });
}
