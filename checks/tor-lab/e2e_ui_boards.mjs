// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright 2026 Anton (darkcite)
// Every control of the board panes in Tor mode, one by one, seen from both sides: the owner
// (My channels: create, post, moderate, switches, efforts, mirrors, see also, reload) and a
// poster with a saved identity (Following: open, thread, reply, sage, trip, sort, search,
// follow, mirror, IPFS).
//
// Needs `checks/tor-lab/lab.sh up` and `./build.sh`. MATRIX=<file>: the rows as JSON lines.
import { finish } from '../e2e_lib.mjs';
import { dumpLogs, routingStandIn } from './tor_env.mjs';
import { base, clip, err, newPage, noErr, openByPaste, pageErrors, saveIdentity, signInSlot, sleep, start, step, stop, T, text, until, up } from './ui_tor_lib.mjs';

const A = 'board (Tor)';
await start();
const { server: routing, cfg, routed } = await routingStandIn();
const lab = { routing: cfg, publishDelayMs: 2_000 };
const verified = (p) => until(p, () => /Verified through Tor/.test(document.querySelector('#bd-source').textContent), null, T);
const posts = (p) => p.$$eval('#bd-posts li', (l) => l.map((x) => x.textContent));
const catalog = (p, id = '#bd-catalog') => p.$$eval(`${id} li b`, (l) => l.map((x) => x.textContent));
/** The reader's Refresh, until `fn` holds (the board publishes about once a second). */
const seen = async (p, fn, arg = null, ms = T) => {
  const end = Date.now() + ms;
  for (;;) {
    await p.click('#b-bd-refresh');
    if (await until(p, fn, arg, 8_000).then(() => true, () => false)) return true;
    if (Date.now() > end) throw new Error('the reader never saw it');
  }
};
const openThread = async (p, t) => {
  if (await p.isVisible('#b-bd-catalog')) await p.click('#b-bd-catalog');
  await p.locator('#bd-catalog li', { hasText: t }).first().click();
  await until(p, () => document.querySelectorAll('#bd-posts li').length > 0, null, T);
};
/** Fills the box and posts; resolves to what the box says at the end. */
async function say(p, body, { sub = '', sage = false, trip = '' } = {}) {
  if (await p.isVisible('#b-bd-new')) await p.click('#b-bd-new');
  if (await p.isVisible('#bd-trip-row')) { await p.fill('#bd-trip', trip); await p.dispatchEvent('#bd-trip', 'change'); }
  await p.setChecked('#bd-sage', sage);
  if (sub) await p.fill('#bd-sub', sub);
  await p.fill('#bd-body', body);
  await p.evaluate(() => { document.querySelector('#bd-post-state').textContent = ''; });
  await p.click('#b-bd-post');
  await until(p, () => !document.querySelector('#b-bd-post').disabled && /is on the board|Posted as|Held|Not posted|offline|busy|Refused|aused|accepts trips|more work|characters|not posted|could not|closed on this|under a trip/i.test(document.querySelector('#bd-post-state').textContent), null, T);
  await sleep(300);
  return text(p, '#bd-post-state');
}

