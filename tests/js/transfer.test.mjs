// Transfer engine over in-memory channels: integrity, flow control, resume, failures.

import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { channelPair, memorySink, tick } from './helpers/fakes.mjs';

const { OutgoingTransfer, IncomingTransfer, DownloadState, TransferError, WINDOW } = await import('../../web/js/app/transfer.js');
const { transferCipherFromSeed } = await import('../../web/js/app/pq.js');

const sha = (b) => createHash('sha256').update(b).digest('hex');
const SEED = new Uint8Array(32).fill(9);
let nextXfer = 0;

function pair(seed = SEED) {
  const id = `xfer-${++nextXfer}`;
  return {
    sender: transferCipherFromSeed(seed, id, 'sender'),
    receiver: transferCipherFromSeed(seed, id, 'receiver'),
  };
}

function makeFile(size) {
  const bytes = new Uint8Array(randomBytes(size));
  return { bytes, blob: new Blob([bytes]) };
}

test('a file arrives byte for byte and both sides agree on SHA-256', async () => {
  const { bytes, blob } = makeFile(3 * 1024 * 1024 + 17);
  const [tx, rx] = channelPair();
  const c = pair();
  const sink = memorySink();
  const state = new DownloadState(sink, blob.size);
  const [sent, got] = await Promise.all([
    new OutgoingTransfer(tx, blob, { cipher: c.sender }).run(0),
    new IncomingTransfer(rx, state, { cipher: c.receiver }).run(),
  ]);
  assert.equal(got, sha(bytes));
  assert.equal(sent, got);
  assert.deepEqual(sink.bytes(), bytes);
  assert.equal(state.written, blob.size);
});

test('empty files transfer and verify', async () => {
  const blob = new Blob([]);
  const [tx, rx] = channelPair();
  const c = pair();
  const sink = memorySink();
  const [, got] = await Promise.all([
    new OutgoingTransfer(tx, blob, { cipher: c.sender }).run(0),
    new IncomingTransfer(rx, new DownloadState(sink, 0), { cipher: c.receiver }).run(),
  ]);
  assert.equal(got, sha(new Uint8Array(0)));
});

test('flow control: the sender never runs more than WINDOW ahead of durable writes', async () => {
  const { blob } = makeFile(48 * 1024 * 1024);
  const [tx, rx] = channelPair();
  const c = pair();
  let written = 0;
  let maxAhead = 0;
  // A slow disk: every write takes a moment.
  const sink = {
    async write(b) { await tick(0); written += b.byteLength; },
    async close() {},
    async abort() {},
  };
  const origSend = tx.send.bind(tx);
  tx.send = (data) => {
    origSend(data);
    if (typeof data !== 'string') maxAhead = Math.max(maxAhead, tx.sentBytes - written);
  };
  await Promise.all([
    new OutgoingTransfer(tx, blob, { cipher: c.sender }).run(0),
    new IncomingTransfer(rx, new DownloadState(sink, blob.size), { cipher: c.receiver }).run(),
  ]);
  assert.ok(maxAhead <= WINDOW + 1024 * 1024 + 64 * 1024, `sender ran ${maxAhead} bytes ahead`);
});

test('chunks that arrive during a slow write are written together, byte for byte', async () => {
  const { bytes, blob } = makeFile(8 * 1024 * 1024 + 5);
  const [tx, rx] = channelPair();
  const c = pair();
  const sink = memorySink();
  let writes = 0;
  const write = sink.write.bind(sink);
  sink.write = async (b) => { writes++; await tick(5); return write(b); };
  const [sent, got] = await Promise.all([
    new OutgoingTransfer(tx, blob, { cipher: c.sender }).run(0),
    new IncomingTransfer(rx, new DownloadState(sink, blob.size), { cipher: c.receiver }).run(),
  ]);
  assert.equal(got, sha(bytes));
  assert.equal(sent, got);
  assert.deepEqual(sink.bytes(), bytes);
  const messages = Math.ceil(blob.size / (64 * 1024));
  assert.ok(writes < messages / 2, `${writes} writes for ${messages} messages`);
});

test('resume continues from the bytes written and still verifies the whole file', async () => {
  const { bytes, blob } = makeFile(5 * 1024 * 1024 + 3);
  const sink = memorySink();
  const state = new DownloadState(sink, blob.size);

  // First attempt: the channel drops partway.
  const [tx1, rx1] = channelPair();
  const c1 = pair();
  const sender1 = new OutgoingTransfer(tx1, blob, { cipher: c1.sender });
  const receiver1 = new IncomingTransfer(rx1, state, {
    cipher: c1.receiver,
    onProgress: (w) => { if (w >= 2 * 1024 * 1024 && rx1.readyState === 'open') rx1.close(); },
  });
  const [r1, s1] = await Promise.allSettled([receiver1.run(), sender1.run(0)]);
  assert.equal(r1.status, 'rejected');
  assert.ok(r1.reason instanceof TransferError && r1.reason.resumable, 'interruption is resumable');
  assert.equal(s1.status, 'rejected');
  const offset = state.written;
  assert.ok(offset > 0 && offset < blob.size);

  // Second attempt on a new channel, with a new transfer key, from that offset.
  const [tx2, rx2] = channelPair();
  const c2 = pair();
  const [sent, got] = await Promise.all([
    new OutgoingTransfer(tx2, blob, { cipher: c2.sender }).run(offset),
    new IncomingTransfer(rx2, state, { cipher: c2.receiver }).run(),
  ]);
  assert.equal(got, sha(bytes));
  assert.equal(sent, got);
  assert.deepEqual(sink.bytes(), bytes);
  // Sealed frames add a fixed header+tag; count that, not just the file payload.
  const frames = Math.ceil((blob.size - offset) / (64 * 1024)) + 2;
  assert.ok(tx2.sentBytes <= blob.size - offset + frames * 37 + 1024, 'resume did not re-send bytes the receiver had');
});

