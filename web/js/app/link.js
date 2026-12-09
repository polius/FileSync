// PeerLink: one RTCPeerConnection between two peers, reused for everything between them.
//
// A reliable 'ctl' data channel carries JSON control messages. Each file transfer gets its
// own data channel ('x:<transfer id>') on the same connection, so starting a transfer costs
// one channel open instead of a new signaling socket, ICE negotiation and TURN allocation.
//
// Signal payloads exchanged through the server:
//   {kind:'offer'|'answer', link, sdp, mac?}   {kind:'candidate', link, candidate}   {kind:'close', link}
// `mac` authenticates our DTLS fingerprint with the link key from the URL fragment (see
// crypto.js). With a key, a missing or wrong MAC from a peer that must have the key fails
// the link: that's a man in the middle, not a network problem.
//
// Once 'ctl' opens, the peers run one hybrid X-Wing handshake (pq.js). Every control
// message after it is sealed with AES-256-GCM, and each transfer channel derives its own
// keys from that link. A plaintext control frame after the handshake is a protocol error.

import { Emitter, fromBase64Url } from './util.js';
import { linkMac, verifyLinkMac } from './crypto.js';
import { applyIceMode } from './mode.js';
import { LinkCrypto, LINK_PROTO } from './pq.js';

const CONNECT_TIMEOUT_MS = 25_000;
const DISCONNECT_GRACE_MS = 12_000;
// Stay under every browser's SCTP message limit (Safari historically ~64 KiB). The
// sealed frame adds a 21-byte header and a 16-byte tag, so keep plaintext well below it.
const MAX_CTL_MESSAGE = 48_000;
const MAX_REASSEMBLED = 16 * 1024 * 1024;
const MAX_QUEUE = 1000;
const decoder = new TextDecoder();

export class PeerLink extends Emitter {
  #net;
  #pc = null;
  #ctl = null;
  #pendingCandidates = [];
  #remoteSet = false;
  #timer = null;
  #parts = new Map();
  #crypto = null;
  #queue = [];
  #secure = false;
  #handshake = 'new'; // new | waiting | hello-sent | accept-sent | confirm-sent | secure
  state = 'connecting'; // connecting | open | down
  verified = false;

  constructor({ net, localId, remoteId, linkId, initiator, key, secure = true }) {
    super();
    this.#net = net;
    this.localId = localId;
    this.remoteId = remoteId;
    this.linkId = linkId;
    this.initiator = initiator;
    this.key = key || null;
    // A secure link uses the room key for both the SDP MAC and the X-Wing transcript. An
    // open link deliberately omits it: the payload is still PQ-encrypted, but unauthenticated.
    this.useKey = !!this.key && secure;
    this.mustVerify = this.useKey;
    this.authenticated = false;
  }

