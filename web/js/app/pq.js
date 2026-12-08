// Post-quantum transport for FileSync: one hybrid X-Wing (X25519 + ML-KEM-768)
// handshake per PeerLink, then AES-256-GCM sealed frames on every control and file
// channel. The 256-bit room secret from the URL fragment is mixed into the handshake,
// so a peer must hold both the room link and a fresh session key.
//
// This module is the only place that touches the post-quantum primitives. The rest of
// the app deals in plaintext objects and frames, exactly as before.
//
// Frame layout (little-endian? no: big-endian):
//   "FSC1" | u8 type | u32 seq | u64 pos | u32 len | ciphertext || tag
// AAD is the 21-byte header, nonce is 4 zero bytes || u64 seq. Each direction has its
// own key and its own strict sequence counter.

import { xwing, gcm, extract, expand, sha256, hmac } from '../vendors/pq.js';
import { fromBase64Url, randomBytes, toBase64Url } from './util.js';

export const LINK_PROTO = 2;

export const FRAME = {
  HEADER: 1,
  CHUNK: 2,
  END: 3,
  ACK: 4,
  DONE: 5,
  ABORT: 6,
  CANCEL: 7,
  CONTROL: 10,
};

const MAGIC = new Uint8Array([0x46, 0x53, 0x43, 0x31]); // "FSC1"
const HEADER_LEN = 21;
const TAG_LEN = 16;
const NONCE_LEN = 16;
const MAX_FRAME = 16 * 1024 * 1024;
const text = new TextEncoder();

function fail(message) {
  throw new Error(message);
}

function concat(...parts) {
  let n = 0;
  for (const p of parts) n += p.length;
  const out = new Uint8Array(n);
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}

function utf8(value) {
  return text.encode(value);
}

function view(bytes) {
  if (bytes instanceof Uint8Array) return bytes;
  if (bytes instanceof ArrayBuffer) return new Uint8Array(bytes);
  if (ArrayBuffer.isView(bytes)) return new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return fail('pq: expected bytes');
}

function writeU32(out, off, value) {
  if (!Number.isSafeInteger(value) || value < 0 || value > 0xffffffff) fail('pq: u32 out of range');
  new DataView(out.buffer, out.byteOffset, out.byteLength).setUint32(off, value);
}

function readU32(bytes, off) {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(off);
}

function writeU64(out, off, value) {
  if (!Number.isSafeInteger(value) || value < 0) fail('pq: u64 out of range');
  const view = new DataView(out.buffer, out.byteOffset, out.byteLength);
  view.setUint32(off, Math.floor(value / 2 ** 32));
  view.setUint32(off + 4, value >>> 0);
}

function readU64(bytes, off) {
  const hi = readU32(bytes, off);
  if (hi > 0x1fffff) fail('pq: u64 out of range');
  return hi * 2 ** 32 + readU32(bytes, off + 4);
}

function sealFrame(key, type, seq, pos, payload) {
  if (!(payload instanceof Uint8Array)) fail('pq: payload must be bytes');
  if (payload.length > MAX_FRAME) fail('pq: frame too large');
  const header = new Uint8Array(HEADER_LEN);
  header.set(MAGIC, 0);
  header[4] = type;
  writeU32(header, 5, seq);
  writeU64(header, 9, pos);
  writeU32(header, 17, payload.length);
  const nonce = new Uint8Array(12);
  writeU64(nonce, 4, seq);
  const ciphertext = gcm(key, nonce, header).encrypt(payload);
  return concat(header, ciphertext);
}

function openFrame(key, frame) {
  const bytes = view(frame);
  if (bytes.length < HEADER_LEN + TAG_LEN) fail('pq: short frame');
  for (let i = 0; i < MAGIC.length; i++) if (bytes[i] !== MAGIC[i]) fail('pq: bad magic');
  const type = bytes[4];
  const seq = readU32(bytes, 5);
  const pos = readU64(bytes, 9);
  const len = readU32(bytes, 17);
  if (len > MAX_FRAME || bytes.length !== HEADER_LEN + len + TAG_LEN) fail('pq: bad frame length');
  const header = bytes.subarray(0, HEADER_LEN);
  const nonce = new Uint8Array(12);
  writeU64(nonce, 4, seq);
  let payload;
  try {
    payload = gcm(key, nonce, header).decrypt(bytes.subarray(HEADER_LEN));
  } catch {
    fail('pq: authentication failed');
  }
  return { type, seq, pos, payload };
}

// One direction pair for a single data channel. `send` increments its own counter;
// `open` requires the peer's counter to start at zero and increase by exactly one.
export class FrameCipher {
  #sendKey;
  #recvKey;
  #sendSeq = 0;
  #recvSeq = 0;

  constructor(sendKey, recvKey) {
    if (sendKey.length !== 32 || recvKey.length !== 32) fail('pq: bad frame key');
    this.#sendKey = sendKey;
    this.#recvKey = recvKey;
  }

