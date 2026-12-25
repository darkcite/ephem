// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright 2026 Anton (darkcite)
// Waking a contact's device (docs/P2P-CHAT.md §30), without Tor: the setting and every way it can
// refuse, what a contact is told and keeps, what the service worker shows, removal, a second
// identity, forgetting, wiping. The post itself goes through Tor: tor-lab/e2e_tor_wake.mjs.
//
// Usage: node checks/e2e_wake.mjs   (build first with ./build.sh)
import { check, connect, finish, launch, PASS, problems, serve, toChats, toSettings, watch } from './e2e_lib.mjs';
import { deliver, PushService } from './wake_lib.mjs';

const srv = await serve();
const base = `http://127.0.0.1:${srv.address().port}/app/`;
const browser = await launch();
const push = new PushService();
const waits = (p, f, arg = null, ms = 10_000) => p.waitForFunction(f, arg, { timeout: ms }).then(() => true, () => false);
const state = (p) => p.textContent('#wake-state');
const says = (p, re) => waits(p, (r) => new RegExp(r).test(document.querySelector('#wake-state').textContent), re);

async function open(who, { permissions = ['notifications'], ctx: same } = {}) {
  const ctx = same || await browser.newContext({ acceptDownloads: true, permissions });
  if (!same) {
    await push.attach(ctx);
    await ctx.addInitScript((h) => { globalThis.ephemTorLab = { push: { host: h, root: '' } }; }, push.host);
  }
  const p = await ctx.newPage();
  p.setDefaultTimeout(15_000);
  watch(p, who);
  p.on('dialog', (d) => d.accept());
  await p.goto(base);
  await waits(p, () => document.querySelector('#me')?.textContent !== '…', null, 30_000);
  await waits(p, () => !!navigator.serviceWorker.controller, null, 30_000);
  return p;
}
async function save(p, nick) {
  await toSettings(p);
  await p.fill('#i-nick', nick);
  await p.dispatchEvent('#i-nick', 'change');
  await p.click('#b-id-save');
  await p.fill('#i-label', nick);
  await p.fill('#i-pass', PASS);
  await p.fill('#i-pass2', PASS);
  await p.setChecked('#c-remember', true);
  await Promise.all([p.waitForEvent('download'), p.click('#b-id-do-save')]);
  return p.inputValue('#t-keytext');
}
async function signIn(p, label) {
  await toSettings(p);
  const li = p.locator('#slots li', { hasText: label });
  await li.locator('button', { hasText: 'Sign in' }).click();
  await li.locator('input').fill(PASS);
  await li.locator('button', { hasText: 'Sign in' }).click();
  await waits(p, (l) => document.querySelector('#id-desc').textContent.includes(l), label);
}
/** The wake section of `p`'s key file. */
const kept = (p) => p.evaluate(async () => JSON.parse((await import('./wake.js')).section() || '{}'));
const theirs = async (p) => Object.values((await kept(p)).theirs || {}).flatMap((x) => x.t);
const until = async (f, ms = 10_000) => { const t = Date.now(); while (Date.now() - t < ms) { if (await f()) return true; await new Promise((r) => setTimeout(r, 100)); } return false; };
const leave = async (...ps) => {
  await ps[0].click('#b-leave');
  for (const p of ps) { await p.waitForSelector('#v-note:not([hidden])'); await p.click('#b-again'); }
};

