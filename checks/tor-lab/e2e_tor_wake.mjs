// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright 2026 Anton (darkcite)
// Waking a contact's device (docs/P2P-CHAT.md §30), in the offline lab: Bob allows it, Alice and
// Bob chat and save each other, Bob closes Ephem, Alice calls. Her page posts one message through
// a Tor exit to a stand-in push service, which checks it with Node's own crypto; Bob's service
// worker shows it; Bob opens Ephem again and the waiting message arrives. Then the test button,
// a dead address, a service that refuses, and hosts that are not push services.
//
// Usage: node e2e_tor_wake.mjs. Needs `lab.sh up` and `./build.sh`.
import { check, finish, launch, msgWith, openCode, PASS, problems, results, toChats, toHome, toSettings, watch } from '../e2e_lib.mjs';
import { deliver, PushService } from '../wake_lib.mjs';
import { T, connected, dumpLogs, labHttps, record, serveTor, torContext, torReady, unexpected } from './tor_env.mjs';

const srv = await serveTor(null, true);
const base = `http://127.0.0.1:${srv.address().port}/app`;
const push = new PushService();
const { server, cfg } = await labHttps(push.handle);
push.host = cfg.host;
const browsers = [];
const is = (p, f, arg, timeout = T) => p.waitForFunction(f, arg, { timeout }).then(() => true, () => false);
const secs = (t) => `${((Date.now() - t) / 1000).toFixed(1)} s`;
const line = (p, re, timeout = T) => is(p, (r) => [...document.querySelectorAll('#log li.sys')].some((l) => new RegExp(r).test(l.textContent)), re, timeout);

async function newTab(ctx, who) {
  const p = await ctx.newPage();
  watch(p, who);
  record(p, who);
  p.on('dialog', (d) => d.accept());
  await p.goto(`${base}/tor.html`);
  return p;
}
async function open(who) {
  const b = await launch();
  browsers.push(b);
  const ctx = await torContext(await b.newContext({ acceptDownloads: true, permissions: ['notifications'] }), { push: cfg });
  await push.attach(ctx);
  return newTab(ctx, who);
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
}
async function signInAgain(p) {
  await toSettings(p);
  await p.locator('#slots button', { hasText: 'Sign in' }).first().click();
  await p.fill('#slots input[type=password]', PASS);
  await p.locator('#slots button', { hasText: 'Sign in' }).first().click();
  await is(p, () => /Saved identity/.test(document.querySelector('#id-desc').textContent), null, 30_000);
}
const say = async (p, t) => { await p.fill('#t-msg', t); await p.click('#b-send'); };
const call = async (p, name) => {
  await toChats(p);
  await p.locator('#contacts li', { hasText: name }).locator('button', { hasText: 'Connect' }).click();
};

