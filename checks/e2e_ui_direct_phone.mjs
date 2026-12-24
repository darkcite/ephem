// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright 2026 Anton (darkcite)
// Direct mode on two phones (390 × 844, touch): the main flows by tapping, seen on both: list
// and pane, Back, codes, chat, menu, reconnect card, contact, settings; at every stop nothing is
// wider than the screen and the controls can be tapped. Then the same main flow with the
// keyboard alone on a desktop window.
//
// Usage: node checks/e2e_ui_direct_phone.mjs   (build first with ./build.sh)
import { check, finish, PASS } from './e2e_lib.mjs';
import { chatUp, clean, errText, holds, msg, nick, row, setup, skew, step, textIs } from './e2e_ui_direct_lib.mjs';

const T = await setup();
const PHONE = { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true };
const code = async (p, kind, sel = '#v-code .link') => {
  await p.waitForFunction(([s, k]) => document.querySelector(s)?.value.includes(`#${k}=`), [sel, kind], { timeout: 20_000 });
  return p.inputValue(sel);
};
const got = (p, t) => msg(p, 'them', t).waitFor({ timeout: 10_000 }).then(() => true, () => false);
/** Nothing sticks out sideways; every enabled control on screen is at least 24 px and not covered. */
const fits = async (p, where) => {
  const r = await p.evaluate(() => {
    const out = [];
    for (const e of document.querySelectorAll('button, a[href], select, input, textarea')) {
      const b = e.getBoundingClientRect();
      if (!b.width || !b.height || b.bottom < 0 || b.top > innerHeight || getComputedStyle(e).visibility === 'hidden') continue;
      if (b.right > innerWidth + 1 || b.left < -1) out.push(`${e.id || e.textContent.trim().slice(0, 20)} sticks out (${Math.round(b.left)}–${Math.round(b.right)})`);
    }
    return { wide: document.documentElement.scrollWidth - innerWidth, pane: document.querySelector('#pane').scrollWidth - document.querySelector('#pane').clientWidth, out };
  });
  row('layout', where, 'nothing wider than the screen', r.wide <= 0 && r.pane <= 0 && !r.out.length, JSON.stringify(r));
};
try {
  const [a, b] = await Promise.all([T.open('phone-a', PHONE), T.open('phone-b', PHONE)]);
  await nick(a, 'Alice with a rather long name');
  await nick(b, 'Bob');
  for (const p of [a, b]) await p.selectOption('#s-privacy', '2');
  await fits(a, 'Settings');

  await step('codes', async () => {
    await b.tap('#tab-chats');
    row('tab-chats', 'tap', 'the list, no pane', await b.isVisible('#b-new') && await b.isHidden('#pane'));
    await b.tap('#b-code');
    await fits(b, 'Got a code?');
    await b.fill('#t-code', 'not a code');
    await b.tap('#b-apply');
    await b.waitForTimeout(400);
    row('UID-27 b-apply', 'a wrong code from the list', 'the reason is visible', await b.isVisible('#error'), '', `error “${await errText(b)}”, visible: ${await b.isVisible('#error')}`);
    await a.tap('#tab-chats');
    await a.tap('#b-new');
    row('b-new', 'tap', 'the New pane full screen, with Back', await a.isVisible('#b-invite') && await a.isVisible('#b-back') && await a.isHidden('#side'));
    await fits(a, 'New');
    await a.tap('#b-invite');
    const inv = await code(a, 'i');
    await fits(a, 'an invite');
    await a.tap('#b-back');
    row('b-back', 'tap on the invite', 'the list, with the invite waiting', await a.isHidden('#pane') && /Invite \(waiting\)/.test(await a.textContent('#chats')));
    await a.locator('#chats li').tap();
    row('chat row', 'tap', 'the invite again', (await a.inputValue('#v-code .link')) === inv && await a.isVisible('#v-code'));
    await b.tap('#b-code');
    await b.fill('#t-code', inv);
    await b.tap('#b-apply');
    await a.fill('#t-answer', await code(b, 'a'));
    await fits(b, 'an answer');
    await a.tap('#b-answer');
    await chatUp(a, b);
    row('b-answer', 'tap', 'the chat opens on both phones', await a.isVisible('#t-msg') && await b.isVisible('#t-msg'));
    await fits(a, 'a chat');
  });
  await step('chat', async () => {
    await b.tap('#b-sas-ok');
    for (let i = 0; i < 14; i++) { await a.fill('#t-msg', `line ${i} of a longer conversation on a small screen`); await a.tap('#b-send'); }
    row('b-send', '14 messages', 'all arrive; the newest is on screen on both; the composer too', await got(b, 'line 13') && await msg(b, 'them', 'line 13').evaluate((e) => { const r = e.getBoundingClientRect(); return r.top > 0 && r.bottom < innerHeight; }) && await b.locator('#b-send').evaluate((e) => e.getBoundingClientRect().bottom <= innerHeight));
    await msg(b, 'them', 'line 13').locator('.body').tap();
    await fits(b, 'the message menu');
    await b.locator('#log .acts button', { hasText: 'React' }).tap();
    await fits(b, 'the reaction picker');
    await b.locator('#log .picker button', { hasText: '❤️' }).tap();
    row('React', 'tap', 'the other phone shows it', await holds(a, () => /❤️ peer/.test(document.querySelector('#log').textContent)));
    await a.fill('#t-msg', 'W'.repeat(300));
    await a.tap('#b-send');
    await got(b, 'WWWW');
    await fits(b, 'a 300-letter word');
    await b.tap('#b-info');
    await textIs(b, '#diag-path', /↔/, 12_000);
    await fits(b, 'connection details');
    await b.tap('#b-info');
  });
  await step('on the list', async () => {
    await b.tap('#b-back');
    row('b-back', 'tap in the chat', 'the list with the chat\'s row', await b.isHidden('#pane') && await b.locator('#chats li').count() === 1);
    await a.fill('#t-msg', 'are you on the list?');
    await a.tap('#b-send');
    await holds(b, () => /are you on the list/.test(document.querySelector('#chats').textContent));
    row('UID-11 badge', 'a message while B is on the list', 'the row counts it as unread (or a notice says so)', await b.locator('#chats li .badge').count() === 1 || await b.locator('#notices .notice').count() === 1, '', await b.textContent('#chats'));
    await b.locator('#chats li').tap();
    await b.waitForTimeout(500);
    row('UID-12 chat row', 'back into a long chat', 'the newest message is on screen', await msg(b, 'them', 'are you on the list?').evaluate((e) => { const r = e.getBoundingClientRect(); return r.top >= 0 && r.bottom <= innerHeight; }), '', `${await b.$eval('#pane', (x) => Math.round(x.scrollHeight - x.clientHeight - x.scrollTop))} px below the screen`);
    await b.keyboard.press('Escape');
    row('Escape', 'in the chat', 'back to the list', await b.isHidden('#pane') || await b.evaluate(() => /TEXTAREA|INPUT/.test(document.activeElement.tagName)));
    await b.locator('#chats li').tap({ timeout: 2000 }).catch(() => {});
  });
  await step('loss', async () => {
    await a.tap('#b-info');
    await a.tap('#b-drop');
    await b.waitForSelector('#resume:not([hidden])', { timeout: 30_000 });
    await b.tap('#b-resume');
    const r = await code(b, 'r', '#resume .link');
    await fits(b, 'the reconnect card');
    await a.fill('#t-resume', r);
    await a.tap('#b-resume-apply');
    await b.fill('#t-resume', await code(a, 'q', '#resume .link'));
    await b.tap('#b-resume-apply');
    row('b-resume b-resume-apply', 'tap', 'connected again', await holds(a, () => document.querySelector('#status').textContent === 'connected') && await holds(b, () => document.querySelector('#status').textContent === 'connected'), await a.textContent('#status'), await b.textContent('#status'));
    await a.tap('#b-leave');
    await b.waitForSelector('#v-note:not([hidden])');
    row('b-leave', 'tap', 'ends on both phones', /You left the chat/.test(await a.textContent('#note-text')), await a.textContent('#note-text'), await b.textContent('#note-text'));
    await a.tap('#b-again');
    await b.tap('#b-again');
  });
  await step('identity and contact', async () => {
    const cards = [];
    for (const p of [a, b]) {
      await p.tap('#tab-settings');
      await p.tap('#b-id-save');
      await fits(p, 'the save form');
      await p.fill('#i-label', p.who);
      await p.fill('#i-pass', PASS);
      await p.fill('#i-pass2', PASS);
      await Promise.all([p.waitForEvent('download'), p.tap('#b-id-do-save')]);
      await p.tap('#tab-chats');
      await p.tap('#b-new');
      await p.tap('#b-go-add');
      await fits(p, 'Add a contact');
      cards.push(await p.inputValue('#card .link'));
    }
    await b.tap('#tab-chats');
    await b.tap('#b-code');
    await b.fill('#t-code', cards[0]);
    await b.tap('#b-apply');
    row('b-apply', 'a contact card from the list', 'Add a contact opens, filled in', await b.isVisible('#v-add') && /Alice/.test(await b.inputValue('#i-card-name')), '', await b.inputValue('#i-card-name'));
    await b.tap('#b-add-card');
    await b.waitForTimeout(400);
    row('UID-28 b-add-card', 'tap', 'the new contact is on screen (its row, or a confirmation)', await b.locator('#contacts li', { hasText: 'Alice' }).isVisible() || /added/.test(await b.textContent('#status')), '', `on screen: ${await b.evaluate(() => (document.body.classList.contains('pane-open') ? 'New pane' : 'list'))}, status “${await b.textContent('#status')}”`);
    await b.tap('#tab-chats');
    await b.locator('#contacts li .grow').tap();
    await fits(b, 'the contact pane');
    await b.tap('#b-p-remove');
    const undo = await b.isVisible('#b-undo');
    await fits(b, 'the undo toast');
    await b.tap('#b-undo');
    await b.tap('#tab-chats');
    row('b-p-remove b-undo', 'tap', 'removed with Undo, then back', undo && await b.locator('#contacts li', { hasText: 'Alice' }).count() === 1);
  });
  await step('a link on a phone', async () => {
    await a.tap('#tab-chats');
    await a.tap('#b-new');
    await a.tap('#b-invite');
    const inv = await code(a, 'i');
    const p = await T.open('phone-c', { ...PHONE, hash: inv.slice(inv.indexOf('#')) });
    row('#i= link', 'open', 'its answer fills the screen, with Back', await holds(p, () => document.querySelector('#v-code .link')?.value.includes('#a='), null, 20_000) && await p.isVisible('#v-code') && await p.isVisible('#b-back'));
    await p.close();
    const g = await T.open('phone-d', { ...PHONE, hash: '#i=AAAA' });
    await g.waitForTimeout(400);
    row('UID-27 #i= link', 'a damaged invite link on a phone', 'the reason is visible', await g.isVisible('#error'), `error “${await errText(g)}”, visible: ${await g.isVisible('#error')}`);
    await g.close();
    await a.tap('#b-cancel');
    await a.close();
    await b.close();
  });

  // ---- keyboard alone, desktop window ----
  await step('keyboard only', async () => {
    const [x, y] = await Promise.all([T.open('keys-a'), T.open('keys-b')]);
    for (const p of [x, y]) { await nick(p, p.who); await p.selectOption('#s-privacy', '2'); await p.click('#tab-chats'); await p.evaluate(() => document.activeElement.blur()); }
    /** Tab until `sel` has the focus. */
    const tabTo = async (p, sel) => {
      for (let i = 0; i < 60; i++) {
        await p.keyboard.press('Tab');
        if (await p.evaluate((s) => document.activeElement.matches(s), sel)) return true;
      }
      throw new Error(`Tab never reaches ${sel}`);
    };
    await tabTo(x, '#b-invite');
    await x.keyboard.press('Enter');
    const inv = await code(x, 'i');
    await tabTo(y, '#b-code');
    await y.keyboard.press('Enter');
    await y.keyboard.insertText(inv);
    // While the dialog is open the focus stays inside it.
    const outside = [];
    for (let i = 0; i < 6; i++) { await y.keyboard.press('Tab'); if (!await y.evaluate(() => !!document.activeElement.closest('#code-sheet'))) outside.push(await y.evaluate(() => document.activeElement.id || document.activeElement.tagName)); }
    row('UID-29 code sheet', 'Tab six times', 'the focus stays in the dialog (aria-modal)', !outside.length, outside.join(', '));
    await tabTo(y, '#b-apply');
    await y.keyboard.press('Enter');
    const ans = await code(y, 'a');
    await tabTo(x, '#t-answer');
    await x.keyboard.insertText(ans);
    await tabTo(x, '#b-answer');
    await x.keyboard.press('Enter');
    await chatUp(x, y);
    row('keyboard', 'Tab, Enter and typing only: invite, answer, connect', 'the chat opens, focus in the message field', await holds(x, () => document.activeElement.id === 't-msg'));
    await x.keyboard.type('typed');
    await x.keyboard.press('Enter');
    row('keyboard', 'type, Enter', 'delivered', await got(y, 'typed'));
    await tabTo(y, '#b-sas-ok');
    await y.keyboard.press('Space');
    row('keyboard', 'Space on “Codes match”', 'verified', (await y.textContent('#verified')) === 'verified');
    const li = await y.evaluate(() => ({ msg: document.querySelector('#log li.them').tabIndex, chat: document.querySelector('#chats li').tabIndex }));
    row('UID-3 message menu', 'with the keyboard', 'a message can be focused to open its menu (reply, react, delete)', li.msg >= 0 || await y.locator('#log li.them button').count() > 0, JSON.stringify(li));
    await tabTo(x, '#b-leave');
    await x.keyboard.press('Enter');
    row('keyboard', 'Enter on Leave', 'the chat ends on both', await holds(y, () => !document.querySelector('#v-note').hidden));
  });
  clean();
} catch (e) {
  check('phone flow', false, e.message.split('\n')[0]);
} finally {
  await T.close();
}
finish();