  seal(type, pos, payload) {
    if (this.#sendSeq > 0xffffffff) fail('pq: send sequence exhausted');
    return sealFrame(this.#sendKey, type, this.#sendSeq++, pos, payload);
  }

  open(frame) {
    const opened = openFrame(this.#recvKey, frame);
    if (opened.seq !== this.#recvSeq) fail('pq: unexpected sequence');
    this.#recvSeq += 1;
    return opened;
  }
}

export function transferCipherFromSeed(seed, xferId, role) {
  if (seed.length !== 32) fail('pq: bad transfer seed');
  if (typeof xferId !== 'string' || !xferId) fail('pq: bad transfer id');
  const base = expand(sha256, seed, utf8(`FileSync/xfer/v2|${xferId}`), 32);
  const s2r = expand(sha256, base, utf8('s2r'), 32);
  const r2s = expand(sha256, base, utf8('r2s'), 32);
  return role === 'sender' ? new FrameCipher(s2r, r2s) : new FrameCipher(r2s, s2r);
}

function equalText(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

function b64uBytes(value, length, label) {
  if (typeof value !== 'string') fail(`pq: missing ${label}`);
  let bytes;
  try { bytes = fromBase64Url(value); } catch { fail(`pq: bad ${label}`); }
  if (bytes.length !== length) fail(`pq: bad ${label} length`);
  return bytes;
}

// Per-link handshake and key schedule. The caller only moves the JSON messages; this
// class derives the control keys, confirms the peer, and hands out transfer ciphers.
export class LinkCrypto {
  #initiator;
  #localId;
  #remoteId;
  #linkId;
  #roomSecret;
  #state = 'new';
  #iNonce = null;
  #rNonce = null;
  #publicKey = null;
  #secretKey = null;
  #ct = null;
  #transcript = null;
  #prk = null;
  #confirmKey = null;
  #ctl = null;

  constructor({ initiator, localId, remoteId, linkId, roomSecret }) {
    if (roomSecret != null && roomSecret.length !== 32) fail('pq: bad room secret');
    if (typeof localId !== 'string' || typeof remoteId !== 'string' || typeof linkId !== 'string') fail('pq: bad link ids');
    this.#initiator = !!initiator;
    this.#localId = localId;
    this.#remoteId = remoteId;
    this.#linkId = linkId;
    this.#roomSecret = roomSecret ? roomSecret.slice() : null;
  }

  get initiator() { return this.#initiator; }
  get ready() { return !!this.#ctl; }

  createHello() {
    if (!this.#initiator || this.#state !== 'new') fail('pq: wrong hello role');
    const pair = xwing.keygen();
    this.#publicKey = pair.publicKey;
    this.#secretKey = pair.secretKey;
    this.#iNonce = randomBytes(NONCE_LEN);
    this.#state = 'hello';
    return {
      t: 'fsc-link-hello',
      v: LINK_PROTO,
      n: toBase64Url(this.#iNonce),
      pk: toBase64Url(this.#publicKey),
    };
  }

  acceptHello(msg) {
    if (this.#initiator || this.#state !== 'new') fail('pq: wrong hello role');
    if (!msg || msg.v !== LINK_PROTO) fail('pq: unsupported hello');
    this.#iNonce = b64uBytes(msg.n, NONCE_LEN, 'hello nonce');
    this.#publicKey = b64uBytes(msg.pk, 1216, 'hello key');
    const encapsulated = xwing.encapsulate(this.#publicKey);
    this.#ct = encapsulated.cipherText;
    this.#rNonce = randomBytes(NONCE_LEN);
    this.#derive(encapsulated.sharedSecret);
    this.#state = 'accept';
    return {
      t: 'fsc-link-accept',
      v: LINK_PROTO,
      n: toBase64Url(this.#rNonce),
      ct: toBase64Url(this.#ct),
    };
  }

  acceptAccept(msg) {
    if (!this.#initiator || this.#state !== 'hello') fail('pq: wrong accept role');
    if (!msg || msg.v !== LINK_PROTO) fail('pq: unsupported accept');
    this.#rNonce = b64uBytes(msg.n, NONCE_LEN, 'accept nonce');
    this.#ct = b64uBytes(msg.ct, 1120, 'accept ciphertext');
    const shared = xwing.decapsulate(this.#ct, this.#secretKey);
    this.#derive(shared);
    this.#secretKey = null;
    this.#state = 'confirm';
    return this.confirmTag('initiator');
  }

  confirmTag(role) {
    if (!this.#ctl) fail('pq: keys not ready');
    return toBase64Url(hmac(sha256, this.#confirmKey, concat(utf8(`FileSync/link/v2/${role}|`), this.#transcript)));
  }

  verifyConfirm(tag, role) {
    return equalText(tag, this.confirmTag(role));
  }

  sealControl(obj) {
    if (!this.#ctl) fail('pq: control channel not ready');
    return this.#ctl.seal(FRAME.CONTROL, 0, utf8(JSON.stringify(obj)));
  }

  openControl(frame) {
    if (!this.#ctl) fail('pq: control channel not ready');
    const opened = this.#ctl.open(frame);
    if (opened.type !== FRAME.CONTROL || opened.pos !== 0) fail('pq: unexpected control frame');
    return opened.payload;
  }

  transferCipher(xferId, role) {
    if (!this.#prk) fail('pq: link not ready');
    return transferCipherFromSeed(this.#prk, xferId, role);
  }

  #derive(sharedSecret) {
    const initiatorId = this.#initiator ? this.#localId : this.#remoteId;
    const responderId = this.#initiator ? this.#remoteId : this.#localId;
    const mode = this.#roomSecret ? 'secure' : 'open';
    const transcript = [
      'FileSync/link/v2',
      mode,
      initiatorId,
      responderId,
      this.#linkId,
      toBase64Url(this.#iNonce),
      toBase64Url(this.#rNonce),
      toBase64Url(this.#publicKey),
      toBase64Url(this.#ct),
    ].join('|');
    this.#transcript = sha256(utf8(transcript));
    const ikm = this.#roomSecret ? concat(sharedSecret, this.#roomSecret) : sharedSecret;
    this.#prk = extract(sha256, ikm, this.#transcript);
    const i2r = expand(sha256, this.#prk, utf8('i2r'), 32);
    const r2i = expand(sha256, this.#prk, utf8('r2i'), 32);
    this.#confirmKey = expand(sha256, this.#prk, utf8('confirm'), 32);
    this.#ctl = this.#initiator ? new FrameCipher(i2r, r2i) : new FrameCipher(r2i, i2r);
  }
}
