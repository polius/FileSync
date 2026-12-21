// OPFS file writer for browsers without FileSystemWritableFileStream.
//
// Safari has OPFS since 15.2 and a sync access handle since then, but createWritable()
// only arrived in Safari 26. On 15.2-18 the only way to write an OPFS file is a sync
// access handle inside a dedicated worker. The staged sink spawns this worker when the
// file handle has no createWritable(), so those browsers stage to disk instead of
// silently falling back to the in-memory Blob sink (which holds the whole file in RAM).
//
// Protocol (one worker per staged file):
//   -> { id, op: 'open', name }          <- { id, ok } | { id, ok: false, error }
//   -> { id, op: 'write', bytes, at }    <- { id, ok }
//   -> { id, op: 'close' }               <- { id, ok }   (flush + release the handle)
//   -> { id, op: 'abort' }               <- { id, ok }

let access = null;

self.onmessage = async (ev) => {
  const msg = ev.data || {};
  const reply = (ok, error) => self.postMessage(error ? { id: msg.id, ok, error } : { id: msg.id, ok });
  try {
    if (msg.op === 'open') {
      const root = await navigator.storage.getDirectory();
      const handle = await root.getFileHandle(msg.name, { create: true });
      access = await handle.createSyncAccessHandle();
      reply(true);
    } else if (msg.op === 'write') {
      if (!access) throw new Error('OPFS writer is not open.');
      // Older Safari returns promises from the sync-handle methods; await handles both.
      const written = await access.write(msg.bytes, { at: msg.at });
      if (typeof written === 'number' && written !== msg.bytes.byteLength) {
        throw new Error(`Short OPFS write: ${written} of ${msg.bytes.byteLength} bytes.`);
      }
      reply(true);
    } else if (msg.op === 'close') {
      if (access) {
        await access.flush();
        await access.close();
        access = null;
      }
      reply(true);
    } else if (msg.op === 'abort') {
      try { await access?.flush(); } catch { /* nothing to flush */ }
      try { await access?.close(); } catch { /* already closed */ }
      access = null;
      reply(true);
    } else {
      throw new Error('Unknown OPFS writer request.');
    }
  } catch (err) {
    reply(false, String(err && err.message || err));
  }
};
