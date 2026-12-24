// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright 2026 Anton (darkcite)
// Reaching people more easily (docs/P2P-CHAT.md §13.5, §13.6, §28.7), in the offline lab:
//
//   contacts: Alice and Bob meet in DIRECT mode and save each other → both open Tor mode → each
//     sees the other online → Bob is away: Alice sees that, calls and writes (edits one, deletes
//     one) → Bob comes back and gets exactly those messages → both call at the same moment, both
//     having written: one chat, both messages.
//   direct: no direct path exists → both tap Continue through Tor → a chat with the same safety
//     code on both sides → the stream drops and comes back; and a connected direct chat whose path
//     is lost goes on through Tor with its messages.
//
// Usage: node e2e_tor_reach.mjs [contacts|direct]. Needs `lab.sh up` and `./build.sh`.
import { check, connect, finish, launch, msgWith, PASS, problems, results, toChats, toHome, toSettings, watch } from '../e2e_lib.mjs';
import { T, dumpLogs, record, serveTor, torContext, torReady, unexpected } from './tor_env.mjs';

const only = process.argv[2];
const srv = await serveTor();
const base = `http://127.0.0.1:${srv.address().port}/app`;
const browsers = [];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const text = (p, s) => p.textContent(s, { timeout: 5_000 }).catch(() => '(not there)');
const is = (p, f, arg, timeout = T) => p.waitForFunction(f, arg, { timeout }).then(() => true, () => false);

/** While `globalThis.noPath` is set, ICE gets unreachable candidates only: no direct path. */
function blockIce() {
  const real = RTCPeerConnection.prototype.setRemoteDescription;
  RTCPeerConnection.prototype.setRemoteDescription = function (d) {
    if (!globalThis.noPath) return real.call(this, d);
    const sdp = d.sdp.replace(/^(a=candidate:\S+ \d \S+ \d+) \S+ \d+/gm, '$1 192.0.2.77 9');
    return real.call(this, { type: d.type, sdp });
  };
}

async function open(who, page) {
  const b = await launch();
  browsers.push(b);
  const ctx = await torContext(await b.newContext({ acceptDownloads: true }));
  await ctx.addInitScript(blockIce);
  return newTab(ctx, who, page);
}
async function newTab(ctx, who, page) {
  const p = await ctx.newPage();
  watch(p, who);
  record(p, who);
  p.on('dialog', (d) => d.accept());
  await p.goto(`${base}/${page}`);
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
  if (!(await p.isChecked('#c-remember'))) await p.check('#c-remember');
  await Promise.all([p.waitForEvent('download'), p.click('#b-id-do-save')]);
}
/** The identity remembered on this device, in a fresh page. */
async function signIn(p) {
  await toSettings(p);
  await p.click('#b-id-load').catch(() => {});
  const li = p.locator('#slots li').first();
  await li.locator('button', { hasText: 'Sign in' }).click();
  if (await li.locator('input').isVisible()) {
    await li.locator('input').fill(PASS);
    await li.locator('button', { hasText: 'Sign in' }).click();
  }
  await is(p, () => /signed in|Tor/.test(document.querySelector('#status').textContent), null, 20_000);
}
const row = (p, name) => p.locator('#contacts li', { hasText: name });
const call = async (p, name) => { await toChats(p); await row(p, name).locator('button', { hasText: 'Connect' }).click(); };
const say = async (p, t) => { await p.fill('#t-msg', t); await p.click('#b-send'); };
const got = (p, cls, t) => msgWith(p, cls, t).waitFor({ timeout: T }).then(() => true, () => false);
const ticked = (p, t) => is(p, (x) => [...document.querySelectorAll('#log li.me')].some((l) => l.querySelector('.body').textContent === x && /✓/.test(l.querySelector('.tick').textContent)), t);
const look = async (p, name, want, ms = T) => {
  for (const t0 = Date.now(); Date.now() - t0 < ms; await sleep(3_000)) {
    await p.evaluate(() => globalThis.ephemLookAtContacts());
    const s = await row(p, name).locator('.sub').textContent().catch(() => '');
    if (want.test(s)) return s;
  }
  return row(p, name).locator('.sub').textContent().catch(() => '(no row)');
};
/** The message menu's `label` on our message `t`. */
const act = async (p, t, label) => { await msgWith(p, 'me', t).click(); await msgWith(p, 'me', t).locator('.acts button', { hasText: label }).click(); };

