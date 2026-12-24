// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright 2026 Anton (darkcite)
// Every control of a private chat in Tor mode, two clients, asserted on both sides: status texts
// while Tor starts, the invite screen, invites by paste, link and hash, cancelled, expired and
// reused invites, codes of the other mode, the safety code, messages, receipts, typing, the
// self-destruct timer, a lost link and "Reconnect now", leaving, reloading.
//
// Needs `checks/tor-lab/lab.sh up` and `./build.sh`. UI_ONLY=<regex> runs some steps only.
import { openCode, toChats, toHome, toSettings } from '../e2e_lib.mjs';
import { act, chatUp, clear, copied, dismissErr, errText, freeze, got, holds, invite, join, menu, msg, reach, row, run, say, seen, setHidden, setSkew, shared, step, sysCount, T, text, textIs, time, up, paste } from './e2e_ui_tor_chat_lib.mjs';

const DEAD = { bridges: 'snowflake 192.0.2.3:80 2B280B23E1107BB62ABFC40DDCC8824814F80A72 fingerprint=2B280B23E1107BB62ABFC40DDCC8824814F80A72 url=http://127.0.0.1:59999/ ice=stun:127.0.0.1:3478' };

await run(async ({ base, open }) => {
  let a, b;
  await step('bootstrap', async () => {
    const t0 = Date.now();
    [a, b] = await Promise.all([open('A'), open('B')]);
    const early = await a.evaluate(() => [document.querySelector('#status').textContent, document.querySelector('#tor-state').textContent]);
    row('#status, #tor-state', 'the page opens', 'the chip says Tor is starting, Settings say Connecting', /starting Tor/.test(early[0]) && /Connecting to Tor/.test(early[1]), early.join(' | '));
    // An invite made and opened before Tor is up connects once it is.
    const link = await invite(a);
    row('#b-invite', 'pressed while Tor still starts', 'an invite is shown at once', /#t=/.test(link), await text(a, '#status'));
    await paste(b, link);
    const early2 = await seen(b, '#v-note');
    row('#b-apply', 'an invite opened while Tor still starts', 'B sees Connecting through Tor and a Cancel button', /Connecting through Tor/.test(early2) && /Cancel/.test(early2), '', early2);
    await Promise.all([a, b].map(async (p) => { await reach(p); time(`bootstrap to reachable (${p.who})`, Date.now() - t0); }));
    await chatUp(a, b);
    time('invite opened during bootstrap: page load to connected', Date.now() - t0);
    row('invite during bootstrap', 'wait', 'both chats open', true, await text(a, '#status'), await text(b, '#status'));
    const states = await a.evaluate(() => globalThis.__states);
    console.log(states.map((x) => `      ${x.t} ms  ${x.s.slice(0, 200)}`).join('\n'));
    const said = states.map((x) => x.s).join('\n');
    row('#tor-state', 'read all through the start', 'progress, then Reachable through Tor', /Connecting to Tor through Snowflake/.test(said) && /Reachable through Tor/.test(said), `${states.length} texts, last: ${states.at(-1).s}`);
    await toSettings(a);
    row('#tor-state', 'Settings opened', 'Reachable through Tor and the onion', /Reachable through Tor.*\.onion/.test(await seen(a, '#tor-state')), await seen(a, '#tor-state'));
    await clear(a, b);
  });

  await step('invite screen', async () => {
    const link = await invite(a);
    row('#v-code', 'Create invite', 'title, QR code and link', /Your invite/.test(await text(a, '#code-title')) && await a.locator('#v-code .qr svg').count() === 1, await seen(a, '#code-help'));
    row('#answer-box', 'Create invite', 'no answer box over Tor', await a.isHidden('#answer-box'));
    const expo = await seen(a, '#exposure');
    row('#exposure', 'Create invite', 'nothing says that the peer sees an IP address', !/see this IP|STUN|LAN only/.test(expo), expo);
    await a.click('#v-code .copy');
    row('#v-code .copy', 'click', 'the link is on the clipboard, the button says Copied', await copied(a) === link, await text(a, '#v-code .copy'));
    await a.click('#v-code .share');
    row('#v-code .share', 'click', 'the share sheet gets the link', await shared(a) === link);
    const c1 = await textIs(a, '#expiry', /expires in/);
    await a.waitForTimeout(2500);
    const c2 = await text(a, '#expiry');
    row('#expiry', 'wait 2.5 s', 'the countdown runs from 5:00', /4:5\d|5:00/.test(c1) && c1 !== c2, `${c1} → ${c2}`);
    const before = await a.locator('#chats li').count();
    await a.click('#b-cancel');
    row('#b-cancel', 'click on the invite screen', 'the New page, the invite is gone from the list', await a.isVisible('#v-start') && await a.locator('#chats li').count() === before - 1);
    // Code lifetime (Settings).
    await toSettings(a);
    await a.selectOption('#s-ttl', '1800');
    await invite(a);
    const long = await textIs(a, '#expiry', /expires in/);
    row('#s-ttl', '30 minutes, then an invite', 'the countdown starts at 30:00', /(29|30):/.test(long), long);
    await a.click('#b-cancel');
    await toSettings(a);
    await a.selectOption('#s-ttl', '300');
    // The cancelled invite, opened.
    await toHome(b);
    const t = Date.now();
    await paste(b, link);
    await b.waitForFunction(() => !/Connecting through Tor/.test(document.querySelector('#note-title')?.textContent), null, { timeout: 90_000 }).catch(() => {});
    const end = await seen(b, '#v-note');
    time('cancelled invite: opened to the notice', Date.now() - t);
    row('cancelled invite', 'B opens it', 'B is told that the invite does not work any more (not "the direct connection was lost")', /invite|expired|withdrawn|cancel|used/i.test(end) && !/direct connection/.test(end) && !/Connecting/.test(end), '', end);
    await clear(b);
  });

  await step('invite by link', async () => {
    const link = await invite(a);
    const t = Date.now();
    // As a link pressed in another app: a new tab of B's profile (its own identity).
    const b2 = await open('B2', { ctx: b.context(), hash: link.slice(link.indexOf('#')) });
    row('#t= link', 'opened in a new tab', 'the dial starts by itself, the code leaves the address bar', /Connecting through Tor/.test(await textIs(b2, '#note-title', /Connecting through Tor/, 5_000)) && !b2.url().includes('#t='), '', await text(b2, '#note-title'));
    if (await errText(b2)) {
      row('#t= link', 'opened in a new tab: the error', 'none', false, `the invite still waits: ${/waiting/.test(await text(a, '#chats'))}`, await errText(b2));
      await dismissErr(b2);
      await paste(b2, link); // the code pasted by hand a moment later works
    }
    await chatUp(a, b2);
    time('invite by link in a new tab (includes its Tor start, warm directory)', Date.now() - t);
    row('#t= link', 'wait', 'both chats open, same safety code', await text(a, '#sas-digits') === await text(b2, '#sas-digits'), await text(a, '#sas-digits'), await text(b2, '#sas-digits'));
    await b2.close();
    const left = await textIs(a, '#v-note', /left/, 60_000);
    row('peer closes its tab', 'wait', 'A is told that the peer left', /left the chat/.test(left), left || await text(a, '#status'));
    await clear(a);
  });

  await step('invite by hash', async () => {
    const link = await invite(a);
    await toHome(b);
    // The link pasted in the address bar of the tab that already runs Ephem: same document.
    await b.evaluate((h) => { location.hash = h; }, link.slice(link.indexOf('#')));
    const ok = await holds(b, () => /Connecting|Chat/.test(document.querySelector('#note-title')?.textContent || '') || !document.querySelector('#code-sheet').hidden, null, 5000);
    row('#t= in the address bar', 'set in a tab that already runs Ephem', 'the invite is opened (or offered)', ok, '', `views: ${await b.evaluate(() => [...document.querySelectorAll('.view:not([hidden])')].map((v) => v.id).join())}; address bar still holds the code: ${b.url().includes('#t=')}`);
    await b.evaluate(() => history.replaceState(null, '', location.pathname));
    await clear(a, b);
  });

  await step('codes that cannot work', async () => {
    const x = await open('X', { tor: DEAD });
    const tryCode = async (code, dialogs = []) => {
      await dismissErr(x);
      x.say(...dialogs);
      await toHome(x);
      await paste(x, code);
      await x.waitForTimeout(400);
      return `${await errText(x)}${await x.locator('#v-note:visible').count() ? ` [${await seen(x, '#v-note')}]` : ''}`;
    };
    const junk = await tryCode('hello');
    row('#b-apply', 'text that is no code', '"not a valid Ephem code"', /not a valid Ephem code/.test(junk), junk);
    const link = await invite(a);
    const cut = await tryCode(link.slice(0, -20));
    row('#b-apply', 'a cut-off Tor invite', '"not a valid Ephem code"', /not a valid Ephem code/.test(cut), cut);
    const own = await (async () => { await dismissErr(a); await openCode(a); await a.fill('#t-code', link); await a.click('#b-apply'); await a.waitForTimeout(400); return errText(a); })();
    row('#b-apply', 'one\'s own invite', 'refused with a reason', own !== '', own);
    await setSkew(x, 20 * 60_000);
    const old = await tryCode(link);
    row('expired invite', 'opened 20 minutes later', '"This code has expired"', /has expired/.test(old), old);
    await setSkew(x, 0);
    // The invite's own side: it expires on screen.
    await setSkew(a, 6 * 60_000);
    const gone = await textIs(a, '#v-note', /expired/, 5000);
    await setSkew(a, 0);
    row('expired invite', 'its creator waits 5 minutes', 'the invite screen says that it expired', /expired/.test(gone), gone);
    await clear(a);
    // The other mode's codes.
    const d = await open('D', { ctx: x.context(), page: '' });
    await toSettings(d);
    await d.selectOption('#s-privacy', '2');
    await toHome(d);
    await d.click('#b-invite');
    await d.waitForFunction(() => document.querySelector('#v-code .link')?.value.includes('#i='), null, { timeout: 20_000 });
    const direct = await d.inputValue('#v-code .link');
    const e1 = `${await tryCode(direct, [false])}${x.asked.at(-1) || ''}`; // offered to open it there
    row('direct invite in Tor mode', 'pasted', 'the message says that it is a direct-mode code', /direct mode|direct-mode/i.test(e1), e1);
    const link2 = await invite(a);
    await dismissErr(d);
    await toHome(d);
    d.say(false);
    await paste(d, link2);
    await d.waitForTimeout(500);
    const e2 = `${await errText(d)}${d.asked.at(-1) || ''}`;
    row('Tor invite in direct mode', 'pasted', 'the message says that it is a Tor-mode code', /Tor mode|Tor-mode/.test(e2) && !/not reachable/.test(e2), e2);
    // As links they switch mode by themselves.
    await d.goto('about:blank');
    await d.goto(`${base}/${link2.slice(link2.indexOf('#'))}`);
    await d.waitForURL(/tor\.html/, { timeout: 15_000 });
    await up(d);
    row('Tor invite link on the direct page', 'opened', 'moves to Tor mode and dials', /Connecting through Tor/.test(await textIs(d, '#note-title', /Connecting/)), '', await text(d, '#note-title'));
    await d.goto('about:blank');
    d.say(false);
    await d.goto(`${base}/tor.html${direct.slice(direct.indexOf('#'))}`);
    await d.waitForURL(/\/app\/(#.*)?$/, { timeout: 15_000 });
    await up(d);
    row('direct invite link on the Tor page', 'opened, the question about the IP address answered No', 'moves to direct mode, asks first, no chat on No', /IP address/.test(d.asked.at(-1) || '') && await d.locator('#chats li').count() === 0, '', d.asked.at(-1));
    await x.context().close();
    await clear(a);
  });

  await step('chat header', async () => {
    time('invite pasted to both chats open', await join(a, b));
    const [sa, sb, ea, eb] = [await text(a, '#sas-digits'), await text(b, '#sas-digits'), await text(a, '#sas-emoji'), await text(b, '#sas-emoji')];
    row('#sas', 'the chat opens', 'same digits and emoji on both sides', sa === sb && ea === eb && /^\d{3} \d{3}$/.test(sa), `${sa} ${ea}`, `${sb} ${eb}`);
    row('#log', 'the chat opens', '"Connected through Tor: neither of you sees the other\'s IP address"', /Connected through Tor/.test(await text(a, '#log')) && /Connected through Tor/.test(await text(b, '#log')));
    row('#b-save-contact', 'temporary identities', 'no "Add to contacts"', await a.isHidden('#b-save-contact') && await b.isHidden('#b-save-contact'));
    await a.click('#b-sas-ok');
    row('#b-sas-ok', 'click on A', 'A: prompt gone, "verified"; B unchanged', await a.isHidden('#sas') && await text(a, '#verified') === 'verified' && await text(b, '#verified') === 'unverified', await text(a, '#verified'), await text(b, '#verified'));
    await b.click('#b-sas-ok');
    await a.click('#b-info');
    await a.waitForTimeout(1500);
    const d = await seen(a, '#diag');
    row('#b-info', 'click', 'connection details, no addresses, no ICE button', /Through Tor/.test(d) && await a.isHidden('#b-restart'), d);
    row('#diag-path', 'open details', 'the path is named (not "measuring…" for ever)', !/measuring/.test(await text(a, '#diag-path')), await text(a, '#diag-path'));
    await a.click('#b-info');
    row('#b-info', 'second click', 'details hidden', await a.isHidden('#diag'));
  });

  await step('messages', async () => {
    const rtt = [];
    for (let i = 0; i < 12; i++) {
      for (const [p, q] of [[a, b], [b, a]]) {
        const t = Date.now();
        await say(p, `ping ${i} from ${p.who}`);
        await msg(q, 'them', `ping ${i} from ${p.who}`).waitFor({ timeout: 60_000 });
        rtt.push(Date.now() - t);
        await p.waitForFunction((x) => [...document.querySelectorAll('#log li.me')].some((l) => l.textContent.includes(x) && l.querySelector('.tick.ok')), `ping ${i} from ${p.who}`, { timeout: 60_000 });
        rtt.push(-(Date.now() - t));
      }
    }
    for (const [name, v] of [['one way (sent to shown)', rtt.filter((x) => x > 0)], ['round trip (sent to delivery tick)', rtt.filter((x) => x < 0).map((x) => -x)]]) {
      v.sort((x, y) => x - y);
      time(`message ${name}: n ${v.length}, min ${v[0]}, max ${v.at(-1)}, median`, (v[Math.floor((v.length - 1) / 2)] + v[Math.floor(v.length / 2)]) / 2);
    }
    row('#t-msg, Enter', '12 messages each way', 'all shown on the other side', true, 'n 12', 'n 12');
    await a.fill('#t-msg', 'by the button');
    await a.click('#b-send');
    row('#b-send', 'click', 'sent, the field is empty', await got(b, 'by the button') && await a.inputValue('#t-msg') === '');
    const n = await a.locator('#log li.me').count();
    await say(a, '   ');
    row('#t-msg, Enter', 'only spaces', 'nothing is sent', await a.locator('#log li.me').count() === n);
    await a.fill('#t-msg', '');
    await a.type('#t-msg', 'line one');
    await a.press('#t-msg', 'Shift+Enter');
    await a.type('#t-msg', 'line two');
    await a.press('#t-msg', 'Enter');
    await got(b, 'line two');
    const two = await msg(b, 'them', 'line two').locator('.body').textContent();
    row('#t-msg, Shift+Enter', 'two lines', 'one message with a line break on B', two === 'line one\nline two', '', JSON.stringify(two));
    const uni = '👩‍👩‍👧‍👦 🇳🇱 e\u0301 שלום مرحبا 漢字 \u202Eevil <b>&amp;</b> ';
    await say(b, uni);
    await got(a, '漢字');
    const back = await msg(a, 'them', '漢字').locator('.body').textContent();
    row('unicode', 'emoji, combining, RTL, CJK, markup from B', 'the same text on A, no markup', back === uni, JSON.stringify(back));
    const big = 'L' + 'x'.repeat(4090) + 'END';
    await say(a, big);
    await got(b, 'xEND');
    row('long message', '4094 characters from A', 'complete on B', (await msg(b, 'them', 'xEND').locator('.body').textContent()) === big);
    const k = await b.locator('#log li.me').count();
    await say(b, '漢'.repeat(1400));
    row('long message', '4200 bytes of CJK from B', 'refused: too long, the text stays in the field', /too long/.test(await errText(b)) && await b.locator('#log li.me').count() === k && (await b.inputValue('#t-msg')).length === 1400, '', await errText(b));
    await b.fill('#t-msg', '');
    await dismissErr(b);
    row('#error', 'tap', 'the message goes away', await b.isHidden('#error'));
  });

  await step('message menu', async () => {
    for (const [p, q] of [[a, b], [b, a]]) {
      const w = p.who;
      await say(p, `original ${w}`);
      await got(q, `original ${w}`);
      const mine = await menu(p, 'me', `original ${w}`);
      const theirs = await menu(q, 'them', `original ${w}`);
      row(`menu (${w} wrote)`, 'tap', 'own: Reply React Edit Delete for everyone Copy; theirs: Reply React Delete for me Copy', mine.join() === 'Reply,React,Edit,Delete for everyone,Copy' && theirs.join() === 'Reply,React,Delete for me,Copy', mine.join(), theirs.join());
      await act(p, 'me', `original ${w}`, 'Copy');
      row(`Copy (${w})`, 'click', 'text on the clipboard', await copied(p) === `original ${w}`, await copied(p));
      // Reply from the other side, with cancel first.
      await act(q, 'them', `original ${w}`, 'Reply');
      const bar = await seen(q, '#composing');
      await q.click('#b-composing-x');
      const off = await q.isHidden('#composing');
      await act(q, 'them', `original ${w}`, 'Reply');
      await q.press('#t-msg', 'Escape');
      row('#b-composing-x, Escape', `reply on ${q.who}, cancelled twice`, 'the reply bar shows and goes', /Reply to/.test(bar) && off && await q.isHidden('#composing'), bar);
      await act(q, 'them', `original ${w}`, 'Reply');
      await say(q, `answer to ${w}`);
      await got(p, `answer to ${w}`);
      const quote = await msg(p, 'them', `answer to ${w}`).locator('.quote').textContent();
      row(`Reply (to ${w})`, `sent by ${q.who}`, 'quote of the original on both sides', /original/.test(quote) && /original/.test(await msg(q, 'me', `answer to ${w}`).locator('.quote').textContent()), quote);
      // Edit: seen on both sides, in the quote too.
      await act(p, 'me', `original ${w}`, 'Edit');
      row(`Edit (${w})`, 'click', 'the text is back in the field', await p.inputValue('#t-msg') === `original ${w}`, await seen(p, '#composing'));
      await say(p, `edited ${w}`);
      await got(q, `edited ${w}`);
      const qq = await msg(q, 'me', `answer to ${w}`).locator('.quote').textContent();
      row(`Edit (${w})`, 'send', '"edited" and the new text on both sides, quotes follow', /edited/.test(await msg(p, 'me', `edited ${w}`).locator('.meta').textContent()) && /edited/.test(await msg(q, 'them', `edited ${w}`).locator('.meta').textContent()) && new RegExp(`edited ${w}`).test(qq), '', qq);
      // React, replace, remove.
      const reacts = (x, cls) => msg(x, cls, `edited ${w}`).locator('.reacts').textContent();
      const until = async (x, cls, re) => { for (let i = 0; i < 100; i++) { if (re.test(await reacts(x, cls))) break; await x.waitForTimeout(200); } return reacts(x, cls); };
      await act(q, 'them', `edited ${w}`, 'React');
      await msg(q, 'them', `edited ${w}`).locator('.picker button', { hasText: '👍' }).click();
      const r1 = await until(p, 'me', /👍/);
      await act(q, 'them', `edited ${w}`, 'React');
      await msg(q, 'them', `edited ${w}`).locator('.picker button', { hasText: '😂' }).click();
      const r2 = await until(p, 'me', /😂/);
      await act(q, 'them', `edited ${w}`, 'React');
      await msg(q, 'them', `edited ${w}`).locator('.picker button', { hasText: '✕' }).click();
      const r3 = await until(p, 'me', /^$/);
      row(`React (${q.who} on ${w}'s)`, '👍, then 😂, then ✕', 'each replaces the last on both sides, ✕ removes', /👍 peer/.test(r1) && /😂 peer/.test(r2) && !/👍/.test(r2) && r3 === '' && await reacts(q, 'them') === '', `${r1} / ${r2} / "${r3}"`);
      // Delete for me: only here. Delete for everyone: both.
      await act(q, 'them', `edited ${w}`, 'Delete for me');
      row(`Delete for me (${q.who})`, 'click', 'gone there, kept by its author', await msg(q, 'them', `edited ${w}`).count() === 0 && await msg(p, 'me', `edited ${w}`).count() === 1);
      await say(p, `secret ${w}`);
      await got(q, `secret ${w}`);
      await act(p, 'me', `secret ${w}`, 'Delete for everyone');
      const del = await textIs(q, '#log li.them.deleted:last-of-type, #log li.them.deleted', /Message deleted/, 30_000);
      row(`Delete for everyone (${w})`, 'click', 'the text is gone on both sides', !(await text(q, '#log')).includes(`secret ${w}`) && !(await text(p, '#log')).includes(`secret ${w}`) && /You deleted this message/.test(await text(p, '#log')), '', del);
      const [la, lq] = [await text(p, '#chats'), await text(q, '#chats')];
      row(`Delete for everyone (${w})`, 'the chat list', 'its text is gone from the list too', !/secret/.test(la) && !/secret/.test(lq), la, lq);
    }
  });

  await step('receipts and typing', async () => {
    await say(a, 'read me');
    const both = await a.waitForFunction(() => [...document.querySelectorAll('#log li.me')].at(-1)?.querySelector('.tick').textContent === '✓✓', null, { timeout: 30_000 }).then(() => true, () => false);
    row('read receipt', 'A writes, B has the chat on screen', '✓✓ on A', both);
    // B in another tab of the app: delivered, not read; a badge and a notice there.
    await toSettings(b);
    await say(a, 'while you look elsewhere');
    await a.waitForFunction(() => [...document.querySelectorAll('#log li.me')].at(-1)?.querySelector('.tick').textContent !== '🕓', null, { timeout: 30_000 });
    await a.waitForTimeout(3000);
    const t1 = await a.locator('#log li.me').last().locator('.tick').textContent();
    const note = await seen(b, '#notices');
    row('read receipt', 'B is on the Settings tab', 'A shows ✓ only; B gets a notice without the text', t1 === '✓' && /New message/.test(note) && !/elsewhere/.test(note), t1, note);
    await toChats(b);
    if (await b.locator('#chat-slot').isHidden()) await b.locator('#chats li').first().click();
    await b.waitForTimeout(500);
    const place = await b.evaluate(() => { const p = document.querySelector('#pane'); const l = [...document.querySelectorAll('#log li')].at(-1).getBoundingClientRect(); return { top: Math.round(p.scrollTop), max: p.scrollHeight - p.clientHeight, visible: l.top >= 0 && l.bottom <= innerHeight, last: [...document.querySelectorAll('#log li')].at(-1).textContent.slice(0, 40) }; });
    row('#tab-chats', 'B goes back to the chat from Settings', 'the newest message is in view', place.visible, '', JSON.stringify(place));
    const t2 = await a.waitForFunction(() => [...document.querySelectorAll('#log li.me')].at(-1)?.querySelector('.tick').textContent === '✓✓', null, { timeout: 15_000 }).then(() => true, () => false);
    row('read receipt', 'B goes back to the chat', '✓✓ on A', t2);
    await b.evaluate(() => { const p = document.querySelector('#pane'); p.scrollTop = p.scrollHeight; });
    const t2b = await a.waitForFunction(() => [...document.querySelectorAll('#log li.me')].at(-1)?.querySelector('.tick').textContent === '✓✓', null, { timeout: 15_000 }).then(() => true, () => false);
    row('read receipt', 'B scrolls down to the message', '✓✓ on A', t2b);
    await b.fill('#t-msg', '');
    await b.type('#t-msg', 'thinking');
    const ty = await textIs(a, '#peer-state', /typing/, 15_000);
    row('typing', 'B types', '"typing…" on A', /typing/.test(ty), ty);
    const cleared = await holds(a, () => !/typing/.test(document.querySelector('#peer-state').textContent), null, 15_000);
    row('typing', 'B stops', 'it goes away', cleared);
    await b.fill('#t-msg', '');
    // Background.
    await setHidden(b, true);
    const bg = await textIs(a, '#peer-state', /in background/, 40_000);
    await setHidden(b, false);
    const fg = await holds(a, () => !/in background/.test(document.querySelector('#peer-state').textContent), null, 40_000);
    row('page in the background', 'B hidden, then visible', '"in background" on A, then not', /in background/.test(bg) && fg, bg);
    // Off, for new chats.
    await toSettings(b);
    await b.uncheck('#c-read');
    await b.uncheck('#c-typing');
    await clear(a, b);
    await join(a, b);
    await say(a, 'no receipt please');
    await got(b, 'no receipt please');
    await b.type('#t-msg', 'quietly');
    await a.waitForTimeout(6000);
    const t3 = await a.locator('#log li.me').last().locator('.tick').textContent();
    row('#c-read, #c-typing', 'off on B, a new chat', 'A never shows ✓✓ or typing…', t3 === '✓' && !/typing/.test(await text(a, '#peer-state')), t3);
    await b.fill('#t-msg', '');
    await toSettings(b);
    await b.check('#c-read');
    await b.check('#c-typing');
    await clear(a, b);
    await join(a, b);
  });

  await step('self-destruct', async () => {
    await a.selectOption('#s-chat-ttl', '5');
    const told = await b.locator('#log li.sys', { hasText: 'disappear after 5 seconds' }).waitFor({ timeout: 30_000 }).then(() => true, () => false);
    row('#s-chat-ttl', 'A picks 5 s', 'both sides say so, B\'s control follows', told && await b.inputValue('#s-chat-ttl') === '5' && await sysCount(a, 'disappear after 5 seconds') === 1);
    await say(a, 'gone soon A');
    await got(b, 'gone soon A');
    await say(b, 'gone soon B');
    await got(a, 'gone soon B');
    const mark = await msg(a, 'them', 'gone soon B').locator('.meta').textContent();
    const none = (p) => holds(p, () => ![...document.querySelectorAll('#log li')].some((l) => /gone soon/.test(l.textContent)), null, 30_000);
    const [ea, eb] = await Promise.all([none(a), none(b)]);
    row('self-destruct', 'one message each way, 5 s', 'marked ⏱ 5s, both gone on both sides', /5s/.test(mark) && ea && eb, `gone: ${ea}`, `gone: ${eb}`);
    row('self-destruct', 'the chat list', 'no text of an expired message is left in the list', !/gone soon/.test(await text(a, '#chats')) && !/gone soon/.test(await text(b, '#chats')), await text(a, '#chats'), await text(b, '#chats'));
    await b.selectOption('#s-chat-ttl', '0');
    await a.locator('#log li.sys', { hasText: 'turned off disappearing' }).waitFor({ timeout: 30_000 });
    await say(b, 'staying');
    await got(a, 'staying');
    await a.waitForTimeout(6500);
    row('#s-chat-ttl', 'B turns it off', 'A is told, new messages stay', await msg(a, 'them', 'staying').count() === 1 && await a.inputValue('#s-chat-ttl') === '0');
  });

  await step('lost link', async () => {
    const back = (p) => sysCount(p, 'Reconnected through Tor');
    for (const [p, q, who] of [[b, a, 'dialler'], [a, b, 'host']]) {
      const n = [await back(p), await back(q)];
      const t = Date.now();
      await p.click('#b-info');
      await p.click('#b-drop');
      const [sp, st] = [await text(p, '#peer-state'), await text(p, '#status')];
      const shows = await b.isVisible('#b-redial');
      await p.click('#b-info');
      await say(p, `queued by the ${who}`);
      const tick = await p.locator('#log li.me').last().locator('.tick').textContent();
      await got(q, `queued by the ${who}`, T);
      time(`link lost on the ${who}: to the queued message delivered`, Date.now() - t);
      row('#b-drop', `Simulate network loss on the ${who}`, 'disconnected, 🕓, then reconnected on both sides, the queued message arrives', st === 'disconnected' && tick === '🕓' && await back(p) > n[0] && await holds(q, (x) => [...document.querySelectorAll('#log li.sys')].filter((l) => /Reconnected through Tor/.test(l.textContent)).length > x, n[1]), `${p.who}: ${st}, ${sp}`, `b-redial on B: ${shows}`);
    }
    row('#b-redial', 'the host lost the link', 'no Reconnect button on the host (it only waits)', await a.isHidden('#b-redial') && await sysCount(a, 'Waiting for your peer to reconnect') > 0);
  });

  await step('Reconnect now', async () => {
    // A is frozen (a phone in the background): B's side finds out and dials in vain.
    const thaw = await freeze(a);
    const t = Date.now();
    await b.waitForFunction(() => /disconnected/.test(document.querySelector('#status').textContent), null, { timeout: 90_000 });
    time('silent peer noticed', Date.now() - t);
    row('#b-redial', 'the host is silent', 'B: disconnected, "reconnecting…", the button shows', await b.isVisible('#b-redial'), '', `${await text(b, '#peer-state')}`);
    const att = await textIs(b, '#peer-state', /attempt [2-9]/, 120_000);
    row('#peer-state', 'more attempts', 'the attempt number and the reason', /attempt \d+ \(last: .+\)/.test(att), '', att);
    await say(b, 'typed while you were away');
    await b.click('#b-redial');
    const now = await text(b, '#peer-state');
    row('#b-redial', 'click', 'says that it reconnects now, a new attempt starts', /reconnecting/.test(now), '', now);
    await thaw();
    await b.waitForTimeout(500);
    const t2 = Date.now();
    await b.click('#b-redial').catch(() => {});
    const ok = await got(a, 'typed while you were away', T);
    time('Reconnect now, peer back: to the message delivered', Date.now() - t2);
    row('#b-redial', 'the host is back, click', 'reconnected, the message arrives, the button goes', ok && await holds(b, () => document.querySelector('#b-redial').hidden, null, 30_000), await text(a, '#status'), await text(b, '#status'));
  });

  await step('leave, differ', async () => {
    await a.click('#b-leave');
    row('#b-leave', 'click on A', 'A: "You left the chat"', /You left the chat/.test(await text(a, '#v-note')), await text(a, '#v-note'));
    const nb = await textIs(b, '#v-note', /left/, 60_000);
    row('#b-leave', 'on B', '"Your peer left the chat", the messages are gone', /Your peer left/.test(nb) && !/typed while/.test(await text(b, '#chat-slot')), '', nb);
    await a.click('#b-again');
    await b.click('#b-again');
    row('#b-again', 'Close', 'back to New, the chat left the list', await a.isVisible('#v-start') && await a.locator('#chats li').count() === 0 && await b.locator('#chats li').count() === 0);
    const link = await invite(a);
    await toHome(b);
    await paste(b, link);
    await chatUp(a, b);
    await b.click('#b-sas-bad');
    row('#b-sas-bad', 'click on B', 'B: chat closed, may have been intercepted', /safety codes differ/.test(await text(b, '#v-note')), '', await text(b, '#v-note'));
    const na = await textIs(a, '#v-note', /ended|Could not/, 60_000);
    row('#b-sas-bad', 'on A', 'A is told that the peer reported different codes', /safety codes|differ|intercept/i.test(na), na);
    await clear(a, b);
    // The same invite once more.
    await paste(b, link);
    await b.waitForFunction(() => !/Connecting through Tor/.test(document.querySelector('#note-title')?.textContent), null, { timeout: 90_000 }).catch(() => {});
    const again = await seen(b, '#v-note');
    row('reused invite', 'B opens a used invite', 'B is told that it was already used (not "the direct connection was lost")', /already|used|once|invite/i.test(again) && !/direct connection/.test(again) && !/Connecting/.test(again), `chats on A: ${await a.locator('#chats li').count()}`, again);
    await clear(b);
    // Cancel while dialling.
    const l2 = await invite(a);
    const thaw = await freeze(a); // out of reach, so that the dial cannot be faster than the click
    await paste(b, l2);
    await b.waitForTimeout(1000);
    await b.click('#b-again');
    await thaw();
    await b.waitForTimeout(15_000);
    row('#b-again (Cancel)', 'click while connecting', 'B back to New; A\'s invite still waits', await b.isVisible('#v-start') && await b.locator('#chats li').count() === 0 && /Invite \(waiting\)/.test(await text(a, '#chats')), await text(a, '#chats'));
    await clear(a);
  });

  await step('reload of one side', async () => {
    for (const [p, q, who] of [[a, b, 'the host'], [b, a, 'the dialler']]) {
      await join(a, b);
      await say(p, 'before the reload');
      await got(q, 'before the reload');
      const t = Date.now();
      await p.reload();
      await up(p);
      const nq = await textIs(q, '#v-note', /left/, 90_000);
      time(`reload of ${who}: until the other side says so`, Date.now() - t);
      row('page reload', `by ${who} (temporary identity)`, 'the other side is told that the peer left', /Your peer left/.test(nq), await p.locator('#chats li').count() === 0 ? 'no chat after the reload' : 'chat kept', nq || `${await text(q, '#status')} / ${await text(q, '#peer-state')}`);
      await reach(p);
      time(`reload of ${who}: warm start to reachable`, Date.now() - t);
      await clear(q);
    }
  });
});
