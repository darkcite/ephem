// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright 2026 Anton (darkcite)
// Calling a saved contact in direct mode without sending codes (docs/P2P-CHAT.md §35), against
// stand-ins for the four public relays: turning it on, calling, declining, no answer, hanging up,
// both calling at once, one relay or all of them down, a stranger's events, what the relays see.
//
// Usage: node checks/e2e_ring.mjs   (build first with ./build.sh)
import * as fs from 'node:fs';
import * as path from 'node:path';
import { check, connect, finish, launch, PASS, problems, ROOT, serve, toHome, toSettings, watch } from './e2e_lib.mjs';
import { nostrValid } from './tor-lab/tor_env.mjs';

const KIND = 28437;
const CALLS = ['nos.lol', 'relay.primal.net'], ANSWERS = ['nostr.mom', 'offchain.pub'];
const srv = await serve();
const base = `http://127.0.0.1:${srv.address().port}/app/`;
const browser = await launch();

/** The relays: they pass ephemeral events on to who listens, and keep nothing. */
const net = { got: [], bad: [], asked: [], open: new Map(), down: new Set(), late: 0, mute: false };
function relay(ws, who) {
  const host = new URL(ws.url()).host;
  if (net.down.has(host)) return ws.close();
  const subs = new Map(), me = { ws, subs };
  const all = net.open.get(host) || net.open.set(host, new Set()).get(host);
  all.add(me);
  ws.onClose(() => all.delete(me));
  ws.onMessage((raw) => {
    const m = JSON.parse(raw);
    if (m[0] === 'REQ') {
      net.asked.push({ host, who, filter: m[2] });
      subs.set(m[1], m[2]);
      ws.send(JSON.stringify(['EOSE', m[1]]));
    } else if (m[0] === 'EVENT') {
      const e = m[1];
      if (!nostrValid(e)) net.bad.push(e);
      net.got.push({ host, who, e });
      if (!net.mute) ws.send(JSON.stringify(['OK', e.id, true, '']));
      pass(host, e);
    }
  });
}
function pass(host, e) {
  setTimeout(() => {
    for (const x of net.open.get(host) || []) for (const [id, f] of x.subs) if (f.kinds.includes(e.kind)) x.ws.send(JSON.stringify(['EVENT', id, e]));
  }, net.late);
}
const ups = (host) => (net.open.get(host) || new Set()).size;

const waits = (p, f, arg = null, ms = 15_000) => p.waitForFunction(f, arg, { timeout: ms }).then(() => true, () => false);
const shown = (p, sel, ms) => waits(p, (s) => { const e = document.querySelector(s); return !!e && !e.hidden; }, sel, ms);
const gone = (p, sel, ms) => waits(p, (s) => { const e = document.querySelector(s); return !e || e.hidden; }, sel, ms);
const says = (p, sel, re, ms) => waits(p, ([s, r]) => new RegExp(r).test(document.querySelector(s)?.textContent || ''), [sel, re], ms);
const until = async (f, ms = 10_000) => { const t = Date.now(); while (Date.now() - t < ms) { if (await f()) return true; await new Promise((r) => setTimeout(r, 100)); } return false; };

async function open(who, ctx) {
  if (!ctx) {
    ctx = await browser.newContext({ acceptDownloads: true, serviceWorkers: 'block' });
    await ctx.routeWebSocket(/^wss:/, (ws) => relay(ws, who));
    // The clock can be moved: a call rings for 45 s.
    await ctx.addInitScript(() => {
      const st = globalThis.setTimeout.bind(globalThis);
      globalThis.setTimeout = (f, ms, ...a) => st(f, ms === 45_000 && globalThis.__short ? 3000 : ms, ...a);
    });
  }
  const p = await ctx.newPage();
  p.setDefaultTimeout(15_000);
  watch(p, who);
  p.on('dialog', (d) => d.accept());
  await p.goto(base);
  await waits(p, () => document.querySelector('#me')?.textContent !== '…', null, 30_000);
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
}
async function signIn(p, label) {
  await toSettings(p);
  const li = p.locator('#slots li', { hasText: label });
  await li.locator('button', { hasText: 'Sign in' }).click();
  await li.locator('input').fill(PASS);
  await li.locator('button', { hasText: 'Sign in' }).click();
  return waits(p, (l) => document.querySelector('#id-desc').textContent.includes(l), label);
}
const turnOn = async (p) => { await toSettings(p); await p.setChecked('#c-ring', true); return says(p, '#ring-state', 'On\\.|Listening'); };
const leave = async (...ps) => {
  if (!await ps[0].isVisible('#b-leave')) { await toHome(ps[0]); await ps[0].locator('#chats li').first().click(); }
  await ps[0].click('#b-leave');
  for (const p of ps) {
    if (!await p.isVisible('#v-note')) { await toHome(p); await p.locator('#chats li').first().click(); }
    await p.waitForSelector('#v-note:not([hidden])');
    await p.click('#b-again');
  }
};
const say = async (p, t) => { await p.fill('#t-msg', t); await p.press('#t-msg', 'Enter'); };
const got = (p, t) => waits(p, (x) => [...document.querySelectorAll('#log li.them')].some((l) => l.textContent.includes(x)), t);
const row = (p, name) => p.locator('#contacts li', { hasText: name });
const call = async (p, name) => { await toHome(p); await row(p, name).locator('button.act').click(); };
const button = async (p, name) => { await toHome(p); return row(p, name).locator('button.act').textContent(); };
const becomes = (p, name, t) => until(async () => await button(p, name) === t);
const err = (p) => p.evaluate(() => (document.querySelector('#error').hidden ? '' : document.querySelector('#error').textContent));

