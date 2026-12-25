// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright 2026 Anton (darkcite)
// "Your computer answers for you" (docs/P2P-CHAT.md §7.7), in the offline lab: a computer and a
// phone with one identity, and Bob.
//
//   answers: the computer is switched to answer; Bob chats with it; the phone signs in and has the
//     chat and the contact; it writes, edits, reacts, deletes, sets the timer; photos and files
//     both ways; the phone sleeps while Bob writes, and has it when it is back; it leaves the chat.
//   address: an invite from the phone leads to the phone while the computer answers; the computer
//     goes away and the phone answers itself; the computer comes back and answers again; a second
//     device cannot be switched to answer; either device
//     knows where both can be woken.
//
// Usage: node e2e_tor_device.mjs [answers|address]. Needs `lab.sh up` and `./build.sh`.
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import { check, finish, launch, msgWith, openCode, PASS, problems, results, toChats, toHome, toSettings, watch } from '../e2e_lib.mjs';
import { PushService } from '../wake_lib.mjs';
import { T, connected, dumpLogs, record, serveTor, torContext, torReady, unexpected } from './tor_env.mjs';

const only = process.argv[2];
const srv = await serveTor(null, true);
const push = new PushService();
const base = `http://127.0.0.1:${srv.address().port}/app`;
const browsers = [];
const is = (p, f, arg, timeout = T) => p.waitForFunction(f, arg, { timeout }).then(() => true, () => false);
const secs = (t) => `${((Date.now() - t) / 1000).toFixed(1)} s`;

async function newTab(ctx, who) {
  const p = await ctx.newPage();
  watch(p, who);
  record(p, who);
  p.on('dialog', (d) => d.accept());
  await p.goto(`${base}/tor.html`);
  return p;
}
async function open(who, phone = false) {
  const b = await launch(['--use-fake-device-for-media-stream']);
  browsers.push(b);
  const ctx = await b.newContext({ acceptDownloads: true, permissions: ['microphone', 'notifications'], ...(phone ? { viewport: { width: 390, height: 800 } } : {}) });
  await push.attach(ctx);
  return newTab(await torContext(ctx, { push: { host: push.host, root: '' } }), who);
}
/** Saves a new identity; its key file as text. */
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
async function signIn(p, key) {
  await toSettings(p);
  await p.click('#b-id-load');
  await p.fill('#t-keyin', key);
  await p.fill('#i-pass-in', PASS);
  await p.click('#b-id-do-load');
  await is(p, () => !document.querySelector('#devices').hidden, null, 30_000);
}
/** Signs in again after a reload, with the identity remembered on the device. */
async function signInAgain(p) {
  await toSettings(p);
  await p.locator('#slots button', { hasText: 'Sign in' }).first().click();
  await p.fill('#slots input[type=password]', PASS);
  await p.locator('#slots button', { hasText: 'Sign in' }).first().click();
  await is(p, () => !document.querySelector('#devices').hidden, null, 30_000);
}
const state = (p, re, timeout = T) => is(p, (r) => new RegExp(r).test(document.querySelector('#dev-state').textContent), re, timeout);
async function answer(p) {
  await toSettings(p);
  await p.click('#c-home');
  return state(p, 'This device answers', 150_000);
}
const linked = (p) => state(p, 'Connected to your other device');
async function invite(from, to) {
  await toHome(from);
  await from.click('#b-invite');
  await is(from, () => document.querySelector('#v-code .link')?.value.includes('#t='), null, 15_000);
  await openCode(to);
  await to.fill('#t-code', await from.inputValue('#v-code .link'));
  await to.click('#b-apply');
}
const say = async (p, t) => { await p.fill('#t-msg', t); await p.click('#b-send'); };
const got = (p, t, side = 'them', timeout = T) => msgWith(p, side, t).waitFor({ timeout }).then(() => true, () => false);
/** Opens the chat with `name` from the list; `own`: one of this device, not the other one's (💻). */
async function chatWith(p, name, timeout = T, own = false) {
  await toChats(p);
  const row = p.locator('#chats li', { hasText: name, ...(own ? { hasNotText: '💻' } : {}) }).first();
  const ok = await row.waitFor({ timeout }).then(() => true, () => false);
  if (ok) await row.click();
  return ok;
}
const menu = async (p, li, what) => { await li.click(); await li.locator('.acts button', { hasText: what }).first().click(); };
const picture = async (p) => Buffer.from(await p.evaluate(() => {
  const cv = Object.assign(document.createElement('canvas'), { width: 900, height: 600 });
  const g = cv.getContext('2d');
  for (let i = 0; i < 2000; i++) { g.fillStyle = `hsl(${(i * 47) % 360} 70% 50%)`; g.fillRect((i * 97) % 900, (i * 61) % 600, 40, 30); }
  return cv.toDataURL('image/jpeg', 0.9).split(',')[1];
}), 'base64');
async function sendFile(p, name, buffer, mimeType = 'application/octet-stream') {
  await p.setInputFiles('#i-files', [{ name, mimeType, buffer }]);
  await is(p, () => document.querySelector('#tray li') && !/Preparing/.test(document.querySelector('#tray').textContent), null, 20_000);
  await p.click('#b-send');
}
const photos = (p, side, n = 1) => is(p, ([s, k]) => [...document.querySelectorAll(`#log li.${s} .file img`)].filter((i) => i.complete && i.naturalWidth).length === k, [side, n]);

