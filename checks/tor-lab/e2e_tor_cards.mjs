// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright 2026 Anton (darkcite)
// Contact cards over Tor (docs/P2P-CHAT.md §7.5, §28.4 case 3), in the offline lab:
//
//   Alice shows her card → Bob and Carol add her from it → Bob presses Connect: the dial carries
//   the card's secret, Alice is asked "… (from your contact card) wants to connect" and sees no
//   chat before she accepts → accepted: both are contacts, messages both ways → Bob leaves, Alice
//   resets her card → Carol's old card no longer opens a chat → Bob connects again as a plain
//   contact (his card secret was dropped after the first connection).
//
// Needs `checks/tor-lab/lab.sh up` and `./build.sh`; LIVE=1 for the real Tor network.
import { check, finish, launch, msgWith, PASS, problems, toAdd, toChats, toHome, toSettings, watch, openCode } from '../e2e_lib.mjs';
import { connected, T, dumpLogs, record, serveTor, torContext, torReady, unexpected } from './tor_env.mjs';

const srv = await serveTor();
const base = `http://127.0.0.1:${srv.address().port}/app`;
const browsers = [];

async function open(who, nick) {
  const b = await launch();
  browsers.push(b);
  const ctx = await torContext(await b.newContext({ acceptDownloads: true }));
  const p = await ctx.newPage();
  watch(p, who);
  record(p, who);
  p.answers = [];
  p.on('dialog', (d) => {
    const a = p.answers.shift();
    if (a === false) d.dismiss();
    else d.accept(typeof a === 'string' ? a : undefined);
  });
  await p.goto(`${base}/tor.html`);
  await toSettings(p);
  await p.fill('#i-nick', nick);
  await p.dispatchEvent('#i-nick', 'change');
  await p.click('#b-id-save');
  await p.fill('#i-label', who);
  await p.fill('#i-pass', PASS);
  await p.fill('#i-pass2', PASS);
  await Promise.all([p.waitForEvent('download'), p.click('#b-id-do-save')]);
  await toHome(p);
  await torReady(p, who);
  return p;
}

const connectTo = async (p, name) => {
  await toChats(p);
  await p.locator('#contacts li', { hasText: name }).locator('button', { hasText: 'Connect' }).click();
};

let a, b, c;
try {
  [a, b, c] = await Promise.all([open('alice', 'Alice'), open('bob', 'Bob'), open('carol', 'Carol')]);
  await toAdd(a);
  await a.waitForFunction(() => document.querySelector('#card .link')?.value.includes('#k='));
  const card = await a.inputValue('#card .link');
  for (const p of [b, c]) {
    await toHome(p);
    await openCode(p);
    await p.fill('#t-code', card);
    await p.click('#b-apply');
    await p.waitForSelector('#v-add:not([hidden])'); // ⌗ Code opens Add a contact, name suggested
    await p.click('#b-add-card');
    await toChats(p);
    await p.locator('#contacts li', { hasText: 'Alice' }).waitFor({ timeout: 10_000 });
  }
  await toChats(b);
  check('Bob and Carol add Alice from her card (Connect offered)', await b.locator('#contacts li', { hasText: 'Alice' }).locator('button', { hasText: 'Connect' }).isVisible());

  const t1 = Date.now();
  await connectTo(b, 'Alice');
  // Alice is in Settings: the new chat waits in her list (it takes the screen only from the
  // New chat pane or an ended chat).
  await toChats(a);
  await a.locator('#chats li').first().click({ timeout: T });
  await a.waitForSelector('#card-req:not([hidden])', { timeout: T });
  check('Alice is asked first; no chat shown before she accepts', /from your contact card/.test(await a.textContent('#card-req-text')) && await a.isHidden('#log') && await a.isHidden('#f-send'), `${Date.now() - t1} ms`);
  await a.click('#b-card-accept');
  // Bob is Alice's contact now: the chat header names him as one (no quotes: not self-chosen).
  await a.waitForFunction(() => /^Bob/.test(document.querySelector('#peer')?.textContent) && !/“/.test(document.querySelector('#peer')?.textContent), null, { timeout: T });
  await toChats(b);
  await b.fill('#t-msg', 'hello via your card');
  await b.press('#t-msg', 'Enter');
  await toChats(a);
  await msgWith(a, 'them', 'hello via your card').waitFor({ timeout: 60_000 });
  await a.fill('#t-msg', 'welcome');
  await a.press('#t-msg', 'Enter');
  await msgWith(b, 'them', 'welcome').waitFor({ timeout: 60_000 });
  check('accepted: Bob is Alice\'s contact, messages both ways', true);

  b.answers.push(true);
  await b.click('#b-leave');
  await a.waitForSelector('#v-note:not([hidden])', { timeout: T });
  await Promise.all([a.click('#b-again'), b.click('#b-again')]);
  a.answers.push(true);
  await toSettings(a);
  await a.click('#b-card-reset');

  // Carol's card is now stale: her dial is dropped unanswered.
  await connectTo(c, 'Alice');
  await toChats(a);
  const stale = await a.waitForSelector('#card-req:not([hidden]), #v-chat:not([hidden])', { timeout: 60_000 }).then(() => false, () => true);
  check('after a reset, an old card opens nothing', stale);
  if (await c.isVisible('#b-leave')) await c.click('#b-leave');
  await c.click('#b-again');

  // Bob is a contact now: a plain contact dial (no card secret, no prompt).
  const t2 = Date.now();
  await connectTo(b, 'Alice');
  await Promise.all([a, b].map((p) => connected(p)));
  check('Bob reconnects as a contact: no prompt this time', await a.isHidden('#card-req'), `${Date.now() - t2} ms`);
  check('no page errors or CSP violations', unexpected(problems).length === 0, unexpected(problems).join(' | '));
} catch (e) {
  check('tor cards flow', false, e.message.split('\n')[0]);
  dumpLogs();
  // What each page shows when the flow stops.
  for (const [p, who] of [[a, 'alice'], [b, 'bob'], [c, 'carol']]) {
    const st = await p?.evaluate(() => ({ status: document.querySelector('#status')?.textContent, error: document.querySelector('#error:not([hidden])')?.textContent,
      views: [...document.querySelectorAll('.view:not([hidden])')].map((v) => v.id).join(','), req: document.querySelector('#card-req:not([hidden])')?.textContent?.trim().slice(0, 80),
      contacts: [...document.querySelectorAll('#contacts li')].map((l) => l.textContent.trim().slice(0, 40)), chats: [...document.querySelectorAll('#chats li')].map((l) => l.textContent.trim().slice(0, 40)) })).catch((x) => x.message);
    console.log(`  state ${who}:`, JSON.stringify(st));
  }
} finally {
  for (const b of browsers) await b.close();
  srv.close();
}
finish();
