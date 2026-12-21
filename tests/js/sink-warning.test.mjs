// Preflight sink detection and large-file Blob warning tests.
// Run: node --test --test-force-exit "tests/js/*.test.mjs"

import test from 'node:test';
import assert from 'node:assert/strict';

// ---------- minimal browser stubs (needed for sink.js to import) ----------
globalThis.document = {
  getElementById: () => null,
  createElement: () => ({ style: {}, remove() {}, appendChild() {}, addEventListener() {} }),
  body: { appendChild() {} },
  addEventListener() {},
};
globalThis.window = globalThis;
globalThis.location = {
  search: '', href: 'http://localhost/', protocol: 'http:', hostname: 'localhost',
  host: 'localhost', origin: 'http://localhost', replace() {},
};
globalThis.sessionStorage = { getItem: () => null, setItem() {}, removeItem() {} };
globalThis.isSecureContext = true;

function setNavigator(value) {
  Object.defineProperty(globalThis, 'navigator', { value, configurable: true, writable: true });
}

const okStorage = { getDirectory: async () => ({}) };
const failingStorage = {
  getDirectory: async () => {
    const err = new Error('denied');
    err.name = 'SecurityError';
    throw err;
  },
};
const activeSw = { register: async () => ({ active: {} }) };

setNavigator({ storage: okStorage, serviceWorker: activeSw });

const sink = await import(new URL('../../web/js/app/sink.js', import.meta.url).href);
const {
  sinkAvailabilityFrom,
  detectAuto,
  probeOpfsStorage,
  buildLargeDownloadWarning,
  LARGE_BLOB_WARNING_BYTES,
} = sink;

const MB = 1024 * 1024;

// Fresh module instance per integration case so module-level state starts clean.
function freshSink(name) {
  return import(new URL(`../../web/js/app/sink.js?case=${name}`, import.meta.url).href);
}

test('availability selection keeps priority FS > SW > Blob', () => {
  assert.equal(detectAuto(sinkAvailabilityFrom({ secure: true, hasFsApi: true, hasSwApi: true })), 'fs');
  assert.equal(detectAuto(sinkAvailabilityFrom({ secure: true, hasFsApi: false, hasSwApi: true })), 'sw');
  assert.equal(detectAuto(sinkAvailabilityFrom({ secure: true, hasFsApi: false, hasSwApi: false })), 'blob');
  assert.equal(detectAuto(sinkAvailabilityFrom({ secure: false, hasFsApi: true, hasSwApi: true })), 'blob');
});

test('probeOpfsStorage distinguishes available, unsupported, and rejected storage', async () => {
  setNavigator({ storage: okStorage });
  assert.equal((await probeOpfsStorage()).available, true);

  setNavigator({});
  let res = await probeOpfsStorage();
  assert.equal(res.available, false);
  assert.match(res.reason, /OPFS/);

  setNavigator({ storage: failingStorage });
  res = await probeOpfsStorage();
  assert.equal(res.available, false);
  assert.match(res.reason, /unavailable/i);
  assert.match(res.reason, /SecurityError/);

  setNavigator({ storage: okStorage, serviceWorker: activeSw });
});

test('warning threshold is 400 MiB and applies only to Blob mode', () => {
  const blobState = { forced: null, auto: 'blob' };

  assert.equal(LARGE_BLOB_WARNING_BYTES, 400 * MB);
  assert.equal(buildLargeDownloadWarning({ ...blobState, bytes: LARGE_BLOB_WARNING_BYTES - 1 }), null);
  assert.ok(buildLargeDownloadWarning({ ...blobState, bytes: LARGE_BLOB_WARNING_BYTES }));
  assert.ok(buildLargeDownloadWarning({ ...blobState, bytes: 2 * 1024 * MB }));

  // Non-Blob sinks never warn, no matter how large the file.
  for (const auto of ['fs', 'sw']) {
    assert.equal(buildLargeDownloadWarning({ ...blobState, auto, bytes: 10 * 1024 * MB }), null);
  }
});