async function contacts() {
  let [a, b] = await Promise.all([open('alice', 'index.html'), open('bob', 'index.html')]);
  await Promise.all([save(a, 'Alice'), save(b, 'Bob')]);
  await connect(a, b);
  for (const p of [a, b]) await p.waitForSelector('#v-chat:not([hidden])');
  await a.click('#b-save-contact');
  await b.click('#b-save-contact');
  await sleep(1_500); // the addresses cross, both key files are saved
  await a.click('#b-leave');
  await b.waitForSelector('#v-note:not([hidden])');
  await a.click('#b-again');
  await toChats(a);
  await row(a, 'Bob').locator('b').click();
  check('direct mode: the contact\'s pane says that Tor mode needs no code', await a.isVisible('#p-tor'));

  const [ca, cb] = [a.context(), b.context()];
  await Promise.all([a.close(), b.close()]);
  [a, b] = await Promise.all([newTab(ca, 'alice', 'tor.html'), newTab(cb, 'bob', 'tor.html')]);
  await Promise.all([signIn(a), signIn(b)]);
  await toChats(a);
  check('Tor mode: contacts made in direct mode offer Connect', await row(a, 'Bob').locator('button', { hasText: 'Connect' }).isVisible() && await toChats(b).then(() => row(b, 'Alice').locator('button', { hasText: 'Connect' }).isVisible()));
  await Promise.all([torReady(a, 'alice'), torReady(b, 'bob')]);
  let s = await look(a, 'Bob', /^Online$/);
  check('Bob is shown online', s === 'Online' && await row(a, 'Bob').evaluate((e) => e.classList.contains('ok')), s);
  await toSettings(a);
  await a.uncheck('#c-reach');
  await toChats(a);
  s = await row(a, 'Bob').locator('.sub').textContent();
  check('the setting off: nothing is shown or looked up', s === 'Connect through Tor', s);
  await toSettings(a);
  await a.check('#c-reach');

  await b.close();
  await toChats(a);
  s = await look(a, 'Bob', /^Offline/);
  check('Bob away: shown offline', /^Offline/.test(s), s);
  await call(a, 'Bob');
  check('a call to someone away opens the chat at once', await a.isVisible('#f-send') && await a.isHidden('#sas') && await text(a, '#peer') === 'Bob', await text(a, '#peer'));
  await say(a, 'first while away');
  await say(a, 'secnd while away');
  await say(a, 'never mind');
  await act(a, 'secnd while away', 'Edit');
  await say(a, 'second while away');
  await act(a, 'never mind', 'Delete');
  check('the messages wait', (await a.locator('#log li.me .tick').allTextContents()).slice(0, 2).every((t) => t === '🕓'));
  check('the page says that he is not reachable yet', await is(a, () => /not reachable yet/.test(document.querySelector('#log').textContent) && /attempt/.test(document.querySelector('#peer-state').textContent)), await text(a, '#peer-state'));
  const t0 = Date.now();
  b = await newTab(cb, 'bob', 'tor.html');
  await signIn(b);
  await toHome(b);
  const all = await got(b, 'them', 'first while away') && await got(b, 'them', 'second while away');
  const seen = await b.locator('#log li.them .body').allTextContents();
  check('Bob is back: he gets them, edited and in order, without the deleted one', all && seen.join('|') === 'first while away|second while away', `${seen.join('|')} (${Math.round((Date.now() - t0) / 1000)} s after he opened Ephem)`);
  check('Alice sees them delivered', await ticked(a, 'first while away') && await ticked(a, 'second while away'));
  await say(b, 'I am back');
  check('and he can answer', await got(a, 'them', 'I am back'));
  await a.click('#b-leave');
  await b.waitForSelector('#v-note:not([hidden])', { timeout: T });
  for (const p of [a, b]) await p.click('#b-again');

  await Promise.all([toChats(a), toChats(b)]);
  await Promise.all([call(a, 'Bob'), call(b, 'Alice')]);
  await Promise.all([say(a, 'from Alice'), say(b, 'from Bob')]);
  check('both call at once: one chat, both messages arrive', await got(a, 'them', 'from Bob') && await got(b, 'them', 'from Alice'));
  check('and both are delivered', await ticked(a, 'from Alice') && await ticked(b, 'from Bob'));
  check('one chat on each side', await a.locator('#chats li').count() === 1 && await b.locator('#chats li').count() === 1, `${await a.locator('#chats li').count()} / ${await b.locator('#chats li').count()}`);
  await act(b, 'from Bob', 'Edit');
  await say(b, 'from Bob, edited');
  check('an edit after that reaches the right message', await got(a, 'them', 'from Bob, edited'));
}