// ---- turning it on -----------------------------------------------------------------------------
const a = await open('A'), b = await open('B');
await toSettings(a);
check('the setting is there in direct mode, off', await a.isVisible('#c-ring') && !await a.isChecked('#c-ring'));
await a.click('#c-ring');
check('without a saved identity it stays off and says why', await says(a, '#ring-state', 'saved identity') && !await a.isChecked('#c-ring'));
await save(a, 'Anna');
await save(b, 'Bert');
await turnOn(a);
check('nobody to call yet: no relay is told that this device exists', net.asked.length === 0);

await connect(a, b);
for (const p of [a, b]) { await p.click('#b-save-contact'); }
await a.waitForTimeout(1500);
await turnOn(a);
check('one of the two has it off: no relay is reached', net.asked.length === 0);
await turnOn(b);
check('it listens at all four relays', await says(a, '#ring-state', '4 of 4') && await says(b, '#ring-state', '4 of 4'));
await leave(a, b);

// ---- a call ------------------------------------------------------------------------------------
check('the contact can be called: "Chat", not "Invite"', await becomes(a, 'Bert', 'Chat') && await becomes(b, 'Anna', 'Chat'));
await call(a, 'Bert');
check('A waits, no code on screen', await says(a, '#note-title', 'Calling Bert') && !await a.isVisible('#v-code'));
check('B is asked, by the name B gave A', await shown(b, '#ring-sheet') && await says(b, '#ring-who', 'Anna'));
await b.click('#b-ring-yes');
check('B answers: both are in the chat', await shown(a, '#v-chat', 30_000) && await shown(b, '#v-chat', 30_000));
await say(a, 'no code at all');
await say(b, 'indeed');
check('messages go both ways', await got(b, 'no code at all') && await got(a, 'indeed'));
await leave(a, b);
await call(b, 'Anna');
check('the other way round, after another chat', await shown(a, '#ring-sheet'));
await a.click('#b-ring-yes');
check('connected again', await shown(a, '#v-chat', 30_000) && await shown(b, '#v-chat', 30_000));
await leave(b, a);

// ---- what the relays see -----------------------------------------------------------------------
const calls = net.got.filter((x) => CALLS.includes(x.host)), answers = net.got.filter((x) => ANSWERS.includes(x.host));
check('every event has a valid id and signature', net.bad.length === 0 && net.got.length > 0);
check('calls and answers never meet at one relay', calls.every((x) => !answers.some((y) => y.e.pubkey === x.e.pubkey || y.e.id === x.e.id)) && answers.length > 0);
check('each event has a name of its own', new Set(calls.map((x) => x.e.pubkey)).size === 2 && new Set(answers.map((x) => x.e.pubkey)).size === 2);
check('nobody says whom they listen for', net.asked.every((x) => Object.keys(x.filter).sort().join() === 'kinds,since' && x.filter.kinds.join() === String(KIND)));
check('no tags, no code in the clear', net.got.every((x) => x.e.tags.length === 0 && !/[ia]=/.test(x.e.content)));

// ---- declining, no answer, hanging up ----------------------------------------------------------
await call(a, 'Bert');
await shown(b, '#ring-sheet');
await b.click('#b-ring-no');
check('B declines: A is told, no more', await until(async () => /Bert cannot chat right now/.test(await err(a))) && await gone(b, '#ring-sheet'));
await call(a, 'Bert');
await shown(b, '#ring-sheet');
await a.click('#b-again');
check('A hangs up: it stops ringing at B', await gone(b, '#ring-sheet'));
net.mute = true;
await call(a, 'Bert');
await shown(b, '#ring-sheet');
await a.click('#b-again');
check('…also before a relay said that it took the call', await gone(b, '#ring-sheet', 5000));
net.mute = false;
await a.evaluate(() => { globalThis.__short = true; });
await call(a, 'Bert');
check('nobody answers: A gets the code to send by hand', await shown(a, '#v-code') && /did not answer/.test(await err(a)) && (await a.inputValue('#v-code .link')).includes('#i='), `${await err(a)} · ${(await a.inputValue('#v-code .link')).slice(0, 60)}`);
await b.click('#b-ring-yes');
check('a late answer still connects', await shown(a, '#v-chat', 30_000) && await shown(b, '#v-chat', 30_000));
await a.evaluate(() => { globalThis.__short = false; });
await leave(a, b);

