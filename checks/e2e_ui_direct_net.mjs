// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright 2026 Anton (darkcite)
// Direct mode, codes and connections, seen on both clients: codes by paste, link and camera
// (every scan button), Copy and Share; expired, used, foreign and own codes; what each privacy
// mode, "Drop IPv6" and own STUN servers put into a code (two local STUN servers that report
// documentation addresses); network loss and reconnect codes in both directions, by paste, link
// and camera; two chats at once, one of them lost.
//
// Usage: node checks/e2e_ui_direct_net.mjs   (build first with ./build.sh)
import { check, connect, finish, openCode, openSettings, toChats, toHome, toSettings } from './e2e_lib.mjs';
import { act, chatUp, clean, copied, errText, film, holds, localIp, msg, nick, row, say, setup, shared, skew, step, stunServer, textIs } from './e2e_ui_direct_lib.mjs';

const T = await setup();
const [stun4, stun6] = await Promise.all([stunServer('203.0.113.7'), stunServer('2001:db8::7')]);
const got = (p, t, ms = 20_000) => msg(p, 'them', t).waitFor({ timeout: ms }).then(() => true, () => false);
const code = async (p, kind, sel = '#v-code .link') => {
  await p.waitForFunction(([s, k]) => document.querySelector(s)?.value.includes(`#${k}=`), [sel, kind], { timeout: 20_000 });
  return p.inputValue(sel);
};
const invite = async (p) => { await toHome(p); await p.click('#b-invite'); return code(p, 'i'); };
const paste = async (p, c) => { await openCode(p); await p.fill('#t-code', c); await p.click('#b-apply'); };
const none = async (...ps) => {
  for (const p of ps) {
    await toChats(p);
    while (await p.locator('#chats li').count()) {
      await p.locator('#chats li').first().click();
      const view = await p.evaluate(() => ['v-code', 'v-chat', 'v-note'].find((v) => { const e = document.querySelector(`#chat-slot #${v}`); return e && !e.hidden; }));
      await p.click(view === 'v-code' ? '#b-cancel' : view === 'v-chat' ? '#b-leave' : '#b-again');
    }
  }
};
try {
  const [a, b, c] = await Promise.all([T.open('alice'), T.open('bob'), T.open('carol')]);
  for (const [p, n] of [[a, 'Alice'], [b, 'Bob'], [c, 'Carol']]) await nick(p, n);

  // ---- what goes into a code ----
  await step('addresses in codes', async () => {
    const ip = localIp();
    const raw = Buffer.from(ip.split('.').map(Number));
    const bytes = (link) => Buffer.from(link.split('=')[1], 'base64url');
    const make = async (privacy, v6) => {
      await toSettings(a);
      await a.selectOption('#s-privacy', privacy);
      await a.setChecked('#c-v6', v6);
      stun4.reset();
      const link = await invite(a);
      const r = { link, local: bytes(link).includes(raw), asked: stun4.count(), addrs: await a.textContent('#exposure .addrs'), warn: await a.isVisible('#exposure .v6warn') };
      return r;
    };
    await toSettings(a);
    await a.fill('#t-stun', `${stun4.url}, ${stun6.url}`);
    await a.dispatchEvent('#t-stun', 'change');
    const d = await make('1', false);
    row('s-privacy t-stun', 'default, own STUN servers', 'they are asked; both public addresses are listed; the raw local IP is not in the code; IPv6 warning', d.asked > 0 && /IPv4 203\.0\.113\.7/.test(d.addrs) && /IPv6 2001:db8::7/.test(d.addrs) && !d.local && d.warn, `${d.addrs.replace('\n', ', ')} · ${d.asked} requests`);
    await a.click('#exposure .drop-v6');
    const said = await a.textContent('#exposure .v6warn');
    await a.click('#b-cancel');
    await toSettings(a);
    const on = await a.isChecked('#c-v6');
    const again = await invite(a);
    const addrs = await a.textContent('#exposure .addrs');
    row('.drop-v6', 'click', 'confirmed, “Drop IPv6” is on in Settings, the next code has no IPv6', /left out/.test(said) && on && /203\.0\.113\.7/.test(addrs) && !/IPv6/.test(addrs) && await a.isHidden('#exposure .v6warn') && again !== d.link, addrs);
    await a.click('#b-cancel');
    const v = await make('1', true);
    row('c-v6', 'on', 'no IPv6 address, no warning', /IPv4/.test(v.addrs) && !/IPv6/.test(v.addrs) && !v.warn, v.addrs);
    await a.click('#b-cancel');
    const l = await make('0', false);
    row('s-privacy', 'LAN only', 'no STUN request; no public address; no raw local IP', l.asked === 0 && /No public address/.test(l.addrs) && !l.local, `${l.asked} requests · ${l.addrs}`);
    await a.click('#b-cancel');
    const m = await make('2', false);
    row('s-privacy', 'max connectivity', 'public addresses and the raw local IP', m.local && /203\.0\.113\.7/.test(m.addrs), m.addrs);
    await a.click('#b-cancel');
    await toSettings(a);
    await a.fill('#t-stun', '');
    await a.dispatchEvent('#t-stun', 'change');
  });
  for (const p of [a, b, c]) { await toSettings(p); await p.selectOption('#s-privacy', '2'); }

  // ---- links: copy, share, open ----
  await step('copy and link', async () => {
    const inv = await invite(a);
    await a.click('#v-code .copy');
    row('.copy', 'click on the invite', 'the link is on the clipboard, the button says so', (await copied(a)) === inv && (await a.textContent('#v-code .copy')) === 'Copied', (await copied(a))?.slice(0, 60));
    row('.copy', '1.5 s later', 'the label is back', await holds(a, () => document.querySelector('#v-code .copy').textContent === 'Copy link'));
    await a.click('#v-code .share');
    row('.share', 'click', 'the system share sheet gets the link', (await shared(a)) === inv);
    const n = await T.open('no-share', { init: () => {
      navigator.share = undefined;
      const st = globalThis.setTimeout; // one minute passes in 2 s
      globalThis.setTimeout = (f, ms, ...x) => st(f, ms === 60000 ? 2000 : ms, ...x);
    } });
    await invite(n);
    await n.click('#v-code .copy');
    row('.copy', 'a minute later', 'the clipboard is emptied', await holds(n, () => globalThis.__copied.length === 2 && globalThis.__copied[1] === ''));
    row('.share', 'a browser without sharing', 'not offered', await n.isHidden('#v-code .share') && await n.isVisible('#v-code .copy'));
    await n.close();
    // Bob opens the link: asked first (it shows his IP); then Alice opens his answer link in a new tab.
    const bl = await T.open('bob-link', { hash: inv.slice(inv.indexOf('#')), init: () => { } });
    await bl.waitForSelector('#v-code:not([hidden])', { timeout: 20_000 });
    row('#i= link', 'open', 'asks before connecting, fragment removed, then the answer', /will see your IP address/.test(bl.asked[0]) && !bl.url().includes('#') && /#a=/.test(await code(bl, 'a')), '', bl.asked[0]);
    await toChats(bl);
    await nick(bl, 'Bob');
    await bl.click('#tab-chats');
    const ans = await code(bl, 'a');
    // The default privacy mode has no usable address on this machine: only the hand-over is checked.
    const tab = await T.open('alice-tab2', { ctx: a.context(), hash: ans.slice(ans.indexOf('#')) });
    row('#a= link', 'opened in a second tab of A', '“Code delivered”; the first tab connects', /Code delivered/.test(await textIs(tab, '#handoff-title', /./)) && await holds(a, () => /connecting|handshake|connected/.test(document.querySelector('#status').textContent)), await a.textContent('#status'));
    await tab.close();
    await bl.close();
    await none(a);
    const lost = await T.open('no-owner', { hash: ans.slice(ans.indexOf('#')) });
    row('#a= link', 'no tab holds the invite', 'says so and keeps the code in the sheet', await holds(lost, () => !document.querySelector('#code-sheet').hidden && /Open this code in the tab/.test(document.querySelector('#error').textContent)) && (await lost.inputValue('#t-code')).endsWith(ans.slice(ans.indexOf('#'))), await errText(lost));
    await lost.close();
    const no = await T.open('decline', { hash: '', wait: true });
    no.say(false);
    await no.goto('about:blank');
    await no.goto(inv);
    await no.waitForTimeout(1500);
    row('#i= link', 'open, question refused', 'no chat, no answer', no.asked.length === 1 && await no.locator('#chats li').count() === 0 && await no.isVisible('#v-start'));
    await no.close();
  });

  // ---- camera: invite, answer ----
  await step('scan both ways', async () => {
    await invite(a);
    await openCode(b);
    await b.click('#b-scan');
    await film(b, a, '#v-code');
    await code(b, 'a');
    row('b-scan', 'B films A\'s invite', 'the camera closes; B shows its answer', await b.isHidden('#scanner'));
    await a.click('#b-scan-answer');
    await film(a, b, '#v-code');
    await chatUp(a, b);
    row('b-scan-answer', 'A films B\'s answer', 'the chat opens on both sides; both scanned: “met in person”, no prompt to compare', /met in person/.test(await textIs(a, '#verified', /met/)) && /met in person/.test(await textIs(b, '#verified', /met/)), await a.textContent('#verified'), await b.textContent('#verified'));
    await say(a, 'scanned');
    row('t-msg', 'after scanning', 'messages flow', await got(b, 'scanned'));
    await none(a);
    await b.waitForSelector('#v-note:not([hidden])');
    await none(b);
  });

  // ---- wrong codes ----
  await step('wrong codes', async () => {
    const inv = await invite(a);
    await paste(a, inv);
    await a.waitForSelector('#error:not([hidden])');
    row('b-apply', 'A\'s own invite', 'refused, no second chat, the invite stays', await a.locator('#chats li').count() === 1 && await a.isVisible('#v-code'), await errText(a));
    row('UID-13 b-apply', 'A\'s own invite', 'the reason says that it is one\'s own code', /your own|yourself/i.test(await errText(a)), await errText(a));
    const i1 = inv;
    await paste(b, i1);
    const a1 = await code(b, 'a');
    // An invite where an answer belongs, an answer nobody waits for, garbage.
    await a.locator('#chats li').first().click();
    await a.fill('#t-answer', '');
    await a.click('#b-answer');
    row('b-answer', 'nothing', 'nothing happens', !(await errText(a)) && await a.isVisible('#v-code'));
    await a.fill('#t-answer', 'xyz');
    await a.click('#b-answer');
    row('b-answer', 'garbage', 'refused with a reason; the invite stays', /not a valid Ephem code/.test(await textIs(a, '#error', /valid/)) && await a.isVisible('#v-code'), await errText(a));
    await a.fill('#t-answer', a1);
    await a.click('#b-answer');
    await chatUp(a, b);
    row('t-answer b-answer', 'B\'s answer', 'the chat opens on both sides', true);
    await paste(c, i1);
    const ac = await code(c, 'a');
    await paste(a, ac);
    row('used invite', 'Carol answers the same invite; A applies it', 'refused with a reason; the chat with Bob goes on', /answered|does not belong/.test(await textIs(a, '#error', /./, 3000)) && await a.isVisible('#v-chat'), await errText(a));
    await a.click('#error');
    await paste(a, a1);
    row('used answer', 'A applies Bob\'s answer again', 'refused with a reason; the chat goes on', !!(await textIs(a, '#error', /./, 3000)) && await a.isVisible('#v-chat'), await errText(a));
    await say(b, 'still fine');
    row('t-msg', 'after the refused codes', 'messages flow', await got(a, 'still fine'));
    await none(c);
    await paste(c, a1);
    row('foreign answer', 'Carol pastes Bob\'s answer', 'refused: it belongs to another tab', /does not belong/.test(await textIs(c, '#error', /./, 3000)) && await c.locator('#chats li').count() === 0, await errText(c));
    const old = await invite(c);
    await skew(b, 425_000); // 5 minutes and the 2 minutes allowed for clocks that differ
    await paste(b, old);
    row('expired invite', 'B pastes it after its 5 minutes', 'refused: expired', /expired/.test(await textIs(b, '#error', /./, 3000)), '', await errText(b));
    await skew(b, 0);
    await paste(b, `${T.base}tor.html#t=${old.split('=')[1]}`);
    row('#t= label', 'a direct invite labelled as a Tor one', 'handled as what it is: B answers', /#a=/.test(await code(b, 'a')));
    await none(c);
  });
  await step('clear', async () => { await none(a, b); await none(a, b, c); });

  // ---- loss and reconnect codes ----
  const lose = async (x, y) => {
    await x.click('#b-info');
    await x.click('#b-drop');
    await x.click('#b-info');
    await x.waitForSelector('#resume:not([hidden])');
    await y.waitForSelector('#resume:not([hidden])', { timeout: 30_000 });
  };
  const back = (...ps) => Promise.all(ps.map((p) => holds(p, () => document.querySelector('#resume').hidden && document.querySelector('#status').textContent === 'connected', null, 20_000))).then((r) => r.every(Boolean));
  await step('reconnect', async () => {
    await connect(a, b);
    await chatUp(a, b);
    await say(a, 'before the loss');
    await got(b, 'before the loss');
    await lose(a, b);
    row('b-drop', 'A: simulate network loss', 'both sides say that the path is lost and offer a reconnect code; the messages stay', (await a.textContent('#status')) === 'disconnected' && (await b.textContent('#status')) === 'disconnected' && /before the loss/.test(await b.textContent('#log')), await a.textContent('#status'), await b.textContent('#status'));
    await say(a, 'queued at A');
    await say(b, 'queued at B');
    row('t-msg', 'send while disconnected', 'pending 🕓 on both sides', (await msg(a, 'me', 'queued at A').locator('.tick').textContent()) === '🕓' && (await msg(b, 'me', 'queued at B').locator('.tick').textContent()) === '🕓');
    await say(a, 'to be fixed');
    await act(a, 'me', 'to be fixed', 'Edit');
    await say(a, 'fixed while away');
    await say(a, 'never mind');
    await act(a, 'me', 'never mind', 'Delete for everyone');
    await act(a, 'me', 'before the loss', 'Edit');
    await say(a, 'before the loss, corrected');
    const offline = await errText(a);
    await a.press('#t-msg', 'Escape');
    await a.fill('#t-msg', '');
    await a.click('#b-resume');
    const r = await code(a, 'r', '#resume .link');
    await a.click('#resume .copy');
    await a.click('#resume .share');
    row('b-resume', 'A: create reconnect code', 'a code with Copy and Share', (await copied(a)) === r && (await shared(a)) === r, await a.textContent('.resume-help'));
    await a.fill('#t-resume', 'nonsense');
    await a.click('#b-resume-apply');
    row('b-resume-apply', 'garbage', 'refused with a reason; the reconnect code stays', /not a valid/.test(await errText(a)) && await a.isVisible('#resume .link'), await errText(a));
    await paste(c, r);
    row('foreign reconnect code', 'Carol pastes it', 'refused: not her chat', /not open here/.test(await textIs(c, '#error', /./, 3000)), await errText(c));
    await b.fill('#t-resume', r);
    await b.click('#b-resume-apply');
    await a.fill('#t-resume', await code(b, 'q', '#resume .link'));
    await a.click('#b-resume-apply');
    row('t-resume b-resume-apply', 'A\'s code at B, B\'s answer at A', 'connected again; both queued messages arrive', await back(a, b) && await got(b, 'queued at A') && await got(a, 'queued at B'));

    const lb = await b.textContent('#log');
    row('Edit, Delete for everyone', 'on pending messages, while disconnected', 'B gets the edited one and never the deleted one', await got(b, 'fixed while away') && !/to be fixed|never mind/.test(lb));
    row('Edit', 'on a delivered message, while disconnected', 'refused with a reason, or B gets it after the reconnect', !!offline || await got(b, 'before the loss, corrected'), offline || 'accepted', (await b.textContent('#log')).includes('corrected') ? 'corrected' : 'old text');
    row('UID-15 Edit', 'the same', 'the reason speaks of the lost connection, not of a peer who left', !/left the chat/.test(offline), offline);
    row('UID-14 error', 'after the refused code the right one connects', 'the old error is gone', !(await errText(a)), await errText(a));

    // The other way round, by camera and by link.
    await lose(b, a);
    await b.click('#b-resume');
    await code(b, 'r', '#resume .link');
    await a.click('#b-scan-resume');
    await film(a, b, '#resume');
    const q = await code(a, 'q', '#resume .link');
    row('b-scan-resume', 'A films B\'s reconnect code', 'the camera closes, A shows its answer', await a.isHidden('#scanner'));
    const tab = await T.open('bob-tab2', { ctx: b.context(), hash: q.slice(q.indexOf('#')) });
    const d = await textIs(tab, '#handoff-title', /./);
    await tab.close();
    row('#q= link', 'opened in a second tab of B', '“Code delivered”; the chat reconnects', /Code delivered/.test(d) && await back(a, b), await a.textContent('#status'), await b.textContent('#status'));
    await say(b, 'back again');
    row('t-msg', 'after the second reconnect', 'messages flow, history kept', await got(a, 'back again') && /before the loss/.test(await a.textContent('#log')));

    // Both sides make a code at the same time.
    await lose(a, b);
    await Promise.all([a.click('#b-resume'), b.click('#b-resume')]);
    const [ra] = await Promise.all([code(a, 'r', '#resume .link'), code(b, 'r', '#resume .link')]);
    await b.fill('#t-resume', ra);
    await b.click('#b-resume-apply');
    const qb = await code(b, 'q', '#resume .link').catch(() => '');
    if (qb) { await a.fill('#t-resume', qb); await a.click('#b-resume-apply'); }
    row('b-resume', 'both sides make a code; B applies A\'s', 'one of them wins; connected again', !!qb && await back(a, b), await errText(a), await errText(b));
  });

  // ---- two chats, one lost ----
  await step('two chats', async () => {
    await toHome(a);
    await connect(a, c);
    await chatUp(a, c);
    await lose(a, c);
    row('b-drop', 'in the chat with Carol', 'only that chat is lost', (await b.textContent('#status')) === 'connected' && /disconnected|closed/.test(await c.textContent('#status')), await b.textContent('#status'), await c.textContent('#status'));
    await say(b, 'Bob is here');
    row('badge', 'Bob writes meanwhile', 'his row and the Chats tab count 1', await holds(a, () => document.querySelector('#badge-chats').textContent === '1' && !document.querySelector('#badge-chats').hidden && /Bob.*1$/.test([...document.querySelectorAll('#chats li')].map((l) => l.textContent).find((t) => /Bob/.test(t)))), await a.textContent('#chats'));
    await a.click('#b-resume');
    await code(a, 'r', '#resume .link');
    await a.locator('#chats li', { hasText: 'Bob' }).click();
    row('chat row', 'click', 'Bob\'s chat, its own messages; the badge goes', /Bob is here/.test(await a.textContent('#log')) && await a.isHidden('#badge-chats') && await a.isHidden('#resume'));
    await a.locator('#chats li', { hasText: 'Carol' }).click();
    const r = await a.inputValue('#resume .link');
    await paste(c, r); // in the header's sheet instead of the chat's own field
    await paste(a, await code(c, 'q', '#resume .link'));
    row('b-apply', 'reconnect code and answer in ⌗ Code', 'the right chat reconnects', await back(a, c));
    await a.locator('#chats li', { hasText: 'Bob' }).click();
    await a.click('#b-leave');
    await b.waitForSelector('#v-note:not([hidden])');
    await a.locator('#chats li', { hasText: 'Carol' }).click();
    await say(c, 'only us now');
    row('b-leave', 'A leaves Bob', 'Bob is told; the chat with Carol goes on', await got(a, 'only us now'), await b.textContent('#note-text'));
  });

  await step('give up', async () => {
    await lose(a, c);
    await Promise.all([skew(a, 601_000), skew(c, 601_000)]);
    await a.waitForSelector('#v-note:not([hidden])');
    row('resume', 'no reconnect for 10 minutes', 'the chat ends on both sides', await c.waitForSelector('#v-note:not([hidden])').then(() => true), await a.textContent('#note-text'), await c.textContent('#note-text'));
    row('UID-15 resume', 'the same', 'the page says that nobody reconnected in time, not that the peer left', !/left the chat/.test(await a.textContent('#note-text')), await a.textContent('#note-text'));
  });
  clean();
} catch (e) {
  check('net flow', false, e.message.split('\n')[0]);
} finally {
  await T.close();
  stun4.close();
  stun6.close();
}
finish();