try {
  const o = await newPage('owner', { lab });
  await up(o, `${base}/tor.html`);
  // ---- create ----
  await o.click('#tab-own');
  await o.click('#b-board-new');
  await step(A, '▦ New board', 'with a temporary identity', 'says a saved identity is needed, Create is off', async () => [/saved identity/.test(await text(o, '#bn-identity')) && await o.isDisabled('#b-board-create'), await text(o, '#bn-identity')]);
  await saveIdentity(o, 'Board owner');
  await o.click('#tab-own');
  await o.click('#b-board-new');
  await step(A, 'Title, About, Rules', 'type more than the limits', 'cut at 128, 1024 and 2048 characters', async () => {
    for (const id of ['bn-title', 'bn-about', 'bn-rules']) { await o.click(`#${id}`); await o.keyboard.insertText('z'.repeat(3000)); }
    const n = [await o.inputValue('#bn-title'), await o.inputValue('#bn-about'), await o.inputValue('#bn-rules')].map((x) => x.length).join();
    return [n === '128,1024,2048', n];
  });
  await step(A, 'Create board', 'warnings not acknowledged', 'refused, says why', async () => {
    await o.click('#b-board-create');
    return [/I understand/.test(await err(o)), await err(o)];
  });
  await o.check('#bn-understood');
  await step(A, 'Create board', 'no title', 'refused, says why', async () => {
    await o.fill('#bn-title', '  ');
    await o.click('#b-board-create');
    return [/needs a title/.test(await err(o)), await err(o)];
  });
  await step(A, 'Create board', '128 two-byte letters as the title', 'refused in words a user understands', async () => {
    await noErr(o);
    await o.fill('#bn-title', 'é'.repeat(128));
    await o.click('#b-board-create');
    await until(o, () => !document.querySelector('#error').hidden);
    const e = await err(o);
    return [/long|limit|bytes/i.test(e) && !/TooLong/.test(e), e];
  });
  await step(A, 'Create board', 'a zero-width space in the title', 'refused, says which characters', async () => {
    await noErr(o);
    await o.fill('#bn-title', 'Board\u200B');
    await o.click('#b-board-create');
    await until(o, () => !document.querySelector('#error').hidden);
    return [/invisible or direction-changing/.test(await err(o)), await err(o)];
  });
  await step(A, 'Create board', 'title, about, rules', 'the owner pane, a link, a ▦ row', async () => {
    await o.fill('#bn-title', 'UI <i>board</i>');
    await o.fill('#bn-about', 'About & so on');
    await o.fill('#bn-rules', 'Rule 1\nRule 2');
    await o.click('#b-board-create');
    await o.waitForSelector('#v-board-own:not([hidden])');
    await until(o, () => /#B=k51.*&o=[a-z2-7]{56}\.onion&q=[a-z2-7]{52}$/.test(document.querySelector('#bo-link').value), null, T);
    return [/▦ UI <i>board<\/i>/.test(await text(o, '#board-owns')), await text(o, '#board-owns')];
  });
  const link = await o.inputValue('#bo-link');
  const name = link.match(/#B=([^&]+)/)[1];
  await step(A, 'Copy link', 'tap', 'the clipboard holds the link', async () => {
    await o.click('#b-bo-copy');
    await sleep(200);
    return [(await clip(o)) === link, (await clip(o)).slice(-60)];
  });
  await o.evaluate(() => { document.querySelector('#bo-settings').open = true; });

  const p = await newPage('poster', { lab });
  await up(p, `${base}/tor.html`);
  await saveIdentity(p, 'Poster');
  await step(A, 'Open (Following)', 'paste the board link', 'verified: title, about; the rules fold open', async () => {
    const t0 = Date.now();
    await openByPaste(p, link);
    await verified(p);
    await p.click('#bd-rules-box summary');
    return [/^▦ UI <i>board<\/i> · …/.test(await text(p, '#bd-title')) && (await text(p, '#bd-about')) === 'About & so on' && await p.isVisible('#bd-rules') && (await text(p, '#bd-rules')) === 'Rule 1\nRule 2', '', `${await text(p, '#bd-title')} (${Date.now() - t0} ms)`];
  });

  // ---- proof of work ----
  const drafts = (n, t) => p.evaluate(async ([a, b, c]) => { const d = await globalThis.ephemBoards.app.draft(a, b, c, ''); const e = d.effort_now; d.free(); return e; }, [n, link.match(/&o=([^&]*)/)[1], t]);
  await step(A, 'Proof of work, Set', 'reply 30, new thread 60', 'the poster is asked for 30 and 60', async () => {
    const was = [await drafts(name, 1), await drafts(name, 0)];
    await o.fill('#bo-eff-reply', '30');
    await o.fill('#bo-eff-thread', '60');
    await o.click('#b-bo-efforts');
    await sleep(2_000);
    const now = [await drafts(name, 1), await drafts(name, 0)];
    return [now.join() === '30,60', `${await o.inputValue('#bo-eff-reply')}, ${await o.inputValue('#bo-eff-thread')}`, `asked ${was} before, ${now} after`];
  });
  await step(A, 'Proof of work, Set', '0 and empty', 'kept at 1 or refused, not NaN', async () => {
    await o.fill('#bo-eff-reply', '0');
    await o.fill('#bo-eff-thread', '');
    await o.click('#b-bo-efforts');
    await o.locator('#bo-title').click();
    await sleep(2_500);
    const s = await o.evaluate(() => { const x = JSON.parse(globalThis.ephemBoards.app.status(0)); return [x.base_reply, x.base_thread]; });
    await o.fill('#bo-eff-reply', '30');
    await o.fill('#bo-eff-thread', '60');
    await o.click('#b-bo-efforts');
    return [s.every((x) => x >= 1), s.join()];
  });

  // ---- a new thread, replies ----
  await step(A, '＋ New thread', 'tap', 'the box opens with a subject field', async () => {
    await p.click('#b-bd-new');
    return [await p.isVisible('#f-bd-post') && await p.isVisible('#bd-sub') && (await text(p, '#bd-box-title')) === 'New thread', '', await text(p, '#bd-box-title')];
  });
  await step(A, 'Post (new thread)', 'empty', 'nothing is sent', async () => {
    await p.click('#b-bd-post');
    await sleep(500);
    return [(await o.evaluate(() => JSON.parse(globalThis.ephemBoards.app.status(0)).next_no)) === 1, 'next No. 1', await text(p, '#bd-post-state')];
  });
  const html = '<img src=x onerror=alert(1)> & <b>x</b>';
  await step(A, 'Post (new thread)', 'subject, text like HTML, greentext, >>1', 'No. 1 on both sides, as typed, greentext marked', async () => {
    const s = await say(p, `${html}\n>be me\n>>1`, { sub: 'Alpha <u>t</u>' });
    await until(p, () => document.querySelectorAll('#bd-posts li').length === 1, null, T);
    await until(o, () => /Alpha <u>t<\/u>/.test(document.querySelector('#bo-catalog').textContent), null, T);
    const gt = await p.$$eval('#bd-posts .gt', (g) => g.map((x) => x.textContent).join('|'));
    return [/No\. 1/.test(s) && gt === '>be me' && (await posts(p))[0].includes(html) && (await p.$$('#v-board img, #bd-posts u')).length === 0, (await catalog(o, '#bo-catalog'))[0], (await posts(p))[0]];
  });
  await step(A, 'Post (reply)', 'a reply with >>1', 'No. 2; “>>1” is a link to No. 1 (BOARDS.md G.2: quote links, backlinks: yes)', async () => {
    const s = await say(p, '>>1\nfirst reply');
    await until(p, () => document.querySelectorAll('#bd-posts li').length === 2, null, T);
    const links = await p.$$eval('#bd-posts li a, #bd-posts li button, #bd-posts li [data-no]', (l) => l.length);
    return [/No\. 2/.test(s) && links > 0, '', `${s}; ${links} links in the thread`];
  });
  await step(A, 'Post (reply)', 'the same text again', 'refused, says why, the text kept', async () => {
    const s = await say(p, '>>1\nfirst reply');
    return [/Refused/.test(s) && (await p.inputValue('#bd-body')) !== '', '', s];
  });
  await step(A, 'Post (reply)', 'a right-to-left override', 'refused, says why, the text kept', async () => {
    const s = await say(p, 'a\u202Eb');
    return [/invisible or direction-changing/.test(s) && (await p.inputValue('#bd-body')) === 'a\u202Eb', '', s];
  });
  await step(A, 'Post (reply)', '1500 two-byte letters (fits the field, over 2000 bytes)', 'refused in words a user understands, the text kept', async () => {
    const s = await say(p, 'é'.repeat(1500));
    return [!/TooLong/.test(s) && /long|bytes|limit/i.test(s) && (await p.inputValue('#bd-body')).length === 1500, '', s];
  });
  await step(A, 'Post (reply)', 'type 3000 characters', 'the field stops at 2000', async () => {
    await p.fill('#bd-body', '');
    await p.click('#bd-body');
    await p.keyboard.insertText('w'.repeat(3000));
    const n = (await p.inputValue('#bd-body')).length;
    await p.fill('#bd-body', '');
    return [n === 2000, '', n];
  });
  await step(A, 'sage', 'tick, reply', '“sage” on the post; the thread is not bumped', async () => {
    const bump = () => o.evaluate(() => JSON.parse(globalThis.ephemBoards.app.owner_view(0, [])).catalog.find((c) => c.no === 1).bump);
    const b0 = await bump();
    await say(p, 'saged reply', { sage: true });
    await until(p, () => [...document.querySelectorAll('#bd-posts li')].some((l) => /· sage/.test(l.textContent) && /saged reply/.test(l.textContent)), null, T);
    const b1 = await bump();
    await p.uncheck('#bd-sage');
    return [b0 === b1, `bump ${b0} → ${b1}`, (await posts(p)).at(-1)];
  });
  await step(A, 'Post (new thread)', 'a second thread at once (one per 2 minutes)', 'says the board is busy; the text and the subject are kept', async () => {
    await p.click('#b-bd-catalog');
    const s = await say(p, 'too soon', { sub: 'Too soon' });
    return [/busy|thread was started/.test(s) && (await p.inputValue('#bd-body')) === 'too soon' && (await p.inputValue('#bd-sub')) === 'Too soon', '', `${s}; subject “${await p.inputValue('#bd-sub')}”`];
  });
  // ---- trip ----
  await openThread(p, 'Alpha');
  await step(A, 'trip label', 'type a label, post, Cancel the warning', 'nothing is posted, the text kept', async () => {
    p.answer = false;
    await p.fill('#bd-trip', 'lab');
    await p.fill('#bd-body', 'a trip post');
    await p.click('#b-bd-post');
    await sleep(800);
    p.answer = true;
    return [/signed with a key derived from your identity/.test(p.asked.at(-1)) && (await p.inputValue('#bd-body')) === 'a trip post' && !(await posts(p)).some((x) => /a trip post/.test(x)), '', p.asked.at(-1)];
  });
  await step(A, 'trip label', 'post, OK', 'the post carries the trip on both sides', async () => {
    await say(p, 'a trip post', { trip: 'lab' });
    await until(p, () => [...document.querySelectorAll('#bd-posts li')].some((l) => /a trip post/.test(l.textContent) && l.querySelector('.trip')), null, T);
    await o.locator('#bo-catalog li', { hasText: 'Alpha' }).click();
    await until(o, () => [...document.querySelectorAll('#bo-thread li')].some((l) => /a trip post/.test(l.textContent) && l.querySelector('.trip')));
    return [true, await text(o, '#bo-thread li .trip'), await text(p, '#bd-posts li .trip')];
  });

  // ---- the owner posts ----
  const ownerThread = async (sub, body) => { if (await o.isVisible('#b-bo-new')) await o.click('#b-bo-new'); await o.fill('#bo-sub', sub); await o.fill('#bo-body', body); await o.click('#f-bo-thread button[type=submit]'); };
  await step(A, 'Post thread (owner)', 'subject and text', '“## Owner” on both sides', async () => {
    await ownerThread('Beta', 'by the owner');
    await until(o, () => /Beta/.test(document.querySelector('#bo-catalog').textContent));
    await p.click('#b-bd-catalog');
    await seen(p, () => /Beta/.test(document.querySelector('#bd-catalog').textContent));
    await openThread(p, 'Beta');
    return [/## Owner/.test((await posts(p))[0]), (await catalog(o, '#bo-catalog')).join(' | '), (await posts(p))[0]];
  });
  await step(A, 'Post thread (owner)', 'text with a right-to-left override', 'refused, the text kept', async () => {
    await noErr(o);
    await ownerThread('Gamma', 'long text\u202E');
    await sleep(300);
    const s = [await err(o), await o.inputValue('#bo-body'), await o.inputValue('#bo-sub')];
    return [/direction-changing/.test(s[0]) && s[1] !== '' && s[2] === 'Gamma', `“${s[0]}”; text left: “${s[1]}”, subject: “${s[2]}”`];
  });
  await step(A, 'Post thread (owner)', 'empty', 'nothing is posted', async () => {
    const n = await o.evaluate(() => JSON.parse(globalThis.ephemBoards.app.status(0)).next_no);
    await noErr(o);
    await ownerThread('', '');
    await sleep(500);
    const e = await err(o);
    return [(await o.evaluate(() => JSON.parse(globalThis.ephemBoards.app.status(0)).next_no)) === n && e !== 'Invalid', `message “${e}”`];
  });
  await step(A, 'Reply as the owner', 'open a thread in the owner pane', 'a way to answer it as ## Owner', async () => {
    await o.locator('#bo-catalog li').first().click();
    const said = await text(o, '#f-bo-thread');
    await o.click('#b-bo-new');
    return [/Reply to No\. \d+ as ## Owner/.test(said) && /New thread as owner/.test(await text(o, '#f-bo-thread')), said];
  });
  await ownerThread('Delta', 'needle in the body');
  await o.waitForTimeout(1_500);

  // ---- sort, search ----
  await p.click('#b-bd-catalog');
  await seen(p, () => document.querySelectorAll('#bd-catalog li').length === 3);
  await step(A, 'Sort', 'newest, most replies', 'the order follows', async () => {
    const got = {};
    for (const s of ['new', 'replies', 'bump']) { await p.selectOption('#bd-sort', s); got[s] = (await catalog(p)).map((x) => x.match(/No\. (\d+)/)[1]).join(); }
    const nos = (await catalog(p)).map((x) => Number(x.match(/No\. (\d+)/)[1]));
    const desc = [...nos].sort((a, b) => b - a).join();
    return [got.new === desc && got.replies.startsWith('1,'), '', JSON.stringify(got)];
  });
  await step(A, 'Search the catalog', 'a word of one body, a subject, no match, empty', '1, 1, 0 (says none found), 3 threads', async () => {
    const n = [];
    let none = '';
    for (const q of ['NEEDLE', 'beta', 'zzz', '']) {
      await p.fill('#bd-search', q);
      n.push(await p.locator('#bd-catalog li').count());
      if (q === 'zzz') none = await p.evaluate(() => getComputedStyle(document.querySelector('#bd-catalog'), '::before').content);
    }
    return [n.join() === '1,1,0,3' && /no thread|nothing|no match/i.test(none), '', `${n.join()}; with no match: ${/no thread|nothing|no match/i.test(none) ? 'said' : 'an empty space'}`];
  });

  // ---- follow ----
  await step(A, 'Follow, Unfollow', 'tap each', 'the ▦ row comes and goes', async () => {
    await p.click('#b-bd-follow');
    await until(p, () => document.querySelectorAll('#board-follows li').length === 1);
    const t = await text(p, '#board-follows');
    await p.click('#b-bd-unfollow');
    await until(p, () => document.querySelectorAll('#board-follows li').length === 0);
    const back = await p.isVisible('#b-bd-follow');
    await p.click('#b-bd-follow');
    return [/▦ UI/.test(t) && back, '', t];
  });
  await step(A, 'Refresh', 'tap after a new owner thread', 'the thread is there at once', async () => {
    await ownerThread('Epsilon', 'e');
    await o.waitForTimeout(1_500);
    const t0 = Date.now();
    await p.click('#b-bd-refresh');
    await until(p, () => /Epsilon/.test(document.querySelector('#bd-catalog').textContent), null, 25_000);
    return [true, '', `${Date.now() - t0} ms`];
  });
  await step(A, 'Open a thread', 'tap a row', 'no “no longer on the board” while it loads', async () => {
    await p.evaluate(() => {
      globalThis.__said = [];
      new MutationObserver(() => globalThis.__said.push(document.querySelector('#bd-source').textContent)).observe(document.querySelector('#bd-source'), { childList: true, characterData: true, subtree: true });
    });
    let wrong = 0;
    for (let i = 0; i < 4; i++) {
      if (await p.isVisible('#b-bd-catalog')) await p.click('#b-bd-catalog');
      await p.evaluate(() => { document.querySelector('#b-bd-refresh').click(); document.querySelector('#bd-catalog li').click(); });
      await until(p, () => document.querySelectorAll('#bd-posts li').length > 0, null, T);
      await sleep(500);
    }
    wrong = await p.evaluate(() => globalThis.__said.filter((x) => /no longer on the board/.test(x)).length);
    return [wrong === 0, '', `said ${wrong} times that a live thread is gone`];
  });

  // ---- moderation ----
  await openThread(p, 'Alpha');
  await o.locator('#bo-catalog li', { hasText: 'Alpha' }).click();
  await until(o, () => document.querySelectorAll('#bo-thread li').length >= 4);
  const item = (t) => o.locator('#bo-thread li', { hasText: t });
  const mod = (t, b) => item(t).locator('button', { hasText: b }).first().click();
  await step(A, 'Delete, Undo', 'tap Delete, then Undo within 5 s', 'the post stays on both sides', async () => {
    await mod('saged reply', 'Delete');
    const bar = await text(o, '#bo-undo-text');
    await o.click('#b-bo-undo');
    await o.waitForTimeout(8_000);
    await p.click('#b-bd-refresh');
    await p.waitForTimeout(4_000);
    return [/Deleting No\. 3/.test(bar) && await o.isHidden('#bo-undo') && (await posts(p)).some((x) => /saged reply/.test(x)), bar, 'still there'];
  });
  await step(A, 'Delete', 'tap, wait', '“(deleted)” on both sides, in the log', async () => {
    await mod('saged reply', 'Delete');
    await until(o, () => /delete No\. 3/.test(document.querySelector('#bo-modlog').textContent), null, 30_000);
    await seen(p, () => document.querySelectorAll('#bd-posts li.deleted').length === 1);
    return [true, (await text(o, '#bo-modlog li')), (await posts(p))[2]];
  });
  await step(A, 'Lock', 'tap', '🔒 for the reader; a reply is refused', async () => {
    await o.locator('#bo-thread button', { hasText: /^Lock$/ }).click();
    await until(o, () => /🔒/.test(document.querySelector('#bo-catalog').textContent));
    const s = await say(p, 'to a locked thread');
    await p.click('#b-bd-catalog');
    await seen(p, () => /🔒/.test(document.querySelector('#bd-catalog').textContent));
    return [/locked/.test(s), (await catalog(o, '#bo-catalog')).join(' | '), s];
  });
  await step(A, 'Unlock', 'tap', 'a reply goes through again', async () => {
    await o.locator('#bo-thread button', { hasText: /^Unlock$/ }).click();
    await until(o, () => !/🔒/.test(document.querySelector('#bo-catalog').textContent));
    await openThread(p, 'Alpha');
    const s = await say(p, 'after the unlock');
    return [/No\. \d+/.test(s), 'unlocked', s];
  });
  await step(A, 'Sticky, Unstick', 'tap each', '📌 and first in the catalog, then neither', async () => {
    await o.locator('#bo-thread button', { hasText: /^Sticky$/ }).click();
    await until(o, () => /📌/.test(document.querySelector('#bo-catalog').textContent));
    await p.click('#b-bd-catalog');
    await p.selectOption('#bd-sort', 'new');
    await seen(p, () => /📌/.test(document.querySelector('#bd-catalog li')?.textContent));
    const first = (await catalog(p))[0];
    await o.locator('#bo-thread button', { hasText: /^Unstick$/ }).click();
    await seen(p, () => !/📌/.test(document.querySelector('#bd-catalog').textContent));
    await p.selectOption('#bd-sort', 'bump');
    return [/Alpha/.test(first), 'stuck, then not', first];
  });

  // ---- the switches ----
  const flip = async (k, on) => { await o.setChecked(`#bs-${k}`, on); await o.waitForTimeout(1_500); };
  await openThread(p, 'Alpha');
  await step(A, 'Pause posting', 'on: reply; off: reply', 'refused with a reason, then accepted', async () => {
    await flip('paused', true);
    const s1 = await say(p, 'while paused');
    await flip('paused', false);
    const s2 = await say(p, 'after the pause');
    return [/paused/i.test(s1) && /No\. \d+/.test(s2), await o.isChecked('#bs-paused') ? 'on' : 'off', `${s1} → ${s2}`];
  });
  await step(A, 'New threads closed', 'on: new thread, reply; off', 'the thread is refused with the right reason, the reply accepted', async () => {
    await flip('threads_closed', true);
    const r = await say(p, 'a reply while threads are closed');
    await p.click('#b-bd-catalog');
    const t = await say(p, 'a thread', { sub: 'Closed?' });
    await flip('threads_closed', false);
    return [/No\. \d+/.test(r) && /threads? .*closed|closed .*threads?/i.test(t), '', `reply: ${r}; thread: ${t}`];
  });
  await openThread(p, 'Alpha');
  await step(A, 'Trips only', 'on: a reply without a trip', 'refused, says trips are needed', async () => {
    await flip('trips_only', true);
    const s = await say(p, 'no trip');
    return [/trip/i.test(s) && !/No\. \d+/.test(s), 'on', s];
  });
  await step(A, 'Trips only', 'a trip that posted here in one hour only', 'refused: two different hours are needed (as the switch\'s label says)', async () => {
    const s = await say(p, 'known trip', { trip: 'lab' });
    return [/trips the owner knows/.test(s), 'on', s];
  });
  await step(A, 'Approve trip', 'tap; the trip posts under Trips only', 'accepted', async () => {
    await mod('a trip post', 'Approve trip');
    await o.waitForTimeout(1_500);
    const s = await say(p, 'approved trip', { trip: 'lab' });
    return [/No\. \d+/.test(s), 'approved', s];
  });
  await flip('trips_only', false);
  await step(A, 'Approved trips only', 'on: the approved trip, another trip', 'accepted; refused with a reason', async () => {
    await flip('approved_only', true);
    const s1 = await say(p, 'approved again', { trip: 'lab' });
    const s2 = await say(p, 'a stranger', { trip: 'other' });
    await flip('approved_only', false);
    return [/No\. \d+/.test(s1) && /trip/i.test(s2), '', `${s1} / ${s2}`];
  });
  await step(A, 'Pre-moderation', 'on: a reply', '“Held for approval” for the poster, a card for the owner, not public', async () => {
    await flip('premod', true);
    const s = await say(p, 'hold me');
    await until(o, () => /hold me/.test(document.querySelector('#bo-held').textContent) && !document.querySelector('#bo-held-card').hidden, null, 30_000);
    await p.click('#b-bd-refresh');
    await p.waitForTimeout(3_000);
    return [/Held/.test(s) && !(await posts(p)).some((x) => /hold me/.test(x)), await text(o, '#bo-held'), s];
  });
  await step(A, 'Approve (held)', 'tap', 'the post is public with a number', async () => {
    await o.locator('#bo-held li', { hasText: 'hold me' }).locator('button', { hasText: 'Approve' }).click();
    await seen(p, () => /hold me/.test(document.querySelector('#bd-posts').textContent));
    return [/No\. \d+/.test((await posts(p)).find((x) => /hold me/.test(x))), await text(o, '#bo-modlog li'), (await posts(p)).find((x) => /hold me/.test(x))];
  });
  await step(A, 'Reject (held)', 'tap', 'gone from the card, never public', async () => {
    await say(p, 'reject me');
    await until(o, () => /reject me/.test(document.querySelector('#bo-held').textContent), null, 30_000);
    await o.locator('#bo-held li', { hasText: 'reject me' }).locator('button', { hasText: 'Reject' }).click();
    await until(o, () => document.querySelector('#bo-held-card').hidden);
    await p.click('#b-bd-refresh');
    await p.waitForTimeout(3_000);
    await flip('premod', false);
    return [!(await posts(p)).some((x) => /reject me/.test(x)), 'card gone', 'not on the board'];
  });
  await step(A, 'Under a flood, trips-only', 'on', 'kept', async () => {
    await flip('panic_trips', true);
    return [await o.evaluate(() => JSON.parse(globalThis.ephemBoards.app.switches(0)).panic_trips), 'on (the flood itself is not simulated)'];
  });

  // ---- trips: ban, delete all; mass delete ----
  await step(A, 'Ban trip', 'tap, Cancel', 'asked first, naming the trip; nothing banned', async () => {
    o.answer = false;
    await mod('a trip post', 'Ban trip');
    o.answer = true;
    return [/Ban the trip/.test(o.asked.at(-1)) && (await o.evaluate(() => JSON.parse(globalThis.ephemBoards.app.status(0)).bans)) === 0, o.asked.at(-1)];
  });
  await step(A, 'Ban trip', 'tap, OK; the trip posts', 'refused; the log says ban', async () => {
    await mod('a trip post', 'Ban trip');
    await until(o, () => /ban No\./.test(document.querySelector('#bo-modlog').textContent));
    const s = await say(p, 'banned?', { trip: 'lab' });
    return [/banned/.test(s) && !/No\. \d+/.test(s), await text(o, '#bo-modlog li'), s];
  });
  await step(A, 'Unban', 'look for a way back (the Ban question says “only after an unban”)', 'a control that unbans', async () => [await o.evaluate(() => /unban|bans/i.test(document.querySelector('#v-board-own').innerText)), 'no such control in the owner pane']);
  await step(A, 'Delete all of this trip', 'tap, OK, wait', 'every post of the trip deleted on both sides', async () => {
    await mod('a trip post', 'Delete all of this trip');
    const bar = await text(o, '#bo-undo-text');
    await seen(p, () => !document.querySelector('#bd-posts .trip') && document.querySelectorAll('#bd-posts li.deleted').length >= 3, null, 60_000);
    return [/Deleting \d+ posts/.test(bar), bar, `${(await posts(p)).filter((x) => /\(deleted\)/.test(x)).length} deleted`];
  });
  await step(A, 'Mass delete from No.', 'Delete, OK, then Undo', 'nothing deleted', async () => {
    await o.fill('#bo-from', '5');
    await o.click('#b-bo-from');
    const bar = await text(o, '#bo-undo-text');
    await o.click('#b-bo-undo');
    await sleep(500);
    const left = await o.evaluate(() => JSON.parse(globalThis.ephemBoards.app.status(0)).pending_deletes);
    return [/Deleting \d+ posts/.test(bar) && left === 0 && /from No\. 5 on/.test(o.asked.at(-1)), `${bar}; ${left} left to delete`];
  });
  await step(A, 'Prune', 'tap, OK', 'the thread leaves the catalog (an archive page is not built yet: REVIEW-2026-12-24.md)', async () => {
    await o.locator('#bo-catalog li', { hasText: 'Epsilon' }).click();
    await o.locator('#bo-thread button', { hasText: 'Prune' }).click();
    await until(o, () => !/Epsilon/.test(document.querySelector('#bo-catalog').textContent));
    await p.click('#b-bd-catalog');
    await seen(p, () => !/Epsilon/.test(document.querySelector('#bd-catalog').textContent));
    const arch = await p.evaluate(() => /archive/i.test(document.querySelector('#v-board').innerText));
    return [true, 'gone from the catalog', arch ? 'an archive is offered' : 'gone; no archive anywhere in the reader'];
  });
  await step(A, 'Mass delete from No.', 'Delete, OK, wait', 'the posts from that number on are gone on both sides', async () => {
    const no = (await catalog(o, '#bo-catalog')).find((x) => /Delta/.test(x)).match(/No\. (\d+)/)[1];
    await o.fill('#bo-from', no);
    await o.click('#b-bo-from');
    await until(o, () => !/Delta/.test(document.querySelector('#bo-catalog').textContent), null, 30_000);
    await seen(p, () => !/Delta/.test(document.querySelector('#bd-catalog').textContent) && /Beta/.test(document.querySelector('#bd-catalog').textContent));
    return [true, (await catalog(o, '#bo-catalog')).join(' | '), (await catalog(p)).join(' | ')];
  });
  await step(A, 'Moderation log', 'open', 'the actions, newest first', async () => {
    await o.locator('#v-board-own summary', { hasText: 'Moderation log' }).click();
    const l = await o.$$eval('#bo-modlog li', (x) => x.map((y) => y.textContent));
    return [await o.isVisible('#bo-modlog') && ['lock', 'unlock', 'sticky', 'unsticky', 'ban', 'approve', 'prune', 'delete'].every((a) => l.some((x) => x.includes(`${a} No.`))), `${l.length} entries, first: ${l[0]}`];
  });

  // ---- see also, mirrors, IPFS ----
  await step(A, 'Sign “see also”', 'text without a link', 'refused in words', async () => {
    await noErr(o);
    await o.fill('#bo-see', 'nonsense');
    await o.click('#b-bo-see');
    return [/Paste board links/.test(await err(o)), await err(o)];
  });
  await step(A, 'Sign “see also”', 'a link with a mistyped onion', 'refused in words a user understands', async () => {
    await noErr(o);
    await o.fill('#bo-see', `${name}@${'a'.repeat(56)}.onion`);
    await o.click('#b-bo-see');
    await sleep(300);
    const e = await err(o);
    return [e !== '' && e !== 'Invalid', `“${e}”`];
  });
  await step(A, 'Sign “see also”', 'a board link; the reader taps it', 'the reader sees it and it opens that board', async () => {
    await o.fill('#bo-see', link);
    await o.click('#b-bo-see');
    await seen(p, (n) => document.querySelector('#bd-see').textContent.includes(n), name.slice(-8));
    await p.locator('#bd-see a').first().click();
    await verified(p);
    return [/UI <i>board/.test(await text(p, '#bd-title')), await o.inputValue('#bo-see'), await text(p, '#bd-see')];
  });
  await step(A, 'Sign “see also”', 'emptied', 'gone for the reader', async () => {
    await o.fill('#bo-see', '');
    await o.click('#b-bo-see');
    await seen(p, () => document.querySelector('#bd-see').hidden);
    return [true, 'empty', 'no line'];
  });
  let mirror = '';
  await step(A, 'Mirror this board', 'tap', 'its address, and an IPFS checkbox', async () => {
    await p.click('#b-bd-mirror');
    await until(p, () => /Mirroring on [a-z2-7]{56}\.onion/.test(document.querySelector('#bd-mirror-note').textContent), null, T);
    mirror = (await text(p, '#bd-mirror-note')).match(/[a-z2-7]{56}\.onion/)[0];
    return [await p.isVisible('#bd-mirror-ipfs-row'), '', await text(p, '#bd-mirror-note')];
  });
  await step(A, 'Sign mirror list', 'an address that is no onion', 'refused in words a user understands', async () => {
    await noErr(o);
    await o.fill('#bo-mirrors', 'example.com');
    await o.click('#b-bo-mirrors');
    await sleep(300);
    const e = await err(o);
    return [e !== '' && e !== 'Invalid', `“${e}”`];
  });
  await step(A, 'Sign mirror list', 'the poster\'s mirror', 'the link names it, readers learn it', async () => {
    await o.fill('#bo-mirrors', mirror);
    await o.click('#b-bo-mirrors');
    await until(o, (m) => document.querySelector('#bo-link').value.includes(`&m=${m}`), mirror);
    return [true, (await o.inputValue('#bo-link')).slice(-66)];
  });
  const puts = () => routed.filter((q) => q.method === 'PUT' && q.url.endsWith(name)).length;
  await step(A, 'IPFS routing (owner)', 'tick', 'the record reaches the routing host within a minute', async () => {
    const n = puts();
    await o.check('#bo-ipfs');
    for (let i = 0; i < 60 && puts() === n; i++) await sleep(1_000);
    return [puts() > n, `${puts() - n} records in 60 s after ticking`];
  });
  await step(A, 'IPFS routing (mirror)', 'tick', 'the record reaches the routing host within a minute', async () => {
    const n = puts();
    await p.check('#bd-mirror-ipfs');
    for (let i = 0; i < 60 && puts() === n; i++) await sleep(1_000);
    return [puts() > n, '', `${puts() - n} records in 60 s after ticking`];
  });
  await step(A, 'Open as a reader', 'tap', 'the owner\'s own board in Following', async () => {
    await o.click('#b-bo-open');
    await verified(o);
    return [await o.getAttribute('#tab-follow', 'aria-selected') === 'true' && /Alpha/.test(await text(o, '#bd-catalog')), await text(o, '#bd-title')];
  });

  // ---- a draft, a reload of the owner ----
  await openThread(p, 'Alpha');
  await step(A, 'Reload of the owner', 'reload, sign in, tap the board', 'the board is back: posts, switches, log, link', async () => {
    await o.reload();
    await signInSlot(o, 'Board owner');
    await o.click('#tab-own');
    const row = o.locator('#board-owns li', { hasText: 'UI' }).first();
    await row.waitFor({ timeout: 60_000 }).catch(() => {});
    const before = await text(o, '#board-owns');
    await o.locator('#board-owns li').first().click();
    await until(o, () => /#B=k51/.test(document.querySelector('#bo-link').value) && /Alpha/.test(document.querySelector('#bo-catalog').textContent), null, T);
    await sleep(500);
    return [await o.isChecked('#bs-panic_trips') && (await o.inputValue('#bo-eff-reply')) === '30' && (await o.inputValue('#bo-link')).includes(mirror), `the row said “${before}”`];
  });
  await step(A, 'Post (reply) after the owner\'s reload', 'the poster\'s open tab replies', 'accepted', async () => {
    let s = await say(p, 'after the reload');
    if (/offline/.test(s)) { await sleep(30_000); s = `${s} → ${await say(p, 'after the reload')}`; }
    return [/No\. \d+/.test(s), 'online again', s];
  });

  // ---- the host goes offline ----
  await sleep(75_000); // the mirror pulls the last post first (PULL_INDEX_MS after a reload)
  await o.shut();
  await step(A, 'Post (reply)', 'the host is offline', 'says so; the draft is still there after a look at the catalog', async () => {
    const s = await say(p, 'for later');
    await p.click('#b-bd-catalog');
    await p.locator('#bd-catalog li', { hasText: 'Alpha' }).first().click();
    const d = await p.inputValue('#bd-body');
    return [/offline/.test(s) && d === 'for later', 'closed', `${s}; draft “${d}”`];
  });
  const r = await newPage('new reader', { lab });
  await step(A, 'Open by link', 'a new reader without an identity, the host offline, the link names the mirror', 'read from the mirror; no trip field', async () => {
    const t0 = Date.now();
    await up(r, link.replace('&q=', `&m=${mirror}&q=`));
    await verified(r);
    await r.locator('#bd-catalog li', { hasText: 'Alpha' }).click();
    await until(r, () => document.querySelectorAll('#bd-posts li').length > 3, null, T);
    return [await r.isHidden('#bd-trip-row') && /after the reload/.test((await posts(r)).at(-1)), 'closed', `${Date.now() - t0} ms; last: ${(await posts(r)).at(-1)}`];
  });
  await step(A, 'Mirror this board', 'look for a way to stop it', 'a control that stops the mirror', async () => [await p.evaluate(() => /stop/i.test([...document.querySelectorAll('#v-board button')].filter((b) => b.offsetParent).map((b) => b.textContent).join())), '', 'none (known)']);
  await p.shut();
  await step(A, 'Refresh, then “Try again on a fresh connection”', 'host and mirror offline', 'says the last verified version is shown; the button tries again', async () => {
    await r.click('#b-bd-catalog');
    await r.click('#b-bd-refresh');
    await until(r, () => !document.querySelector('#b-bd-fresh').hidden, null, 8 * 60_000);
    const s = await text(r, '#bd-source');
    await r.click('#b-bd-fresh');
    const again = await until(r, () => /fresh Tor connection/.test(document.querySelector('#bd-source').textContent), null, 10_000).then(() => true, () => false);
    return [/last verified version/.test(s) && again && /Alpha/.test(await text(r, '#bd-catalog')), 'closed', s];
  });
  await pageErrors(A);
} catch (e) {
  await step(A, 'script', 'run to the end', 'no exception', async () => [false, e.message.split('\n')[0]]);
  dumpLogs();
} finally {
  await stop();
  routing.close();
}
finish();
