// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright 2026 Anton (darkcite)
// Lists (docs/P2P-CHAT.md §27.1), in the offline lab: a channel that recommends channels and
// boards. The owner has two channels and a board; the list channel recommends the other channel
// (picked) and the board (its link pasted). A reader follows the list, finds both under
// “Found through what you follow”, opens them from there and from the posts, copies their links.
import { finish } from '../e2e_lib.mjs';
import { dumpLogs } from './tor_env.mjs';
import { base, clip, err, newPage, noErr, openByPaste, pageErrors, saveIdentity, start, step, stop, T, text, until, up } from './ui_tor_lib.mjs';

const A = 'lists (Tor)';
await start();
const found = (p) => p.$$eval('#found li', (l) => l.map((x) => x.textContent));

try {
  const [o, r] = [await newPage('owner'), await newPage('reader')];
  await Promise.all([up(o, `${base}/tor.html`), up(r, `${base}/tor.html?r`)]);

  // ---- the owner: a channel, a board, and the list ----
  await saveIdentity(o, 'Owner');
  const channel = async (title) => {
    await o.click('#tab-own');
    await o.waitForSelector('#b-own-new', { state: 'visible', timeout: 30_000 });
    await o.click('#b-own-new');
    await o.waitForSelector('#ch-new:not([hidden])', { timeout: 30_000 });
    await o.check('#c-understood');
    await o.fill('#i-title', title);
    await o.click('#b-create');
    await until(o, (t) => document.querySelector('#o-title').textContent === t && /#c=k51/.test(document.querySelector('#o-link').value), title, T);
    return o.inputValue('#o-link');
  };
  const news = await channel('Harbour news');
  await o.click('#b-board-new');
  await o.fill('#bn-title', 'Harbour talk');
  await o.check('#bn-understood');
  await o.click('#b-board-create');
  await until(o, () => /#B=k51/.test(document.querySelector('#bo-link')?.value), null, 30_000);
  const talk = await o.inputValue('#bo-link');
  const list = await channel('Good places');

  await step(A, 'Recommend a channel or board', 'something that is no link', 'refused in words, nothing posted', async () => {
    await o.click('#o-rec summary');
    await o.fill('#rec-link', 'https://example.org/');
    await o.click('#b-rec');
    await until(o, () => !document.querySelector('#error').hidden);
    const e = await err(o);
    await noErr(o);
    return [/Paste the link/.test(e) && /No posts yet/.test(await text(o, '#o-posts')), e];
  });
  await step(A, 'Recommend a channel or board', 'pick the owner\'s other channel', 'link and title filled in; posted, shown as a button', async () => {
    await o.selectOption('#rec-pick', { label: 'Harbour news' });
    const [l, w] = [await o.inputValue('#rec-link'), await o.inputValue('#rec-what')];
    await o.click('#b-rec');
    await until(o, () => document.querySelectorAll('#o-posts .chlink').length === 1);
    return [l === news && w === 'Harbour news' && (await o.inputValue('#rec-link')) === '', await text(o, '#o-posts .body')];
  });
  await step(A, 'Recommend a channel or board', 'paste a board link with a description', 'posted', async () => {
    await o.fill('#rec-link', `see ${talk}`);
    await o.fill('#rec-what', 'Talk about boats');
    await o.click('#b-rec');
    await until(o, () => document.querySelectorAll('#o-posts .chlink').length === 2);
    return [/Talk about boats\s*▦ Open board/.test(await o.locator('#o-posts .body').first().innerText()), await text(o, '#o-posts')];
  });

  // ---- the reader ----
  await step(A, 'Follow a channel or board', 'open with nothing followed', 'says to ask friends for a link', async () => {
    await r.click('#tab-follow');
    await r.click('#b-follow-new');
    await r.waitForSelector('#v-follow-new:not([hidden])', { timeout: 60_000 });
    return [await r.isVisible('#found-none') && /To start, ask friends for a link/.test(await text(r, '#found-none')) && !(await found(r)).length, await text(r, '#found-none')];
  });
  await openByPaste(r, list);
  await until(r, () => document.querySelectorAll('#r-posts .chlink').length === 2, null, T);
  await r.click('#b-follow');
  await step(A, 'Found through what you follow', 'the list is followed', 'both, with their descriptions and who recommends them', async () => {
    await r.click('#b-follow-new');
    await until(r, () => document.querySelectorAll('#found li').length === 2);
    const f = (await found(r)).sort();
    return [f.some((x) => /Harbour newschannel · recommended by Good places/.test(x)) && f.some((x) => /▦ Talk about boatsboard · recommended by Good places/.test(x)), f.join(' | ')];
  });
  await step(A, 'Found through what you follow', 'tap the channel, follow it', 'opens verified; followed, it leaves the found list', async () => {
    await r.locator('#found li', { hasText: 'Harbour news' }).click();
    await until(r, () => document.querySelector('#r-title').textContent === 'Harbour news' && /Verified/.test(document.querySelector('#r-source').textContent), null, T);
    await r.click('#b-follow');
    await r.click('#b-follow-new');
    await until(r, () => document.querySelectorAll('#found li').length === 1);
    return [!(await found(r)).some((x) => /Harbour news/.test(x)), (await found(r)).join(' | ')];
  });
  await step(A, 'Open board (in a post)', 'tap', 'the board opens, verified', async () => {
    await r.locator('#follows li', { hasText: 'Good places' }).click();
    await r.locator('#r-posts .chlink', { hasText: 'Open board' }).click();
    await until(r, () => /Harbour talk/.test(document.querySelector('#bd-title').textContent) && /Verified through Tor/.test(document.querySelector('#bd-source').textContent), null, T);
    return [true, await text(r, '#bd-title')];
  });
  await step(A, 'Copy link (board, as a reader)', 'tap', 'the board\'s link', async () => {
    await r.click('#b-bd-copy');
    await until(r, () => document.querySelector('#bd-link').value);
    return [(await clip(r)) === talk, await clip(r)];
  });
  await step(A, 'Copy link (channel, as a reader)', 'tap', 'the channel\'s link', async () => {
    await r.locator('#follows li', { hasText: 'Harbour news' }).click();
    await r.click('#b-r-copy');
    await until(r, () => document.querySelector('#r-link').value);
    return [(await clip(r)) === news, await clip(r)];
  });
  await step(A, 'Found through what you follow', 'a followed board says “see also”', 'its boards are found too', async () => {
    const n = news.match(/#c=(k51[a-z0-9]+)&o=([a-z2-7]{56}\.onion)/); // any valid name will do: it is not opened
    const other = `${list.match(/#c=(k51[a-z0-9]+)/)[1]}@${n[2]}`;
    await o.locator('#board-owns li').first().click();
    await o.evaluate(() => { document.querySelector('#bo-settings').open = true; });
    await o.fill('#bo-see', other);
    await o.click('#b-bo-see');
    await r.locator('#follows li', { hasText: 'Good places' }).click();
    await r.click('#b-unfollow');
    await openByPaste(r, talk);
    await until(r, () => /Harbour talk/.test(document.querySelector('#bd-title').textContent), null, T);
    await r.click('#b-bd-follow');
    await until(r, () => { document.querySelector('#b-bd-refresh').click(); return !document.querySelector('#bd-see').hidden; }, null, T);
    await r.click('#b-follow-new');
    await until(r, () => document.querySelectorAll('#found li').length === 1);
    return [/▦ Board ….*recommended by Harbour talk/.test((await found(r))[0]), (await found(r)).join(' | ')];
  });
  await pageErrors(A);
} catch (e) {
  await step(A, 'script', 'run to the end', 'no exception', async () => [false, e.message.split('\n')[0]]);
  dumpLogs();
} finally {
  await stop();
}
finish();
