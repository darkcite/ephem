// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright 2026 Anton (darkcite)
// Direct mode, every control inside a 1:1 chat, seen on both clients: safety code (match,
// differ), sending (button, Enter, Shift+Enter, the 4096-byte limit, Unicode, RTL, HTML-looking
// text), the message menu (reply, react, edit, delete for me / for everyone, copy), every
// self-destruct value with real expiry, receipts and typing on and off in both directions,
// connection details, ICE restart, notices, leaving.
//
// Usage: node checks/e2e_ui_direct_chat.mjs   (build first with ./build.sh)
import { check, connect, finish, toSettings } from './e2e_lib.mjs';
import { act, chatUp, clean, copied, errText, holds, menu, msg, nick, row, say, setup, skew, step, textIs } from './e2e_ui_direct_lib.mjs';

const T = await setup();
const log = (p) => p.textContent('#log');
const gone = (p, t, ms) => holds(p, (x) => !document.querySelector('#log').textContent.includes(x), t, ms);
const got = (p, t, ms = 8000) => holds(p, (x) => [...document.querySelectorAll('#log li.them .body')].some((b) => b.textContent === x), t, ms);
/** Back to the chat on screen, at its newest message. */
const toChat = async (p) => { await p.click('#tab-chats'); await p.evaluate(() => { const x = document.querySelector('#pane'); x.scrollTop = x.scrollHeight; }); };
const has = (p, t) => p.evaluate((x) => [...document.querySelectorAll('#log .body')].some((b) => b.textContent === x), t);
const hasNot = (p, t, ms = 5000) => holds(p, (x) => ![...document.querySelectorAll('#log .body')].some((b) => b.textContent === x), t, ms);
const lastTick = (p, re, ms = 8000) => holds(p, (r) => new RegExp(r).test([...document.querySelectorAll('#log li.me .tick')].at(-1)?.textContent || ''), re, ms);
try {
  const [a, b] = await Promise.all([T.open('alice', { init: () => {
    // System notifications are recorded; the page can be told that it is in the background.
    globalThis.__notes = [];
    const N = function N(t, o) { globalThis.__notes.push(`${t} ${o?.body || ''}`); };
    N.permission = 'granted'; N.requestPermission = async () => 'granted';
    globalThis.Notification = N;
    let hidden = false;
    Object.defineProperty(document, 'hidden', { get: () => hidden });
    globalThis.__hide = (h) => { hidden = h; document.dispatchEvent(new Event('visibilitychange')); };
  } }), T.open('bob')]);
  await nick(a, 'Alice');
  await nick(b, '<b>Bob</b>');
  await connect(a, b);
  await chatUp(a, b);

  // ---- header and safety code ----
  await step('header', async () => {
    const [sa, sb] = [await a.textContent('#sas-digits'), await b.textContent('#sas-digits')];
    row('sas', 'chat opens', 'the same digits and pictures on both sides', sa === sb && /^\d{3} \d{3}$/.test(sa) && await a.textContent('#sas-emoji') === await b.textContent('#sas-emoji'), sa, sb);
    const pa = await textIs(a, '#peer', /Bob/);
    row('peer', 'nickname that looks like HTML', 'shown as text, in quotes', pa.includes('“<b>Bob</b>”') && await a.locator('#peer b').count() === 0, pa);
    await a.click('#b-sas-ok');
    row('b-sas-ok', 'click on A', 'verified on A, the prompt goes; B still has to compare', (await a.textContent('#verified')) === 'verified' && await a.isHidden('#sas') && await b.isVisible('#sas') && (await b.textContent('#verified')) === 'unverified', await a.textContent('#verified'), await b.textContent('#verified'));
    row('b-save-contact', 'temporary identities', 'not offered', await a.isHidden('#b-save-contact') && await b.isHidden('#b-save-contact'));
  });

  // ---- sending ----
  await step('sending', async () => {
    await a.fill('#t-msg', 'by button');
    await a.click('#b-send');
    row('b-send', 'click', 'delivered; field emptied and focused', await got(b, 'by button') && (await a.inputValue('#t-msg')) === '' && await a.evaluate(() => document.activeElement.id === 't-msg'), 'by button', await b.textContent('#log li.them .body'));
    await b.focus('#t-msg');
    await b.keyboard.type('line 1');
    await b.keyboard.press('Shift+Enter');
    await b.keyboard.type('line 2');
    const before = await a.locator('#log li.them').count();
    await b.keyboard.press('Enter');
    const two = await got(a, 'line 1\nline 2');
    const tall = two && await msg(a, 'them', 'line 1').locator('.body').evaluate((e) => getComputedStyle(e).whiteSpace);
    row('t-msg', 'Shift+Enter, then Enter', 'one message of two lines, sent by Enter only', before === 0 && two && /pre/.test(tall), `white-space ${tall}`, 'line 1⏎line 2');
    const n = await b.locator('#log li').count();
    await b.fill('#t-msg', '  \n ');
    await b.press('#t-msg', 'Enter');
    row('t-msg', 'only spaces', 'nothing sent', await b.locator('#log li').count() === n);
    const eq = 'é'.repeat(2048);
    await say(b, eq);
    row('t-msg', '4096 bytes in 2048 characters', 'delivered whole', await got(a, eq));
    const over = 'я'.repeat(2049);
    await b.fill('#t-msg', over);
    await b.press('#t-msg', 'Enter');
    row('t-msg', '4098 bytes in 2049 characters', 'refused with the limit; the text stays in the field', /too long/.test(await errText(b)) && (await b.inputValue('#t-msg')) === over, '', await errText(b));
    await b.click('#error');
    await b.fill('#t-msg', '');
    await b.focus('#t-msg');
    await b.evaluate(() => document.execCommand('insertText', false, 'y'.repeat(5000)));
    row('t-msg', 'type 5000 characters', 'the field stops at 4096', (await b.inputValue('#t-msg')).length === 4096, '', String((await b.inputValue('#t-msg')).length));
    await b.fill('#t-msg', '');
    for (const [what, t] of [['RTL text', 'שלום עולם مرحبا بالعالم'], ['emoji, combining marks, CJK', '👩‍👩‍👧‍👦 🇺🇦 Z͑ͫ̓ 漢字'], ['HTML-looking text', '<img src=x onerror="document.title=\'owned\'"><script>1</script>&amp;'], ['a link', 'https://example.org/?a=1&b=2']]) {
      await say(a, t);
      const ok = await got(b, t);
      const kids = await b.evaluate(() => [...document.querySelectorAll('#log li.them .body')].at(-1).children.length);
      row('t-msg', what, 'arrives exactly, as text', ok && kids === 0 && (await b.title()) === 'Ephem', t, await b.evaluate(() => [...document.querySelectorAll('#log li.them .body')].at(-1).textContent));
    }
    row('tick', 'B has the chat on screen', '✓✓ on A', await lastTick(a, '^✓✓$'));
  });

  // ---- message menu ----
  await step('menu', async () => {
    await say(a, 'mine to edit');
    await got(b, 'mine to edit');
    const [own, theirs] = [await menu(a, 'me', 'mine to edit'), await menu(b, 'them', 'mine to edit')];
    row('menu', 'click a message', 'own: Reply React Edit Delete-for-everyone Copy; theirs: Reply React Delete-for-me Copy', own.join() === 'Reply,React,Edit,Delete for everyone,Copy' && theirs.join() === 'Reply,React,Delete for me,Copy', own.join(), theirs.join());
    await msg(b, 'them', 'mine to edit').locator('.body').click();
    row('menu', 'click the message again', 'the menu closes', await b.locator('#log .acts').count() === 0);
    await act(b, 'them', 'mine to edit', 'Copy');
    row('Copy', 'click', 'the text is on the clipboard', (await copied(b)) === 'mine to edit', '', await copied(b));

    await act(b, 'them', 'mine to edit', 'Reply');
    row('Reply', 'click', 'the reply bar names the message, focus in the field', /Reply to .*mine to edit/.test(await b.textContent('#composing-text')) && await b.evaluate(() => document.activeElement.id === 't-msg'), '', await b.textContent('#composing-text'));
    await b.click('#b-composing-x');
    row('b-composing-x', 'while replying', 'the bar goes', await b.isHidden('#composing'));
    await act(b, 'them', 'mine to edit', 'Reply');
    await b.press('#t-msg', 'Escape');
    row('Escape', 'while replying', 'the bar goes', await b.isHidden('#composing'));
    await act(b, 'them', 'mine to edit', 'Reply');
    await say(b, 'a reply');
    await got(a, 'a reply');
    const qa = await msg(a, 'them', 'a reply').locator('.quote').textContent();
    const qb = await msg(b, 'me', 'a reply').locator('.quote').textContent();
    row('Reply', 'send', 'both sides show the quoted message', qa === 'You: mine to edit' && /: mine to edit/.test(qb), qa, qb);

    await act(a, 'me', 'mine to edit', 'Edit');
    row('Edit', 'click', 'the text is in the field, the bar says so', (await a.inputValue('#t-msg')) === 'mine to edit' && /Editing/.test(await a.textContent('#composing-text')));
    await a.click('#b-composing-x');
    row('b-composing-x', 'while editing', 'the bar goes, the field is empty', await a.isHidden('#composing') && (await a.inputValue('#t-msg')) === '');
    await act(a, 'me', 'mine to edit', 'Edit');
    await a.press('#t-msg', 'Escape');
    row('UID-4 Escape', 'while editing', 'as ✕: the bar goes and the old text leaves the field', await a.isHidden('#composing') && (await a.inputValue('#t-msg')) === '', `left in the field: “${await a.inputValue('#t-msg')}”`);
    await a.fill('#t-msg', 'my unsent draft');
    await act(a, 'me', 'mine to edit', 'Edit');
    await a.click('#b-composing-x');
    row('UID-5 Edit', 'with a draft in the field, then ✕', 'the draft comes back', (await a.inputValue('#t-msg')) === 'my unsent draft', `“${await a.inputValue('#t-msg')}”`);
    await a.fill('#t-msg', '');
    await act(a, 'me', 'mine to edit', 'Edit');
    await say(a, 'now edited');
    const e = await holds(b, () => [...document.querySelectorAll('#log li.them')].some((l) => l.querySelector('.body').textContent === 'now edited' && l.querySelector('.meta').textContent === 'edited'));
    row('Edit', 'send', 'changed on both sides, marked “edited”; quotes follow', e && (await msg(a, 'me', 'now edited').locator('.meta').textContent()) === 'edited' && (await msg(a, 'them', 'a reply').locator('.quote').textContent()) === 'You: now edited' && /now edited/.test(await msg(b, 'me', 'a reply').locator('.quote').textContent()));
  });

  await step('reactions', async () => {
    const reacts = (p, cls) => msg(p, cls, 'now edited').locator('.reacts').textContent();
    const sees = (p, cls, t) => holds(p, ([c, x]) => [...document.querySelectorAll(`#log li.${c}`)].find((l) => l.querySelector('.body').textContent === 'now edited')?.querySelector('.reacts').textContent === x, [cls, t], 5000);
    const pick = async (p, cls, e) => { await act(p, cls, 'now edited', 'React'); await p.locator('#log .picker button', { hasText: e }).first().click(); };
    const all = [];
    for (const e of ['👍', '❤️', '😂', '😮', '😢', '🙏']) {
      await pick(b, 'them', e);
      all.push(await sees(a, 'me', `${e} peer`) && (await reacts(b, 'them')) === `${e} you`);
    }
    row('React', 'B picks each of the 6 in turn', 'each replaces the last one, on both sides', all.every(Boolean), await reacts(a, 'me'), await reacts(b, 'them'));
    await pick(a, 'me', '👍');
    row('React', 'A reacts too, to its own message', 'both reactions, on both sides', await sees(b, 'them', '🙏 you👍 peer') && await sees(a, 'me', '🙏 peer👍 you'), await reacts(a, 'me'), await reacts(b, 'them'));
    await pick(b, 'them', '✕');
    row('React ✕', 'B removes its reaction', 'only A\'s is left, on both sides', await sees(a, 'me', '👍 you') && await sees(b, 'them', '👍 peer'), await reacts(a, 'me'), await reacts(b, 'them'));
    await act(b, 'them', 'now edited', 'React');
    await act(b, 'them', 'now edited', 'React');
    const n = await b.locator('#log .picker').count();
    row('UID-6 React', 'open the picker twice', 'one picker', n === 1, '', `${n} pickers`);
    await act(b, 'them', 'now edited', 'Reply');
    row('UID-6 React', 'open the picker, then do something else', 'the picker closes', await b.locator('#log .picker').count() === 0, '', `${await b.locator('#log .picker').count()} pickers`);
    await b.press('#t-msg', 'Escape');
    for (let i = await b.locator('#log .picker').count(); i > 0; i--) await b.locator('#log .picker button', { hasText: '✕' }).first().click();
  });

  await step('delete', async () => {
    await say(a, 'secret one');
    await say(a, 'secret two');
    await got(b, 'secret two');
    await act(b, 'them', 'secret one', 'Delete for me');
    row('Delete for me', 'B, on A\'s message', 'gone on B only', await gone(b, 'secret one') && (await log(a)).includes('secret one'), 'still there', 'gone');
    await act(b, 'them', 'secret two', 'Reply');
    await say(b, 'quoting it');
    await got(a, 'quoting it');
    await act(a, 'me', 'secret two', 'Delete for everyone');
    const d = await holds(b, () => [...document.querySelectorAll('#log li.them.deleted .body')].some((x) => x.textContent === 'Message deleted'));
    row('Delete for everyone', 'A, on its own message', 'a placeholder on both sides; quotes say “unavailable”', d && /You deleted this message/.test(await log(a)) && !(await log(b)).includes('secret two') && (await msg(a, 'them', 'quoting it').locator('.quote').textContent()) === 'Message unavailable' && (await msg(b, 'me', 'quoting it').locator('.quote').textContent()) === 'Message unavailable');
    row('menu', 'click a deleted message', 'no menu', (await a.locator('#log li.deleted').first().click(), await a.locator('#log .acts').count()) === 0);
    await say(a, 'last words');
    await got(b, 'last words');
    await act(a, 'me', 'last words', 'Delete for everyone');
    await gone(b, 'last words');
    const [la, lb] = [await a.textContent('#chats'), await b.textContent('#chats')];
    row('UID-7 chat list', 'the last message is deleted for everyone', 'its text leaves the chat list too, on both sides', !la.includes('last words') && !lb.includes('last words'), la, lb);
  });

  // ---- self-destruct timer ----
  let t30 = 0;
  await step('timer', async () => {
    const label = { 5: '5s', 30: '30s', 60: '1m', 300: '5m', 3600: '1h', 86400: '1d' };
    for (const v of ['86400', '3600', '300', '60', '30']) {
      await a.selectOption('#s-chat-ttl', v);
      const set = await holds(b, (x) => document.querySelector('#s-chat-ttl').value === x, v);
      const t = `lives ${label[v]}`;
      await say(a, t);
      await got(b, t);
      const [ma, mb] = [await msg(a, 'me', t).locator('.meta').textContent(), await msg(b, 'them', t).locator('.meta').textContent()];
      row('s-chat-ttl', `${v} s, set by A`, 'B\'s selector follows, a line says so, messages carry ⏱ on both sides', set && ma === `⏱ ${label[v]}` && mb === ma && /Your peer set messages to disappear/.test(await log(b)), ma, mb);
    }
    t30 = Date.now();
    await b.selectOption('#s-chat-ttl', '5');
    await holds(a, () => document.querySelector('#s-chat-ttl').value === '5');
    await say(b, 'lives five');
    await got(a, 'lives five');
    const t0 = Date.now();
    await act(b, 'me', 'lives five', 'Edit');
    await b.press('#t-msg', 'Enter');
    await holds(a, () => /edited/.test([...document.querySelectorAll('#log li.them')].at(-1).textContent));
    const m = await msg(a, 'them', 'lives five').locator('.meta').textContent();
    row('UID-8 Edit', 'a message with a timer', 'still shows its ⏱ beside “edited”', /⏱/.test(m), m);
    await act(a, 'them', 'lives five', 'Reply');
    await Promise.all([gone(b, 'lives five', 12_000), holds(a, () => ![...document.querySelectorAll('#log .body')].some((x) => x.textContent === 'lives five'), null, 12_000)]);
    const s = (Date.now() - t0) / 1000;
    const left = await a.evaluate(() => [...document.querySelectorAll('#log .body')].some((x) => x.textContent === 'lives five'));
    row('s-chat-ttl', '5 s, set by B', 'the message is gone on both sides after 5 s', !left && !(await log(b)).includes('lives five') && s >= 3.5 && s < 9, `${s.toFixed(1)} s`);
    row('UID-9 reply bar', 'the quoted message expires meanwhile', 'its text leaves the reply bar', !(await a.textContent('#composing-text')).includes('lives five'), await a.textContent('#composing-text'));
    const [la, lb] = [await a.textContent('#chats'), await b.textContent('#chats')];
    row('UID-7 chat list', 'the last message expires', 'its text leaves the chat list too, on both sides', !la.includes('lives five') && !lb.includes('lives five'), la, lb);
    await a.press('#t-msg', 'Escape');
    await b.selectOption('#s-chat-ttl', '0');
    row('s-chat-ttl', 'off, set by B', 'A follows; new messages carry no ⏱', await holds(a, () => document.querySelector('#s-chat-ttl').value === '0') && (await say(a, 'no timer'), await got(b, 'no timer')) && (await msg(a, 'me', 'no timer').locator('.meta').textContent()) === '');
  });

  // ---- receipts and typing, default on ----
  await step('typing on', async () => {
    for (const [x, y, w] of [[a, b, 'A types'], [b, a, 'B types']]) {
      await x.locator('#t-msg').pressSequentially('abc', { delay: 20 });
      const t = await textIs(y, '#peer-state', /typing/);
      row('c-typing', `on; ${w}`, 'the other side shows “typing…”', t === 'typing…', t);
      row('c-typing', `${w}, then stops`, '“typing…” goes after a few seconds', await holds(y, () => document.querySelector('#peer-state').textContent === '', null, 9000));
      await x.fill('#t-msg', '');
    }
  });

  await step('back to the chat', async () => {
    await toSettings(b);
    await b.click('#tab-chats');
    const at = await b.$eval('#pane', (x) => ({ top: Math.round(x.scrollTop), below: Math.round(x.scrollHeight - x.clientHeight - x.scrollTop) }));
    await say(a, 'after your return');
    await got(b, 'after your return');
    const seen = await lastTick(a, '^✓✓$', 4000);
    row('UID-12 tab-chats', 'B looks at Settings and returns to a long chat', 'the newest messages are on screen; a new one is seen and marked read', at.below < 160 && seen, `✓✓: ${seen}`, `${at.below} px of messages below the screen`);
  });

  await step('settings during a chat', async () => {
    await toSettings(b);
    await b.uncheck('#c-read');
    await b.uncheck('#c-typing');
    const note = await b.evaluate(() => document.querySelector('#c-read').closest('label').textContent);
    await toChat(b);
    await say(a, 'did you read this?');
    await got(b, 'did you read this?');
    const read = await lastTick(a, '^✓✓$', 4000);
    await b.locator('#t-msg').pressSequentially('abc', { delay: 20 });
    const ty = /typing/.test(await textIs(a, '#peer-state', /typing/, 3000));
    row('UID-10 c-read c-typing', 'B turns both off while the chat is open', 'the open chat stops sending them, or the setting says “new chats only”', (!read && !ty) || /new chats/i.test(note), `✓✓ seen: ${read}, typing… seen: ${ty}`, note);
    await b.fill('#t-msg', '');
    await toSettings(b);
    await b.check('#c-read');
    await b.check('#c-typing');
    await toChat(b);
  });

  // ---- connection details ----
  await step('details', async () => {
    await a.click('#b-info');
    await textIs(a, '#diag-path', /↔/, 12_000);
    const hid = await a.textContent('#diag-path');
    await a.check('#c-addr');
    const shownIp = await a.textContent('#diag-path');
    await a.uncheck('#c-addr');
    row('b-info', 'click', 'path and connection details open', /↔/.test(hid) && /post-quantum/.test(await textIs(a, '#diag-core', /ML-KEM/)), hid);
    row('c-addr', 'on, off', 'addresses appear, then are masked again', !/\d+\.\d+\.\d+\.\d+/.test(hid) && /\d+\.\d+\.\d+\.\d+/.test(shownIp) && (await a.textContent('#diag-path')).includes('•••'), `${hid} → ${shownIp}`);
    await a.click('#b-restart');
    const r = await holds(a, () => /ice restarts 1/i.test(document.querySelector('#diag-core').textContent));
    await a.waitForTimeout(2500);
    await say(b, 'after the restart');
    row('b-restart', 'click', 'one ICE restart; messages still flow both ways', r && await got(a, 'after the restart') && (await say(a, 'and back'), await got(b, 'and back')), (await a.textContent('#diag-core')).split('\n')[1]);
    await a.click('#b-info');
    row('b-info', 'click again', 'the details close', await a.isHidden('#diag'));
  });

  // ---- away from the chat ----
  await step('notices', async () => {
    await toSettings(a);
    await a.check('#c-notify');
    await say(b, 'while you are in Settings');
    const n = await holds(a, () => /1|New message/.test(document.querySelector('#notices').textContent));
    row('notice', 'a message while A is in Settings', 'an in-app notice names the chat, not the text', n && /Bob/.test(await a.textContent('#notices')) && !(await a.textContent('#notices')).includes('while you'), await a.textContent('#notices'));
    row('UID-11 badge-chats', 'the same', 'the Chats tab counts it as unread until it is opened', await a.isVisible('#badge-chats') && (await a.textContent('#badge-chats')) === '1', `badge “${await a.textContent('#badge-chats')}”`);
    await a.click('#notices .notice button');
    row('notice ×', 'click', 'the notice goes, the page stays', await a.locator('#notices .notice').count() === 0 && await a.isVisible('#v-settings'));
    await say(b, 'and again');
    await a.locator('#notices .notice').click();
    row('notice', 'click', 'the chat opens', await a.isVisible('#v-chat') && await a.isHidden('#v-settings'));
    await toChat(a);
    await toChat(b);
    await a.waitForTimeout(1500); // A's receipt has gone out
    await a.evaluate(() => { globalThis.__hide(true); });
    await skew(a, 16_000); // a PING goes out after 15 s without traffic; it says “hidden”
    const bg = await textIs(b, '#peer-state', /background/, 15_000);
    await say(b, 'in the background');
    await got(a, 'in the background');
    const unread = await lastTick(b, '^✓$', 3000) && !(await lastTick(b, '^✓✓$', 1500));
    const notes = await a.evaluate(() => globalThis.__notes);
    row('c-notify', 'a message while the page is in the background', 'one system notification without the text; not marked read; B sees “in background”', notes.length === 1 && !notes[0].includes('in the background') && unread && /background/.test(bg), notes.join(' | '), bg);
    await a.evaluate(() => { globalThis.__hide(false); });
    row('tick', 'A comes back', '✓✓ on B', await lastTick(b, '^✓✓$'));
  });

  // ---- timers that need time ----
  await step('expiry', async () => {
    const both = async (t, ms) => (await Promise.all([hasNot(a, t, ms), hasNot(b, t, ms)])).every(Boolean);
    const kept = async (...ts) => (await Promise.all(ts.flatMap((t) => [has(a, t), has(b, t)]))).every(Boolean);
    const g = await both('lives 30s', Math.max(1000, 40_000 - (Date.now() - t30)));
    row('s-chat-ttl', '30 s', 'gone on both sides after 30 s; 1 min and longer still there', g && await kept('lives 1m', 'lives 5m', 'lives 1h', 'lives 1d'), `within ${((Date.now() - t30) / 1000).toFixed(0)} s`);
    await Promise.all([skew(a, 62_000), skew(b, 62_000)]);
    row('s-chat-ttl', '1 min (clock moved on)', 'gone on both sides; 5 min and longer still there', await both('lives 1m') && await kept('lives 5m', 'lives 1h', 'lives 1d'));
    await Promise.all([skew(a, 302_000), skew(b, 302_000)]);
    row('s-chat-ttl', '5 min (clock moved on)', 'gone on both sides; 1 h and 1 day still there', await both('lives 5m') && await kept('lives 1h', 'lives 1d'));
    await Promise.all([skew(a, 0), skew(b, 0)]);
  });

  // ---- leaving; a second chat with receipts and typing off at A; "They differ" ----
  await step('leave', async () => {
    a.say(false);
    await a.click('#b-tor');
    row('a:b-tor', 'with an open chat, question refused', 'asks first and stays', /ends your open chats/.test(a.asked.at(-1)) && await a.isVisible('#v-chat'), a.asked.at(-1));
    await a.click('#b-leave');
    await b.waitForSelector('#v-note:not([hidden])');
    const [na, nb] = [await a.textContent('#note-text'), await b.textContent('#note-text')];
    row('b-leave', 'A', '“You left the chat”; B is told; the messages are gone from both pages', /You left the chat/.test(na) && /peer left/.test(nb) && !(await a.innerHTML('body')).includes('no timer') && !(await b.innerHTML('body')).includes('no timer'), na, nb);
    await a.click('#b-again');
    await b.click('#b-again');
    row('b-again', 'Close on both', 'back to New, no chat rows', await a.isVisible('#v-start') && await b.isVisible('#v-start') && await a.locator('#chats li').count() + await b.locator('#chats li').count() === 0);
  });
  await step('receipts and typing off', async () => {
    await toSettings(a);
    await a.uncheck('#c-read');
    await a.uncheck('#c-typing');
    await connect(a, b);
    await chatUp(a, b);
    await say(a, 'from A');
    await say(b, 'from B');
    await Promise.all([got(a, 'from B'), got(b, 'from A')]);
    const d = await lastTick(a, '^✓$') && await lastTick(b, '^✓$');
    const r = await lastTick(a, '^✓✓$', 3000) || await lastTick(b, '^✓✓$', 1000);
    row('c-read', 'off at A, on at B', '✓ on both sides, ✓✓ on neither', d && !r, await a.locator('#log li.me .tick').first().textContent(), await b.locator('#log li.me .tick').first().textContent());
    await Promise.all([a, b].map((p) => p.locator('#t-msg').pressSequentially('abc', { delay: 20 })));
    const t = await textIs(a, '#peer-state', /typing/, 2500) + await textIs(b, '#peer-state', /typing/, 1000);
    row('c-typing', 'off at A, on at B', 'neither side shows “typing…”', !/typing/.test(t));
    await b.click('#b-sas-bad');
    await a.waitForSelector('#v-note:not([hidden])');
    const [na, nb] = [await a.textContent('#note-text'), await b.textContent('#note-text')];
    row('b-sas-bad', 'B: they differ', 'the chat ends on both sides; B is warned of interception; A is told why', /may have been intercepted/.test(nb) && !(await a.isVisible('#v-chat')), na, nb);
    await a.click('#b-again');
    await b.click('#b-again');
  });
  clean();
} catch (e) {
  check('chat flow', false, e.message.split('\n')[0]);
} finally {
  await T.close();
}
finish();