test('a tampered sealed frame is rejected as insecure, not as a checksum failure', async () => {
  const { blob } = makeFile(256 * 1024);
  const [tx, rx] = channelPair();
  const c = pair();
  let flipped = false;
  tx.tamper = (d) => {
    if (typeof d !== 'string' && !flipped) { const v = new Uint8Array(d); v[v.length - 1] ^= 0xff; flipped = true; }
    return d;
  };
  const [s, r] = await Promise.allSettled([
    new OutgoingTransfer(tx, blob, { cipher: c.sender }).run(0),
    new IncomingTransfer(rx, new DownloadState(memorySink(), blob.size), { cipher: c.receiver }).run(),
  ]);
  assert.equal(r.status, 'rejected');
  assert.equal(r.reason.reason, 'insecure-peer');
  assert.equal(r.reason.resumable, false);
  assert.equal(s.status, 'rejected');
});

test('a wrong transfer key is refused', async () => {
  const { blob } = makeFile(64 * 1024);
  const [tx, rx] = channelPair();
  const sender = pair(new Uint8Array(32).fill(1));
  const receiver = pair(new Uint8Array(32).fill(2));
  const [s, r] = await Promise.allSettled([
    new OutgoingTransfer(tx, blob, { cipher: sender.sender }).run(0),
    new IncomingTransfer(rx, new DownloadState(memorySink(), blob.size), { cipher: receiver.receiver }).run(),
  ]);
  assert.equal(r.status, 'rejected');
  assert.equal(r.reason.reason, 'insecure-peer');
  assert.equal(s.status, 'rejected');
});

test('a plaintext frame is refused', async () => {
  const [tx, rx] = channelPair();
  const c = pair();
  const receiver = new IncomingTransfer(rx, new DownloadState(memorySink(), 10), { cipher: c.receiver, stallMs: 400 });
  const running = receiver.run();
  await tick(5);
  tx.send(JSON.stringify({ t: 'header', size: 10, offset: 0 }));
  const err = await running.catch((e) => e);
  assert.equal(err.reason, 'insecure-peer');
  assert.equal(err.resumable, false);
});

test('a header with the wrong size or offset is refused', async () => {
  const { blob } = makeFile(1000);
  const [tx, rx] = channelPair();
  const c = pair();
  const [, r] = await Promise.allSettled([
    new OutgoingTransfer(tx, blob, { cipher: c.sender }).run(0),
    new IncomingTransfer(rx, new DownloadState(memorySink(), 999), { cipher: c.receiver }).run(),
  ]);
  assert.equal(r.reason.reason, 'size-mismatch');
});

test('receiver stop reaches the sender; sender stop reaches the receiver', async () => {
  // Larger than the credit window, so the stop always lands mid-transfer.
  const { blob } = makeFile(WINDOW * 3);
  {
    const [tx, rx] = channelPair();
    const c = pair();
    const receiver = new IncomingTransfer(rx, new DownloadState(memorySink(), blob.size), {
      cipher: c.receiver,
      onProgress: (w) => { if (w > 1024 * 1024) receiver.stop('cancelled'); },
    });
    const [s, r] = await Promise.allSettled([new OutgoingTransfer(tx, blob, { cipher: c.sender }).run(0), receiver.run()]);
    assert.equal(r.reason.reason, 'cancelled');
    assert.equal(s.status, 'rejected');
  }
  {
    const [tx, rx] = channelPair();
    const c = pair();
    const sender = new OutgoingTransfer(tx, blob, { cipher: c.sender, onProgress: (a) => { if (a > 1024 * 1024) sender.stop('removed'); } });
    const [s, r] = await Promise.allSettled([sender.run(0), new IncomingTransfer(rx, new DownloadState(memorySink(), blob.size), { cipher: c.receiver }).run()]);
    assert.equal(s.reason.reason, 'removed');
    assert.ok(['sender-removed', 'channel-closed'].includes(r.reason.reason));
    if (r.reason.reason === 'sender-removed') assert.equal(r.reason.resumable, false);
  }
});

test('a failing disk aborts the transfer and is not resumable', async () => {
  const { blob } = makeFile(2 * 1024 * 1024);
  const [tx, rx] = channelPair();
  const c = pair();
  const [, r] = await Promise.allSettled([
    new OutgoingTransfer(tx, blob, { cipher: c.sender }).run(0),
    new IncomingTransfer(rx, new DownloadState(memorySink({ failAt: 500_000 }), blob.size), { cipher: c.receiver }).run(),
  ]);
  assert.equal(r.reason.reason, 'write-failed');
  assert.equal(r.reason.resumable, false);
});

test('a silent sender is detected as a stall (resumable)', async () => {
  const [, rx] = channelPair();
  const c = pair();
  const r = await new IncomingTransfer(rx, new DownloadState(memorySink(), 10), { cipher: c.receiver, stallMs: 50 }).run().catch((e) => e);
  assert.equal(r.reason, 'stall');
  assert.equal(r.resumable, true);
});