async function direct() {
  const [a, b] = await Promise.all([open('dora', 'index.html'), open('emil', 'index.html')]);
  for (const p of [a, b]) await p.evaluate(() => { globalThis.noPath = true; });
  await connect(a, b);
  const t0 = Date.now();
  const offered = await Promise.all([[a, '#b-continue-tor:not([hidden])'], [b, '#slow-path:not([hidden])']].map(([p, s]) => p.waitForSelector(s, { timeout: 90_000 }).then(() => true, () => false)));
  check('no direct path: the inviter is told and offered Tor; so is the other, who keeps waiting', offered.every(Boolean) && await b.isVisible('#v-code'), `${await text(a, '#note-title')}, ${Math.round((Date.now() - t0) / 1000)} s`);
  for (const p of [a, b]) await p.evaluate(() => { globalThis.noPath = false; });
  await a.click('#b-continue-tor');
  check('one tapped: it waits, on the same screen', /Connecting through Tor/.test(await text(a, '#note-title')) && await text(a, '#b-again') === 'Cancel' && await a.isVisible('#v-note'), await text(a, '#note-text'));
  await b.click('#b-slow-tor');
  const up = await Promise.all([a, b].map((p) => p.waitForSelector('#v-chat:not([hidden])', { timeout: T }).then(() => true, () => false)));
  check('both tapped: the chat opens through Tor', up.every(Boolean) && /through Tor/.test(await text(a, '#log')), await text(a, '#log'));
  const [sa, sb] = [await text(a, '#sas-digits'), await text(b, '#sas-digits')];
  check('the same safety code on both sides', sa === sb && /^\d{3} \d{3}$/.test(sa), `${sa} / ${sb}`);
  await say(a, 'over Tor');
  check('messages pass', await got(b, 'them', 'over Tor'));
  await say(b, 'and back');
  check('both ways', await got(a, 'them', 'and back') && await ticked(b, 'and back'));
  await b.click('#b-info');
  check('the details say Tor', await text(b, '#diag-path') === 'through Tor', await text(b, '#diag-path'));
  await b.click('#b-drop');
  await say(a, 'sent while it was down');
  check('the stream drops and comes back by itself', await got(b, 'them', 'sent while it was down'));
  await a.click('#b-leave');
  await b.waitForSelector('#v-note:not([hidden])', { timeout: 60_000 }).catch(() => {});
  check('leaving is told to the peer', await b.isVisible('#v-note') && /left the chat/.test(await text(b, '#note-text')), await text(b, '#note-text'));
  await b.click('#b-again');

  await connect(a, b);
  for (const p of [a, b]) await p.waitForSelector('#v-chat:not([hidden])', { timeout: 60_000 });
  await say(a, 'direct');
  check('a direct chat', await got(b, 'them', 'direct') && await a.isHidden('#resume'));
  const code = await text(a, '#sas-digits');
  await a.click('#b-info');
  await a.click('#b-drop');
  for (const p of [a, b]) await p.waitForSelector('#resume:not([hidden])', { timeout: 90_000 });
  check('its path is lost: Tor is offered next to the reconnect code', await a.isVisible('#b-resume-tor') && await b.isVisible('#b-resume'));
  await say(a, 'written while cut off');
  await b.click('#b-resume-tor');
  await a.click('#b-resume-tor');
  check('both tapped: the message arrives through Tor', await got(b, 'them', 'written while cut off'));
  check('the chat is the same one', /direct/.test(await text(b, '#log')) && /Reconnected through Tor/.test(await text(b, '#log')) && await text(a, '#sas-digits') === code);
}

try {
  if (only !== 'direct') await contacts();
  if (only !== 'contacts') await direct();
  const bad = unexpected(problems);
  check('no page errors or CSP violations', !bad.length, bad.slice(0, 5).join(' | '));
} catch (e) {
  check('flow completed', false, e.stack.split('\n').filter((l) => /Timeout|waiting|e2e_tor_reach|Error/.test(l)).join(' ').slice(0, 500));
}
if (results.some((r) => !r.ok) || process.env.LOGS) dumpLogs(120);
await Promise.all(browsers.map((b) => b.close()));
srv.close();
finish();
