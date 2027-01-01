// Hands a relay stream to the server's own router (no loopback connection), so
// nothing can mistake relay traffic for trusted local traffic. Every request is
// marked `req.relay = { deviceId, userId }`.
import http from 'node:http';
import { EventEmitter } from 'node:events';
import { Duplex } from 'node:stream';

const enc = new TextEncoder();

/** Routes that are never reachable through the relay. */
export function relayRefuses(method, pathname) {
  if (pathname === '/ws') return false;
  if (!pathname.startsWith('/api/')) return true; // only the API surface the app uses
  if (pathname.startsWith('/api/mobile')) return true; // relay + phone-access settings, device management
  if (pathname.startsWith('/api/auth/')) {
    return !['/api/auth/user', '/api/auth/status', '/api/auth/logout'].includes(pathname); // no registration, login or first-run setup
  }
  if (pathname.startsWith('/api/agent-identity') || pathname.startsWith('/api/browser-use-mcp')) return true; // machine-to-machine endpoints
  return false;
}

function nullSocket(deviceId) {
  const s = new Duplex({ read() {}, write(_c, _e, cb) { cb(); } });
  Object.defineProperty(s, 'remoteAddress', { value: `relay-${deviceId}` }); // per-IP rate limits key on the device
  Object.defineProperty(s, 'encrypted', { value: true });
  return s;
}

function plainHeaders(res) {
  const out = {};
  for (const [k, v] of Object.entries(res.getHeaders())) {
    if (k === 'connection' || k === 'keep-alive' || k === 'transfer-encoding') continue;
    out[k] = Array.isArray(v) ? v.join(', ') : String(v);
  }
  return out;
}

export function dispatchHttp(app, stream, ctx) {
  const { method = 'GET', path = '/', headers = {} } = stream.req;
  const fail = (status, error) => {
    const body = enc.encode(JSON.stringify({ error }));
    stream.respond(status, { 'content-type': 'application/json', 'content-length': String(body.length) });
    stream.end(body).catch(() => {});
  };
  let pathname;
  try { pathname = new URL(path, 'http://relay').pathname; } catch { return fail(400, 'bad_request'); }
  if (relayRefuses(method, pathname)) return fail(403, 'not_available_through_relay');
  // Plan seam: the relay tells the computer what its plan may use remotely.
  // Everything is allowed unless the relay says otherwise (no plan info = allowed).
  // A trial that ran out while the link stayed up counts as over from that moment.
  const plan = ctx.plan || {};
  const trialOver = plan.trialEndsAt != null && Date.now() >= plan.trialEndsAt;
  const features = plan.trial && trialOver ? plan.featuresAfterTrial : plan.features;
  if (pathname.startsWith('/api/flows') && features && features.flows === false) {
    const message = trialOver
      ? 'Your two-week trial of Flows on the phone has ended. Flows on your phone need the MyMu Pro plan; on your computer they work as before.'
      : 'Flows on your phone need the MyMu Pro plan. On your computer they work as before.';
    const body = enc.encode(JSON.stringify({ success: false, error: { code: 'PLAN_REQUIRED', feature: 'flows', trialEnded: trialOver, message } }));
    stream.respond(402, { 'content-type': 'application/json', 'content-length': String(body.length) });
    stream.end(body).catch(() => {});
    return;
  }

  const socket = nullSocket(ctx.deviceId);
  const req = new http.IncomingMessage(socket);
  req.method = String(method).toUpperCase(); req.url = path; req.httpVersion = '1.1'; req.httpVersionMajor = 1; req.httpVersionMinor = 1;
  const h = { ...headers, host: 'relay.local' };
  delete h.authorization; delete h.cookie; delete h['x-forwarded-for']; // the device key already authenticated this request
  // A body without a declared length is announced as chunked, or body parsers would skip it.
  if (!stream.remoteEnd && h['content-length'] == null) h['transfer-encoding'] = 'chunked';
  req.headers = h;
  req.rawHeaders = Object.entries(h).flat();
  req.relay = { deviceId: ctx.deviceId, userId: ctx.userId };

  const res = new http.ServerResponse(req);
  res.assignSocket(socket);
  let headSent = false, pending = 0, dead = false;
  const sendHead = () => { if (headSent) return; headSent = true; stream.respond(res.statusCode, plainHeaders(res)); };
  const toBytes = (chunk, encoding) => (typeof chunk === 'string' ? Buffer.from(chunk, typeof encoding === 'string' ? encoding : 'utf8') : chunk);
  const origWrite = res.write.bind(res), origEnd = res.end.bind(res);
  res.write = (chunk, encoding, cb) => {
    if (typeof encoding === 'function') { cb = encoding; encoding = undefined; }
    const ok = origWrite(chunk, encoding, cb); // keeps Node's own response state consistent; bytes go to the null socket
    if (dead) return ok;
    sendHead();
    const bytes = toBytes(chunk, encoding);
    if (!bytes || !bytes.length) return ok;
    pending += bytes.length;
    stream.write(new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength)).then(() => { pending -= bytes.length; if (pending < 262144) res.emit('drain'); }, () => { dead = true; });
    return pending < 1048576; // backpressure towards streaming producers
  };
  res.end = (chunk, encoding, cb) => {
    if (typeof chunk === 'function') { cb = chunk; chunk = undefined; } else if (typeof encoding === 'function') { cb = encoding; encoding = undefined; }
    const bytes = chunk ? toBytes(chunk, encoding) : null;
    const r = origEnd(chunk, encoding, cb);
    if (!dead) { sendHead(); stream.end(bytes ? new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength) : undefined).catch(() => {}); }
    return r;
  };
  stream.onreset = () => { dead = true; req.destroy(); res.destroy(); socket.destroy(); }; // the phone went away: stop the work

  (async () => {
    try { for await (const chunk of stream.body()) req.push(Buffer.from(chunk)); req.complete = true; req.push(null); } // complete: or Node treats the ended request as aborted and closes the response
    catch { req.destroy(); }
  })();
  app(req, res);
}

