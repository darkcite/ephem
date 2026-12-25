// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright 2026 Anton (darkcite)
// Boards, BD-5b (docs/BOARDS.md G.9): reports, helpers, blocked words, own deletions, through the
// app's screens in the offline lab:
//
//   a reader reports a post → the owner sees it with its reason, and dismisses another → a poster
//   takes its own post back → the owner makes a trip a helper → the helper (another tab, under
//   that trip) deletes, locks and bans, the public log says so → somebody who only ticks the box
//   is refused → a blocked word is refused, or held → the owner reloads: helpers, words and
//   reports are still there (sealed in the board) → the helper loses the role.
import { check, finish, launch, PASS, problems, toSettings, watch } from '../e2e_lib.mjs';
import { T, dumpLogs, record, serveTor, torContext, torReady, unexpected } from './tor_env.mjs';

const srv = await serveTor();
const base = `http://127.0.0.1:${srv.address().port}/app`;
const browsers = [];

/** A page that answers every dialog with `p.say` (prompts) or yes. */
async function page(who) {
  const b = await launch();
  browsers.push(b);
  const p = await (await torContext(await b.newContext({ acceptDownloads: true }))).newPage();
  watch(p, who);
  record(p, who);
  p.on('dialog', (d) => d.accept(d.type() === 'prompt' ? p.say || '' : undefined));
  return p;
}

async function identity(p, label) {
  await p.waitForSelector('#v-start:not([hidden])');
  await toSettings(p);
  await p.click('#b-id-save');
  await p.fill('#i-label', label);
  await p.fill('#i-pass', PASS);
  await p.fill('#i-pass2', PASS);
  await Promise.all([p.waitForEvent('download'), p.click('#b-id-do-save')]);
}

async function openBoard(p, link) {
  await p.click('#tab-follow');
  await p.click('#b-follow-new');
  await p.fill('#t-channel', link);
  await p.click('#b-channel-open');
  await p.waitForFunction(() => /Verified through Tor/.test(document.querySelector('#bd-source')?.textContent), null, { timeout: T });
}

const state = (p) => p.textContent('#bd-post-state');
const settled = (p) => p.waitForFunction(() => /Posted as No\. \d+|✓ No|Held|Not posted|Not done|offline|busy|Refused|paused|more work|is deleted|is reported|is locked|open again|is banned/i.test(document.querySelector('#bd-post-state')?.textContent), null, { timeout: T });

async function post(p, sub, body, trip = '') {
  if (await p.isVisible('#b-bd-new')) await p.click('#b-bd-new');
  if (await p.isVisible('#bd-trip')) await p.fill('#bd-trip', trip);
  await p.click('#bd-body');
  if (sub) await p.fill('#bd-sub', sub);
  await p.fill('#bd-body', body);
  await p.evaluate(() => { document.querySelector('#bd-post-state').textContent = ''; });
  await p.click('#b-bd-post');
  await settled(p);
  return state(p);
}

const shows = (p, text) => p.waitForFunction((t) => [...document.querySelectorAll('#bd-posts .body')].some((b) => b.textContent === t), text, { timeout: T });

/** Opens the "⋯" of the post with `text` and chooses `action`; what the page says then. */
async function about(p, text, action) {
  const li = p.locator('#bd-posts > li', { hasText: text }).first();
  if (!await li.locator('.mod').count()) await li.locator('button.more').click();
  await p.evaluate(() => { document.querySelector('#bd-post-state').textContent = ''; });
  await li.locator('.mod button', { hasText: action }).click();
  await settled(p);
  return state(p);
}

const actions = async (p, text) => {
  const li = p.locator('#bd-posts > li', { hasText: text }).first();
  if (!await li.locator('.mod').count()) await li.locator('button.more').click();
  return li.locator('.mod button').allTextContents();
};