async function answers() {
  let [pc, phone, bob] = await Promise.all([open('pc'), open('phone', true), open('bob')]);
  const key = await save(pc, 'Me');
  await save(bob, 'Bob');
  await Promise.all([torReady(pc, 'pc'), torReady(bob, 'bob'), torReady(phone, 'phone')]);
  let t = Date.now();
  check('a computer is switched to answer', await answer(pc), secs(t));
  await invite(pc, bob);
  await Promise.all([connected(pc), connected(bob)]);
  await Promise.all([pc.click('#b-save-contact'), bob.click('#b-save-contact')]);
  await say(bob, 'hello computer');
  check('Bob chats with the computer', await got(pc, 'hello computer'));

  t = Date.now();
  await signIn(phone, key);
  check('the phone finds the computer', await linked(phone), secs(t));
  check('and has the chat', await chatWith(phone, 'Bob', 30_000) && await got(phone, 'hello computer', 'them', 20_000));
  check('its contact came along', await is(phone, () => /Bob/.test(document.querySelector('#chat-slot #peer').textContent)), await phone.textContent('#chat-slot #peer'));

  t = Date.now();
  await say(phone, 'from the phone');
  check('a message from the phone reaches Bob', await got(bob, 'from the phone'), secs(t));
  check('it is in the chat on the phone, once', await is(phone, () => document.querySelector('#log li.me') && !document.querySelector('#log li.waiting'), null, 10_000) && await phone.locator('#log li', { hasText: 'from the phone' }).count() === 1);
  check('and on the computer', await got(pc, 'from the phone', 'me', 5_000));
  check('the phone sees it delivered', await is(phone, () => /✓/.test(document.querySelector('#log li.me .tick')?.textContent), null, 20_000));

  await say(bob, 'and back');
  check('Bob\'s answer is on the phone', await got(phone, 'and back'));
  check('Bob sees it read', await is(bob, () => [...document.querySelectorAll('#log li.me .tick')].at(-1)?.textContent === '✓✓', null, 30_000));
  await menu(phone, msgWith(phone, 'me', 'from the phone'), 'Edit');
  await say(phone, 'from my phone');
  check('an edit on the phone reaches Bob', await got(bob, 'from my phone'));
  await menu(phone, msgWith(phone, 'them', 'and back'), 'React');
  await phone.locator('#log .picker button').first().click();
  check('a reaction too', await is(bob, () => [...document.querySelectorAll('#log li.me .reacts')].some((r) => r.textContent.includes('👍'))));
  await menu(bob, msgWith(bob, 'them', 'from my phone'), 'React');
  await bob.locator('#log .picker button').nth(1).click();
  check('Bob\'s reaction is on the phone', await is(phone, () => [...document.querySelectorAll('#log li.me .reacts')].some((r) => r.textContent.includes('❤️'))));
  await menu(phone, msgWith(phone, 'them', 'and back'), 'Reply');
  await say(phone, 'an answer');
  check('a reply quotes the message', await is(bob, () => /and back/.test(document.querySelector('#log li.them .quote')?.textContent)));
  await say(phone, 'a slip');
  await got(bob, 'a slip');
  await is(phone, () => !document.querySelector('#log li.waiting')); // the message itself, not its waiting line
  await menu(phone, msgWith(phone, 'me', 'a slip'), 'Delete');
  check('a message deleted on the phone is deleted for Bob', await is(bob, () => ![...document.querySelectorAll('#log li')].some((l) => l.textContent.includes('a slip'))));
  await say(pc, 'from the computer');
  check('what is written on the computer is on the phone', await got(phone, 'from the computer', 'me'));

  const jpg = await picture(bob);
  t = Date.now();
  await sendFile(bob, 'x.jpg', jpg, 'image/jpeg');
  check('Bob\'s photo is shown on the phone', await photos(phone, 'them'), secs(t));
  t = Date.now();
  await sendFile(phone, 'y.jpg', jpg, 'image/jpeg');
  check('a photo from the phone is shown to Bob', await photos(bob, 'them'), secs(t));
  check('and on the computer', await photos(pc, 'me'));
  for (const [from, to, who] of [[phone, bob, 'the phone reaches Bob'], [bob, phone, 'Bob reaches the phone']]) {
    t = Date.now();
    await from.click('#b-voice');
    await from.waitForSelector('#rec:not([hidden])');
    await from.waitForTimeout(1500);
    await from.click('#b-rec-send');
    check(`a voice message from ${who}`, await is(to, () => document.querySelector('#log li.them .voice')), secs(t));
  }
  const doc = crypto.randomBytes(700_123);
  await sendFile(bob, 'doc.bin', doc);
  await got(phone, 'doc.bin');
  t = Date.now();
  const saved = phone.waitForEvent('download', { timeout: T }).catch(() => null);
  await phone.locator('#log li.them', { hasText: 'doc.bin' }).locator('button', { hasText: 'Download' }).click();
  const d = await saved;
  check('a file from Bob is saved on the phone, whole', !!d && fs.readFileSync(await d.path()).equals(doc), secs(t));

  // The phone sleeps: its tab is gone.
  const ctx = phone.context();
  await phone.close();
  await say(bob, 'while you sleep');
  check('Bob\'s message is delivered while the phone is away', await is(bob, () => [...document.querySelectorAll('#log li.me .tick')].at(-1)?.textContent.startsWith('✓'), null, 30_000));
  phone = await newTab(ctx, 'phone');
  await torReady(phone, 'phone');
  t = Date.now();
  await signInAgain(phone);
  check('the phone is back', await linked(phone), secs(t));
  check('and has what came meanwhile', await chatWith(phone, 'Bob', 30_000) && await got(phone, 'while you sleep', 'them', 20_000));
  const order = (p) => p.evaluate(() => [...document.querySelectorAll('#log li[data-key]')].map((l) => l.dataset.key).join(' '));
  check('both show the same messages in the same order', await order(phone) === await order(pc));

  await phone.selectOption('#s-chat-ttl', '5');
  await is(bob, () => document.querySelector('#s-chat-ttl').value === '5');
  await say(phone, 'gone soon');
  await got(bob, 'gone soon');
  check('a self-destruct timer set on the phone holds everywhere', (await Promise.all([phone, pc, bob].map((p) => is(p, () => ![...document.querySelectorAll('#log li')].some((l) => l.textContent.includes('gone soon')), null, 60_000)))).every(Boolean));
  await phone.click('#b-leave');
  check('leaving on the phone ends the chat for Bob and on the computer', (await Promise.all([bob, pc].map((p) => p.waitForSelector('#v-note:not([hidden])', { timeout: T }).then(() => true, () => false)))).every(Boolean));
  // Called again, from the phone's contacts.
  await phone.click('#b-again');
  t = Date.now();
  await toChats(phone);
  await phone.locator('#contacts li', { hasText: 'Bob' }).locator('button', { hasText: 'Connect' }).click();
  check('a contact called on the phone is called by the computer', await is(phone, () => document.querySelector('#chat-slot #v-chat:not([hidden])') && document.querySelector('#status').textContent === 'connected') && await say(phone, 'me again').then(() => got(bob, 'me again')), secs(t));
}

