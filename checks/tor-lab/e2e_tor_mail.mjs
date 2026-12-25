// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright 2026 Anton (darkcite)
// Messages left at public relays for a contact who is away (docs/P2P-CHAT.md §34), in the offline
// lab: Alice and Bob turn it on, chat and save each other; Bob closes Ephem; Alice writes and closes
// hers too; Bob finds the message at a stand-in Nostr relay, which checks every event with code of
// its own. Then a message that also arrives in the chat is shown once, and turning it off ends it.
//
// Usage: node e2e_tor_mail.mjs. Needs `lab.sh up` and `./build.sh`.
import * as fs from 'node:fs';
import { check, finish, launch, openCode, PASS, problems, toChats, toHome, toSettings, watch } from '../e2e_lib.mjs';
import { T, connected, dumpLogs, nostrStandIn, record, serveTor, torContext, torReady, unexpected } from './tor_env.mjs';
import { signInFile, signInSlot } from './ui_tor_lib.mjs';

const EDITS = 17;
const srv = await serveTor();
const base = `http://127.0.0.1:${srv.address().port}/app`;
const relay = await nostrStandIn({ awayMs: 3000, lookMs: 5000 });
const browsers = [];
const is = (p, f, arg, timeout = T) => p.waitForFunction(f, arg, { timeout }).then(() => true, () => false);
const until = async (f, ms = 60_000) => {
  for (const t0 = Date.now(); Date.now() - t0 < ms; await new Promise((r) => setTimeout(r, 200))) if (f()) return true;
  return false;
};
const letters = () => relay.got.filter((e) => e.kind === 8437);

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
  return newTab(await torContext(await b.newContext({ acceptDownloads: true }), { relays: relay.cfg }), who);
}
async function save(p, nick) {
  await toSettings(p);
  await p.click('#c-mail');
  const refused = await is(p, () => /saved identity/.test(document.querySelector('#mail-state').textContent) && !document.querySelector('#c-mail').checked, null, 5000);
  await p.fill('#i-nick', nick);
  await p.dispatchEvent('#i-nick', 'change');
  await p.click('#b-id-save');
  await p.fill('#i-label', nick);
  await p.fill('#i-pass', PASS);
  await p.fill('#i-pass2', PASS);
  await p.setChecked('#c-remember', true);
  await Promise.all([p.waitForEvent('download'), p.click('#b-id-do-save')]);
  await is(p, () => document.querySelectorAll('#slots li').length > 0, null, 10_000);
  await p.click('#c-mail');
  return refused && is(p, () => /^On\./.test(document.querySelector('#mail-state').textContent) && document.querySelector('#c-mail').checked, null, 10_000);
}
const say = async (p, t) => { await p.fill('#t-msg', t); await p.click('#b-send'); };
const call = async (p, name, button = 'Connect') => {
  await toChats(p);
  await p.locator('#contacts li', { hasText: name }).locator('button', { hasText: button }).click();
};
const posted = (p, t) => is(p, (x) => [...document.querySelectorAll('#log li.me')].some((l) => l.querySelector('.body').textContent === x && l.querySelector('.tick').textContent === '📮'), t, 90_000);
const shows = (p, t) => p.evaluate((x) => [...document.querySelectorAll('#log li.them .body')].filter((b) => b.textContent === x).length, t);
const act = async (p, t, what) => {
  await p.locator('#log li.me', { hasText: t }).locator('.body').click();
  await p.locator('#log .acts button', { hasText: what }).click();
};
const back = async (ctx, who, label) => {
  const p = await newTab(ctx, who);
  await signInSlot(p, label);
  await torReady(p, who);
  return p;
};

