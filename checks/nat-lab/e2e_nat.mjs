// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright 2026 Anton (darkcite)
// Two people behind a router each (docs/P2P-CHAT.md §9.6, §9.7): who gets a direct chat, who gets one
// through a relay server that one of them entered, and who is told that there is no path.
//
//   sudo LAB=1 node checks/nat-lab/e2e_nat.mjs late | strict | blocked
import { check, finish } from '../e2e_lib.mjs';
import { accept, answer, homeBrowser, invite, lab, open, RELAY, sleep, up } from './nat_env.mjs';

const part = process.argv[2];
lab('up');
const [ba, bb] = [await homeBrowser('a'), await homeBrowser('b')];
const told = (p) => p.evaluate(() => document.querySelector('#v-chat #log').textContent.includes('Connected through a relay server'));

/** One chat; `age` s until the invite is opened, `late` s until the answer is applied. */
async function chat(name, { age = 0, late = 1, relayA = '', relayB = '', want, relayed = false, call = false, wait = 30_000 }) {
  const [a, b] = await Promise.all([open(ba, `${name} a`, relayA), open(bb, `${name} b`, relayB)]);
  const asked = [];
  b.on('dialog', (d) => { asked.push(d.message()); d.accept(); });
  const inv = await invite(a);
  await sleep(age * 1000);
  const ans = await answer(b, inv);
  await sleep(late * 1000);
  await accept(a, ans);
  const ok = await up([a, b], want ? wait : 10_000);
  check(`${name}: ${want ? 'connected' : 'no path'}`, ok === want);
  if (relayA) check(`${name}: whoever opens the invite is told about the relay server first`, asked.some((t) => /relay server/.test(t)), asked.join('|'));
  if (!ok || !want) return;
  await a.fill('#t-msg', 'over the wall');
  await a.keyboard.press('Enter');
  check(`${name}: a message arrives`, await b.waitForSelector('text=over the wall', { timeout: 10_000 }).then(() => true, () => false));
  await sleep(7000); // the page looks at the path every 5 s
  check(`${name}: both are told ${relayed ? 'that a relay server carries it' : 'nothing of a relay server'}`, (await told(a)) === relayed && (await told(b)) === relayed);
  if (!call) return;
  a.on('dialog', (d) => d.accept()); // that a call shows one's address
  await a.click('#b-call');
  await b.click('#b-call-answer', { timeout: 20_000 });
  const talking = (p) => p.waitForFunction(() => /^\d+:\d\d$/.test(document.querySelector('#call-state')?.textContent), null, { timeout: 30_000 }).then(() => true, () => false);
  check(`${name}: a call connects`, (await Promise.all([talking(a), talking(b)])).every(Boolean));
  const says = (p) => p.waitForFunction(() => document.querySelector('#v-chat #log').textContent.includes('This call goes through a relay server'), null, { timeout: 5000 }).then(() => true, () => false);
  check(`${name}: both are told ${relayed ? 'that a relay server carries the call' : 'nothing of a relay server'}`, (await says(a)) === relayed && (await says(b)) === relayed);
}

/** A room whose member has a relay server; the owner applies the answer. */
async function room() {
  const [a, b] = await Promise.all([open(ba, 'room owner'), open(bb, 'room member', RELAY)]);
  b.on('dialog', (d) => d.accept());
  await a.click('#tab-chats');
  await a.click('#b-room');
  await a.click('#b-room-invite');
  await a.waitForFunction(() => document.querySelector('#room-invite .link')?.value.includes('#i='));
  const ans = await answer(b, await a.inputValue('#room-invite .link'));
  await a.fill('#t-room-answer', ans);
  await a.click('#b-room-answer');
  const says = (p) => p.waitForFunction(() => /Your connection to .+ goes through a relay server/.test(document.querySelector('#chat-slot').textContent), null, { timeout: 40_000 }).then(() => true, () => false);
  check('a room through a member’s relay server: both are told whose connection it is', (await Promise.all([says(a), says(b)])).every(Boolean));
}

if (part === 'late') {
  await Promise.all([
    chat('ordinary routers, answer after 2 s', { late: 2, want: true, call: true }),
    chat('ordinary routers, answer after 40 s', { late: 40, want: true }),
    chat('ordinary routers, answer after 60 s', { late: 60, want: true }),
    chat('ordinary routers, answer after 75 s', { late: 75, want: true }),
    chat('ordinary routers, a relay server that is not needed', { late: 2, relayA: RELAY, want: true }),
  ]);
} else if (part === 'strict') {
  lab('nat', 'a', 'strict');
  await Promise.all([
    chat('strict and ordinary, no relay server', { want: false }),
    chat('strict and ordinary, the inviter has a relay server', { relayA: RELAY, want: true, relayed: true }),
    chat('strict and ordinary, the other has a relay server', { relayB: RELAY, want: true, relayed: true }),
    chat('strict and ordinary, relay server, answer after 50 s', { late: 50, relayB: RELAY, want: true, relayed: true }),
  ]);
  lab('nat', 'b', 'strict');
  await Promise.all([
    chat('strict on both sides, no relay server', { want: false }),
    room(),
    chat('strict on both sides, one relay server', { relayA: RELAY, want: true, relayed: true, call: true }),
  ]);
} else {
  lab('blocked', 'a', 'on');
  await Promise.all([
    chat('no UDP at one side, no relay server', { want: false }),
    chat('no UDP at one side, its relay server over TCP', { relayA: `${RELAY}?transport=tcp`, want: true, relayed: true }),
  ]);
}
await Promise.all([ba.close(), bb.close()]);
lab('down');
finish();
