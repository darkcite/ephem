// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright 2026 Anton (darkcite)
// Direct mode, every control of a room, seen on four clients: an owner, two members and an
// observer (a fifth declines). Invites by paste, link and camera; what an observer may do; the
// message menu, reactions, timer and moderation for everyone; a member whose link to the owner
// is lost comes back with a reconnect code; removing, leaving, closing.
//
// Usage: node checks/e2e_ui_direct_room.mjs   (build first with ./build.sh)
import { check, finish, openCode, openSettings, toSettings } from './e2e_lib.mjs';
import { act, clean, copied, errText, film, holds, menu, msg, nick, row, say, setup, shared, step, textIs } from './e2e_ui_direct_lib.mjs';

const T = await setup();
// Every RTCPeerConnection of the page, so that a test can cut them.
const pcs = () => {
  const P = globalThis.RTCPeerConnection;
  globalThis.__pcs = [];
  globalThis.RTCPeerConnection = class extends P { constructor(...x) { super(...x); globalThis.__pcs.push(this); } };
};
const names = (p) => p.$$eval('#members li', (ls) => ls.map((l) => l.querySelector('.grow').textContent.replace(/\s+/g, ' ').trim()));
const direct = (p, n, ms = 30_000) => holds(p, (k) => { const ls = [...document.querySelectorAll('#members li')]; return ls.length === k && ls.every((l) => /\(you\)|direct/.test(l.textContent) && !/connecting|not connected/.test(l.textContent)); }, n, ms);
const got = (p, t) => msg(p, 'them', t).waitFor({ timeout: 10_000 }).then(() => true, () => false);
const all = async (list) => (await Promise.all(list)).every(Boolean);
const inviteCode = async (a, observer) => {
  const old = await a.inputValue('#room-invite .link').catch(() => '');
  await a.click(observer ? '#b-room-observer' : '#b-room-invite');
  await a.waitForFunction((o) => { const v = document.querySelector('#room-invite .link').value; return v.includes('#i=') && v !== o; }, old, { timeout: 20_000 });
  return a.inputValue('#room-invite .link');
};
const answer = async (p, inv) => {
  await openSettings(p);
  await openCode(p);
  await p.fill('#t-code', inv);
  await p.click('#b-apply');
  await p.waitForFunction(() => document.querySelector('#v-code .link')?.value.includes('#a='), null, { timeout: 20_000 });
  return p.inputValue('#v-code .link');
};
try {
  const [a, b, c, d] = await Promise.all([T.open('owner'), T.open('bob', { init: pcs }), T.open('carol'), T.open('dave')]);
  for (const [p, n] of [[a, 'Alice'], [b, 'Bob'], [c, 'Carol'], [d, 'Dave']]) await nick(p, n);

  // ---- owner alone ----
  await step('create and invite', async () => {
    await openSettings(a);
    await a.click('#b-room');
    row('b-room', 'click', 'a room of one, owner; the owner has invite buttons and the timer', (await a.textContent('#room-count')) === '1 / 16' && await a.isVisible('#b-room-invite') && await a.isVisible('#b-room-observer') && await a.isEnabled('#s-chat-ttl'));
    await say(a, 'nobody here yet');
    row('t-msg', 'the owner alone', 'the message stays 🕓', (await msg(a, 'me', 'nobody here').locator('.tick').textContent()) === '🕓');
    const i1 = await inviteCode(a, false);
    await a.click('#room-invite .copy');
    await a.click('#room-invite .share');
    row('b-room-invite .copy .share', 'click', 'an invite with QR, copied and shared', (await copied(a)) === i1 && (await shared(a)) === i1 && await a.locator('#room-invite .qr svg').count() === 1);
    const i2 = await inviteCode(a, false);
    row('b-room-invite', 'again', 'a new code replaces the old one', i2 !== i1);
    await openSettings(b);
    await openCode(b);
    b.say(false);
    await b.fill('#t-code', i2);
    await b.click('#b-apply');
    row('b-apply', 'the room invite at B, question refused', 'asked about the IP address; not joined', /Every member of the room will see your IP address/.test(b.asked.at(-1)) && await b.locator('#chats li').count() === 0, '', b.asked.at(-1));
    const ans = await answer(b, i2);
    await a.fill('#t-room-answer', 'nonsense');
    await a.click('#b-room-answer');
    row('b-room-answer', 'garbage', 'refused with a reason; the invite stays', /not a valid/.test(await textIs(a, '#error', /valid/)) && await a.isVisible('#room-invite'), await errText(a));
    await a.click('#error');
    await a.fill('#t-room-answer', ans);
    await a.click('#b-room-answer');
    const ok = await all([direct(a, 2), direct(b, 2)]);
    row('t-room-answer b-room-answer', 'B\'s answer', 'B is in the room; the used invite goes', ok && await a.isHidden('#room-invite') && (await b.textContent('#room-role')) === 'member', (await names(a)).join(' | '), (await names(b)).join(' | '));
    const sas = (await names(a)).find((x) => /Bob/.test(x)).match(/SAS (\d{3} \d{3})/)?.[1];
    row('sas', 'owner\'s row for B', 'the code that B sees', sas === await b.textContent('#sas-digits'), sas, await b.textContent('#sas-digits'));
    await b.click('#b-sas-ok');
    row('b-sas-ok', 'B', 'verified, the prompt goes', await b.isHidden('#sas') && (await b.textContent('#verified')) === 'verified');
    row('t-msg', 'a message from before B joined', 'B does not get it', !(await b.textContent('#log')).includes('nobody here yet'));
    row('b-room-invite', 'at a member', 'not offered; the timer is locked; no Remove buttons', await b.isHidden('#b-room-invite') && await b.isDisabled('#s-chat-ttl') && await b.locator('#members button').count() === 0);
  });

  await step('join by camera, observer by paste', async () => {
    await inviteCode(a, false);
    await openSettings(c);
    await openCode(c);
    await c.click('#b-scan');
    await film(c, a, '#room-invite');
    await c.waitForFunction(() => document.querySelector('#v-code .link')?.value.includes('#a='), null, { timeout: 20_000 });
    await a.click('#b-scan-room');
    await film(a, c, '#v-code');
    await c.waitForSelector('#room-confirm:not([hidden])', { timeout: 20_000 });
    row('b-scan-room', 'the owner films C\'s answer', 'C is admitted and asked before it connects to B', /1 other member/.test(await c.textContent('#room-confirm-text')) && await holds(b, () => document.querySelectorAll('#members li').length === 3), await c.textContent('#room-confirm-text'));
    await c.click('#b-room-connect');
    row('b-room-connect', 'C', 'everyone is connected directly', await all([direct(a, 3), direct(b, 3), direct(c, 3)]), (await names(c)).join(' | '));
    const obs = await inviteCode(a, true);
    await a.fill('#t-room-answer', await answer(d, obs));
    row('b-room-observer', 'D pastes the code', 'D is told that it joins as an observer', /read-only observer/.test(d.asked.at(-1)), '', d.asked.at(-1));
    await a.click('#b-room-answer');
    await d.waitForSelector('#room-confirm:not([hidden])', { timeout: 20_000 });
    await d.click('#b-room-connect');
    row('b-room-connect', 'D, observer', 'a full mesh of four; the role is shown everywhere', await all([a, b, c, d].map((p) => direct(p, 4))) && (await names(b)).some((x) => /Dave.*observer/.test(x)), (await names(b)).join(' | '));
  });
  await step('decline', async () => {
    const e = await T.open('erin');
    await nick(e, 'Erin');
    await a.fill('#t-room-answer', await answer(e, await inviteCode(a, false)));
    await a.click('#b-room-answer');
    await e.waitForSelector('#room-confirm:not([hidden])', { timeout: 20_000 });
    await e.click('#b-room-decline');
    row('b-room-decline', 'E, instead of connecting', 'E leaves; the others see four members again', await holds(e, () => !document.querySelector('#v-note').hidden) && await all([a, b].map((p) => holds(p, () => document.querySelectorAll('#members li').length === 4 && /no longer in the room/.test(document.querySelector('#log').textContent)))), await e.textContent('#note-text'));
    await e.close();
  });

  // ---- messages ----
  await step('messages', async () => {
    await say(b, 'hello room');
    row('t-msg', 'B sends', 'everyone gets it with B\'s name; B sees ✓ 3/3', await all([a, c, d].map((p) => got(p, 'hello room'))) && /Bob/.test(await msg(d, 'them', 'hello room').locator('.who').textContent()) && await holds(b, () => document.querySelector('#log li.me .tick').textContent === '✓ 3/3'), await msg(b, 'me', 'hello room').locator('.tick').textContent());
    const [ma, mb, mc, md] = [await menu(a, 'them', 'hello room'), await menu(b, 'me', 'hello room'), await menu(c, 'them', 'hello room'), await menu(d, 'them', 'hello room')];
    row('menu', 'the same message for each role', 'owner may delete for everyone; the observer only for itself, no Reply or React', ma.join() === 'Reply,React,Delete for everyone,Delete for me,Copy' && mb.join() === 'Reply,React,Edit,Delete for everyone,Copy' && mc.join() === 'Reply,React,Delete for me,Copy' && md.join() === 'Delete for me,Copy', `owner ${ma.join()}`, `observer ${md.join()}`);
    row('t-msg', 'at the observer', 'no composer; the timer is locked', await d.isHidden('#f-send') && await d.isDisabled('#s-chat-ttl'));
    await act(c, 'them', 'hello room', 'React');
    await c.locator('#log .picker button', { hasText: '👍' }).click();
    row('React', 'C', 'everyone sees who reacted', await all([a, b, d].map((p) => holds(p, () => /👍 .*Carol/.test([...document.querySelectorAll('#log .reacts')].map((x) => x.textContent).join())))), await msg(d, 'them', 'hello room').locator('.reacts').textContent());
    await act(c, 'them', 'hello room', 'Reply');
    await say(c, 'hi Bob');
    row('Reply', 'C to B', 'the quote names B, on the observer too', await got(d, 'hi Bob') && /Bob.*: hello room/.test(await msg(d, 'them', 'hi Bob').locator('.quote').textContent()));
    await act(b, 'me', 'hello room', 'Edit');
    await say(b, 'hello everyone');
    row('Edit', 'B', 'changed for everyone', await all([a, c, d].map((p) => got(p, 'hello everyone'))));
    await act(d, 'them', 'hi Bob', 'Delete for me');
    row('Delete for me', 'the observer', 'gone there only', await msg(d, 'them', 'hi Bob').count() === 0 && await msg(a, 'them', 'hi Bob').count() === 1);
    await act(a, 'them', 'hi Bob', 'Delete for me');
    await a.waitForTimeout(800);
    row('Delete for me', 'the owner, on C\'s message', 'gone at the owner only', await msg(a, 'them', 'hi Bob').count() === 0 && await msg(b, 'them', 'hi Bob').count() === 1 && await msg(c, 'me', 'hi Bob').count() === 1);
    await say(c, 'something rude');
    await got(a, 'something rude');
    await got(b, 'something rude');
    await act(a, 'them', 'something rude', 'Delete for everyone');
    const removed = (p) => holds(p, () => [...document.querySelectorAll('#log li.deleted .body')].some((x) => x.textContent === 'Removed by the room owner'));
    row('Delete for everyone', 'the owner, on C\'s message', '“Removed by the room owner” for all, C included', await all([b, c, d].map(removed)), await a.locator('#log li.deleted .body').last().textContent());
    await say(b, 'my own mistake');
    await got(c, 'my own mistake');
    await act(b, 'me', 'my own mistake', 'Delete for everyone');
    row('Delete for everyone', 'B, on its own message', 'a placeholder for all', await all([a, c].map((p) => holds(p, () => [...document.querySelectorAll('#log li.deleted .body')].some((x) => x.textContent === 'Message deleted')))));
    await b.locator('#t-msg').pressSequentially('abc', { delay: 20 });
    await b.waitForTimeout(1500);
    row('c-typing c-read', 'in a room', 'off for everyone (no “typing…”, no ✓✓)', !/typing/.test(await a.textContent('#peer-state') + await c.textContent('#peer-state')) && !/✓✓/.test(await b.textContent('#log')));
    await b.fill('#t-msg', '');
  });
  await step('timer', async () => {
    await a.selectOption('#s-chat-ttl', '5');
    const set = await all([b, c, d].map((p) => holds(p, () => document.querySelector('#s-chat-ttl').value === '5' && /The owner set messages to disappear after 5 seconds/.test(document.querySelector('#log').textContent))));
    await say(c, 'short-lived');
    await all([a, b, d].map((p) => got(p, 'short-lived')));
    const t = Date.now();
    const gone = await all([a, b, c, d].map((p) => holds(p, () => ![...document.querySelectorAll('#log .body')].some((x) => x.textContent === 'short-lived'), null, 12_000)));
    const left = [];
    for (const p of [a, b, c, d]) if (await p.evaluate(() => [...document.querySelectorAll('#log .body')].some((x) => x.textContent === 'short-lived'))) left.push(p.who);
    row('s-chat-ttl', 'owner: 5 s; C sends', 'told to all; the message goes at the sender', set && !left.includes('carol'));
    row('UID-1 s-chat-ttl', 'the same', 'the message goes at everyone who received it', gone, `after ${((Date.now() - t) / 1000).toFixed(0)} s still shown at: ${left.join(', ') || 'nobody'}`);
    await a.selectOption('#s-chat-ttl', '0');
    row('s-chat-ttl', 'owner: off', 'told to all', await all([b, d].map((p) => holds(p, () => /The owner turned off disappearing messages/.test(document.querySelector('#log').textContent)))));
  });

  // ---- connection ----
  await step('details', async () => {
    await b.click('#b-info');
    const pb = await textIs(b, '#diag-path', /↔/, 12_000);
    await b.click('#b-drop');
    await holds(b, () => /connecting/.test(document.querySelector('#members').textContent));
    row('b-info b-drop', 'a member', 'the path to the owner; the links to the others drop and come back by themselves', /↔/.test(pb) && await all([b, c, d].map((p) => direct(p, 4))), '', pb);
    await b.click('#b-info');
    await a.click('#b-info');
    const pa = await textIs(a, '#diag-path', /↔/, 10_000);
    row('UID-24 b-info', 'the owner', 'a path, or no “measuring…” that never ends', !/measuring/.test(pa), pa);
    const before = (await names(a)).join();
    if (await a.isVisible('#b-drop')) await a.click('#b-drop');
    await a.waitForTimeout(1500);
    row('UID-24 b-drop', 'the owner', 'links drop, or the button is not offered', (await names(a)).join() !== before || await a.isHidden('#b-drop'), 'nothing changes');
    await a.click('#b-info');
  });
  await step('owner link lost', async () => {
    await b.evaluate(() => { for (const p of globalThis.__pcs) p.close(); });
    const lost = await b.waitForSelector('#resume:not([hidden])', { timeout: 45_000 }).then(() => true, () => false);
    row('resume', 'B loses every connection', 'B is told that the owner is unreachable and offered a reconnect code', lost && /Direct path to the room owner lost/.test(await b.textContent('#log')), '', await b.textContent('#peer-state'));
    if (!lost) return;
    await holds(a, () => /Bob.*(reconnecting|not connected)/.test(document.querySelector('#members').textContent), null, 45_000);
    await b.click('#b-resume');
    await b.waitForFunction(() => document.querySelector('#resume .link').value.includes('#r='), null, { timeout: 20_000 });
    await openCode(a);
    await a.fill('#t-code', await b.inputValue('#resume .link'));
    await a.click('#b-apply');
    await a.waitForFunction(() => document.querySelector('#resume .link').value.includes('#q='), null, { timeout: 20_000 });
    await b.fill('#t-resume', await a.inputValue('#resume .link'));
    await b.click('#b-resume-apply');
    const again = await holds(b, () => document.querySelector('#resume').hidden && /owner direct/.test(document.querySelector('#members').textContent.replace(/\s+/g, ' ')), null, 20_000);
    // Links to other members come back by themselves (T2); a missed attempt is repeated after 60 s.
    const mesh = await all([b, c, d].map((p) => holds(p, () => ![...document.querySelectorAll('#members li')].some((l) => /connecting|not connected/.test(l.textContent)), null, 95_000)));
    row('b-resume', 'B\'s code at the owner, the answer at B', 'B is back; the links to the others follow', again && mesh, (await names(a)).join(' | '), (await names(b)).join(' | '));
    row('UID-25 resume', 'the owner, after B is back', 'the used code goes; the status chip is “room open”', await a.isHidden('#resume') && (await a.textContent('#status')) === 'room open', `card “Direct path lost” visible: ${await a.isVisible('#resume')}; status “${await a.textContent('#status')}”`);
    await say(b, 'back in the room');
    row('t-msg', 'B, after reconnecting', 'everyone gets it', await all([a, c, d].map((p) => got(p, 'back in the room'))));
  });

  // ---- members go, the room closes ----
  await step('remove, leave, close', async () => {
    const rm = a.locator('#members li', { hasText: 'Carol' }).locator('button');
    a.say(false);
    await rm.click();
    row('Remove', 'question refused', 'C stays', /Remove .*Carol/.test(a.asked.at(-1)) && (await names(a)).length === 4, a.asked.at(-1));
    await rm.click();
    await c.waitForSelector('#v-note:not([hidden])');
    row('Remove', 'confirmed', 'C is told; the others see three members', /removed from the room/.test(await c.textContent('#note-text')) && await all([a, b, d].map((p) => holds(p, () => document.querySelectorAll('#members li').length === 3))) && /You removed .*Carol/.test(await a.textContent('#log')), (await names(a)).join(' | '), await c.textContent('#note-text'));
    await b.click('#b-leave');
    row('b-leave', 'a member', 'B: “You left the room”; the others are told', /You left the room/.test(await b.textContent('#note-text')) && await all([a, d].map((p) => holds(p, () => /Bob.*no longer in the room/.test(document.querySelector('#log').textContent)))), '', await b.textContent('#note-text'));
    a.say(false);
    await a.click('#b-leave');
    row('b-leave', 'the owner, question refused', 'the room stays', /Close the room for everyone/.test(a.asked.at(-1)) && await a.isVisible('#v-chat'), a.asked.at(-1));
    await a.click('#b-leave');
    await d.waitForSelector('#v-note:not([hidden])');
    row('b-leave', 'the owner, confirmed', 'the room closes for everyone', /You closed the room/.test(await a.textContent('#note-text')) && /owner closed the room/.test(await d.textContent('#note-text')), await a.textContent('#note-text'), await d.textContent('#note-text'));
    for (const p of [a, b, c, d]) await p.click('#b-again');
    row('b-again', 'Close on all', 'no rooms left', (await Promise.all([a, b, c, d].map((p) => p.locator('#chats li').count()))).every((x) => x === 0));
  });
  await step('identity change with an empty room', async () => {
    await openSettings(a);
    await a.click('#b-room');
    const id = await a.textContent('#me');
    await toSettings(a);
    await a.click('#b-id-save');
    await a.fill('#i-label', 'R');
    await a.fill('#i-pass', 'correct horse battery');
    await a.fill('#i-pass2', 'correct horse battery');
    await Promise.all([a.waitForEvent('download'), a.click('#b-id-do-save')]);
    await a.click('#b-id-temp');
    const refused = /Close your open chats/.test(await errText(a));
    await a.click('#tab-chats');
    const inv = refused ? '' : await inviteCode(a, false);
    let joined = refused;
    if (inv) {
      await a.fill('#t-room-answer', await answer(b, inv));
      await a.click('#b-room-answer');
      joined = await all([direct(a, 2, 12_000), direct(b, 2, 12_000)]);
    }
    row('UID-26 b-id-temp', 'while a room of one is open', 'refused as for any open room, or the room still works', joined, `refused: ${refused}; identity ${id} → ${await a.textContent('#me')}; members ${(await names(a)).join(' | ')}`, await errText(b) || await b.textContent('#status'));
  });
  clean();
} catch (e) {
  check('room flow', false, e.message.split('\n')[0]);
} finally {
  await T.close();
}
finish();
