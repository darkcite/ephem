// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright 2026 Anton (darkcite)
// Searching channels and boards (docs/P2P-CHAT.md §36), in the offline lab with a stand-in Nostr
// relay that checks ids and signatures itself: an owner announces a channel and a board, somebody
// who follows nothing searches, false announcements are dropped, what a followed channel
// recommends comes first, a new title replaces the old announcement, turning it off removes it.
//
// Needs `checks/tor-lab/lab.sh up` and `./build.sh`.
import * as crypto from 'node:crypto';
import { check, finish, problems } from '../e2e_lib.mjs';
import { dumpLogs, nostrStandIn, T, unexpected } from './tor_env.mjs';
import { base, newPage, openByPaste, saveIdentity, start, stop, text, until, up } from './ui_tor_lib.mjs';

const relay = await nostrStandIn();
const lab = { relays: relay.cfg };
await start();
const KIND = 18437;
const kept = () => [...relay.kept.values()].filter((e) => e.kind === KIND && e.content);
const waitFor = async (f, ms = 60_000) => { for (const t = Date.now(); Date.now() - t < ms; await new Promise((r) => setTimeout(r, 200))) if (await f()) return true; return false; };
const bits = (id) => { const b = [...id].map((x) => parseInt(x, 16).toString(2).padStart(4, '0')).join(''); return b.indexOf('1'); };
const said = (e) => Buffer.from(e.content, 'base64url').subarray(96).toString();
const rows = (p, id) => p.$$eval(`#${id} li`, (l) => l.map((x) => x.textContent));
const search = async (p, words) => {
  await p.fill('#i-find', words);
  await p.click('#b-find');
  await until(p, () => !document.querySelector('#b-find').disabled, null, T);
};
/** A copy of announcement `e`, changed by `f` and given proof of work and an id again. */
function forged(e, f) {
  const x = f(structuredClone(e));
  for (let n = 0; ; n++) {
    x.tags = [['nonce', String(n), '20']];
    x.id = crypto.createHash('sha256').update(JSON.stringify([0, x.pubkey, x.created_at, x.kind, x.tags, x.content])).digest('hex');
    if (x.id.startsWith('00000')) return x;
  }
}