try {
  let [alice, bob] = await Promise.all([open('alice'), open('bob')]);
  const [a, b] = await Promise.all([save(alice, 'Alice'), save(bob, 'Bob')]);
  check('refused for a temporary identity, on for a remembered one', a && b);
  await Promise.all([torReady(alice, 'alice'), torReady(bob, 'bob')]);
  await toHome(alice);
  await alice.click('#b-invite');
  await is(alice, () => document.querySelector('#v-code .link')?.value.includes('#t='), null, 15_000);
  await openCode(bob);
  await bob.fill('#t-code', await alice.inputValue('#v-code .link'));
  await bob.click('#b-apply');
  await Promise.all([connected(alice), connected(bob)]);
  await Promise.all([alice.click('#b-save-contact'), bob.click('#b-save-contact')]);
  await say(alice, 'hello');
  await is(bob, () => /hello/.test(document.querySelector('#log').textContent));
  await bob.waitForTimeout(3000);
  check('while both are there, nothing goes to the relay', letters().length === 0, `${letters().length}`);

  // ---- a stranger with Bob's handle (24 bits: easily made) but another key ----
  await alice.evaluate(async () => {
    const m = await import('./mail.js');
    const { handle } = document.querySelector('#peer').dataset;
    const stranger = { open: true, peerHex: '5'.repeat(64), msgs: new Map(), $: () => ({ dataset: { handle } }) };
    m.heard(stranger, new TextEncoder().encode(JSON.stringify({ d: 'AAAAAAAA', k: 'B'.repeat(43) })));
  });

  // ---- Bob goes, Alice writes and goes too ----
  const [actx, bctx] = [alice.context(), bob.context()];
  await bob.close();
  await alice.click('#b-again', { timeout: 60_000 }); // Bob said goodbye: that chat is over
  await call(alice, 'Bob');
  await say(alice, 'one');
  check('Bob is gone: what Alice writes is left for him, and not for a stranger who imitates his handle', await posted(alice, 'one') && letters().length === 1, `${letters().length} letters`);
  await say(alice, 'two, a longer one');
  await posted(alice, 'two, a longer one');
  check('she is told that she can close the tab', await is(alice, () => /You can close this tab/.test(document.querySelector('#log').textContent), null, 5000));
  const [x, y] = letters();
  check('each from another stranger, of one size, expiring, valid', letters().length === 2 && !relay.bad.length && x.pubkey !== y.pubkey && x.content.length === y.content.length && x.tags[0][0] === 'expiration' && Number(x.tags[0][1]) - x.created_at === 14 * 86400, `${JSON.stringify(x).length} bytes`);
  check('nothing readable, no names', !/alice|bob|longer/i.test(JSON.stringify(letters())));
  await say(alice, 'thre');
  await posted(alice, 'thre');
  await act(alice, 'thre', 'Edit');
  await alice.fill('#t-msg', 'an edited one');
  await alice.click('#b-send');
  await posted(alice, 'an edited one');
  // More in a row than are looked for past the last one read (WINDOW, app/mail.js).
  for (let i = 2, was = 'an edited one'; i <= EDITS; i++) {
    const text = i === EDITS ? 'edited twice' : `version ${i} of it`;
    await act(alice, was, 'Edit');
    await alice.fill('#t-msg', text);
    await alice.click('#b-send');
    await posted(alice, text);
    was = text;
  }
  await say(alice, 'a mistake');
  await posted(alice, 'a mistake');
  await act(alice, 'a mistake', 'Delete for everyone');
  const sent = 2 + 1 + EDITS + 2;
  check('every edit and the deletion are letters of their own; the earlier ones stay until he has read them, so he never looks into a gap', await until(() => letters().length === sent && relay.kept.size === sent), `${letters().length} sent, ${relay.kept.size} kept`);
  await alice.close();

  bob = await back(bctx, 'bob', 'Bob');
  await toChats(bob);
  const t0 = Date.now();
  check('Bob opens Ephem, Alice is not there: “3 messages left for you”', await is(bob, () => /3 messages left for you/.test(document.querySelector('#contacts')?.textContent), null, 90_000), `${Date.now() - t0} ms`);
  const ask = relay.asked.at(-1);
  check('the relay is asked for a round number of names', ask.authors.length % 64 === 0 && new Set(ask.authors).size === ask.authors.length, `${ask.authors.length}`);
  await toSettings(bob);
  check('Settings say which relays answered', /1 of 2 relays answered/.test(await bob.textContent('#mail-state')), await bob.textContent('#mail-state'));
  await bob.reload();
  await signInSlot(bob, 'Bob');
  await torReady(bob, 'bob');
  await toChats(bob);
  check('not read yet: they are found again after a reload', await is(bob, () => /3 messages left for you/.test(document.querySelector('#contacts')?.textContent), null, 90_000));
  await call(bob, 'Alice', 'Read now');
  check('he reads them, in order, edited and without the deleted one, and nothing is reported missing', await is(bob, () => [...document.querySelectorAll('#log li.them .body')].map((e) => e.textContent).join('|') === 'one|two, a longer one|edited twice', null, 5000) && !/did not arrive/.test(await bob.textContent('#log')), await bob.textContent('#log'));
  check('then they are deleted at the relay', await until(() => relay.kept.size === 0), `${relay.kept.size} left`);

  // ---- Bob answers the same way; Alice comes back while he waits ----
  await say(bob, 'three');
  check('his answer is left for her', await posted(bob, 'three'));
  await say(bob, 'typo');
  await posted(bob, 'typo');
  alice = await back(actx, 'alice', 'Alice');
  await toChats(alice);
  const all = await is(alice, () => ['three', 'typo'].every((t) => [...document.querySelectorAll('#log li.them .body, #contacts .sub')].some((e) => e.textContent === t)), null, T);
  await alice.waitForTimeout(8000);
  check('Alice comes back while Bob\'s tab still calls: each message once', all && await shows(alice, 'three') === 1 && await shows(alice, 'typo') === 1, await alice.textContent('#log').catch(() => 'no chat'));
  check('and the relay keeps none', await until(() => relay.kept.size === 0), `${relay.kept.size} left`);

  // ---- the downloaded key file has no keys of letters ----
  await toSettings(alice);
  const [dl] = await Promise.all([alice.waitForEvent('download'), alice.evaluate(() => document.querySelector('#b-backup').click())]);
  const other = await open('other device');
  await signInFile(other, fs.readFileSync(await dl.path()), 'Alice');
  await toSettings(other);
  check('the key file carries none of it: off on another device', !(await other.isChecked('#c-mail')));
  await other.close();

  // ---- Alice turns it off ----
  await alice.click('#c-mail');
  await bob.waitForTimeout(3000);
  await alice.close();
  const n = letters().length;
  await bob.click('#b-again', { timeout: 60_000 });
  await call(bob, 'Alice');
  await say(bob, 'five');
  await bob.waitForTimeout(10_000);
  check('Alice turned it off: nothing is left for her any more', letters().length === n, `${letters().length - n}`);
  const bad = unexpected(problems);
  check('no page errors or CSP violations', bad.length === 0, bad.join(' | '));
} catch (e) {
  dumpLogs();
  check('finished', false, String(e?.stack || e).split('\n').slice(0, 4).join(' '));
} finally {
  for (const b of browsers) await b.close().catch(() => {});
  srv.close();
  relay.server.close();
}
finish();
