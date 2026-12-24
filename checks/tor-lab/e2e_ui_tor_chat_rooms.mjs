// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright 2026 Anton (darkcite)
// Rooms in Tor mode, four clients (the observer is a second tab of the third profile): every
// control of the owner, a member and an observer; removing, leaving, closing.
//
// Needs `checks/tor-lab/lab.sh up` and `./build.sh`. UI_ONLY=<regex> runs some steps only.
import { openCode, toHome } from '../e2e_lib.mjs';
import { act, clear, copied, errText, got, holds, menu, msg, nick, paste, reach, row, run, say, seen, step, sysCount, T, text, textIs, time } from './e2e_ui_tor_chat_lib.mjs';

/** Every row of `p`'s member list is itself or linked via Tor, and there are `n` rows. */
const mesh = (p, n) => p.waitForFunction((n) => {
  const ls = [...document.querySelectorAll('#members li')];
  return ls.length === n && ls.every((l) => /\(you\)|via Tor/.test(l.textContent));
}, n, { timeout: T });
const roomLink = async (a, button) => {
  const old = await a.inputValue('#room-invite .link').catch(() => '');
  await a.click(button);
  await a.waitForFunction((o) => { const v = document.querySelector('#room-invite .link').value; return v.includes('#t=') && v !== o; }, old, { timeout: 15_000 });
  return a.inputValue('#room-invite .link');
};
const enter = async (a, p, button) => {
  const link = await roomLink(a, button);
  await toHome(p);
  const t = Date.now();
  await paste(p, link);
  await p.waitForSelector('#v-chat:not([hidden])', { timeout: T });
  await p.waitForFunction(() => document.querySelectorAll('#members li').length >= 2, null, { timeout: T });
  return Date.now() - t;
};
const member = (p, name) => p.locator('#members li', { hasText: name });