try {
  const [o, r] = [await newPage('owner', { lab }), await newPage('reader', { lab })];
  await Promise.all([up(o, `${base}/tor.html`), up(r, `${base}/tor.html?r`)]);
  await saveIdentity(o, 'Owner');
  const channel = async (title, about) => {
    await o.click('#tab-own');
    await o.waitForSelector('#b-own-new', { state: 'visible', timeout: 30_000 });
    await o.click('#b-own-new');
    await o.waitForSelector('#ch-new:not([hidden])', { timeout: 30_000 });
    await o.check('#c-understood');
    await o.fill('#i-title', title);
    await o.fill('#i-about', about);
    await o.click('#b-create');
    await until(o, (t) => document.querySelector('#o-title').textContent === t && /#c=k51/.test(document.querySelector('#o-link').value), title, T);
    return o.inputValue('#o-link');
  };
  const list = await channel('Good places', 'a list');
  const news = await channel('Harbour news', 'Ships, tides\nand weather by 👩\u200D💻');
  await o.waitForTimeout(3000);
  check('nothing is announced unless its owner asks', !await o.isChecked('#o-find') && relay.got.length === 0);
  await o.evaluate(() => { for (const d of document.querySelectorAll('#v-own details')) d.open = true; });
  await o.check('#o-find');
  check('turned on: announced', await waitFor(() => kept().length === 1));
  const [e] = kept();
  check('valid, with 20 bits of work, expiring in 30 days', !relay.bad.length && bits(e.id) >= 20 && Number(e.tags.find((t) => t[0] === 'expiration')[1]) - e.created_at === 30 * 86400, `${bits(e.id)} bits, ${JSON.stringify(e).length} bytes`);
  check('it says title, description on one line, and link, no more', said(e).split('\n').slice(1).join('|') === `${news}|Harbour news|Ships, tides and weather by 👩\u200D💻`, said(e));

  await o.click('#b-board-new');
  await o.fill('#bn-title', 'Harbour talk');
  await o.check('#bn-understood');
  await o.click('#b-board-create');
  await until(o, () => /#B=k51/.test(document.querySelector('#bo-link')?.value), null, 30_000);
  await o.evaluate(() => { document.querySelector('#bo-settings').open = true; });
  await o.check('#bo-find');
  check('a board too, under another key', await waitFor(() => kept().length === 2) && new Set(kept().map((x) => x.pubkey)).size === 2);

  // ---- false ones, as a relay might pass them on ----
  const b = kept()[1];
  const words = (x, f) => { const raw = Buffer.from(x.content, 'base64url'); return Buffer.concat([raw.subarray(0, 96), Buffer.from(f(raw.subarray(96).toString()))]).toString('base64url'); };
  const bad = [
    forged(e, (x) => ({ ...x, content: words(x, (t) => t.replace('Harbour news', 'Harbour fake')) })),
    forged(e, (x) => ({ ...x, pubkey: b.pubkey })),
    { ...e, id: '0'.repeat(64), content: `${b.content.slice(0, -4)}AAAA` },
    { ...e, content: 'x' }, { ...e, content: 7 },
    // The words of the real one under another key, without work, and newer: it must not hide that one.
    { ...e, pubkey: b.pubkey, created_at: e.created_at + 1, id: 'c'.repeat(64) },
  ];
  bad.forEach((x, i) => relay.kept.set(`bad${i}`, x));

  // ---- a reader who follows nothing ----
  await r.click('#tab-follow');
  await r.click('#b-follow-new');
  await r.waitForSelector('#v-follow-new:not([hidden])', { timeout: 60_000 });
  await search(r, 'HARBOUR');
  check('found, but behind a button and a warning', (await rows(r, 'find-more')).length === 2 && await r.isHidden('#find-more') && await r.isVisible('#b-find-rest') && await r.isVisible('#find-rest .warn') && /^Show 2 /.test(await text(r, '#b-find-rest')), await text(r, '#find-rest'));
  const q = relay.asked.at(-1);
  check('the relay does not learn what was searched for', JSON.stringify(Object.keys(q).sort()) === '["kinds","limit"]', JSON.stringify(q));
  await r.click('#b-find-rest');
  const all = await rows(r, 'find-more');
  check('shown: title and description; the false ones are dropped', await r.isVisible('#find-more') && all.some((x) => /Harbour newschannel · Ships, tides and weather/.test(x)) && all.some((x) => /▦ Harbour talkboard/.test(x)) && !all.some((x) => /fake/.test(x)), all.join(' | '));
  // Somebody fills the newest 500 with events that cost nothing.
  for (let i = 0; i < 520; i++) relay.kept.set(`bad-${i}`, { ...e, id: i.toString(16).padStart(64, '0'), created_at: e.created_at + 10, content: `x${i}` });
  await search(r, 'harbour');
  check('520 newer ones that are worth nothing do not hide it', (await rows(r, 'find-more')).some((x) => /Harbour news/.test(x)), JSON.stringify(relay.asked.slice(-4)));
  for (let i = 0; i < 520; i++) relay.kept.delete(`bad-${i}`);
  await search(r, 'tides ships');
  check('every word counts, in the description too', (await rows(r, 'find-more')).length === 1, (await rows(r, 'find-more')).join(' | '));
  await search(r, 'submarine');
  check('nothing found: says how many were looked through', /Nothing found\. Relays that answered: 1, announcements: 2\./.test(await text(r, '#find-state')), await text(r, '#find-state'));
  await search(r, 'news');
  await r.click('#b-find-rest');
  await r.locator('#find-more li').first().click();
  await until(r, () => document.querySelector('#r-title').textContent === 'Harbour news' && /Verified/.test(document.querySelector('#r-source').textContent), null, T);
  check('a tap opens it, verified by its own key', true);

  // ---- recommended by a followed channel ----
  await o.locator('#owns li', { hasText: 'Good places' }).click();
  await o.fill('#rec-link', news);
  await o.fill('#rec-what', 'My harbour');
  await o.click('#b-rec');
  await until(o, () => document.querySelectorAll('#o-posts .chlink').length === 1);
  await openByPaste(r, list);
  await until(r, () => document.querySelectorAll('#r-posts .chlink').length === 1, null, T);
  await r.click('#b-follow');
  await r.click('#b-follow-new');
  await search(r, 'harbour');
  const first = await rows(r, 'found'), rest = await rows(r, 'find-more');
  check('what a followed channel recommends comes first, the rest stays behind the button', first.length === 1 && /My harbour.*recommended by Good places/.test(first[0]) && rest.length === 1 && /Harbour talk/.test(rest[0]) && await r.isHidden('#find-more'), `${first} || ${rest}`);
  await r.fill('#i-find', '');
  check('the field emptied: the recommendations again', (await rows(r, 'found')).length === 1 && await r.isHidden('#find-rest'));

  // ---- taken back ----
  relay.kept.forEach((x, id) => { if (id.startsWith('bad')) relay.kept.delete(id); });
  await o.locator('#owns li', { hasText: 'Harbour news' }).click();
  check('the setting is remembered per channel', await o.isChecked('#o-find'));
  await o.uncheck('#o-find');
  check('turned off: replaced by an empty one, and deletion asked for', await waitFor(() => kept().length === 1 && relay.got.some((x) => x.kind === 5 && x.tags.some((t) => t[0] === 'a' && t[1] === `${KIND}:${e.pubkey}:`))));
  await search(r, 'harbour');
  check('and it is no longer announced', !(await rows(r, 'find-more')).some((x) => /Harbour news/.test(x)));
  check('no page errors', unexpected(problems).length === 0, unexpected(problems).join(' | '));
} catch (e) {
  check('script runs to the end', false, e.stack.split('\n').slice(0, 4).join(' '));
  dumpLogs();
} finally {
  await stop();
  relay.server.close();
}
finish();