async function address() {
  let [pc, phone, bob, carol] = await Promise.all([open('pc'), open('phone', true), open('bob'), open('carol')]);
  const key = await save(pc, 'Me');
  await Promise.all([save(bob, 'Bob'), save(carol, 'Carol')]);
  await Promise.all([torReady(pc, 'pc'), torReady(bob, 'bob'), torReady(phone, 'phone'), torReady(carol, 'carol')]);
  await answer(pc);
  await invite(pc, bob);
  await Promise.all([connected(pc), connected(bob)]);
  await Promise.all([pc.click('#b-save-contact'), bob.click('#b-save-contact')]);
  await signIn(phone, key);
  await linked(phone);
  await toSettings(phone);
  await phone.click('#c-home');
  check('a second device cannot answer too', await is(phone, () => /answers already/.test(document.querySelector('#error').textContent)) && !await phone.isChecked('#c-home'));

  let t = Date.now();
  await invite(phone, carol);
  const ok = await Promise.all([connected(phone), connected(carol)]).then(() => true, () => false);
  check('an invite from the phone connects to the phone', ok && await say(carol, 'hi phone').then(() => got(phone, 'hi phone')), secs(t));
  check('the computer has no part in it', await pc.locator('#chats li', { hasText: 'Carol' }).count() === 0);
  await phone.click('#b-save-contact');
  await carol.click('#b-save-contact');
  await phone.waitForTimeout(3000);

  // The computer goes away: the phone answers.
  await bob.click('#b-leave');
  const ctx = pc.context();
  await pc.close();
  t = Date.now();
  check('without the computer the phone answers itself', (await toSettings(phone), await state(phone, 'not reachable', 150_000)), secs(t));
  t = Date.now();
  await bob.click('#b-again');
  await toChats(bob);
  await bob.locator('#contacts li', { hasText: 'Me' }).locator('button', { hasText: 'Connect' }).click();
  await say(bob, 'who is there');
  check('Bob reaches the phone', await chatWith(phone, 'Bob', 2 * T, true) && await got(phone, 'who is there'), secs(t));

  // The computer comes back, and answers again.
  pc = await newTab(ctx, 'pc');
  await torReady(pc, 'pc');
  t = Date.now();
  await signInAgain(pc);
  check('the phone finds the computer again', (await toSettings(phone), await linked(phone)), secs(t));
  check('the chats of the phone go on', await chatWith(phone, 'Carol') && await say(phone, 'still here').then(() => got(carol, 'still here')));
  await carol.click('#b-leave');
  await carol.click('#b-again');
  t = Date.now();
  await toChats(carol);
  await carol.locator('#contacts li', { hasText: 'Me' }).locator('button', { hasText: 'Connect' }).click();
  await say(carol, 'hello again');
  check('Carol, met by the phone\'s own invite, now reaches the computer', await chatWith(pc, 'Carol', 2 * T) && await got(pc, 'hello again'), secs(t));
  check('and the phone shows it', await is(phone, () => [...document.querySelectorAll('#chats li')].some((l) => /💻/.test(l.textContent) && /Carol/.test(l.textContent))));

  // Ephem is reloaded on the computer: its chats are gone, and the phone says so.
  await toChats(phone);
  await phone.locator('#chats li', { hasText: '💻' }).filter({ hasText: 'Carol' }).click();
  check('Carol\'s chat is still open there', await phone.isVisible('#chat-slot #v-chat'));
  await pc.reload();
  await torReady(pc, 'pc');
  await signInAgain(pc);
  check('a reload on the computer ends its chats on the phone', await is(phone, () => /restarted on your other device/.test(document.querySelector('#chat-slot #note-text')?.textContent)));

  // Waking (§30): either device knows where both can be woken; a contact removed on a device cannot
  // wake that one any more.
  await Promise.all([toSettings(pc), toSettings(phone)]);
  check('the phone is linked to it again', await linked(phone));
  await is(pc, () => !!navigator.serviceWorker.controller, null, 30_000);
  await pc.click('#c-wake');
  const known = async (p) => Object.values(JSON.parse(await p.evaluate(async () => (await import('./wake.js')).section()) || '{}').own || {}).map((o) => o.e || '').join();
  const until = async (f) => { for (let i = 0; i < 300; i++) { if (await f()) return true; await new Promise((ok) => setTimeout(ok, 100)); } return false; };
  const path = () => push.now.get(pc.context())?.path;
  check('the phone knows where the computer can be woken', await until(async () => path() && (await known(phone)).endsWith(path())), `${await pc.textContent('#wake-state')} / ${await known(phone)}`);
  const before = path();
  await toChats(pc);
  await pc.locator('#contacts li', { hasText: 'Carol' }).click();
  await pc.click('#b-p-remove');
  check('Carol, removed on the computer, cannot wake it any more: its address changes', await until(() => path() !== before) && push.subs.get(before).dead === true);
  check('and the phone knows the new one', await until(async () => (await known(phone)).endsWith(path())));
  await toSettings(phone);
  await phone.uncheck('#c-other');
  check('without the other device, the phone is on its own', await state(phone, 'No other device'));
}

try {
  if (only !== 'address') await answers();
  if (only !== 'answers') await address();
  const bad = unexpected(problems);
  check('no page errors or CSP violations', !bad.length, bad.slice(0, 5).join(' | '));
} catch (e) {
  check('flow completed', false, e.stack.split('\n').filter((l) => /Timeout|waiting|e2e_tor_device|Error/.test(l)).join(' ').slice(0, 500));
}
if (results.some((r) => !r.ok) || process.env.LOGS) dumpLogs(120);
await Promise.all(browsers.map((b) => b.close()));
srv.close();
finish();
