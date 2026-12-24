// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright 2026 Anton (darkcite)
// An answer applied late (docs/P2P-CHAT.md §13): until the inviter applies it, its router drops the
// other side's packets, and Chromium reports "failed" to whoever answered after 15 s. The chat must
// go on waiting and connect once the answer is applied. The router is played by unreachable
// addresses in the invite, as the answering browser sees it.
import { check, finish, launch, openCode, openSettings, problems, serve, watch } from './e2e_lib.mjs';

const LATE_MS = 25_000;
const srv = await serve();
const base = `http://127.0.0.1:${srv.address().port}/app/index.html`;
const browsers = [];
async function open(who, blocked) {
  const b = await launch();
  browsers.push(b);
  const p = await b.newPage();
  watch(p, who);
  await p.addInitScript((on) => {
    globalThis.pcs = [];
    const real = RTCPeerConnection.prototype.setRemoteDescription;
    RTCPeerConnection.prototype.setRemoteDescription = function (d) {
      globalThis.pcs.push(this);
      return real.call(this, on ? { type: d.type, sdp: d.sdp.replace(/^(a=candidate:\S+ \d \S+ \d+) \S+ \d+/gm, '$1 192.0.2.77 50009') } : d);
    };
  }, blocked);
  await p.goto(base);
  return p;
}
const link = async (p, frag) => {
  await p.waitForFunction((f) => document.querySelector('#v-code .link')?.value.includes(f), frag, { timeout: 15_000 });
  return p.inputValue('#v-code .link');
};
try {
  const [a, b] = await Promise.all([open('inviter', false), open('answerer', true)]);
  await openSettings(a);
  await a.click('#b-invite');
  const invite = await link(a, '#i=');
  await openSettings(b);
  await openCode(b);
  await b.fill('#t-code', invite);
  await b.click('#b-apply');
  const answer = await link(b, '#a=');
  await b.waitForTimeout(LATE_MS);
  const ice = await b.evaluate(() => globalThis.pcs[0].connectionState);
  check('the browser that answered has given up by now', ice === 'failed', ice);
  check('Ephem has not: the answer is still on screen, with a word about Tor', await b.isVisible('#v-code .link') && await b.isVisible('#slow-path'));
  await a.fill('#t-answer', answer);
  await a.click('#b-answer');
  const up = await Promise.all([a, b].map((p) => p.waitForSelector('#v-chat:not([hidden])', { timeout: 20_000 }).then(() => true, () => false)));
  check('the answer is applied late: the chat opens on both sides', up.every(Boolean));
  await a.fill('#t-msg', 'better late');
  await a.click('#b-send');
  check('and messages pass', await b.locator('#log li.them', { hasText: 'better late' }).waitFor({ timeout: 10_000 }).then(() => true, () => false));
  check('no page errors or CSP violations', !problems.length, problems.slice(0, 3).join(' | '));
} catch (e) {
  check('flow completed', false, e.message.slice(0, 300));
}
await Promise.all(browsers.map((b) => b.close()));
srv.close();
finish();
