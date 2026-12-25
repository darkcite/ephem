// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright 2026 Anton (darkcite)
// The last upload wins: a board and a channel move from device A to device B of one identity,
// which share their onion addresses, and A publishes and uploads once more just before its tab
// goes. The addresses then lead to A's dead introduction points. B notices that its own
// addresses do not answer and publishes them again (docs/BOARDS.md G.13, `fence_loop`; `mend`
// in app/channels.js): new visitors get through; and it keeps the board although A's version was newer. Before that repair they did not for an hour.
//
// Needs `checks/tor-lab/lab.sh up` and `./build.sh`.
import * as fs from 'node:fs';
import { check, finish, launch, PASS, problems, toSettings, watch } from '../e2e_lib.mjs';
import { REAL, T, dumpLogs, record, routingStandIn, serveTor, torContext, torReady, unexpected } from './tor_env.mjs';

const LEASE_S = 600; // A looks at the vault every 200 s: it is still writing when B takes over
const srv = await serveTor();
const base = `http://127.0.0.1:${srv.address().port}/app`;
const { server: routing, cfg } = await routingStandIn();
const lab = { ...(REAL ? {} : { routing: cfg }), leaseS: LEASE_S, publishDelayMs: 2_000 };
const browsers = [];

async function device(who, extra = {}, context = {}) {
  const b = await launch();
  browsers.push(b);
  const ctx = await torContext(await b.newContext({ acceptDownloads: true, ...context }), { ...lab, ...extra });
  const p = await ctx.newPage();
  watch(p, who);
  record(p, who);
  p.on('dialog', (d) => d.accept());
  await p.goto(`${base}/tor.html`);
  await torReady(p, who);
  return p;
}

async function saveIdentity(p, label) {
  await toSettings(p);
  await p.click('#b-id-save');
  await p.fill('#i-label', label);
  await p.fill('#i-pass', PASS);
  await p.fill('#i-pass2', PASS);
  const [dl] = await Promise.all([p.waitForEvent('download'), p.click('#b-id-do-save')]);
  return fs.readFileSync(await dl.path());
}

async function signIn(p, file, label = 'Board devices') {
  await toSettings(p);
  await p.click('#b-id-load');
  await p.setInputFiles('#i-file', { name: 'boards.p2pkey', mimeType: 'application/octet-stream', buffer: file });
  await p.fill('#i-pass-in', PASS);
  await p.click('#b-id-do-load');
  await p.waitForFunction((l) => document.querySelector('#id-desc')?.textContent.includes(l), label, { timeout: 30_000 });
}

const own = (p, fn, ...args) => p.evaluate(([f, a]) => globalThis.ephemBoards.app[f](0, ...a), [fn, args]);
/** A post; once more if Tor itself failed (a circuit, not a refusal by the board). */
const post = (p, name, onion, thread, body, trip = '') => p.evaluate(async ([n, o, t, b, tr]) => {
  let last = '';
  for (let i = 0; i < 2; i++) {
    try {
      const r = await globalThis.ephemBoards.post(n, o, t, t ? '' : 'Thread', b, false, { trip: tr });
      return { no: r.no };
    } catch (e) {
      last = String(e?.message || e);
      if (/E_BOARD_/.test(last)) break;
    }
  }
  return { error: last };
}, [name, onion, thread, body, trip]);

/** The board row in My channels, once the vault (or the store) lists it. */
async function boardRow(p, sub) {
  await p.click('#tab-own');
  await p.waitForFunction((s) => [...document.querySelectorAll('#board-owns li')].some((l) => l.textContent.includes(s)), sub, { timeout: T });
  return p.locator('#board-owns li').first();
}

/** Up again on A after B took over: closed and opened, so it uploads after B did. The channel
 *  first: the board's own check (every 30 s) sees B and stops it. */
const again = (p) => p.evaluate(async () => {
  const [b, c] = [globalThis.ephemBoards, globalThis.ephemChannel];
  const up = async (reach, ms) => {
    for (const t = Date.now(); Date.now() - t < ms && reach() !== 'reachable';) await new Promise((r) => setTimeout(r, 100));
    return reach();
  };
  c.republish(0);
  const channel = await up(() => c.reach(0), 90_000);
  if (b.app.open_boards().length) b.app.close(0);
  await b.reopen(0);
  return { channel, board: await up(() => b.app.reach(0), 25_000) };
});

