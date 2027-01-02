// Relay hello, envelopes, e2e frames, pairing link, push sealing. See ../PROTOCOL.md.
import { ed25519 } from '@noble/curves/ed25519';
import { sha256 } from '@noble/hashes/sha256';
import { hmac } from '@noble/hashes/hmac';
import { hkdf } from '@noble/hashes/hkdf';
import { chacha20poly1305 } from '@noble/ciphers/chacha';
import { concat, utf8, fromUtf8, b64u, unb64u, keyId, u64be, randomBytes } from './util.js';

export const PROTOCOL_VERSION = 1;
export const PROLOGUE_RELAY = 'mymu-relay-v1';
export const PROLOGUE_PAIR = 'mymu-pair-v1';
export const PROLOGUE_E2E = 'mymu-e2e-v1';
export const PAIRING_ORIGIN = 'https://mymultibrain.app';
export const LEGACY_PAIRING_ORIGIN = 'https://mymu.kaxtus.com'; // links made before the move to mymultibrain.app
export const PAIRING_SCHEME = 'mymu://pair';

// ---- relay hello -----------------------------------------------------------
const HELLO_DOMAIN = utf8('mymu-relay-key-v1');
export function signHello(rsPriv, rPub, exp) {
  const sig = ed25519.sign(concat(HELLO_DOMAIN, rPub, u64be(exp)), rsPriv);
  return { v: PROTOCOL_VERSION, rs: b64u(ed25519.getPublicKey(rsPriv)), r: b64u(rPub), exp, sig: b64u(sig) };
}
/** Returns the relay's Noise key R.pub, or throws. `pin` = expected Rs fingerprint (keyId form). */
export function verifyHello(hello, pin, now = Date.now()) {
  if (!hello || hello.v !== PROTOCOL_VERSION) throw new ProtoError('version_unsupported');
  const rs = unb64u(hello.rs), r = unb64u(hello.r), sig = unb64u(hello.sig);
  if (rs.length !== 32 || r.length !== 32 || sig.length !== 64) throw new ProtoError('bad_relay_key');
  if (keyId(rs) !== pin) throw new ProtoError('relay_pin_mismatch');
  if (!Number.isSafeInteger(hello.exp) || hello.exp * 1000 < now) throw new ProtoError('relay_key_expired');
  if (!ed25519.verify(sig, concat(HELLO_DOMAIN, r, u64be(hello.exp)), rs)) throw new ProtoError('bad_relay_signature');
  return r;
}

export class ProtoError extends Error {
  constructor(code, extra) { super(code); this.code = code; Object.assign(this, extra || {}); }
}

// ---- envelopes (inside the relay-link Noise transport) --------------------
export const ENV_DATA = 1, ENV_CONTROL = 2;
export const SID_LEN = 16;
export function encodeData(sid, bytes) { return concat(Uint8Array.of(ENV_DATA), sid, bytes); }
export function encodeControl(obj) { return concat(Uint8Array.of(ENV_CONTROL), utf8(JSON.stringify(obj))); }
export function decodeEnvelope(b) {
  if (b.length < 1) throw new ProtoError('bad_envelope');
  if (b[0] === ENV_DATA) {
    if (b.length < 1 + SID_LEN) throw new ProtoError('bad_envelope');
    return { type: ENV_DATA, sid: b.subarray(1, 1 + SID_LEN), bytes: b.subarray(1 + SID_LEN) };
  }
  if (b[0] === ENV_CONTROL) return { type: ENV_CONTROL, msg: JSON.parse(fromUtf8(b.subarray(1))) };
  throw new ProtoError('bad_envelope');
}

// ---- e2e frames -----------------------------------------------------------
export const F = { REQ: 1, RES: 2, DATA: 3, CLOSE: 4, RESET: 5, WINDOW: 6, PING: 7, PONG: 8, PAIRED: 9 };
export const FLAG = { FIN: 1, MSG_START: 2, MSG_END: 4, BINARY: 8 };
export const MAX_FRAME_PLAINTEXT = 65000;
export const FRAME_HEADER = 8;
export const MAX_FRAME_PAYLOAD = MAX_FRAME_PLAINTEXT - FRAME_HEADER;

