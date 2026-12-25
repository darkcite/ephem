// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright 2026 Anton (darkcite)
// "Erase Ephem from this device" (docs/P2P-CHAT.md §17.6): nothing of Ephem is left, the chats
// end for the people in them, other tabs leave the app, what belongs to other sites on the same
// origin stays, and a link to the page erases nothing by itself.
//
// Usage: node checks/e2e_wipe.mjs   (build first with ./build.sh)
import { check, connect, finish, launch, PASS, problems, serve, toSettings, watch } from './e2e_lib.mjs';

const srv = await serve();
const base = `http://127.0.0.1:${srv.address().port}/app/`;
const browser = await launch();
const waits = (p, f, ms = 20_000) => p.waitForFunction(f, null, { timeout: ms }).then(() => true, () => false);
const say = [];

async function open(ctx, who, page = '') {
  const p = await ctx.newPage();
  p.setDefaultTimeout(15_000);
  watch(p, who);
  p.on('dialog', (d) => { say.push(d.message()); (p.refuse ? d.dismiss() : d.accept()).catch(() => {}); });
  await p.goto(base + page);
  return p;
}
/** Names of everything stored on this origin. */
const stored = (p) => p.evaluate(async () => {
  const dirs = [];
  for await (const [n] of (await navigator.storage.getDirectory()).entries()) dirs.push(n);
  return {
    local: Object.keys(localStorage).sort(), session: Object.keys(sessionStorage), idb: (await indexedDB.databases()).map((d) => d.name).sort(),
    caches: (await caches.keys()).sort(), dirs, workers: (await navigator.serviceWorker.getRegistrations()).length,
  };
});

const mine = await browser.newContext({ acceptDownloads: true });
const a = await open(mine, 'alice');
const b = await open(await browser.newContext({ serviceWorkers: 'block' }), 'bob');
await toSettings(a);
await a.click('#b-id-save');
await a.fill('#i-label', 'Alice');
await a.fill('#i-pass', PASS);
await a.fill('#i-pass2', PASS);
await Promise.all([a.waitForEvent('download'), a.click('#b-id-do-save')]);
await a.evaluate(() => new Promise((ok) => { const r = indexedDB.open('ephem-channels', 1); r.onupgradeneeded = () => r.result.createObjectStore('files'); r.onsuccess = () => { r.result.close(); ok(); }; }));
await a.evaluate(async () => {
  localStorage.setItem('other-site', '1');
  await caches.open('other-site');
  await new Promise((ok) => { const r = indexedDB.open('other-site', 1); r.onsuccess = () => { r.result.close(); ok(); }; });
  const root = await navigator.storage.getDirectory();
  for (const d of ['boards', 'mirrors', 'other-site']) await (await root.getDirectoryHandle(d, { create: true })).getDirectoryHandle('x', { create: true });
});
await waits(a, async () => (await caches.keys()).some((k) => k.startsWith('ephem-')));
const other = await open(mine, 'second tab', 'tor.html');
await connect(a, b);
await b.waitForSelector('#f-send:not([hidden])');
const before = await stored(a);
check('something is stored first', before.local.length > 1 && before.idb.includes('ephem') && before.caches.length > 1 && before.workers === 1, JSON.stringify(before));

// Somebody sends a link to the page.
const link = await open(mine, 'link', 'wipe.html');
await link.waitForTimeout(1500);
check('a link to the page only asks', await link.isVisible('#b-erase') && (await stored(a)).idb.includes('ephem'));
await link.close();

await toSettings(a);
await a.click('#list-settings [data-go=erase]').catch(() => {});
a.refuse = true;
await a.click('#erase #b-erase');
await a.waitForTimeout(500);
check('Cancel erases nothing', /cannot be undone/.test(say.at(-1)) && (await stored(a)).idb.includes('ephem') && /app\/$/.test(a.url()), a.url());
a.refuse = false;
await a.click('#erase #b-erase');
check('it is erased', await waits(a, () => /^Erased/.test(document.querySelector('#state')?.textContent)), await a.textContent('#state').catch(() => a.url()));
const left = await stored(a);
check('nothing of Ephem is left; other sites keep theirs', JSON.stringify(left) === JSON.stringify({ local: ['other-site'], session: [], idb: ['other-site'], caches: ['other-site'], dirs: ['other-site'], workers: 0 }), JSON.stringify(left));
check('the other tab left the app', await waits(other, () => /from another tab/.test(document.querySelector('#state')?.textContent)), other.url());
check('the chat ended for the other person', await b.waitForSelector('#v-note:not([hidden])').then(() => true, () => false));

await a.click('#after a');
await waits(a, () => /Temporary identity/.test(document.querySelector('#id-desc')?.textContent));
await toSettings(a);
check('Ephem starts as if for the first time', await a.locator('#slots li').count() === 0 && /Temporary identity/.test(await a.textContent('#id-desc')));
// The page works offline too: it is part of the installed app.
await waits(a, async () => !!navigator.serviceWorker.controller && (await caches.keys()).some((k) => k.startsWith('ephem-') && k !== 'ephem-meta'));
await a.reload();
await mine.setOffline(true);
await toSettings(a);
await a.click('#erase #b-erase');
check('it works offline', await waits(a, () => /^Erased/.test(document.querySelector('#state')?.textContent)), await a.textContent('#state').catch(() => a.url()));

// The page opened by hand, with the app still open in another tab.
await mine.setOffline(false);
const still = await open(mine, 'third tab');
await toSettings(still);
const byHand = await open(mine, 'by hand', 'wipe.html');
await byHand.click('#b-erase');
check('opened by hand it makes other tabs leave the app first', await waits(byHand, () => /^Erased/.test(document.querySelector('#state')?.textContent)) && await waits(still, () => /from another tab/.test(document.querySelector('#state')?.textContent)), still.url());
// The Tor page looks for the Snowflake broker, which cannot be reached from where this runs.
const real = problems.filter((x) => !/^second tab console: (Access to fetch at 'https:\/\/[^']*' from|Failed to load resource: net::ERR_)/.test(x));
check('no page errors', !real.length, real.slice(0, 5).join(' | '));
await browser.close();
srv.close();
finish();