try {
  const A = await device('A');
  const keyFile = await saveIdentity(A, 'Moves');
  await A.click('#tab-own');
  await A.waitForSelector('#v-own-new:not([hidden]) #ch-new:not([hidden])', { timeout: 30_000 });
  await A.fill('#i-title', 'A channel that moves');
  await A.check('#c-understood');
  await A.click('#b-create');
  await A.waitForFunction(() => /Online through Tor/.test(document.querySelector('#o-serving')?.textContent), null, { timeout: T });
  await A.fill('#t-post', 'from A');
  await A.click('#b-post');
  await A.click('#b-board-new');
  await A.fill('#bn-title', 'A board that moves');
  await A.check('#bn-understood');
  await A.click('#b-board-create');
  await A.waitForFunction(() => /#B=k51/.test(document.querySelector('#bo-link')?.value), null, { timeout: 30_000 });
  const link = await A.inputValue('#bo-link');
  const name = link.match(/#B=(k51[a-z0-9]+)/)[1];
  const onion = link.match(/&o=([a-z2-7]{56}\.onion)/)[1];
  const [chName, chOnion] = await A.evaluate(() => [globalThis.ephemChannel.channel_name(0), globalThis.ephemChannel.channel_onion(0)]);
  await A.waitForFunction(() => { const v = JSON.parse(globalThis.ephemChannel.vault() || '{}'); return v.boards?.length && v.channels?.[0]?.count === 1; }, null, { timeout: 90_000 });

  const [Q, B] = await Promise.all([device('visitor'), device('B')]);
  await signIn(B, keyFile, 'Moves');
  await (await boardRow(B, 'hosted on your other device')).click();
  await B.waitForSelector('#v-board-away:not([hidden])', { timeout: 30_000 });
  await B.click('#b-ba-host');
  await B.waitForSelector('#v-board-own:not([hidden])', { timeout: T * 2 });
  await own(B, 'set_efforts', 40, 80);
  await B.click('#owns li');
  await B.waitForSelector('#v-own-away:not([hidden])');
  await B.click('#b-takeover');
  // In the first minutes of the lab's half-hour address period Tor's status stays behind, though
  // visitors get through. As the app does (`settled`), a minute counts as up; the visitor decides.
  const hosted = () => B.evaluate(() => [globalThis.ephemBoards.app.reach(0), globalThis.ephemChannel.reach(0)]);
  for (const t = Date.now(); Date.now() - t < 60_000 && !(await hosted()).every((r) => r === 'reachable');) await B.waitForTimeout(200);
  const reach = await hosted();
  check('B hosts the board and the channel', reach.every((r) => r && r !== 'down'), reach.join(', '));
  const up = await again(A);
  // The channel's upload does not always make it in time: then its half shows only that nothing broke.
  check('A is on the shared addresses once more, then its tab goes', !!up.board && up.board !== 'down', JSON.stringify(up));
  await A.context().browser().close();

  const t0 = Date.now();
  const secs = () => `${Math.round((Date.now() - t0) / 1000)} s`;
  /** Until it works: a visitor who came too early waits for its own timeouts first. */
  const until = async (f) => { let r; do r = await f(); while (!r && Date.now() - t0 < 270_000); return r; };
  const [no, text] = await Promise.all([
    until(async () => (await post(Q, name, onion, 0, 'after the move')).no).then((r) => (console.log(`  board: ${secs()}`), r)),
    until(() => Q.evaluate(async ([n, o]) => { try { return JSON.parse((await globalThis.ephemChannel.read(n, o, 0)).json).posts.length; } catch { return 0; } }, [chName, chOnion])).then((r) => (console.log(`  channel: ${secs()}`), r)),
  ]);
  check('a new visitor posts on the board at B', !!no, `No. ${no}`);
  check('B still hosts the board', (await B.evaluate(() => globalThis.ephemBoards.app.open_boards())).includes(0));
  check('a new visitor reads the channel at B', text === 1, `${text} post`);
  if (!no || text !== 1) dumpLogs();
  check('no unexpected page errors', unexpected(problems).length === 0, unexpected(problems).join(' | '));
} catch (e) {
  check(`flow: ${e.message.split('\n')[0]}`, false, e.stack.split('\n').find((l) => /e2e_tor_moves/.test(l))?.trim());
  dumpLogs();
} finally {
  for (const b of browsers) await b.close();
  srv.close();
  routing.close();
}
finish();