export function encodeFrame(type, streamId, flags, payload = new Uint8Array(0)) {
  if (payload.length > MAX_FRAME_PAYLOAD) throw new ProtoError('frame_too_large');
  const out = new Uint8Array(FRAME_HEADER + payload.length);
  const dv = new DataView(out.buffer);
  out[0] = type; dv.setUint32(1, streamId >>> 0); out[5] = flags; dv.setUint16(6, payload.length);
  out.set(payload, FRAME_HEADER);
  return out;
}
export function decodeFrame(b) {
  if (b.length < FRAME_HEADER) throw new ProtoError('bad_frame');
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  const len = dv.getUint16(6);
  if (b.length !== FRAME_HEADER + len) throw new ProtoError('bad_frame');
  return { type: b[0], streamId: dv.getUint32(1), flags: b[5], payload: b.subarray(FRAME_HEADER) };
}

// ---- pairing link ---------------------------------------------------------
/** fields: { h relayHost, r rsFingerprint, c computerId, k C.pub bytes, i bytes(16), t bytes(16), n name } */
export function buildPairingLink(f, { scheme = false } = {}) {
  const q = new URLSearchParams();
  q.set('v', '1'); q.set('h', f.h); q.set('r', f.r); q.set('c', f.c);
  q.set('k', b64u(f.k)); q.set('i', b64u(f.i)); q.set('t', b64u(f.t)); q.set('n', f.n);
  return `${scheme ? PAIRING_SCHEME : PAIRING_ORIGIN + '/p'}#${q.toString().replace(/\+/g, '%20')}`; // spaces as %20 so every URL parser agrees
}
export function parsePairingLink(link) {
  const at = link.indexOf('#');
  if (at < 0) throw new ProtoError('bad_link');
  const base = link.slice(0, at);
  if (base !== PAIRING_ORIGIN + '/p' && base !== LEGACY_PAIRING_ORIGIN + '/p' && base !== PAIRING_SCHEME) throw new ProtoError('bad_link');
  const q = new URLSearchParams(link.slice(at + 1));
  if (q.get('v') !== '1') throw new ProtoError('version_unsupported');
  const out = { h: q.get('h'), r: q.get('r'), c: q.get('c'), n: q.get('n') || '' };
  try { out.k = unb64u(q.get('k')); out.i = unb64u(q.get('i')); out.t = unb64u(q.get('t')); } catch { throw new ProtoError('bad_link'); }
  if (!out.h || !out.r || !out.c || out.k.length !== 32 || out.i.length !== 16 || out.t.length !== 16) throw new ProtoError('bad_link');
  if (keyId(out.k) !== out.c) throw new ProtoError('bad_link'); // computerId must match C.pub
  return out;
}

// ---- push -----------------------------------------------------------------
export const MAX_PUSH_PLAINTEXT = 2048;
/** Kp = HKDF-SHA-256 (RFC 5869) over the pairing handshake hash. */
export function derivePushKey(handshakeHash) {
  return hkdf(sha256, handshakeHash, new Uint8Array(0), utf8('mymu-push-v1'), 32);
}
/**
 * sealed = nonce(24) || ChaCha20-Poly1305(k, n, plaintext, aad = utf8(P)), with a key per message:
 * k = HKDF-SHA-256(ikm = Kp, salt = nonce[0..16], info = 'mymu-seal-v1', 32), n = 4 zero bytes || nonce[16..24].
 * Only primitives every platform ships: SHA-256, HMAC, HKDF, ChaCha20-Poly1305.
 */
function sealCipher(kp, nonce, p) {
  if (nonce.length !== 24) throw new ProtoError('push_invalid');
  const k = hkdf(sha256, kp, nonce.subarray(0, 16), utf8('mymu-seal-v1'), 32);
  const n = new Uint8Array(12); n.set(nonce.subarray(16, 24), 4);
  return chacha20poly1305(k, n, utf8(p));
}
export function sealPush(kp, p, obj, nonce = randomBytes(24)) {
  const pt = utf8(JSON.stringify(obj));
  if (pt.length > MAX_PUSH_PLAINTEXT) throw new ProtoError('push_too_large');
  return concat(nonce, sealCipher(kp, nonce, p).encrypt(pt));
}
export function openPush(kp, p, sealed) {
  const pt = sealCipher(kp, sealed.subarray(0, 24), p).decrypt(sealed.subarray(24));
  return JSON.parse(fromUtf8(pt));
}
/** collapseTag = base64url(HMAC-SHA-256(Kp, utf8(id))[0..16]) */
export function collapseTag(kp, id) { return b64u(hmac(sha256, kp, utf8(id)).slice(0, 16)); }
