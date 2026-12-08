// Post-quantum link handshake and sealed frame tests. These exercise the exact primitives
// the browser uses: X-Wing key establishment, HKDF transcript mixing, and AES-256-GCM.

import test from 'node:test';
import assert from 'node:assert/strict';
import {
  LinkCrypto, FrameCipher, transferCipherFromSeed, LINK_PROTO, FRAME,
} from '../../web/js/app/pq.js';
import { randomBytes, toBase64Url } from '../../web/js/app/util.js';

const enc = new TextEncoder();
const dec = new TextDecoder();

function pair(secret, linkId = 'link-1') {
  return {
    a: new LinkCrypto({ initiator: true, localId: 'alice', remoteId: 'bob', linkId, roomSecret: secret }),
    b: new LinkCrypto({ initiator: false, localId: 'bob', remoteId: 'alice', linkId, roomSecret: secret }),
  };
}

function handshake(secret) {
  const { a, b } = pair(secret);
  const hello = a.createHello();
  const accept = b.acceptHello(hello);
  const initiatorTag = a.acceptAccept(accept);
  const responderTag = b.confirmTag('responder');
  return { a, b, hello, accept, initiatorTag, responderTag };
}

function sealJson(link, value) {
  return link.sealControl(value);
}

function openJson(link, frame) {
  return JSON.parse(dec.decode(link.openControl(frame)));
}

test('the handshake derives equal control keys and confirms both roles', () => {
  const { a, b, initiatorTag, responderTag } = handshake(randomBytes(32));
  assert.equal(a.verifyConfirm(responderTag, 'responder'), true);
  assert.equal(b.verifyConfirm(initiatorTag, 'initiator'), true);

  const fromA = sealJson(a, { t: 'text', body: 'hello from alice' });
  const fromB = sealJson(b, { t: 'text', body: 'hello from bob' });
  assert.deepEqual(openJson(b, fromA), { t: 'text', body: 'hello from alice' });
  assert.deepEqual(openJson(a, fromB), { t: 'text', body: 'hello from bob' });
});

test('keyless links still encrypt, but never interoperate with secure links', () => {
  const open = handshake(null);
  assert.equal(open.a.verifyConfirm(open.responderTag, 'responder'), true);
  assert.equal(open.b.verifyConfirm(open.initiatorTag, 'initiator'), true);
  const frame = sealJson(open.a, { t: 'text', body: 'open but encrypted' });
  assert.deepEqual(openJson(open.b, frame), { t: 'text', body: 'open but encrypted' });

  const secure = handshake(randomBytes(32));
  const cross = sealJson(secure.a, { t: 'text', body: 'must not decrypt' });
  assert.throws(() => open.b.openControl(cross), /pq:/);
});

test('a different room secret cannot confirm the peer', () => {
  const { a, b, initiatorTag, responderTag } = (() => {
    const a = new LinkCrypto({ initiator: true, localId: 'alice', remoteId: 'bob', linkId: 'l', roomSecret: new Uint8Array(32).fill(1) });
    const b = new LinkCrypto({ initiator: false, localId: 'bob', remoteId: 'alice', linkId: 'l', roomSecret: new Uint8Array(32).fill(2) });
    const hello = a.createHello();
    const accept = b.acceptHello(hello);
    return { a, b, initiatorTag: a.acceptAccept(accept), responderTag: b.confirmTag('responder') };
  })();
  assert.equal(a.verifyConfirm(responderTag, 'responder'), false);
  assert.equal(b.verifyConfirm(initiatorTag, 'initiator'), false);
});

test('tampering with any frame header field is rejected', () => {
  const { a, b } = handshake(randomBytes(32));
  const frame = sealJson(a, { t: 'text', body: 'secret' });
  for (const offset of [0, 4, 5, 9, 17, frame.length - 1]) {
    const bad = frame.slice();
    bad[offset] ^= 0x01;
    assert.throws(() => b.openControl(bad), /pq:/, `offset ${offset}`);
  }
});

test('a plaintext frame is not accepted as control input', () => {
  const { b } = handshake(randomBytes(32));
  assert.throws(() => b.openControl(enc.encode(JSON.stringify({ t: 'text', body: 'nope' }))), /pq:/);
});

test('replaying a sealed frame fails the strict sequence check', () => {
  const { a, b } = handshake(randomBytes(32));
  const frame = sealJson(a, { t: 'text', body: 'once' });
  assert.deepEqual(openJson(b, frame), { t: 'text', body: 'once' });
  assert.throws(() => b.openControl(frame), /pq:/);
});

test('a frame from another link or direction cannot be opened', () => {
  const secret = randomBytes(32);
  const { a } = handshake(secret);
  const { a: other } = handshake(secret);
  const frame = a.sealControl({ t: 'text', body: 'not for you' });
  assert.throws(() => other.openControl(frame), /pq:/);
});

test('transfer keys are bound to the transfer id and roles', () => {
  const seed = randomBytes(32);
  const sender = transferCipherFromSeed(seed, 'xfer-1', 'sender');
  const receiver = transferCipherFromSeed(seed, 'xfer-1', 'receiver');
  const otherReceiver = transferCipherFromSeed(seed, 'xfer-2', 'receiver');
  const otherSender = transferCipherFromSeed(seed, 'xfer-2', 'sender');
  const payload = enc.encode('file bytes');
  const frame = sender.seal(FRAME.CHUNK, 1024, payload);

  const opened = receiver.open(frame);
  assert.deepEqual(opened.payload, payload);
  assert.equal(opened.seq, 0);
  const otherFrame = otherSender.seal(FRAME.CHUNK, 2048, payload);
  assert.throws(() => otherReceiver.open(frame), /pq:/);
  assert.throws(() => transferCipherFromSeed(seed, 'xfer-1', 'receiver').open(otherFrame), /pq:/);
});

test('a sealed frame does not contain the plaintext marker', () => {
  const { a } = handshake(randomBytes(32));
  const marker = 'FSC-SECRET';
  const frame = a.sealControl({ t: 'text', body: marker });
  assert.equal(Buffer.from(frame).includes(Buffer.from(marker)), false);
});

test('frame construction rejects bad keys and oversized payloads', () => {
  assert.throws(() => new FrameCipher(new Uint8Array(31), new Uint8Array(32)), /pq:/);
  const cipher = new FrameCipher(new Uint8Array(32), new Uint8Array(32));
  assert.throws(() => cipher.seal(FRAME.CHUNK, 0, new Uint8Array(16 * 1024 * 1024 + 1)), /pq:/);
});

test('link protocol version is fixed', () => {
  assert.equal(LINK_PROTO, 2);
  assert.equal(toBase64Url(new Uint8Array(32)).length, 43);
});
