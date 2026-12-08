// Security smoke: the secure link is required, a wrong key is refused, and room messages
// cross the sealed control channel in both directions. Run against a live deployment:
//
//   node security.mjs --base-url=http://localhost
//
// Uses Chromium only; the file-transfer matrix lives in run.mjs.

import { chromium } from 'playwright';

const argv = parseArgs(process.argv.slice(2));
const BASE_URL = (argv['base-url'] || 'http://localhost').replace(/\/$/, '');
const TIMEOUT = 30_000;
const KEY_RE = /#[A-Za-z0-9_-]{43}$/;

function parseArgs(args) {
  const out = {};
  for (const a of args) {
    if (!a.startsWith('--')) continue;
    const eq = a.indexOf('=');
    if (eq < 0) out[a.slice(2)] = true;
    else out[a.slice(2, eq)] = a.slice(eq + 1);
  }
  return out;
}

function assert(ok, message) {
  if (!ok) throw new Error(message);
}

async function page(browser) {
  const ctx = await browser.newContext();
  const p = await ctx.newPage();
  p.on('pageerror', (err) => console.log(`  [pageerror] ${err.message}`));
  return { ctx, p };
}

async function roomError(p) {
  await p.waitForSelector('#error-panel', { state: 'visible', timeout: TIMEOUT });
  return p.evaluate(() => window.__filesync?.room?.error?.code || null);
}

async function waitFor(fn, timeout = TIMEOUT) {
  const end = Date.now() + timeout;
  for (;;) {
    if (await fn()) return true;
    if (Date.now() > end) return false;
    await new Promise((r) => setTimeout(r, 100));
  }
}

const browser = await chromium.launch({ headless: true });
try {
  const host = await page(browser);
  await host.p.goto(`${BASE_URL}/`, { waitUntil: 'domcontentloaded', timeout: TIMEOUT });
  await host.p.waitForSelector('#room', { state: 'visible', timeout: TIMEOUT });
  const link = await host.p.getAttribute('#share-link', 'data-link');
  assert(link && KEY_RE.test(new URL(link).hash), `share link must carry a 32-byte key: ${link}`);
  console.log('share link carries a 256-bit key');

  const noKey = new URL(link);
  noKey.hash = '';
  const missing = await page(browser);
  await missing.p.goto(noKey.toString(), { waitUntil: 'domcontentloaded', timeout: TIMEOUT });
  assert((await roomError(missing.p)) === 'missing-key', 'link without a key must show the warning');
  await missing.p.click('#error-continue');
  await missing.p.waitForSelector('#room', { state: 'visible', timeout: TIMEOUT });
  assert(await missing.p.evaluate(() => window.__filesync.room.hasKey === false && window.__filesync.room.authenticated === false), 'keyless join must be unverified');
  assert(await missing.p.isVisible('#unverified-banner'), 'keyless room must show the unverified banner');
  console.log('keyless link joins as unverified after opt-in');

  const toKeyless = `to-keyless-${Date.now()}`;
  const fromKeyless = `from-keyless-${Date.now()}`;
  await host.p.evaluate((body) => window.__filesync.room.sendText(body), toKeyless);
  assert(await waitFor(() => missing.p.evaluate((body) => window.__filesync.room.texts.some((t) => t.body === body), toKeyless)), 'keyless guest did not receive the host message');
  await missing.p.evaluate((body) => window.__filesync.room.sendText(body), fromKeyless);
  assert(await waitFor(() => host.p.evaluate((body) => window.__filesync.room.texts.some((t) => t.body === body), fromKeyless)), 'host did not receive the keyless guest message');
  console.log('keyless messages crossed the sealed control channel');

  const membersBeforeWrongKey = await host.p.evaluate(() => window.__filesync.room.members.size);
  const wrong = new URL(link);
  wrong.hash = 'A'.repeat(43);
  const bad = await page(browser);
  await bad.p.goto(wrong.toString(), { waitUntil: 'domcontentloaded', timeout: TIMEOUT });
  assert((await roomError(bad.p)) === 'verification-failed', 'wrong key must fail the handshake');
  assert((await host.p.evaluate(() => window.__filesync.room.members.size)) === membersBeforeWrongKey, 'wrong-key guest must not join');
  console.log('wrong key is refused');

  const guest = await page(browser);
  await guest.p.goto(link, { waitUntil: 'domcontentloaded', timeout: TIMEOUT });
  await guest.p.waitForSelector('#room', { state: 'visible', timeout: TIMEOUT });
  assert(await guest.p.evaluate(() => window.__filesync.room.verified === true), 'valid guest must verify the host link');

  const fromHost = `from-host-${Date.now()}`;
  const fromGuest = `from-guest-${Date.now()}`;
  await host.p.evaluate((body) => window.__filesync.room.sendText(body), fromHost);
  assert(await waitFor(() => guest.p.evaluate((body) => window.__filesync.room.texts.some((t) => t.body === body), fromHost)), 'guest did not receive the host message');
  await guest.p.evaluate((body) => window.__filesync.room.sendText(body), fromGuest);
  assert(await waitFor(() => host.p.evaluate((body) => window.__filesync.room.texts.some((t) => t.body === body), fromGuest)), 'host did not receive the guest message');
  console.log('messages crossed the sealed control channel both ways');

  await host.ctx.close();
  await guest.ctx.close();
  await missing.ctx.close();
  await bad.ctx.close();
} finally {
  await browser.close();
}
