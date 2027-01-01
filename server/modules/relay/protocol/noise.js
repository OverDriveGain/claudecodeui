// Noise Protocol Framework (rev 34): IK and KK with 25519 / ChaChaPoly / SHA-256.
import { x25519 } from '@noble/curves/ed25519';
import { sha256 } from '@noble/hashes/sha256';
import { hmac } from '@noble/hashes/hmac';
import { chacha20poly1305 } from '@noble/ciphers/chacha';
import { concat, utf8, randomBytes } from './util.js';

export const DHLEN = 32, HASHLEN = 32, TAGLEN = 16, MAX_MESSAGE = 65535;
const EMPTY = new Uint8Array(0);

export function generateKeypair(seed) {
  const priv = seed ? Uint8Array.from(seed) : randomBytes(32);
  return { priv, pub: x25519.getPublicKey(priv) };
}
const dh = (kp, pub) => x25519.getSharedSecret(kp.priv, pub);
const hash = (...p) => sha256(concat(...p));
const hmacHash = (key, data) => hmac(sha256, key, data);

/** Noise HKDF: returns `n` (2 or 3) 32-byte outputs. */
export function noiseHkdf(ck, ikm, n = 2) {
  const temp = hmacHash(ck, ikm);
  const o1 = hmacHash(temp, Uint8Array.of(1));
  const o2 = hmacHash(temp, concat(o1, Uint8Array.of(2)));
  if (n === 2) return [o1, o2];
  return [o1, o2, hmacHash(temp, concat(o2, Uint8Array.of(3)))];
}

function nonce(n) {
  const b = new Uint8Array(12);
  new DataView(b.buffer).setBigUint64(4, n, true); // 4 zero bytes + 64-bit little-endian counter
  return b;
}

export class CipherState {
  constructor(k = null) { this.k = k; this.n = 0n; }
  hasKey() { return this.k !== null; }
  encrypt(ad, pt) {
    if (!this.k) return pt;
    const out = chacha20poly1305(this.k, nonce(this.n), ad).encrypt(pt);
    this.n += 1n;
    return out;
  }
  decrypt(ad, ct) {
    if (!this.k) return ct;
    const out = chacha20poly1305(this.k, nonce(this.n), ad).decrypt(ct); // throws on a bad tag
    this.n += 1n;
    return out;
  }
}

const PATTERNS = {
  IK: { pre: ['r'], msgs: [['e', 'es', 's', 'ss'], ['e', 'ee', 'se']] },
  KK: { pre: ['i', 'r'], msgs: [['e', 'es', 'ss'], ['e', 'ee', 'se']] },
};

/**
 * One handshake. `s` = own static key pair, `rs` = remote static public key
 * (required for the IK initiator and for both KK sides), `e` = fixed ephemeral
 * (tests only).
 */
export class Handshake {
  constructor({ pattern, initiator, prologue, s, rs = null, e = null }) {
    const p = PATTERNS[pattern];
    if (!p) throw new Error('unknown pattern');
    this.pattern = p; this.initiator = initiator; this.s = s; this.rs = rs; this.e = e; this.re = null;
    const name = utf8(`Noise_${pattern}_25519_ChaChaPoly_SHA256`);
    this.h = name.length <= HASHLEN ? concat(name, new Uint8Array(HASHLEN - name.length)) : hash(name);
    this.ck = this.h;
    this.cs = new CipherState();
    this.step = 0;
    this.mixHash(typeof prologue === 'string' ? utf8(prologue) : prologue);
    for (const who of p.pre) {
      const mine = (who === 'i') === initiator;
      const key = mine ? s.pub : rs;
      if (!key) throw new Error('missing pre-message static key');
      this.mixHash(key);
    }
  }
  mixHash(d) { this.h = hash(this.h, d); }
  mixKey(ikm) { const [ck, k] = noiseHkdf(this.ck, ikm); this.ck = ck; this.cs = new CipherState(k); }
  encryptAndHash(pt) { const ct = this.cs.encrypt(this.h, pt); this.mixHash(ct); return ct; }
  decryptAndHash(ct) { const pt = this.cs.decrypt(this.h, ct); this.mixHash(ct); return pt; }
  dhToken(t) {
    const i = this.initiator;
    if (t === 'ee') return dh(this.e, this.re);
    if (t === 'ss') return dh(this.s, this.rs);
    if (t === 'es') return i ? dh(this.e, this.rs) : dh(this.s, this.re);
    if (t === 'se') return i ? dh(this.s, this.re) : dh(this.e, this.rs);
    throw new Error('bad token');
  }
  get myTurn() { return (this.step % 2 === 0) === this.initiator; }
  get done() { return this.step >= this.pattern.msgs.length; }

  write(payload = EMPTY) {
    if (this.done || !this.myTurn) throw new Error('not my turn');
    const out = [];
    for (const t of this.pattern.msgs[this.step]) {
      if (t === 'e') { if (!this.e) this.e = generateKeypair(); out.push(this.e.pub); this.mixHash(this.e.pub); }
      else if (t === 's') out.push(this.encryptAndHash(this.s.pub));
      else this.mixKey(this.dhToken(t));
    }
    out.push(this.encryptAndHash(payload));
    this.step++;
    return concat(...out);
  }

  read(msg) {
    if (this.done || this.myTurn) throw new Error('not my turn');
    let o = 0;
    const take = (n) => { if (o + n > msg.length) throw new Error('short handshake message'); const b = msg.subarray(o, o + n); o += n; return b; };
    for (const t of this.pattern.msgs[this.step]) {
      if (t === 'e') { this.re = Uint8Array.from(take(DHLEN)); this.mixHash(this.re); }
      else if (t === 's') this.rs = Uint8Array.from(this.decryptAndHash(take(DHLEN + (this.cs.hasKey() ? TAGLEN : 0))));
      else this.mixKey(this.dhToken(t));
    }
    const payload = this.decryptAndHash(msg.subarray(o));
    this.step++;
    return payload;
  }

  /** After the last message: transport ciphers and the handshake hash. */
  split() {
    if (!this.done) throw new Error('handshake not finished');
    const [k1, k2] = noiseHkdf(this.ck, EMPTY);
    const c1 = new CipherState(k1), c2 = new CipherState(k2);
    return { send: this.initiator ? c1 : c2, recv: this.initiator ? c2 : c1, hash: this.h, remoteStatic: this.rs };
  }
}

/** Transport wrapper: one Noise transport message per call, empty associated data. */
export class Transport {
  constructor({ send, recv, hash, remoteStatic }) { this.tx = send; this.rx = recv; this.hash = hash; this.remoteStatic = remoteStatic; }
  seal(pt) { if (pt.length + TAGLEN > MAX_MESSAGE) throw new Error('message too large'); return this.tx.encrypt(EMPTY, pt); }
  open(ct) { return this.rx.decrypt(EMPTY, ct); }
}