test('warning copy is plain-language and suggests normal-window/browser fallbacks', () => {
  const warning = buildLargeDownloadWarning({ bytes: LARGE_BLOB_WARNING_BYTES, forced: null, auto: 'blob' });
  assert.equal(
    warning.text,
    'Large downloads may fail. Try a normal window (not private or incognito), or use Chrome or Firefox.',
  );
  assert.doesNotMatch(warning.text, /Blob|OPFS|browser storage|override|\?sink=/i);

  // The notice is the same whatever else the sink state says.
  assert.deepEqual(
    buildLargeDownloadWarning({ bytes: LARGE_BLOB_WARNING_BYTES, forced: null, auto: 'blob', secure: false }),
    warning,
  );
});

test('registerServiceWorker detects unavailable OPFS and falls back to Blob warning', async () => {
  globalThis.location.search = '';
  setNavigator({ storage: failingStorage, serviceWorker: activeSw });
  const mod = await freshSink('opfs-unavailable');
  await mod.registerServiceWorker();

  assert.equal(mod.sinkState.serviceWorkerReady, true);
  assert.equal(mod.sinkState.storage.checked, true);
  assert.equal(mod.sinkState.storage.available, false);
  assert.equal(mod.sinkState.availability.sw.available, false);
  assert.equal(mod.sinkState.auto, 'blob');
  assert.ok(mod.largeDownloadWarning(LARGE_BLOB_WARNING_BYTES));
  assert.equal(mod.largeDownloadWarning(10 * MB), null);
});

test('registerServiceWorker classifies SW registration failure as blocked storage', async () => {
  globalThis.location.search = '';
  const blockingSw = { register: async () => { throw new Error('blocked by policy'); } };
  setNavigator({ storage: okStorage, serviceWorker: blockingSw });
  const mod = await freshSink('sw-blocked');
  await mod.registerServiceWorker();

  assert.equal(mod.sinkState.serviceWorkerReady, false);
  assert.equal(mod.sinkState.serviceWorkerError, 'registration');
  assert.equal(mod.sinkState.storage.available, true);
  assert.equal(mod.sinkState.auto, 'blob');
  assert.ok(mod.largeDownloadWarning(LARGE_BLOB_WARNING_BYTES));
});

test('normal SW path shows no warning even for huge files', async () => {
  globalThis.location.search = '';
  delete globalThis.showSaveFilePicker;
  setNavigator({ storage: okStorage, serviceWorker: activeSw });
  const mod = await freshSink('sw-normal');
  await mod.registerServiceWorker();

  assert.equal(mod.sinkState.auto, 'sw');
  assert.equal(mod.sinkState.availability.sw.available, true);
  assert.equal(mod.largeDownloadWarning(5 * 1024 * MB), null);
});

test('normal FS path shows no warning even for huge files', async () => {
  globalThis.location.search = '';
  globalThis.showSaveFilePicker = async () => ({});
  try {
    setNavigator({ storage: failingStorage, serviceWorker: activeSw });
    const mod = await freshSink('fs-normal');
    await mod.registerServiceWorker();
    assert.equal(mod.sinkState.auto, 'fs');
    assert.equal(mod.largeDownloadWarning(5 * 1024 * MB), null);
  } finally {
    delete globalThis.showSaveFilePicker;
  }
});

test('forced Blob override shows generic guidance, not internal override details', async () => {
  globalThis.location.search = '?sink=blob';
  try {
    setNavigator({ storage: okStorage, serviceWorker: activeSw });
    const mod = await freshSink('forced-blob');
    await mod.registerServiceWorker();
    assert.equal(mod.sinkState.forced, 'blob');
    assert.equal(mod.sinkState.auto, 'sw');
    const warning = mod.largeDownloadWarning(LARGE_BLOB_WARNING_BYTES);
    assert.match(warning.text, /Large downloads may fail\. Try a normal window.*Chrome or Firefox/);
    assert.doesNotMatch(warning.text, /override|sink=|special download mode/i);
  } finally {
    globalThis.location.search = '';
  }
});

// Keep the base instance referenced so unused-import lint stays happy.
test('base sink instance starts with SW auto-selected before probes', () => {
  assert.equal(sink.sinkState.auto, 'sw');
  assert.equal(sink.sinkState.ready, false);
});