/** A `ws`-compatible socket backed by a relay stream. */
class RelaySocket extends EventEmitter {
  constructor(stream) {
    super();
    this.stream = stream; this.readyState = 1; this.OPEN = 1; this.CLOSED = 3; this.bufferedAmount = 0; this.isRelay = true;
    stream.onmessage = (data, binary) => this.emit('message', binary ? Buffer.from(data) : Buffer.from(data, 'utf8'), binary);
    stream.onclose = (code, reason) => this.shut(code, reason);
    stream.onreset = () => this.shut(1006, '');
  }
  shut(code, reason) { if (this.readyState === 3) return; this.readyState = 3; this.emit('close', code, Buffer.from(String(reason || ''))); }
  send(data, opts, cb) {
    if (typeof opts === 'function') cb = opts;
    if (this.readyState !== 1) { if (cb) cb(new Error('not open')); return; }
    const payload = typeof data === 'string' ? data : new Uint8Array(data.buffer ?? data, data.byteOffset ?? 0, data.byteLength ?? data.length);
    this.stream.sendMessage(payload).then(() => cb && cb(), (e) => cb && cb(e));
  }
  ping() { queueMicrotask(() => this.readyState === 1 && this.emit('pong')); } // liveness is the relay session's job
  pong() {}
  close(code = 1000, reason = '') { if (this.readyState !== 1) return; this.stream.closeWs(code, String(reason)); this.shut(code, reason); }
  terminate() { if (this.readyState === 3) return; this.stream.reset('terminated'); this.shut(1006, ''); }
}

export function dispatchWs(wss, stream, ctx, user) {
  let pathname;
  try { pathname = new URL(stream.req.path || '/', 'http://relay').pathname; } catch { return stream.respond(400, {}); }
  if (pathname !== '/ws') return stream.respond(403, {}); // chat socket only; no shell through the relay
  stream.respond(101, {});
  const request = { url: stream.req.path, headers: { host: 'relay.local' }, user, relay: { deviceId: ctx.deviceId, userId: ctx.userId }, socket: { remoteAddress: `relay-${ctx.deviceId}` } };
  wss.emit('connection', new RelaySocket(stream), request);
}