try {
  let [alice, bob] = await Promise.all([open('alice'), open('bob')]);
  await Promise.all([save(alice, 'Alice'), save(bob, 'Bob')]);
  await toSettings(bob);
  await is(bob, () => !!navigator.serviceWorker.controller, null, 30_000);
  await bob.click('#c-wake');
  check('Bob allows it', await is(bob, () => /^On\./.test(document.querySelector('#wake-state').textContent), null, 15_000), await bob.textContent('#wake-state'));
  await Promise.all([torReady(alice, 'alice'), torReady(bob, 'bob')]);

  // ---- the test button ----
  let t = Date.now();
  await bob.click('#b-wake-test');
  check('Send a test: through Tor, accepted', await is(bob, () => /accepted it/.test(document.querySelector('#wake-state').textContent), null, 100_000), `${secs(t)}: ${await bob.textContent('#wake-state')}`);
  check('it says what it is', push.got.length === 1 && (await deliver(bob, push.got[0].plain))[0].title === 'Test: your contacts can wake this device', JSON.stringify(push.got[0]?.wrong));

  // ---- a chat, both save each other ----
  await toHome(alice);
  await alice.click('#b-invite');
  await is(alice, () => document.querySelector('#v-code .link')?.value.includes('#t='), null, 15_000);
  await openCode(bob);
  await bob.fill('#t-code', await alice.inputValue('#v-code .link'));
  await bob.click('#b-apply');
  await Promise.all([connected(alice), connected(bob)]);
  await Promise.all([alice.click('#b-save-contact'), bob.click('#b-save-contact')]);
  const knows = (p) => p.evaluate(async () => Object.values(JSON.parse((await import('./wake.js')).section() || '{}').theirs || {}).flatMap((x) => x.t).length);
  for (let i = 0; i < 100 && !await knows(alice); i++) await alice.waitForTimeout(100);
  check('Alice learns where Bob can be woken; Bob, of her, nothing', await knows(alice) === 1 && await knows(bob) === 0);
  await alice.click('#b-leave');
  await Promise.all([alice, bob].map((p) => p.waitForSelector('#v-note:not([hidden])', { timeout: T })));
  await alice.click('#b-again');

  // ---- Bob is gone, Alice calls ----
  const bctx = bob.context();
  await bob.close();
  t = Date.now();
  await call(alice, 'Bob');
  await say(alice, 'are you there?');
  check('nobody there: Alice\'s page has Bob\'s device notified, by itself', await line(alice, 'asked Bob.s device to show a notification'), secs(t));
  const got = push.got.at(-1);
  check('one message, encrypted and signed as the standards say', push.got.length === 2 && !got.wrong.length && got.status === 201, `${push.got.length}: ${got.wrong.join('; ')}`);
  check('of the same size as the test, and with nothing of Alice in it', got.size === push.got[0].size && !got.plain.includes('Alice') && !JSON.stringify([got.headers, got.claims]).match(/alice|bob/i) && got.claims.exp % 3600 === 0, `${got.size} bytes, ${JSON.stringify(got.claims)}`);
  check('the button cannot repeat it at once', await alice.isHidden('#b-wake'));
  bob = await newTab(bctx, 'bob');
  await bob.evaluate(() => new Promise((ok) => { const r = indexedDB.open('ephem-wake'); r.onsuccess = () => { const s = r.result.transaction('me', 'readwrite').objectStore('me'); const g = s.get('me'); g.onsuccess = () => { s.put({ ...g.result, names: true }, 'me').onsuccess = () => { r.result.close(); ok(); }; }; }; }));
  check('Bob\'s device: “Alice wants to talk”', (await deliver(bob, got.plain))[0].title === 'Alice wants to talk');
  await torReady(bob, 'bob');
  t = Date.now();
  await signInAgain(bob);
  await toChats(bob);
  await bob.locator('#chats li', { hasText: 'Alice' }).first().click({ timeout: T });
  check('Bob opens Ephem and has the message', await msgWith(bob, 'them', 'are you there?').waitFor({ timeout: T }).then(() => true, () => false), secs(t));
  check('it was not notified again meanwhile', push.got.length === 2);

  // ---- a phone that stops the browser in the middle of a chat: the button ----
  await alice.evaluate(async () => { const now = Date.now.bind(Date); Date.now = () => now() + 11 * 60_000; });
  // Not closed (that says goodbye and ends the chat) but gone, as when a phone stops the browser.
  (await bctx.newCDPSession(bob)).send('Page.crash').catch(() => {});
  await bob.waitForEvent('crash');
  await alice.click('#b-info');
  await alice.click('#b-drop');
  check('Bob\'s tab is gone: Alice can notify him', await alice.waitForSelector('#b-wake:not([hidden])', { timeout: T }).then(() => true, () => false));
  push.answer = 429;
  await alice.click('#b-wake');
  check('a service that refuses: said so', await line(alice, 'Bob could not be notified'), String(push.got.at(-1).status));
  push.answer = 201;
  push.now.get(bctx).dead = true;
  await alice.evaluate(() => { document.querySelector('#b-wake').hidden = false; });
  await alice.click('#b-wake');
  check('a dead address: said so, and forgotten', await line(alice, 'can no longer be notified') && await knows(alice) === 0, String(push.got.at(-1).status));

  // ---- only push services ----
  const refused = await alice.evaluate(async () => {
    const out = [];
    for (const [h, p] of [['example.org', '/x'], ['127.0.0.1', '/x'], ['fcm.googleapis.com:80', '/x'], ['fcm.googleapis.com', '/a\r\nX: y'], ['fcm.googleapis.com', '/a b']]) {
      try { await globalThis.ephemChannel.wake(h, p, 'vapid', new Uint8Array(1), new Uint8Array()); out.push('sent'); } catch (e) { out.push(/not the address/.test(e?.message || e) ? 'refused' : `other: ${e?.message || e}`); }
    }
    return out;
  });
  check('the Tor part posts to push services only', refused.every((x) => x === 'refused'), refused.join(', '));
  const bad = unexpected(problems);
  check('no page errors or CSP violations', !bad.length, bad.slice(0, 5).join(' | '));
} catch (e) {
  check('flow completed', false, e.stack.split('\n').filter((l) => /Timeout|waiting|e2e_tor_wake|Error/.test(l)).join(' ').slice(0, 500));
}
if (results.some((r) => !r.ok) || process.env.LOGS) dumpLogs(80);
await Promise.all(browsers.map((b) => b.close()));
srv.close();
server.close();
finish();
