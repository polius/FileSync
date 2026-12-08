// One file transfer over one data channel, with flow control, verification and resume.
//
// Every frame is sealed by pq.js with keys derived from the room link and the transfer id:
//   sender -> receiver  header(size, offset)   chunk(absolute offset, bytes)   end(sha256)
//   receiver -> sender  ack(bytes)             done(ok, reason?)              abort(reason)
// A plaintext frame, a bad tag, or an unexpected sequence number ends the transfer as
// `insecure-peer`; it is never treated as a checksum failure or a resumable network error.
//
// Flow control is credit based: `ack.bytes` counts bytes the receiver has durably written,
// and the sender never runs more than WINDOW bytes ahead of it. Memory on both sides stays
// bounded even when the disk (or the zip stage) is slower than the network.
//
// SHA-256 covers the whole file. On resume the receiver keeps its running hash; a sender
// that starts mid-file hashes the whole file from disk while it sends the rest (nothing is
// re-sent), so both digests always cover the full content.

import { Hasher } from './hasher.js';
import { FRAME } from './pq.js';

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function encodeJson(value) {
  return encoder.encode(JSON.stringify(value));
}

function decodeJson(bytes) {
  return JSON.parse(decoder.decode(bytes));
}

export const WINDOW = 16 * 1024 * 1024;     // max unacknowledged bytes in flight
const HIGH_WATER = 4 * 1024 * 1024;         // pause when the channel buffer holds this much
const LOW_WATER = 1024 * 1024;
const READ_SLICE = 1024 * 1024;             // disk reads
const DEFAULT_MESSAGE = 64 * 1024;          // network messages (capped by SCTP maxMessageSize)
const ACK_EVERY = 1024 * 1024;
const STALL_MS = 20_000;

export class TransferError extends Error {
  constructor(reason, resumable) {
    super(reason);
    this.reason = reason;
    this.resumable = resumable;
  }
}

// Reasons after which the receiver can reconnect and continue from the bytes it has.
const RESUMABLE = new Set(['channel-closed', 'stall', 'link-down', 'send-failed']);

function waitOpen(ch) {
  if (ch.readyState === 'open') return Promise.resolve();
  return new Promise((resolve, reject) => {
    ch.addEventListener('open', () => resolve(), { once: true });
    ch.addEventListener('close', () => reject(new TransferError('channel-closed', true)), { once: true });
  });
}

function messageSize(maxMessageSize) {
  return Number.isFinite(maxMessageSize) && maxMessageSize > 0 ? Math.min(DEFAULT_MESSAGE, maxMessageSize) : DEFAULT_MESSAGE;
}

// Digest cache per Blob, so a second receiver (or a resume) doesn't hash the file again.
const digestCache = new WeakMap();

// ---- Sender ----------------------------------------------------------------------------

export class OutgoingTransfer {
  #ch;
  #blob;
  #cipher;
  #acked = 0;
  #wake = null;
  #closed = null;
  #done = null;
  #stopped = null;
  #over = false;

  constructor(channel, blob, { maxMessageSize, onProgress, cipher } = {}) {
    if (!cipher) throw new Error('OutgoingTransfer: cipher required');
    this.#ch = channel;
    this.#blob = blob;
    this.#cipher = cipher;
    this.msgSize = messageSize(maxMessageSize);
    this.onProgress = onProgress || (() => {});
    channel.bufferedAmountLowThreshold = LOW_WATER;
  }