try {
  const [a, b] = await Promise.all([open('alice'), open('bob')]);

  // ---- the setting ----
  await toSettings(b);
  check('off by default', !await b.isChecked('#c-wake') && await b.isHidden('#wake-more'));
  await b.click('#c-wake');
  check('refused for a temporary identity, with the reason', await says(b, 'saved identity') && !await b.isChecked('#c-wake'), await state(b));
  await save(a, 'Alice');
  await save(b, 'Bob');
  await b.context().clearPermissions();
  await b.click('#c-wake');
  check('refused without the permission, with the reason', await says(b, 'blocked') && !await b.isChecked('#c-wake'), await state(b));
  await b.context().grantPermissions(['notifications']);
  await b.evaluate(() => {
    globalThis.__late = setTimeout;
    globalThis.setTimeout = (f, ms, ...x) => globalThis.__late(f, ms === 15_000 ? 200 : ms, ...x);
    Object.defineProperty(navigator.serviceWorker, 'ready', { configurable: true, get: () => new Promise(() => {}) });
  });
  await b.click('#c-wake');
  check('the app is not stored in the browser yet: said so, instead of waiting for ever', await says(b, 'not installed') && await b.isEnabled('#c-wake'), await state(b));
  await b.evaluate(() => { delete navigator.serviceWorker.ready; globalThis.setTimeout = globalThis.__late; });
  b.context().pushWorks = false;
  await b.click('#c-wake');
  check('a browser that refuses: its reason, and it stays off', await says(b, 'refused') && !await b.isChecked('#c-wake'), await state(b));
  problems.splice(0, problems.length, ...problems.filter((x) => !/no push service|not installed/.test(x))); // logged on purpose
  b.context().pushWorks = true;
  await b.click('#c-wake');
  check('switched on', await says(b, '^On\\.') && await b.isChecked('#c-wake') && await b.isVisible('#wake-more'), await state(b));
  const first = push.now.get(b.context()).path;

  // ---- what a contact is told ----
  await connect(a, b);
  await Promise.all([a, b].map((p) => p.waitForSelector('#f-send:not([hidden])')));
  await a.waitForTimeout(1000);
  check('nothing for someone who is not a contact', (await theirs(a)).length === 0);
  await b.click('#b-save-contact');
  await a.waitForTimeout(1000);
  check('kept only once the sender is a contact too', (await theirs(a)).length === 0);
  await a.click('#b-save-contact');
  check('then kept, without another chat', await until(async () => (await theirs(a)).length === 1));
  const [t1] = await theirs(a);
  check('it is Bob\'s address', t1[0].endsWith(first));
  check('and nothing the other way: Alice has it off', (await theirs(b)).length === 0);

  // ---- the service worker ----
  const seal = Buffer.from(t1[5], 'base64url');
  check('the sealed name does not show it', !seal.includes('Alice') && !JSON.stringify(t1).includes('Alice'));
  const shown = await deliver(b, seal);
  check('a notification without a name by default', shown.length === 1 && shown[0].title === 'A contact wants to talk' && shown[0].data === 'tor.html', JSON.stringify(shown));
  await b.evaluate(() => document.querySelector('#c-wake-name').click());
  await b.waitForTimeout(300);
  check('with the name when chosen', (await deliver(b, seal))[0].title === 'Alice wants to talk');
  check('a forged one shows no name', (await deliver(b, Buffer.alloc(60, 7)))[0].title === 'A contact wants to talk');
  check('an empty one does too', (await deliver(b, Buffer.alloc(0)))[0].title === 'A contact wants to talk');
  const cdp = await b.context().newCDPSession(b);
  let reg = '';
  cdp.on('ServiceWorker.workerRegistrationUpdated', (e) => { reg = e.registrations.find((r) => r.scopeURL === base)?.registrationId || reg; });
  await cdp.send('ServiceWorker.enable');
  await until(() => reg);
  const [sw] = b.context().serviceWorkers();
  const count = () => sw.evaluate(async () => (await self.registration.getNotifications()).length);
  await sw.evaluate(async () => { for (const n of await self.registration.getNotifications()) n.close(); });
  await cdp.send('ServiceWorker.deliverPushMessage', { origin: new URL(base).origin, registrationId: reg, data: 'x' });
  check('a real push event shows one', await until(async () => await count() === 1));
  const db = await b.evaluate(() => new Promise((ok) => { const r = indexedDB.open('ephem-wake'); r.onsuccess = () => { const g = r.result.transaction('me').objectStore('me').get('me'); g.onsuccess = () => { r.result.close(); ok({ ...g.result, key: `${g.result.key.type} ${g.result.key.extractable}` }); }; }; }));
  check('what is stored in the clear names no contact, and its key cannot be read', !/Alice/.test(JSON.stringify(db)) && db.key === 'secret false', JSON.stringify(db).slice(0, 160));

  // ---- addresses that are not push services ----
  const bad = await a.evaluate(async (good) => {
    const w = await import('./wake.js');
    const chat = { $: () => ({ dataset: { handle: document.querySelector('#peer').dataset.handle } }) };
    const out = [];
    for (const e of ['https://evil.example/x', 'http://fcm.googleapis.com/x', 'https://fcm.googleapis.com.evil.example/x', 'https://u@fcm.googleapis.com/x', 'https://fcm.googleapis.com:8443/x', 'nonsense']) {
      w.heard(chat, new TextEncoder().encode(JSON.stringify([[e, ...good.slice(1)]])));
      out.push(chat.wake.length);
    }
    w.heard(chat, new TextEncoder().encode(JSON.stringify([['https://fcm.googleapis.com/fcm/send/x', ...good.slice(1, 5), 'AAAA']])));
    out.push(chat.wake.length);
    w.heard(chat, new TextEncoder().encode('{"a":'));
    w.heard(chat, new TextEncoder().encode(JSON.stringify([good])));
    return [out.join(''), chat.wake.length];
  }, t1);
  check('a contact cannot name any other server', bad[0] === '0000000' && bad[1] === 1, bad.join(' '));

  // ---- off, and on again, while the chat is open ----
  await toSettings(b);
  await b.click('#c-wake');
  check('switched off: the contact is told', await until(async () => (await theirs(a)).length === 0) && !push.now.has(b.context()));
  await b.click('#c-wake');
  check('on again: a new address', await until(async () => (await theirs(a)).length === 1) && !(await theirs(a))[0][0].endsWith(first));
  await toChats(b);

  // ---- the browser ended the subscription ----
  const second = push.now.get(b.context()).path;
  await push.now.delete(b.context());
  await leave(b, a);
  await b.reload();
  await signIn(b, 'Bob');
  check('a subscription the browser dropped is renewed at the next sign-in', await until(() => push.now.get(b.context()) && push.now.get(b.context()).path !== second) && await waits(b, () => document.querySelector('#c-wake').checked));

  // ---- removing a contact ----
  const third = push.now.get(b.context()).path;
  await toChats(b);
  await b.locator('#contacts li', { hasText: 'Alice' }).click();
  await b.click('#b-p-remove');
  check('a removed contact cannot wake any more: the address changes', await until(() => push.now.get(b.context())?.path !== third) && push.subs.get(third).dead === true);

  // ---- another identity in the same browser ----
  const b2 = await open('bob, tab 2', { ctx: b.context() });
  await save(b2, 'Bobby');
  check('another identity: off, and says why', !await b2.isChecked('#c-wake') && await says(b2, 'another identity'), await state(b2));
  await b2.close();
  await toSettings(b);
  await b.click('#b-id-temp').catch(() => {});
  await waits(b, () => /Temporary/.test(document.querySelector('#id-desc').textContent));
  check('signed out: the switch is off', await waits(b, () => !document.querySelector('#c-wake').checked));
  await b.locator('#slots li', { hasText: 'Bob' }).first().locator('button', { hasText: 'Forget' }).click();
  check('forgetting the identity on this device ends it', await until(() => !push.now.has(b.context())));

  // ---- forgotten by a tab in which nobody signed in ----
  await save(b, 'Bert');
  await b.click('#c-wake');
  await says(b, '^On\\.');
  await b.reload();
  await toSettings(b);
  await b.locator('#slots li', { hasText: 'Bert' }).locator('button', { hasText: 'Forget' }).click();
  check('also when nobody is signed in', await until(() => !push.now.has(b.context())));

  // ---- wiping ----
  await toSettings(a);
  await a.click('#c-wake');
  await says(a, '^On\\.');
  await a.click('#erase #b-erase');
  await waits(a, () => /^Erased/.test(document.querySelector('#state')?.textContent), null, 20_000);
  check('erasing Ephem ends it and leaves nothing', !push.now.has(a.context()) && !(await a.evaluate(async () => (await indexedDB.databases()).map((d) => d.name))).includes('ephem-wake'), await a.textContent('#state').catch(() => a.url()));
} catch (e) {
  check('flow completed', false, e.stack.split('\n').slice(0, 4).join(' ').slice(0, 500));
}
check('no page errors or CSP violations', !problems.length, problems.slice(0, 5).join(' | '));
await browser.close();
srv.close();
finish();