// ---- both at once ------------------------------------------------------------------------------
net.late = 1500;
await toHome(a);
await toHome(b);
await Promise.all([call(a, 'Bert'), call(b, 'Anna')]);
check('both call at once: one chat, nobody has to answer', await shown(a, '#v-chat', 30_000) && await shown(b, '#v-chat', 30_000));
check('…and only one on each side', await a.locator('#chats li').count() === 1 && await b.locator('#chats li').count() === 1);
net.late = 0;
await leave(a, b);

// ---- relays that fail, and strangers -----------------------------------------------------------
const replay = net.got.filter((x) => CALLS.includes(x.host)).at(-1).e;
for (const h of CALLS) pass(h, replay);
for (const h of [...CALLS, ...ANSWERS]) pass(h, { ...replay, content: 'AAAA' });
await b.waitForTimeout(1000);
check('an old call sent again does not ring', await b.isHidden('#ring-sheet'));
for (const x of net.open.get('nos.lol')) x.ws.send(JSON.stringify(['CLOSED', 'r', 'error: try later']));
check('a relay that stops passing calls on is not counted, and asked again', await (async () => { await toSettings(a); return await says(a, '#ring-state', '3 of 4') && says(a, '#ring-state', '4 of 4', 12_000); })());
net.down.add('nos.lol').add('offchain.pub');
for (const h of net.down) for (const x of [...net.open.get(h)]) x.ws.close();
check('the setting says how many relays are left', await (async () => { await toSettings(a); return says(a, '#ring-state', '2 of 4'); })());
await call(a, 'Bert');
check('half of the relays down: the call arrives', await shown(b, '#ring-sheet'));
await b.click('#b-ring-yes');
check('…and connects', await shown(a, '#v-chat', 30_000) && await shown(b, '#v-chat', 30_000));
await leave(a, b);

// ---- after a reload ----------------------------------------------------------------------------
await b.reload();
await waits(b, () => document.querySelector('#me')?.textContent !== '…', null, 30_000);
await signIn(b, 'Bert');
await toSettings(b);
check('signed in again after a reload: it listens again', await b.isChecked('#c-ring') && await says(b, '#ring-state', '2 of 4'));
await call(a, 'Bert');
check('…and rings', await shown(b, '#ring-sheet'));
await b.click('#b-ring-yes');
check('…and connects', await shown(a, '#v-chat', 30_000) && await shown(b, '#v-chat', 30_000));
await leave(a, b);

// ---- a call while the other side still thinks the last chat is on ----
await call(a, 'Bert');
await shown(b, '#ring-sheet');
await b.click('#b-ring-yes');
await shown(a, '#v-chat', 30_000);
await a.reload();
await waits(a, () => document.querySelector('#me')?.textContent !== '…', null, 30_000);
await signIn(a, 'Anna');
await call(a, 'Bert');
check('A lost the chat and calls again at once: it rings, B can answer', await shown(b, '#ring-sheet'));
await b.click('#b-ring-yes');
check('…and connects', await shown(a, '#v-chat', 30_000));
await say(a, 'back again');
check('…to a chat that works', await got(b, 'back again'));
await a.click('#b-leave');
await a.click('#b-again');

// ---- a contact removed by mistake --------------------------------------------------------------
await row(a, 'Bert').click();
await a.click('#b-p-remove');
check('contact removed', await until(async () => await row(a, 'Bert').count() === 0));
await a.click('#b-undo');
check('undone: they can still be called without a code', await becomes(a, 'Bert', 'Chat'));

for (const h of CALLS) { net.down.add(h); for (const x of [...net.open.get(h)]) x.ws.close(); }
await call(a, 'Bert');
check('no relay takes the call: A gets the code to send by hand', await shown(a, '#v-code', 20_000) && /could not be called/.test(await err(a)));
await a.click('#b-cancel');

// ---- off, and gone -----------------------------------------------------------------------------
net.down.clear();
await toSettings(a);
await a.setChecked('#c-ring', false);
await until(() => ups('nostr.mom') <= 1);
check('turned off: its connections are closed, "Invite" is back', ups('nostr.mom') <= 1 && await becomes(a, 'Bert', 'Invite'));
await toSettings(a);
await a.setChecked('#c-ring', true);
check('on again: the old keys are gone, a chat has to bring new ones', await says(a, '#ring-state', 'next chat') && await button(a, 'Bert') === 'Invite');

const csp = (f) => /content="([^"]*connect-src[^"]*)"/.exec(fs.readFileSync(path.join(ROOT, 'app', f), 'utf8'))[1];
check('only the direct page may reach the relays', [...CALLS, ...ANSWERS].every((h) => csp('index.html').includes(`wss://${h}`) && !csp('tor.html').includes(`wss://${h}`)));
const bad = problems.filter((x) => !/WebSocket|ERR_/.test(x));
check('no page errors or CSP violations', bad.length === 0, bad.join(' | '));
await browser.close();
srv.close();
finish();