  get pc() { return this.#pc; }

  async start(iceServers, offer = null) {
    this.#pc = new RTCPeerConnection(applyIceMode({ iceServers }));
    this.#wire();
    this.#timer = setTimeout(() => this.#down('timeout'), CONNECT_TIMEOUT_MS);
    try {
      if (this.initiator) {
        this.#adoptCtl(this.#pc.createDataChannel('ctl', { ordered: true }));
        const desc = await this.#pc.createOffer();
        await this.#pc.setLocalDescription(desc);
        this.#signal({ kind: 'offer', sdp: desc.sdp, mac: await this.#mac('offer', desc.sdp) });
      } else {
        await this.#acceptRemote('offer', offer);
        const desc = await this.#pc.createAnswer();
        await this.#pc.setLocalDescription(desc);
        this.#signal({ kind: 'answer', sdp: desc.sdp, mac: await this.#mac('answer', desc.sdp) });
      }
    } catch (err) {
      console.warn('Link setup failed:', err);
      this.#down(err?.message === 'verification-failed' ? 'verification-failed' : 'setup-failed');
    }
  }

  async handleSignal(payload) {
    if (this.state === 'down' || !this.#pc) return;
    try {
      if (payload.kind === 'answer' && this.initiator && !this.#remoteSet) {
        await this.#acceptRemote('answer', payload);
      } else if (payload.kind === 'candidate' && payload.candidate) {
        if (this.#remoteSet) await this.#pc.addIceCandidate(payload.candidate).catch(() => {});
        else if (this.#pendingCandidates.length < 200) this.#pendingCandidates.push(payload.candidate);
      } else if (payload.kind === 'close') {
        const reason = payload.reason === 'verification-failed' || payload.reason === 'pq-failed'
          ? payload.reason : 'remote-closed';
        this.#down(reason);
      }
    } catch (err) {
      this.#down(err?.message === 'verification-failed' ? 'verification-failed' : 'signal-failed');
    }
  }

  send(msg) {
    if (this.state !== 'open') return false;
    if (!this.#secure) {
      if (this.#queue.length >= MAX_QUEUE) return false;
      this.#queue.push(msg);
      return true;
    }
    return this.#sendSealed(msg);
  }

  openChannel(label) {
    if (this.state !== 'open') throw new Error('link-not-open');
    if (!this.#secure) throw new Error('link-not-secure');
    const ch = this.#pc.createDataChannel(label, { ordered: true });
    ch.binaryType = 'arraybuffer';
    return ch;
  }

  transferCipher(xferId, role) {
    if (!this.#secure || !this.#crypto) throw new Error('link-not-secure');
    return this.#crypto.transferCipher(xferId, role);
  }

  close(reason = 'closed') {
    if (this.state === 'down') return;
    this.#signal({ kind: 'close' });
    this.#down(reason);
  }

  // ---- internals ------------------------------------------------------------------------

  #signal(body) {
    this.#net.signal(this.remoteId, { ...body, link: this.linkId });
  }

  async #mac(kind, sdp) {
    return this.useKey ? linkMac(this.key, kind, this.localId, this.remoteId, this.linkId, sdp) : undefined;
  }

  async #acceptRemote(kind, payload) {
    const hasMac = typeof payload.mac === 'string';
    if (this.useKey) {
      if (!hasMac) throw new Error('verification-failed');
      const ok = await verifyLinkMac(this.key, kind, this.remoteId, this.localId, this.linkId, payload.sdp, payload.mac);
      if (!ok) throw new Error('verification-failed');
      this.verified = true;
    } else if (hasMac) {
      // A secure offer where this side expects open is a downgrade attempt, not a peer.
      throw new Error('verification-failed');
    }
    await this.#pc.setRemoteDescription({ type: kind, sdp: payload.sdp });
    this.#remoteSet = true;
    const pending = this.#pendingCandidates;
    this.#pendingCandidates = [];
    for (const c of pending) await this.#pc.addIceCandidate(c).catch(() => {});
  }

  #wire() {
    const pc = this.#pc;
    pc.onicecandidate = (ev) => {
      if (ev.candidate) this.#signal({ kind: 'candidate', candidate: ev.candidate.toJSON() });
    };
    pc.ondatachannel = (ev) => {
      const ch = ev.channel;
      if (ch.label === 'ctl' && !this.initiator && !this.#ctl) this.#adoptCtl(ch);
      else if (ch.label.startsWith('x:')) {
        ch.binaryType = 'arraybuffer';
        this.emit('channel', ch);
      } else ch.close();
    };
    let graceTimer = null;
    pc.onconnectionstatechange = () => {
      const s = pc.connectionState;
      if (s === 'failed' || s === 'closed') this.#down(s);
      else if (s === 'disconnected') {
        // Often recovers by itself (Wi-Fi roam, brief loss); give ICE a chance.
        clearTimeout(graceTimer);
        graceTimer = setTimeout(() => { if (pc.connectionState === 'disconnected') this.#down('disconnected'); }, DISCONNECT_GRACE_MS);
      } else if (s === 'connected') clearTimeout(graceTimer);
    };
  }

  #adoptCtl(ch) {
    this.#ctl = ch;
    ch.onopen = () => {
      clearTimeout(this.#timer);
      if (this.state !== 'connecting') return;
      this.state = 'open';
      try {
        this.#startHandshake();
      } catch {
        return this.#down('pq-failed');
      }
      this.emit('open');
    };
    ch.onclose = () => this.#down('channel-closed');
    ch.onmessage = (ev) => this.#onCtlData(ev);
  }

  #startHandshake() {
    let roomSecret = null;
    if (this.useKey) {
      roomSecret = fromBase64Url(this.key);
      if (roomSecret.length !== 32) throw new Error('missing-key');
    }
    this.#crypto = new LinkCrypto({
      initiator: this.initiator,
      localId: this.localId,
      remoteId: this.remoteId,
      linkId: this.linkId,
      roomSecret,
    });
    this.#handshake = 'waiting';
    if (this.initiator) {
      this.#rawSend(this.#crypto.createHello());
      this.#handshake = 'hello-sent';
    }
  }

  #onCtlData(ev) {
    const data = ev.data;
    if (typeof data === 'string') {
      if (this.#secure) return this.#down('pq-plaintext');
      let msg;
      try { msg = JSON.parse(data); } catch { return this.#down('pq-failed'); }
      return this.#onHandshake(msg);
    }
    if (!this.#secure || !this.#crypto) return this.#down('pq-failed');
    let payload;
    try { payload = this.#crypto.openControl(data); } catch { return this.#down('pq-failed'); }
    let msg;
    try { msg = JSON.parse(decoder.decode(payload)); } catch { return this.#down('pq-failed'); }
    if (msg && msg.t === '_part') msg = this.#reassemble(msg);
    if (msg) this.emit('message', msg);
  }

  #onHandshake(msg) {
    if (!msg || msg.v !== LINK_PROTO) return this.#down('pq-failed');
    try {
      if (msg.t === 'fsc-link-hello') {
        if (this.initiator || this.#handshake !== 'waiting') throw new Error('unexpected hello');
        this.#rawSend(this.#crypto.acceptHello(msg));
        this.#handshake = 'accept-sent';
        return;
      }
      if (msg.t === 'fsc-link-accept') {
        if (!this.initiator || this.#handshake !== 'hello-sent') throw new Error('unexpected accept');
        const tag = this.#crypto.acceptAccept(msg);
        this.#rawSend({ t: 'fsc-link-confirm', v: LINK_PROTO, tag });
        this.#handshake = 'confirm-sent';
        return;
      }
      if (msg.t === 'fsc-link-confirm') {
        if (typeof msg.tag !== 'string') throw new Error('missing tag');
        if (this.initiator && this.#handshake === 'confirm-sent') {
          if (!this.#crypto.verifyConfirm(msg.tag, 'responder')) throw new Error('bad tag');
          return this.#activate();
        }
        if (!this.initiator && this.#handshake === 'accept-sent') {
          if (!this.#crypto.verifyConfirm(msg.tag, 'initiator')) throw new Error('bad tag');
          this.#rawSend({ t: 'fsc-link-confirm', v: LINK_PROTO, tag: this.#crypto.confirmTag('responder') });
          return this.#activate();
        }
        throw new Error('unexpected confirm');
      }
      throw new Error('unexpected handshake message');
    } catch {
      this.#down('pq-failed');
    }
  }

  #activate() {
    if (this.#secure) return;
    this.#secure = true;
    this.#handshake = 'secure';
    const queued = this.#queue;
    this.#queue = [];
    for (const msg of queued) if (!this.#sendSealed(msg)) break;
    if (this.state !== 'open') return;
    this.authenticated = this.useKey && this.verified;
    this.emit('secure');
  }

  #rawSend(msg) {
    if (this.#ctl?.readyState !== 'open') return false;
    const body = JSON.stringify(msg);
    try {
      if (body.length <= MAX_CTL_MESSAGE) {
        this.#ctl.send(body);
      } else {
        // Large listings (welcome with many thumbnails) go out in parts.
        const id = Math.random().toString(36).slice(2);
        const n = Math.ceil(body.length / MAX_CTL_MESSAGE);
        for (let i = 0; i < n; i++) {
          this.#ctl.send(JSON.stringify({ t: '_part', id, i, n, d: body.slice(i * MAX_CTL_MESSAGE, (i + 1) * MAX_CTL_MESSAGE) }));
        }
      }
      return true;
    } catch (err) {
      console.warn('Control send failed:', err);
      return false;
    }
  }

  #sendSealed(msg) {
    if (this.#ctl?.readyState !== 'open' || !this.#crypto) return false;
    const body = JSON.stringify(msg);
    try {
      if (body.length <= MAX_CTL_MESSAGE) {
        this.#ctl.send(this.#crypto.sealControl(msg));
      } else {
        const id = Math.random().toString(36).slice(2);
        const n = Math.ceil(body.length / MAX_CTL_MESSAGE);
        for (let i = 0; i < n; i++) {
          const part = { t: '_part', id, i, n, d: body.slice(i * MAX_CTL_MESSAGE, (i + 1) * MAX_CTL_MESSAGE) };
          this.#ctl.send(this.#crypto.sealControl(part));
        }
      }
      return true;
    } catch (err) {
      console.warn('Secure control send failed:', err);
      this.#down('pq-failed');
      return false;
    }
  }

  #reassemble(part) {
    const { id, i, n, d } = part;
    if (typeof id !== 'string' || !Number.isInteger(i) || !Number.isInteger(n) || n < 1 || n > 400 || i < 0 || i >= n || typeof d !== 'string') return null;
    let entry = this.#parts.get(id);
    if (!entry) {
      if (this.#parts.size > 8) return null;
      entry = { n, got: 0, size: 0, chunks: new Array(n) };
      this.#parts.set(id, entry);
    }
    if (entry.n !== n || entry.chunks[i] !== undefined) return null;
    entry.chunks[i] = d;
    entry.got += 1;
    entry.size += d.length;
    if (entry.size > MAX_REASSEMBLED) { this.#parts.delete(id); return null; }
    if (entry.got < n) return null;
    this.#parts.delete(id);
    try { return JSON.parse(entry.chunks.join('')); } catch { return null; }
  }

  #down(reason) {
    if (this.state === 'down') return;
    const wasOpen = this.state === 'open';
    this.state = 'down';
    if (reason === 'verification-failed' || reason === 'pq-failed') {
      this.#signal({ kind: 'close', reason });
    }
    this.#queue = [];
    clearTimeout(this.#timer);
    if (this.#pc) {
      this.#pc.onicecandidate = this.#pc.ondatachannel = this.#pc.onconnectionstatechange = null;
      try { this.#pc.close(); } catch { /* ignore */ }
    }
    if (this.#ctl) this.#ctl.onclose = this.#ctl.onmessage = null;
    this.emit('down', reason, wasOpen);
  }
}