await run(async ({ open }) => {
  const [a, b, c] = await Promise.all([open('A'), open('B'), open('C')]);
  await Promise.all([a, b, c].map(reach));
  const d = await open('D', { ctx: c.context() });
  await reach(d);
  for (const [p, n] of [[a, 'Alice'], [b, 'Bob'], [c, 'Carol'], [d, 'Dave']]) { await nick(p, n); await toHome(p); }

  await step('create and invite', async () => {
    await a.click('#b-room');
    row('#b-room', 'click', 'a room with its owner, 1 / 16, "Invite members"', /1 \/ 16/.test(await textIs(a, '#room-count', /16/)) && await text(a, '#verified') === 'owner' && await a.isVisible('#b-room-invite') && await a.isVisible('#b-room-observer'), await seen(a, '#room'));
    await say(a, 'alone');
    row('#t-msg', 'the owner writes alone', 'shown as waiting, "Nobody else in the room yet"', await a.locator('#log li.me .tick').last().getAttribute('title') === 'Nobody else in the room yet');
    const l1 = await roomLink(a, '#b-room-invite');
    await a.click('#room-invite .copy');
    row('#b-room-invite, .copy', 'click', 'QR and a Tor link, copied, no answer field', await copied(a) === l1 && await a.locator('#room-invite .qr svg').count() === 1 && await a.isHidden('#t-room-answer') && await a.isHidden('#b-room-answer'), await seen(a, '#room-invite .note'));
    const l2 = await roomLink(a, '#b-room-invite');
    row('#b-room-invite', 'again', 'another link', l1 !== l2);
    // B says no first.
    b.say(false);
    await paste(b, l2);
    row('room invite', 'B answers No to the question', 'the question names a room through Tor; nothing joined', /invite to a room, through Tor/.test(b.asked.at(-1)) && await b.locator('#chats li').count() === 0, '', b.asked.at(-1));
    const t = Date.now();
    await paste(b, l2);
    await b.waitForSelector('#v-chat:not([hidden])', { timeout: T });
    await Promise.all([mesh(a, 2), mesh(b, 2)]);
    time('room: first member, invite to member list', Date.now() - t);
    row('room invite', 'B answers OK', 'both list 2 members, the invite disappears from the owner', /2 \/ 16/.test(await text(a, '#room-count')) && await a.isHidden('#room-invite') && /member/.test(await text(b, '#room-role')), await text(a, '#members'), await text(b, '#members'));
    row('#room-confirm', 'B joined', 'no question about IP addresses over Tor', await b.isHidden('#room-confirm'));
    row('#room-owner', 'on a member', 'no invite buttons, no Remove', await b.isHidden('#b-room-invite') && await b.locator('#members button').count() === 0);
    const [so, sm] = [(/SAS (\d{3} \d{3})/.exec(await text(a, '#members')) || [])[1], await text(b, '#sas-digits')];
    row('#sas (room)', 'compare', 'the owner\'s list and the member show the same safety code', so === sm, so, sm);
    await b.click('#b-sas-ok');
    row('#b-sas-ok (room)', 'click on the member', 'verified', await text(b, '#verified') === 'verified' && await b.isHidden('#sas'));
  });

  await step('third member and observer', async () => {
    time('room: second member, invite to member list', await enter(a, c, '#b-room-invite'));
    await Promise.all([mesh(a, 3), mesh(b, 3), mesh(c, 3)]);
    const t = Date.now();
    await enter(a, d, '#b-room-observer');
    row('#b-room-observer', 'D opens it', 'the question says read-only observer', /read-only observer/.test(d.asked.at(-1)), '', d.asked.at(-1));
    await Promise.all([a, b, c, d].map((p) => mesh(p, 4)));
    time('room: observer, invite to the full mesh of 4', Date.now() - t);
    row('#members', '4 clients', 'the same 4 members with roles on every side, all "via Tor"', /owner/.test(await member(d, 'Alice').textContent()) && /observer/.test(await member(b, 'Dave').textContent()) && /observer/.test(await text(d, '#room-role')), await text(a, '#members'), await text(d, '#members'));
  });

  await step('room messages', async () => {
    const all = [a, b, c, d];
    for (const p of [a, b, c]) {
      const t = Date.now();
      await say(p, `hi from ${p.who}`);
      const ok = await Promise.all(all.filter((x) => x !== p).map((x) => got(x, `hi from ${p.who}`)));
      time(`room message from ${p.who} shown to all 3`, Date.now() - t);
      const full = await holds(p, () => /✓ 3\/3/.test([...document.querySelectorAll('#log li.me .tick')].at(-1).textContent), null, 30_000);
      row('#t-msg (room)', `${p.who} writes`, 'shown to the 3 others with the name, ✓ 3/3', ok.every(Boolean) && full && /Alice|Bob|Carol/.test(await msg(d, 'them', `hi from ${p.who}`).locator('.who').textContent()), await p.locator('#log li.me .tick').last().textContent());
    }
    row('observer', 'the field and the menu', 'no field; the menu has only Delete for me and Copy', await d.isHidden('#f-send') && (await menu(d, 'them', 'hi from B')).join() === 'Delete for me,Copy', '', (await menu(d, 'them', 'hi from B')).join());
    await act(c, 'them', 'hi from B', 'Reply');
    await say(c, 'agreed');
    await got(d, 'agreed');
    row('Reply (room)', 'C to B', 'quoted with the author\'s name', /Bob.*hi from B/.test(await msg(d, 'them', 'agreed').locator('.quote').textContent()), '', await msg(d, 'them', 'agreed').locator('.quote').textContent());
    await act(b, 'them', 'agreed', 'React');
    await msg(b, 'them', 'agreed').locator('.picker button', { hasText: '👍' }).click();
    const re = await holds(d, () => [...document.querySelectorAll('.reacts')].some((x) => /👍/.test(x.textContent)), null, 30_000);
    row('React (room)', 'B on C\'s message', 'the others see it with the name', re, '', await d.evaluate(() => [...document.querySelectorAll('.reacts')].map((x) => x.textContent).join('')));
    await act(b, 'me', 'hi from B', 'Edit');
    await say(b, 'hi again from B');
    row('Edit (room)', 'B', 'everyone sees the new text', (await Promise.all([a, c, d].map((x) => got(x, 'hi again from B')))).every(Boolean));
    // The owner moderates.
    await act(a, 'them', 'agreed', 'Delete for everyone');
    const mod = await Promise.all([b, c, d].map((x) => holds(x, () => /Removed by the room owner/.test(document.querySelector('#log').textContent), null, 30_000)));
    row('Delete for everyone (owner)', 'the owner removes C\'s message', '"Removed by the room owner" everywhere', mod.every(Boolean) && /You removed this message/.test(await text(a, '#log')), await text(a, '#log'));
    row('#s-chat-ttl (room)', 'read on a member', 'only the owner can set it', await b.isDisabled('#s-chat-ttl') && await a.isEnabled('#s-chat-ttl'));
    await a.selectOption('#s-chat-ttl', '5');
    const told = await Promise.all([b, c, d].map((x) => holds(x, () => /owner set messages to disappear after 5 seconds/.test(document.querySelector('#log').textContent), null, 30_000)));
    await say(b, 'short lived');
    await got(d, 'short lived');
    const gone = await Promise.all([a, b, c, d].map((x) => holds(x, () => !/short lived/.test(document.querySelector('#log').textContent), null, 30_000)));
    row('#s-chat-ttl (room)', 'the owner picks 5 s, B writes', 'all are told; the message disappears everywhere', told.every(Boolean) && gone.every(Boolean), `told ${told}`, `gone ${gone}`);
    await a.selectOption('#s-chat-ttl', '0');
  });

  await step('member loses its links', async () => {
    const t = Date.now();
    await b.click('#b-info');
    await b.click('#b-drop');
    await b.click('#b-info');
    await say(b, 'after the loss');
    const ok = await Promise.all([a, c, d].map((x) => got(x, 'after the loss', T)));
    await Promise.all([a, b, c, d].map((p) => mesh(p, 4)));
    time('room: member links lost to the full mesh again', Date.now() - t);
    row('#b-drop (room)', 'on B', 'redialled, the queued message reaches everyone', ok.every(Boolean));
  });

  await step('remove, leave, close', async () => {
    a.say(false);
    await member(a, 'Carol').locator('button', { hasText: 'Remove' }).click();
    const asked = a.asked.at(-1);
    const still = await a.locator('#members li').count();
    await member(a, 'Carol').locator('button', { hasText: 'Remove' }).click();
    const nc = await textIs(c, '#v-note', /removed/, 60_000);
    await Promise.all([a, b, d].map((p) => mesh(p, 3)));
    row('Remove', 'the owner removes C (No, then Yes)', 'asks; C is told that it was removed; the others list 3 and say so', /Remove Carol/.test(asked) && still === 4 && /You were removed/.test(nc) && await sysCount(a, 'You removed Carol') === 1 && await sysCount(b, 'no longer in the room') === 1, asked, nc);
    await say(b, 'without Carol');
    await got(d, 'without Carol');
    row('Remove', 'a message afterwards', 'C does not get it', !(await text(c, '#chat-slot')).includes('without Carol'));
    await clear(c);
    // Back in with a new invite.
    await enter(a, c, '#b-room-invite');
    await Promise.all([a, b, c, d].map((p) => mesh(p, 4)));
    row('#b-room-invite', 'C again, with a new invite', 'back in the room', true, await text(a, '#room-count'));
    row('history', 'C joins later', 'no old messages', !(await text(c, '#log')).includes('without Carol'));
    await b.click('#b-leave');
    row('#b-leave (member)', 'B', '"You left the room"', /You left the room/.test(await text(b, '#v-note')), '', await text(b, '#v-note'));
    await Promise.all([a, c, d].map((p) => mesh(p, 3)));
    row('#b-leave (member)', 'on the others', '3 members, "no longer in the room"', await sysCount(a, 'Bob') > 0 && await sysCount(d, 'no longer in the room') > 0, await text(a, '#room-count'), await text(d, '#room-count'));
    a.say(false);
    await a.click('#b-leave');
    const kept = await a.isVisible('#v-chat');
    await a.click('#b-leave');
    const ends = await Promise.all([c, d].map((p) => textIs(p, '#v-note', /closed|left/i, 60_000)));
    row('#b-leave (owner)', 'No, then Yes', 'asks "Close the room for everyone?"; everyone is told that the owner closed it', kept && /Close the room for everyone/.test(a.asked.at(-1)) && ends.every((x) => /owner closed the room/.test(x)), await text(a, '#v-note'), ends.join(' / '));
    await clear(a, b, c, d);
  });

  await step('owner disappears', async () => {
    await a.click('#b-room');
    await enter(a, b, '#b-room-invite');
    const link = await roomLink(a, '#b-room-invite');
    await a.reload();
    const nb = await textIs(b, '#v-note', /closed|left/i, 90_000);
    row('page reload (owner)', 'A reloads', 'the member is told that the room is closed', /closed the room/.test(nb), '', nb || `${await text(b, '#status')} / ${await text(b, '#peer-state')}`);
    await clear(b);
    await paste(b, link);
    const t = Date.now();
    await b.waitForFunction(() => !/Connecting through/.test(document.querySelector('#note-title')?.textContent), null, { timeout: 60_000 }).catch(() => {});
    const e = await seen(b, '#v-note');
    row('room invite', 'opened after the owner reloaded', 'B is told that it does not work any more, or how long it tries', !/direct connection/.test(e) && /room|invite|attempt/i.test(e), `${Math.round((Date.now() - t) / 1000)} s`, e);
    await clear(b);
  });
});