  get acked() { return this.#acked; }

  stop(reason = 'cancelled') {
    this.#stopped = reason;
    this.#tryJson(FRAME.CANCEL, 0, { reason });
    try { this.#ch.close(); } catch { /* closed */ }
    this.#notify();
  }

  // Resolves with the file's SHA-256 once the receiver confirms a verified write.
  async run(offset) {
    const ch = this.#ch;
    const size = this.#blob.size;
    ch.addEventListener('message', (ev) => this.#onMessage(ev));
    ch.addEventListener('close', () => { this.#closed = this.#closed || 'channel-closed'; this.#notify(); });
    await waitOpen(ch);

    const start = offset > 0 && offset <= size ? offset : 0;
    this.#acked = start;
    const cached = digestCache.get(this.#blob);
    const hasher = cached ? null : new Hasher();
    // Normally each slice is hashed as it goes out. A resumed transfer must also cover the
    // part the receiver already has, so it hashes the whole file from disk, next to the send.
    const fromDisk = hasher && start > 0 ? this.#hashFile(hasher) : null;
    fromDisk?.catch(() => {});   // surfaces below, where it is awaited
    try {
      this.#sendJson(FRAME.HEADER, start, { size, offset: start });

      let pos = start;
      let next = pos < size ? this.#read(pos) : null;
      while (pos < size) {
        const buf = new Uint8Array(await next);
        const end = pos + buf.byteLength;
        next = end < size ? this.#read(end) : null;  // prefetch while this slice goes out
        for (let o = 0; o < buf.byteLength; o += this.msgSize) {
          const part = buf.subarray(o, Math.min(o + this.msgSize, buf.byteLength));
          await this.#room(pos + o + part.byteLength);
          this.#sendFrame(FRAME.CHUNK, pos + o, part);
        }
        if (hasher && !fromDisk) {
          hasher.update(buf);
          await hasher.pace();   // hashing must not fall behind the link without limit
        }
        pos = end;
      }
      await fromDisk;
      const sha256 = cached || await hasher.digest();
      if (!cached) digestCache.set(this.#blob, sha256);
      this.#sendJson(FRAME.END, size, { sha256 });
      const result = await this.#awaitDone();
      if (!result.ok) throw new TransferError(result.reason || 'checksum-mismatch', false);
      try { ch.close(); } catch { /* already closed */ }
      return sha256;
    } finally {
      this.#over = true;
      hasher?.dispose();
    }
  }

  // The disk reads several times faster than SHA-256 runs, so pace() sets the speed here.
  // Unpaced, a late resume of a large file queued most of the file in memory.
  async #hashFile(hasher) {
    const size = this.#blob.size;
    const step = READ_SLICE * 4;
    const read = (p) => this.#blob.slice(p, Math.min(p + step, size)).arrayBuffer();
    let next = size > 0 ? read(0) : null;
    for (let p = 0; p < size && !this.#over; p += step) {
      const buf = new Uint8Array(await next);
      next = p + step < size ? read(p + step) : null;   // read ahead while this slice is hashed
      hasher.update(buf);
      await hasher.pace();
    }
  }

  #read(pos) {
    return this.#blob.slice(pos, Math.min(pos + READ_SLICE, this.#blob.size)).arrayBuffer();
  }

  #sendJson(type, pos, value) {
    this.#sendFrame(type, pos, encodeJson(value));
  }

  #tryJson(type, pos, value) {
    try {
      this.#ch.send(this.#cipher.seal(type, pos, encodeJson(value)));
    } catch { /* channel closed */ }
  }

  #sendFrame(type, pos, payload) {
    this.#check();
    let frame;
    try {
      frame = this.#cipher.seal(type, pos, payload);
    } catch {
      throw new TransferError('insecure-peer', false);
    }
    try { this.#ch.send(frame); }
    catch { throw new TransferError(this.#stopped || this.#closed || 'send-failed', !this.#stopped); }
  }

  #check() {
    if (this.#stopped) throw new TransferError(this.#stopped, false);
    if (this.#closed) throw new TransferError(this.#closed, RESUMABLE.has(this.#closed));
  }

  // Wait until both the credit window and the channel buffer have room.
  async #room(upTo) {
    for (;;) {
      this.#check();
      if (upTo - this.#acked <= WINDOW && this.#ch.bufferedAmount < HIGH_WATER) return;
      await new Promise((resolve) => {
        this.#wake = resolve;
        if (this.#ch.bufferedAmount >= HIGH_WATER) {
          this.#ch.addEventListener('bufferedamountlow', () => this.#notify(), { once: true });
        }
      });
    }
  }

  #awaitDone() {
    return new Promise((resolve, reject) => {
      const tick = () => {
        if (this.#done) return resolve(this.#done);
        try { this.#check(); } catch (err) { return reject(err); }
        this.#wake = tick;
      };
      tick();
    });
  }

  #notify() {
    const w = this.#wake;
    this.#wake = null;
    if (w) w();
  }

  #onMessage(ev) {
    if (typeof ev.data === 'string') {
      this.#closed = 'insecure-peer';
      this.#notify();
      return;
    }
    let frame;
    let msg;
    try {
      frame = this.#cipher.open(new Uint8Array(ev.data));
      msg = decodeJson(frame.payload);
    } catch {
      this.#closed = 'insecure-peer';
      this.#notify();
      return;
    }
    if (frame.type === FRAME.ACK && Number.isSafeInteger(msg.bytes) && msg.bytes >= this.#acked && msg.bytes <= this.#blob.size) {
      this.#acked = msg.bytes;
      this.onProgress(this.#acked);
    } else if (frame.type === FRAME.DONE) {
      this.#done = { ok: msg.ok === true, reason: typeof msg.reason === 'string' ? msg.reason : '' };
    } else if (frame.type === FRAME.ABORT) {
      this.#closed = typeof msg.reason === 'string' && msg.reason.length <= 40 ? `receiver-${msg.reason}` : 'receiver-abort';
    } else {
      this.#closed = 'insecure-peer';
    }
    this.#notify();
  }
}

// ---- Receiver --------------------------------------------------------------------------

function concat(parts) {
  let n = 0;
  for (const p of parts) n += p.byteLength;
  const out = new Uint8Array(n);
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.byteLength; }
  return out;
}

// Per-download state that survives reconnects: the sink, the bytes durably written, and
// the running hash over exactly those bytes.
export class DownloadState {
  constructor(sink, size) {
    this.sink = sink;
    this.size = size;
    this.written = 0;
    this.hasher = new Hasher();
  }

  dispose() {
    this.hasher.dispose();
  }
}

export class IncomingTransfer {
  #ch;
  #state;
  #cipher;
  #queue = Promise.resolve();
  #received = 0;
  #lastAck = 0;
  #stallTimer = null;
  #settle = null;
  #finished = false;
  #headerSeen = false;
  #pending = [];
  #flushQueued = false;

  #stallMs;

  constructor(channel, state, { onProgress, stallMs = STALL_MS, cipher } = {}) {
    if (!cipher) throw new Error('IncomingTransfer: cipher required');
    this.#ch = channel;
    this.#state = state;
    this.#cipher = cipher;
    this.onProgress = onProgress || (() => {});
    this.#stallMs = stallMs;
  }

  stop(reason = 'cancelled') {
    this.#abort(reason, false);
  }

  // Resolves with the verified SHA-256; rejects with a TransferError (resumable or not).
  run() {
    return new Promise((resolve, reject) => {
      this.#settle = { resolve, reject };
      this.#ch.addEventListener('message', (ev) => this.#onMessage(ev));
      this.#ch.addEventListener('close', () => this.#fail('channel-closed', true));
      this.#touch();
    });
  }

  #touch() {
    clearTimeout(this.#stallTimer);
    this.#stallTimer = setTimeout(() => this.#abort('stall', true), this.#stallMs);
  }

  #onMessage(ev) {
    if (this.#finished) return;
    this.#touch();
    if (typeof ev.data === 'string') return this.#abort('insecure-peer', false);
    let frame;
    try { frame = this.#cipher.open(new Uint8Array(ev.data)); }
    catch { return this.#abort('insecure-peer', false); }
    const st = this.#state;
    if (frame.type === FRAME.HEADER) {
      let msg;
      try { msg = decodeJson(frame.payload); } catch { return this.#abort('insecure-peer', false); }
      if (msg.size !== st.size) return this.#abort('size-mismatch', false);
      if (msg.offset !== st.written || frame.pos !== msg.offset) return this.#abort('resume-mismatch', false);
      this.#headerSeen = true;
      this.#received = st.written;
      this.#lastAck = st.written;
    } else if (frame.type === FRAME.CHUNK) {
      if (!this.#headerSeen || frame.pos !== this.#received) return this.#abort('resume-mismatch', false);
      this.#onChunk(frame.payload);
    } else if (frame.type === FRAME.END) {
      if (!this.#headerSeen) return this.#abort('resume-mismatch', false);
      let msg;
      try { msg = decodeJson(frame.payload); } catch { return this.#abort('insecure-peer', false); }
      if (frame.pos !== st.size) return this.#abort('size-mismatch', false);
      this.#queue = this.#queue.then(() => this.#finish(msg.sha256));
    } else if (frame.type === FRAME.CANCEL) {
      let msg;
      try { msg = decodeJson(frame.payload); } catch { return this.#abort('insecure-peer', false); }
      const reason = typeof msg.reason === 'string' ? msg.reason.slice(0, 40) : 'cancelled';
      this.#fail(`sender-${reason}`, RESUMABLE.has(reason));
    } else {
      return this.#abort('insecure-peer', false);
    }
  }

  #onChunk(bytes) {
    const st = this.#state;
    this.#received += bytes.byteLength;
    if (this.#received > st.size) return this.#abort('too-much-data', false);
    // Chunks that arrive while a write is in flight are written together by the next flush:
    // one storage call per batch instead of one per 64 KiB message. Each call is a round trip
    // to the browser, which capped LAN transfers far below the network.
    this.#pending.push(bytes);
    if (this.#flushQueued) return;
    this.#flushQueued = true;
    this.#queue = this.#queue.then(() => this.#flush()).catch((err) => {
      console.error('Sink write failed:', err);
      this.#abort('write-failed', false);
    });
  }

  // Writes are serialized; the hash advances only with bytes that reached the sink, so
  // after an interruption `written` and the hash agree exactly (unwritten chunks are dropped).
  async #flush() {
    this.#flushQueued = false;
    const parts = this.#pending;
    this.#pending = [];
    if (this.#finished) return;
    const st = this.#state;
    const bytes = parts.length === 1 ? parts[0] : concat(parts);
    await st.sink.write(bytes);
    st.hasher.update(bytes);
    await st.hasher.pace();   // a slow CPU holds back the acks rather than piling up chunks
    st.written += bytes.byteLength;
    this.onProgress(st.written);
    if (st.written - this.#lastAck >= ACK_EVERY || st.written === st.size) {
      this.#lastAck = st.written;
      this.#sendJson(FRAME.ACK, st.written, { bytes: st.written });
    }
  }

  async #finish(sha256) {
    if (this.#finished) return;
    const st = this.#state;
    if (st.written !== st.size) return this.#abort('incomplete', false);
    const actual = await st.hasher.digest();
    const ok = typeof sha256 === 'string' && actual === sha256;
    this.#sendJson(FRAME.DONE, st.size, { ok, reason: ok ? undefined : 'checksum-mismatch' });
    if (!ok) return this.#fail('checksum-mismatch', false);
    this.#finished = true;
    clearTimeout(this.#stallTimer);
    this.#settle.resolve(actual);
  }

  #sendJson(type, pos, value) {
    try { this.#ch.send(this.#cipher.seal(type, pos, encodeJson(value))); }
    catch { /* channel closing */ }
  }

  #abort(reason, resumable) {
    this.#sendJson(FRAME.ABORT, 0, { reason });
    this.#fail(reason, resumable);
    try { this.#ch.close(); } catch { /* closed */ }
  }

  #fail(reason, resumable) {
    if (this.#finished) return;
    this.#finished = true;
    clearTimeout(this.#stallTimer);
    // Let in-flight writes land first so `written` is final before anyone resumes.
    this.#queue.finally(() => this.#settle?.reject(new TransferError(reason, resumable)));
  }
}