try {
  // ---- the owner's board, a reader, somebody with an identity ----
  const [o, a, h] = [await page('owner'), await page('reader'), await page('helper')];
  await Promise.all([o.goto(`${base}/tor.html`), h.goto(`${base}/tor.html?h`)]);
  await identity(o, 'Board owner');
  await identity(h, 'Helping hand');
  await Promise.all([torReady(o, 'owner'), torReady(h, 'helper')]);
  await o.click('#tab-own');
  await o.waitForSelector('#v-own-new:not([hidden]) #ch-new:not([hidden])', { timeout: 30_000 });
  await o.click('#b-board-new');
  await o.fill('#bn-title', 'Helped');
  await o.check('#bn-understood');
  await o.click('#b-board-create');
  await o.waitForFunction(() => /#B=k51/.test(document.querySelector('#bo-link')?.value), null, { timeout: 30_000 });
  await o.evaluate(() => { document.querySelector('#bo-settings').open = true; });
  await o.fill('#bo-eff-reply', '40');
  await o.fill('#bo-eff-thread', '80');
  await o.click('#b-bo-efforts');
  const link = await o.inputValue('#bo-link');

  await a.goto(link.replace('/tor.html#', '/tor.html?a#'));
  await a.waitForFunction(() => /Verified through Tor/.test(document.querySelector('#bd-source')?.textContent), null, { timeout: T });
  await post(a, 'Talk', 'the first post');
  await shows(a, 'the first post');
  await openBoard(h, link);
  await h.locator('#bd-catalog li').first().click();
  await shows(h, 'the first post');

  // ---- reports ----
  await post(h, '', 'I can help here', 'watch');
  await shows(h, 'I can help here');
  await a.click('#b-bd-refresh');
  await shows(a, 'I can help here');
  check('a reader without an identity sees Report on others\' posts and Delete on its own', (await actions(a, 'I can help here')).join() === 'Report' && (await actions(a, 'the first post')).join() === 'Delete my post');
  a.say = 'off topic';
  const said = await about(a, 'I can help here', 'Report');
  check('a report is sent, with a reason', /No\. 2 is reported to the owner/.test(said), said);
  await o.waitForSelector('#bo-reports-card:not([hidden]) li', { timeout: 30_000 });
  const rep = await o.textContent('#bo-reports li');
  check('the owner sees the reported post and why', /No\. 2/.test(rep) && /1 report: “off topic”/.test(rep) && /I can help here/.test(rep), rep);
  await o.locator('#bo-reports button', { hasText: 'Dismiss' }).click();
  await o.waitForSelector('#bo-reports-card', { state: 'hidden', timeout: 15_000 });
  check('Dismiss takes it off the list', await o.isHidden('#bo-reports-card'));

  // ---- a poster takes its own post back ----
  await post(a, '', 'I regret this');
  await shows(a, 'I regret this');
  const back = await about(a, 'I regret this', 'Delete my post');
  await a.waitForFunction(() => /deleted by its poster/.test(document.querySelector('#bd-posts')?.textContent), null, { timeout: T });
  check('a poster deletes its own post', /No\. 3 is deleted/.test(back), back);

  // ---- not a helper yet ----
  const troll = post(a, '', 'buy my stuff');
  await troll;
  await h.fill('#bd-trip', 'watch');
  await h.check('#bd-help');
  await h.click('#b-bd-refresh');
  await shows(h, 'buy my stuff');
  check('“I help moderate here” names the trip it uses', /as ![a-z2-7]{16}/.test(await h.textContent('#bd-help-trip')));
  h.say = 'spam';
  const no = await about(h, 'buy my stuff', 'Delete (helper)');
  check('a trip the owner did not make a helper is refused', /not a helper of this board/.test(no), no);

  // ---- the owner makes the trip a helper; it deletes, locks, bans ----
  await o.locator('#bo-catalog li').first().click();
  await o.waitForFunction(() => /I can help here/.test(document.querySelector('#bo-thread')?.textContent), null, { timeout: 15_000 });
  o.say = 'Sam';
  await o.locator('#bo-thread li', { hasText: 'I can help here' }).locator('button', { hasText: 'Make helper' }).click();
  await o.waitForFunction(() => /Sam · !/.test(document.querySelector('#bo-helpers')?.textContent), null, { timeout: 15_000 });
  await h.waitForTimeout(3_000);
  const yes = await about(h, 'buy my stuff', 'Delete (helper)');
  await a.click('#b-bd-refresh');
  await a.waitForFunction(() => [...document.querySelectorAll('#bd-posts > li')].at(-1)?.classList.contains('deleted'), null, { timeout: T });
  check('the helper deletes a post; readers see it gone', /No\. 4 is deleted/.test(yes), yes);
  h.say = '';
  const locked = await about(h, 'the first post', 'Lock (helper)');
  await a.click('#b-bd-refresh');
  await a.waitForTimeout(2_000);
  const shut = await post(a, '', 'too late');
  check('the helper locks the thread; a reply is refused', /The thread is locked/.test(locked) && /Refused: the thread is locked/.test(shut), `${locked} / ${shut}`);
  const open = await about(h, 'the first post', 'Unlock (helper)');
  await o.waitForFunction(() => /unlock No\. 1/.test(document.querySelector('#bo-modlog')?.textContent), null, { timeout: 15_000 });
  const log = await o.textContent('#bo-modlog');
  check('…and unlocks it; the public log names the helper\'s trip and the reason', /open again/.test(open) && /delete No\. 4 \(helper ![a-z2-7]{16}: spam\)/.test(log) && /[^n]lock No\. 1 \(helper !/.test(log), log);

  // ---- blocked words ----
  await o.fill('#bo-filters', 'Cheap  Watches\n\ncasino');
  await o.click('#b-bo-filters');
  await o.click('#bo-title');
  await o.waitForFunction(() => document.querySelector('#bo-filters').value === 'cheap watches\ncasino', null, { timeout: 15_000 });
  const word = await post(a, '', 'CHEAP\nwatches here');
  check('a blocked word is refused, whatever its case and line breaks', /a word the owner blocks/.test(word) && (await a.inputValue('#bd-body')).startsWith('CHEAP'), word);
  await o.check('#bo-filters-hold');
  await o.click('#b-bo-filters');
  await o.waitForTimeout(3_000);
  const held = await post(a, '', 'casino night');
  await o.waitForSelector('#bo-held-card:not([hidden]) li', { timeout: 30_000 });
  check('or held for the owner', /Held/.test(held) && /casino night/.test(await o.textContent('#bo-held')), held);
  await o.locator('#bo-held button', { hasText: 'Approve' }).click();
  await a.click('#b-bd-refresh');
  await shows(a, 'casino night');
  check('approved, it is on the board', true);

  // ---- kept across a reload of the owner's tab ----
  await about(a, 'I can help here', 'Report');
  await o.waitForSelector('#bo-reports-card:not([hidden]) li', { timeout: 30_000 });
  await o.waitForTimeout(3_000);
  await o.reload();
  await o.waitForSelector('#v-start:not([hidden])');
  await toSettings(o);
  await o.locator('#slots li', { hasText: 'Board owner' }).locator('button', { hasText: 'Sign in' }).click();
  await o.locator('#slots li input[type=password]').fill(PASS);
  await o.locator('#slots li', { hasText: 'Board owner' }).locator('button', { hasText: 'Sign in' }).click();
  await torReady(o, 'owner again');
  await o.click('#tab-own');
  await o.locator('#board-owns li').first().click();
  await o.waitForFunction(() => /Sam/.test(document.querySelector('#bo-helpers')?.textContent), null, { timeout: 60_000 });
  await o.evaluate(() => { document.querySelector('#bo-settings').open = true; });
  check('the owner reloads: helpers, blocked words and reports are still there',
    (await o.inputValue('#bo-filters')) === 'cheap watches\ncasino' && await o.isChecked('#bo-filters-hold') && await o.isVisible('#bo-reports-card'));

  // ---- the role ends ----
  await o.locator('#bo-helpers button', { hasText: 'Remove helper' }).click();
  await o.waitForFunction(() => !document.querySelector('#bo-helpers li'), null, { timeout: 15_000 });
  await h.waitForTimeout(3_000);
  await h.click('#b-bd-refresh');
  await shows(h, 'casino night');
  const over = await about(h, 'casino night', 'Delete (helper)');
  check('a removed helper is refused', /not a helper of this board/.test(over), over);
  await h.uncheck('#bd-help');
  check('without the box only Report is left', (await actions(h, 'casino night')).join() === 'Report');

  check('no unexpected page errors', unexpected(problems).length === 0, unexpected(problems).join(' | '));
} catch (e) {
  check(`flow: ${e.message.split('\n')[0]}`, false, e.stack?.split('\n').find((l) => l.includes('board_helpers'))?.trim());
  for (const p of browsers.flatMap((b) => b.contexts()).flatMap((c) => c.pages())) {
    console.log('  state:', JSON.stringify(await p.evaluate(() => ({
      source: document.querySelector('#bd-source')?.textContent, post: document.querySelector('#bd-post-state')?.textContent,
      posts: document.querySelector('#bd-posts')?.textContent.slice(0, 300), owner: document.querySelector('#bo-state')?.textContent, error: document.querySelector('#error')?.textContent,
    })).catch(String)));
  }
  dumpLogs();
}
for (const b of browsers) await b.close().catch(() => {});
srv.close();
finish();
