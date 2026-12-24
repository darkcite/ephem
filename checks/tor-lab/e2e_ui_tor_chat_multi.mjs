// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright 2026 Anton (darkcite)
// Several chats and a room at once in one Tor tab, two phone-sized clients, and leaving Tor mode
// with an open chat.
//
// Needs `checks/tor-lab/lab.sh up` and `./build.sh`. UI_ONLY=<regex> runs some steps only.
import { openCode, toChats, toHome, toSettings } from '../e2e_lib.mjs';
import { chatUp, clear, errText, got, holds, invite, join, msg, nick, paste, reach, row, run, say, seen, step, T, text, textIs, time, up } from './e2e_ui_tor_chat_lib.mjs';

const pick = (p, t) => p.locator('#chats li', { hasText: t }).filter({ hasNotText: 'Room of' }).first().click();

await run(async ({ base, open }) => {
  await step('three chats and a room in one tab', async () => {
    const [a, b, c] = await Promise.all([open('A'), open('B'), open('C')]);
    await Promise.all([a, b, c].map(reach));
    const d = await open('D', { ctx: c.context() });
    await reach(d);
    for (const [p, n] of [[a, 'Alice'], [b, 'Bob'], [c, 'Carol'], [d, 'Dave']]) { await nick(p, n); await toHome(p); }
    // Three invites at once, opened at the same time.
    const links = [await invite(a), await invite(a), await invite(a)];
    const t = Date.now();
    await Promise.all([b, c, d].map((p, i) => paste(p, links[i])));
    await Promise.all([b, c, d].map((p) => chatUp(p)));
    await a.waitForFunction(() => document.querySelectorAll('#chats li.ok').length === 3, null, { timeout: T });
    time('three invites opened together: all connected', Date.now() - t);
    const names = await textIs(a, '#chats', /Bob[^]*|Dave[^]*/, 15_000);
    row('#chats', 'three invites opened together', 'three chats with the right names', /Bob/.test(names) && /Carol/.test(names) && /Dave/.test(names), names);
    // The room, with B in it too.
    await toHome(a);
    await a.click('#b-room');
    await a.click('#b-room-invite');
    await a.waitForFunction(() => document.querySelector('#room-invite .link').value.includes('#t='));
    await toHome(b);
    await paste(b, await a.inputValue('#room-invite .link'));
    await b.waitForFunction(() => document.querySelectorAll('#members li').length === 2, null, { timeout: T });
    row('#b-room', 'with three chats open', 'the room works beside them', await a.locator('#chats li').count() === 4, await text(a, '#chats'));
    // Everyone writes while A looks at the room.
    await say(b, 'in the room');
    await pick(b, 'Alice');
    await say(b, 'b private');
    await say(c, 'c private');
    await say(d, 'd private');
    await got(a, 'in the room');
    const three = await holds(a, () => document.querySelector('#badge-chats').textContent === '3' && !document.querySelector('#badge-chats').hidden, null, 60_000);
    row('#badge-chats', '3 private messages while the room is on screen', 'badge 3, one badge per chat, the room is not mixed up', three && await a.locator('#chats li .badge').count() === 3 && !/private/.test(await text(a, '#log')), await text(a, '#chats'));
    row('#notices', 'the same', 'notices without the text', /New message/.test(await seen(a, '#notices')) && !/private/.test(await seen(a, '#notices')), await seen(a, '#notices'));
    let right = true;
    for (const [n, x] of [['Bob', 'b private'], ['Carol', 'c private'], ['Dave', 'd private']]) {
      await a.locator('#chats li', { hasText: n }).filter({ hasNotText: 'Your room' }).first().click();
      await got(a, x);
      const log = await text(a, '#log');
      right &&= log.includes(x) && (log.match(/private/g) || []).length === 1;
      await say(a, `for ${n} only`);
    }
    const r = await Promise.all([got(b, 'for Bob only'), got(c, 'for Carol only'), got(d, 'for Dave only')]);
    row('#chats li', 'open each, answer', 'each message only in its chat, the answers reach the right client', right && r.every(Boolean) && !(await text(b, '#log')).includes('Carol only') && !(await text(c, '#log')).includes('Dave only') && await a.isHidden('#badge-chats'));
    // One client is lost; the others go on.
    await pick(a, 'Carol');
    await a.click('#b-leave');
    await a.click('#b-again');
    await textIs(c, '#v-note', /left/, 60_000);
    row('#b-leave', 'one of the chats', 'only that chat ends', await a.locator('#chats li').count() === 3 && await b.isVisible('#v-chat') && await d.isVisible('#v-chat'), await text(a, '#chats'), await text(c, '#v-note'));
    // Two chats with the same person.
    await clear(c);
    const l1 = await invite(a);
    await toHome(b);
    await paste(b, l1);
    await b.waitForFunction(() => document.querySelectorAll('#chats li.ok').length >= 3 || !document.querySelector('#error').hidden, null, { timeout: T }).catch(() => {});
    row('second chat with one peer', 'B opens another invite of A', 'a separate chat, or a clear refusal', await b.locator('#chats li').count() === 3 || await errText(b) !== '', await text(a, '#chats'), `${await text(b, '#chats')} ${await errText(b)}`);
    // Mode switch with open chats.
    b.say(false);
    await toSettings(b);
    await b.locator('#v-settings .tor-only a.mode-switch').click();
    await b.waitForTimeout(500);
    row('Switch to direct mode', 'with open chats, No', 'asks; still in Tor mode, chats alive', /ends your open chats/.test(b.asked.at(-1)) && /tor\.html/.test(b.url()), '', b.asked.at(-1));
    await pick(a, 'Bob');
    await toSettings(b);
    const t2 = Date.now();
    await b.locator('#v-settings .tor-only a.mode-switch').click();
    await b.waitForURL(/\/app\/$/, { timeout: 15_000 });
    await up(b);
    row('Switch to direct mode', 'Yes', 'direct mode, no chats', /\/app\/$/.test(b.url()) && await b.locator('#chats li').count() === 0 && await b.isVisible('#b-tor'), '', b.url());
    const left = await a.waitForFunction(() => [...document.querySelectorAll('#chats li')].filter((l) => /Chat ended|Room closed/.test(l.textContent) || l.classList.contains('bad')).length >= 1, null, { timeout: 90_000 }).then(() => true, () => false);
    time('mode switch: until the peer is told', Date.now() - t2);
    row('Switch to direct mode', 'on the peer', 'A\'s chat with B ends with a reason', left, `${await text(a, '#chats')} | ${await seen(a, '#v-note')}`);
    await b.click('#b-tor');
    await b.waitForURL(/tor\.html/);
    await up(b);
    row('#b-tor', 'click in direct mode', 'Tor mode', /tor\.html/.test(b.url()), '', b.url());
    await Promise.all([a, b, c].map((p) => p.context().close()));
  });

  await step('two phones', async () => {
    const phone = { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2 };
    const [a, b] = await Promise.all([open('A', phone), open('B', phone)]);
    const wide = (p) => p.evaluate(() => Math.max(document.documentElement.scrollWidth, document.querySelector('#pane').scrollWidth) - innerWidth);
    const inView = (p, sel) => p.evaluate((s) => { const r = document.querySelector(s)?.getBoundingClientRect(); return !!r && r.width > 0 && r.top >= 0 && r.bottom <= innerHeight + 1 && r.left >= 0 && r.right <= innerWidth + 1; }, sel);
    row('phone start', '390x844', 'the list first, four tabs and Code in view, no sideways scroll', await a.isVisible('#b-new') && await inView(a, '#b-code') && await inView(a, '#tab-settings') && await wide(a) <= 0, `overflow ${await wide(a)} px`);
    await Promise.all([a, b].map(reach));
    await a.tap('#b-new');
    row('#b-new', 'tap', 'the New page with Back', await a.isVisible('#v-start') && await a.isVisible('#b-back'));
    await a.tap('#b-back');
    row('#b-back', 'tap', 'the list again', await a.isVisible('#list-chats') && await a.isHidden('#b-back'));
    await a.tap('#b-new');
    await a.tap('#b-invite');
    await a.waitForFunction(() => document.querySelector('#v-code .link')?.value.includes('#t='));
    row('invite screen', 'phone', 'QR code and Copy fit the width', await wide(a) <= 0 && await a.evaluate(() => { const r = document.querySelector('#v-code .qr svg').getBoundingClientRect(); return r.width >= 200 && r.right <= innerWidth; }), `overflow ${await wide(a)} px`);
    const link = await a.inputValue('#v-code .link');
    await b.tap('#b-code');
    await b.fill('#t-code', link);
    await b.tap('#b-apply');
    await chatUp(a, b);
    row('#b-apply', 'tap', 'both chats open, the field and Send in view', await inView(a, '#t-msg') && await inView(b, '#b-send') && await wide(a) <= 0 && await wide(b) <= 0, `overflow ${await wide(a)}`, `overflow ${await wide(b)}`);
    for (const [p, q] of [[a, b], [b, a]]) {
      await p.fill('#t-msg', `from phone ${p.who}`);
      await p.tap('#b-send');
      await got(q, `from phone ${p.who}`);
    }
    row('#b-send', 'tap on both', 'messages both ways', true);
    await a.fill('#t-msg', 'w'.repeat(300));
    await a.tap('#b-send');
    await got(b, 'www');
    row('long word', '300 characters without a space', 'wraps, no sideways scroll', await wide(a) <= 0 && await wide(b) <= 0, `overflow ${await wide(a)}`, `overflow ${await wide(b)}`);
    for (let i = 0; i < 12; i++) await say(a, `line ${i}`);
    await got(b, 'line 11');
    await b.waitForTimeout(500);
    row('#log', '12 more messages', 'the newest is in view above the field on both', await b.evaluate(() => { const l = [...document.querySelectorAll('#log li')].at(-1).getBoundingClientRect(); const f = document.querySelector('#f-send').getBoundingClientRect(); return l.bottom <= f.top + 2 && l.top > 0; }) && await inView(a, '#t-msg'));
    await msg(b, 'them', 'line 11').locator('.body').tap();
    row('message menu', 'tap a message on a phone', 'the buttons fit the width', await msg(b, 'them', 'line 11').locator('.acts button').count() === 4 && await wide(b) <= 0 && await b.evaluate(() => [...document.querySelectorAll('.acts button')].every((x) => { const r = x.getBoundingClientRect(); return r.right <= innerWidth && r.left >= 0; })));
    await b.tap('#b-back');
    await say(a, 'are you there');
    const badge = await holds(b, () => !document.querySelector('#badge-chats').hidden && document.querySelector('#badge-chats').textContent !== '0', null, 20_000);
    row('#b-back in a chat', 'B taps Back, A writes', 'the list shows the chat with an unread badge', badge, '', `${await text(b, '#chats')}; notices "${await seen(b, '#notices')}"`);
    await a.waitForTimeout(3000);
    const tick = await a.locator('#log li.me').last().locator('.tick').textContent();
    row('read receipt', 'B is on the list, not in the chat', 'A does not show ✓✓', tick !== '✓✓', tick);
    await b.locator('#chats li').first().tap();
    row('#chats li', 'tap', 'the chat with the message', await b.isVisible('#v-chat') && await got(b, 'are you there', 5000));
    await a.tap('#tab-settings');
    row('#tab-settings', 'tap', 'Settings, no sideways scroll', await a.isVisible('#v-settings') && await wide(a) <= 0, `overflow ${await wide(a)}`);
    await a.tap('#tab-chats');
    await a.locator('#chats li').first().tap();
    await a.tap('#b-leave');
    row('#b-leave', 'tap', 'both see the end', /You left/.test(await text(a, '#v-note')) && /left/.test(await textIs(b, '#v-note', /left/, 60_000)), await text(a, '#v-note'), await text(b, '#v-note'));
    await Promise.all([a, b].map((p) => p.context().close()));
  });
});
