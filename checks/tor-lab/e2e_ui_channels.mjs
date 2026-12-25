// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright 2026 Anton (darkcite)
// Every control of the channel panes in Tor mode, one by one, seen from both sides: the owner
// (My channels: sign in, create, post, delete, copy, export, publish, mirror list, reload,
// import) and a reader (Following: open, follow, refresh, badge, notice, Kubo, gateway, mirror).
//
// Needs `checks/tor-lab/lab.sh up` and `./build.sh`. MATRIX=<file>: the rows as JSON lines.
import * as fs from 'node:fs';
import { finish } from '../e2e_lib.mjs';
import { dumpLogs, routingStandIn } from './tor_env.mjs';
import { base, clip, err, newPage, noErr, openByPaste, pageErrors, saveIdentity, signInFile, signInSlot, sleep, start, step, stop, T, PASS, text, until, up } from './ui_tor_lib.mjs';

const A = 'channel (Tor)';
await start();
const { server: routing, cfg, routed } = await routingStandIn();
const lab = { routing: cfg, publishDelayMs: 2_000 };
const oBodies = (p) => p.$$eval('#o-posts li .body', (l) => l.map((x) => x.textContent));
const rBodies = (p) => p.$$eval('#r-posts li .body', (l) => l.map((x) => x.textContent));
const verified = (p) => until(p, () => /Verified/.test(document.querySelector('#r-source').textContent), null, T);
const sees = (p, t) => until(p, (x) => [...document.querySelectorAll('#r-posts .body')].some((b) => b.textContent === x), t, T);
const refresh = async (p) => { await p.click('#b-refresh'); await until(p, () => document.querySelector('#status').textContent === 'read', null, T); };
const post = async (p, t) => { await p.fill('#t-post', t); await p.click('#b-post'); };
const posted = (p, t) => until(p, (x) => [...document.querySelectorAll('#o-posts .body')].some((b) => b.textContent === x), t);

try {
  const o = await newPage('owner', { lab });
  await up(o, `${base}/tor.html`);

  // ---- sign in ----
  await o.click('#tab-own');
  await o.waitForSelector('#v-own-new:not([hidden])', { timeout: 30_000 });
  await step(A, 'My channels', 'open with a temporary identity', 'a sign-in card, no create form', async () => [await o.isVisible('#signin') && await o.isHidden('#ch-new'), await text(o, '#owns-empty')]);
  await step(A, 'Sign in', 'no identity and no file chosen', 'asks for a remembered identity or a key file', async () => {
    await o.click('#b-signin');
    await until(o, () => !document.querySelector('#error').hidden);
    return [/key file/.test(await err(o)), await err(o)];
  });
  const chat = await saveIdentity(o, 'Owner');           // the chat identity
  const second = await (async () => {                    // another identity's file, made in direct mode
    const p = await newPage('maker');
    await p.goto(`${base}/`);
    const f = await saveIdentity(p, 'Separate');
    await p.shut();
    return f;
  })();
  await o.click('#tab-own');
  await until(o, () => !document.querySelector('#ch-new').hidden && !document.querySelector('#v-own-new').hidden);
  await step(A, 'My channels', 'signed in with a saved chat identity', 'owned by it, no second sign-in', async () => [/“Owner”/.test(await text(o, '#ch-identity')) && await o.isHidden('#signin'), await text(o, '#ch-identity')]);
  await step(A, 'Use a separate identity', 'tap', 'the sign-in card opens, remembered identities listed', async () => {
    await o.click('#b-ch-separate');
    await until(o, () => document.querySelectorAll('#ch-slots button').length > 0);
    return [await o.isVisible('#signin'), await text(o, '#ch-slots')];
  });
  await step(A, 'Sign in', 'key file with a wrong passphrase', 'refused in words, the field emptied', async () => {
    await o.setInputFiles('#i-ch-file', { name: 's.p2pkey', mimeType: 'application/octet-stream', buffer: second });
    await o.fill('#i-ch-pass', 'not the passphrase!');
    await o.click('#b-signin');
    await until(o, () => !document.querySelector('#error').hidden);
    return [/Wrong passphrase/.test(await err(o)) && (await o.inputValue('#i-ch-pass')) === '', await err(o)];
  });
  await step(A, 'Sign in', 'a file that is no key file', 'refused in words', async () => {
    await noErr(o);
    await o.setInputFiles('#i-ch-file', { name: 's.p2pkey', mimeType: 'application/octet-stream', buffer: Buffer.from('hello') });
    await o.fill('#i-ch-pass', PASS);
    await o.click('#b-signin');
    await until(o, () => !document.querySelector('#error').hidden);
    return [/damaged/.test(await err(o)), await err(o)];
  });
  await step(A, 'Sign in', 'key file and passphrase of a second identity', 'channels owned by “Separate”, the chats keep “Owner”', async () => {
    await o.setInputFiles('#i-ch-file', { name: 's.p2pkey', mimeType: 'application/octet-stream', buffer: second });
    await o.fill('#i-ch-pass', PASS);
    await o.click('#b-signin');
    await until(o, () => /“Separate”/.test(document.querySelector('#ch-identity').textContent) && !document.querySelector('#ch-new').hidden);
    return [/Owner/.test(await text(o, '#id-desc')), await text(o, '#ch-identity')];
  });

  // ---- create: limits ----
  await step(A, 'Title, About', 'type more than the limits', 'cut at 128 and 1024 characters', async () => {
    await o.click('#i-title');
    await o.keyboard.insertText('t'.repeat(200));
    await o.click('#i-about');
    await o.keyboard.insertText('a'.repeat(1500));
    const n = [(await o.inputValue('#i-title')).length, (await o.inputValue('#i-about')).length];
    return [n.join() === '128,1024', n.join()];
  });
  await step(A, 'Create channel', 'warnings not acknowledged', 'refused, says why', async () => {
    await o.click('#b-create');
    return [/understand/.test(await err(o)), await err(o)];
  });
  await step(A, 'Create channel', '128 two-byte letters as the title (fits the field, over 128 bytes)', 'refused in words a user understands', async () => {
    await o.check('#c-understood');
    await o.fill('#i-title', 'é'.repeat(128));
    await o.click('#b-create');
    await until(o, () => !document.querySelector('#error').hidden);
    const e = await err(o);
    return [/long|limit|bytes/i.test(e) && e !== 'TooLong', e];
  });
  await step(A, 'Create channel', 'a right-to-left override in the title', 'refused, says which characters', async () => {
    await noErr(o);
    await o.fill('#i-title', 'gpj\u202Eexe');
    await o.click('#b-create');
    await until(o, () => !document.querySelector('#error').hidden);
    return [/invisible or direction-changing/.test(await err(o)), await err(o)];
  });
  const TITLE = '<b>News</b> <img src=x onerror=alert(1)>';
  await step(A, 'Create channel', 'title and about that look like HTML', 'created; shown as typed, no markup', async () => {
    await o.fill('#i-title', TITLE);
    await o.fill('#i-about', '<script>alert(1)</script> שלום');
    await o.click('#b-create');
    await o.waitForSelector('#v-own:not([hidden])');
    return [(await text(o, '#o-title')) === TITLE && (await o.$$('#v-own img, #owns img, #v-own h2 b')).length === 0 && (await text(o, '#owns')).includes('<b>News</b>'), await text(o, '#o-title')];
  });
  await step(A, 'Serving line', 'wait after creating', 'online, and the link gets the onion', async () => {
    const t0 = Date.now();
    await until(o, () => /#c=k51.*&o=[a-z2-7]{56}\.onion&q=[a-z2-7]{52}$/.test(document.querySelector('#o-link').value), null, T);
    return [/Online through Tor/.test(await text(o, '#o-serving')), `${await text(o, '#o-serving')} ${Date.now() - t0} ms`];
  });
  const link = await o.inputValue('#o-link');
  await step(A, 'Copy link', 'tap', 'the clipboard holds the link', async () => {
    await o.click('#b-copy');
    await sleep(200);
    return [(await clip(o)) === link, (await clip(o)).slice(-70)];
  });
  await step(A, 'Copy link', 'tap', 'the page says it was copied', async () => {
    await sleep(1_600); // the word of the step before goes first
    const before = await o.evaluate(() => document.body.innerText);
    await o.click('#b-copy');
    await sleep(300);
    const after = await o.evaluate(() => document.body.innerText);
    return [/copied/i.test(after) && !/copied/i.test(before), after === before ? 'nothing on the page changed' : 'the page changed'];
  });

  // ---- the reader opens it ----
  const r = await newPage('reader', { lab });
  await up(r, `${base}/tor.html`);
  await step(A, 'Open (Following)', 'paste text that is no link', 'refused in words', async () => {
    await openByPaste(r, 'hello');
    await until(r, () => !document.querySelector('#error').hidden);
    return [/not a channel link/.test(await err(r)), '', await err(r)];
  });
  await step(A, 'Open (Following)', 'a link with a damaged channel name', 'an error in words', async () => {
    await openByPaste(r, link.replace('#c=k51qzi5uqu5d', '#c=k51qzi5uqu5x'));
    await until(r, () => !document.querySelector('#error').hidden, null, T);
    return [(await err(r)).length > 10, '', await err(r)];
  });
  await step(A, 'Open (Following)', 'a link without an onion address', 'says so; the page no longer claims to be reading', async () => {
    await openByPaste(r, link.replace(/&o=.*/, ''));
    await until(r, () => !document.querySelector('#error').hidden);
    await sleep(500);
    const s = [await err(r), await text(r, '#r-source'), await text(r, '#status')];
    return [/no onion address/.test(s[0]) && !/^Reading/i.test(s[1]) && !/^reading/i.test(s[2]), '', s.join(' / ')];
  });
  await step(A, 'Open (Following)', 'paste the link', 'verified; title and about as typed, no markup', async () => {
    const t0 = Date.now();
    await openByPaste(r, link);
    await verified(r);
    return [(await text(r, '#r-title')) === TITLE && /<script>/.test(await text(r, '#r-about')) && (await r.$$('#v-read img, #v-read script')).length === 0 && /No posts yet/.test(await text(r, '#r-posts')), '', `${await text(r, '#r-title')} in ${Date.now() - t0} ms`];
  });

  // ---- posts ----
  await step(A, 'Post', 'empty, then only spaces', 'nothing is posted', async () => {
    await o.click('#b-post');
    await post(o, '   \n ');
    await sleep(300);
    return [/No posts yet/.test(await text(o, '#o-posts')), await text(o, '#o-posts')];
  });
  const big = 'x'.repeat(4096);
  await step(A, 'Post', 'exactly 4096 bytes', 'posted whole; the reader gets it whole', async () => {
    await post(o, big);
    await posted(o, big);
    await refresh(r);
    await sees(r, big);
    return [(await o.inputValue('#t-post')) === '', '4096 characters', `${(await rBodies(r))[0].length} characters`];
  });
  await step(A, 'Post', 'type 5000 characters', 'the field stops at 4096', async () => {
    await o.fill('#t-post', '');
    await o.click('#t-post');
    await o.keyboard.insertText('y'.repeat(5000));
    const n = (await o.inputValue('#t-post')).length;
    await o.fill('#t-post', '');
    return [n === 4096, n];
  });
  await step(A, 'Post', '4096 two-byte letters (over 4 KiB)', 'refused in words a user understands, the text kept', async () => {
    await post(o, 'é'.repeat(4096));
    await until(o, () => !document.querySelector('#error').hidden);
    const e = await err(o);
    return [/long|limit|bytes|4 KiB/i.test(e) && e !== 'TooLong' && (await o.inputValue('#t-post')).length === 4096, `“${e}”, ${(await o.inputValue('#t-post')).length} kept`];
  });
  for (const [what, c] of [['a right-to-left override', '\u202E'], ['an isolate', '\u2067'], ['an invisible tag character', '\u{E0041}']]) {
    await step(A, 'Post', `text with ${what}`, 'refused, says why, the text kept', async () => {
      await noErr(o);
      await post(o, `a${c}b`);
      await until(o, () => !document.querySelector('#error').hidden);
      return [/invisible or direction-changing/.test(await err(o)) && (await o.inputValue('#t-post')) === `a${c}b`, await err(o)];
    });
  }
  const uni = 'Ελληνικά العربية 日本語 👨‍👩‍👧 ❤️\n\tline two';
  const html = '<h1>big</h1><img src=x onerror="document.title=1">&amp; [a](javascript:1)';
  await step(A, 'Post', 'several scripts, joined emoji, a new line and a tab', 'the same text on both sides', async () => {
    await post(o, uni);
    await posted(o, uni);
    await refresh(r);
    await sees(r, uni);
    return [true, (await oBodies(o))[0], (await rBodies(r))[0]];
  });
  await step(A, 'Post', 'text that looks like HTML', 'shown as typed on both sides, no element made', async () => {
    await post(o, html);
    await posted(o, html);
    await refresh(r);
    await sees(r, html);
    return [(await o.$$('#o-posts img, #o-posts h1')).length + (await r.$$('#r-posts img, #r-posts h1')).length === 0, (await oBodies(o))[0], (await rBodies(r))[0]];
  });

  // ---- delete ----
  await post(o, 'to delete');
  await posted(o, 'to delete');
  await step(A, 'Delete (post)', 'tap, then Cancel', 'asked first, nothing deleted', async () => {
    o.answer = false;
    await o.locator('#o-posts li', { hasText: 'to delete' }).locator('button').click();
    o.answer = true;
    return [/Delete this post/.test(o.asked.at(-1)) && (await oBodies(o)).includes('to delete'), o.asked.at(-1)];
  });
  await step(A, 'Delete (post)', 'tap, then OK', '“(deleted by the owner)” on both sides', async () => {
    await o.locator('#o-posts li', { hasText: 'to delete' }).locator('button').click();
    await posted(o, '(deleted by the owner)');
    await refresh(r);
    await sees(r, '(deleted by the owner)');
    return [!(await rBodies(r)).includes('to delete') && (await o.locator('#o-posts li.deleted button').count()) === 0, (await oBodies(o))[0], (await rBodies(r))[0]];
  });

  // ---- follow, badge, notices ----
  await step(A, 'Follow', 'tap', 'in the Following list; Follow becomes Unfollow', async () => {
    await r.click('#b-follow');
    await until(r, () => document.querySelectorAll('#follows li').length === 1);
    return [await r.isVisible('#b-unfollow') && await r.isHidden('#b-follow') && await r.isHidden('#follows-empty'), '', await text(r, '#follows')];
  });
  await step(A, 'Unread badge and notice', 'two posts while the reader is on Chats', 'badge 2 on the tab and the row; a notice without the text', async () => {
    await r.click('#tab-chats');
    await post(o, 'news one');
    await posted(o, 'news one');
    await post(o, 'news two');
    await posted(o, 'news two');
    await r.evaluate(() => globalThis.ephemChannelsRefresh());
    const n = r.locator('#notices .notice');
    await n.waitFor({ timeout: T });
    const t = await n.textContent();
    return [(await text(r, '#badge-follow')) === '2' && await r.isVisible('#badge-follow') && (await text(r, '#follows .badge')) === '2' && /2 new posts/.test(t) && !/news one/.test(t), '', `badge ${await text(r, '#badge-follow')}; ${t}`];
  });
  await step(A, 'Notice', '× (dismiss)', 'the notice goes, the reader stays on Chats', async () => {
    await r.locator('#notices .notice button').click();
    return [(await r.locator('#notices .notice').count()) === 0 && await r.isVisible('#v-start'), '', 'gone'];
  });
  await step(A, 'Following row', 'tap', 'the channel opens with the new posts; the badge clears', async () => {
    await r.click('#tab-follow');
    await r.locator('#follows li').first().click();
    await sees(r, 'news two');
    await until(r, () => document.querySelector('#badge-follow').hidden);
    return [(await r.locator('#follows .badge').count()) === 0, '', (await rBodies(r))[0]];
  });
  await step(A, 'Notice', 'tap on it', 'the channel opens', async () => {
    await r.click('#tab-chats');
    await post(o, 'news three');
    await posted(o, 'news three');
    // A refresh asked for while one runs (opening the tab started one) does nothing: ask again.
    await until(r, () => { globalThis.ephemChannelsRefresh(); return document.querySelector('#notices .notice'); });
    await r.locator('#notices .notice').click({ timeout: T });
    await sees(r, 'news three');
    return [await r.isVisible('#v-read'), '', (await rBodies(r))[0]];
  });
  await step(A, 'Unread badge', 'left while the channel was still loading, a post arrives', 'it counts as unread', async () => {
    await r.evaluate(() => {
      const ch = globalThis.ephemChannel, real = ch.read.bind(ch);
      const gate = new Promise((ok) => { globalThis.letRead = ok; });
      ch.read = async (...a) => { await gate; return real(...a); };
    });
    await r.click('#tab-follow');
    await r.click('#tab-chats');
    await post(o, 'news four');
    await posted(o, 'news four');
    await r.evaluate(() => globalThis.letRead());
    await until(r, () => /news four/.test(document.querySelector('#r-posts').textContent), null, T);
    await sleep(500);
    return [(await text(r, '#badge-follow')) === '1' && await r.isVisible('#v-start'), '', `badge ${await text(r, '#badge-follow')}; ${await text(r, '#status')}`];
  });
  await step(A, 'Unread badge (phone)', 'Back from the channel, a post arrives, tap the row', 'badge 1, then none', async () => {
    const size = r.viewportSize();
    await r.setViewportSize({ width: 390, height: 800 });
    try {
      if (await r.isVisible('#b-back')) await r.click('#b-back');
      await r.click('#tab-follow');
      await r.locator('#follows li').first().click();
      await until(r, () => document.querySelector('#badge-follow').hidden);
      await r.click('#b-back');
      await post(o, 'news five');
      await posted(o, 'news five');
      await until(r, () => { globalThis.ephemChannelsRefresh(); return /1/.test(document.querySelector('#badge-follow').textContent) && !document.querySelector('#badge-follow').hidden; }, null, 60_000);
      await r.locator('#follows li').first().click();
      await sees(r, 'news five');
      await until(r, () => document.querySelector('#badge-follow').hidden);
      return [true, '', ''];
    } finally {
      await r.setViewportSize(size);
    }
  });
  await step(A, 'Unfollow', 'tap, then Cancel', 'asked first, still followed', async () => {
    r.answer = false;
    await r.click('#b-unfollow');
    r.answer = true;
    return [/Stop following/.test(r.asked.at(-1)) && (await r.locator('#follows li').count()) === 1, '', r.asked.at(-1)];
  });
  await step(A, 'Unfollow', 'tap, then OK', 'out of the list; Follow is offered again', async () => {
    await r.click('#b-unfollow');
    await until(r, () => document.querySelectorAll('#follows li').length === 0);
    return [await r.isVisible('#b-follow') && await r.isHidden('#b-unfollow') && await r.isVisible('#follows-empty'), '', await text(r, '#follows-empty')];
  });

  // ---- Kubo and the gateway ----
  await step(A, 'For IPFS (Kubo)', 'tap, twice', 'commands with this channel\'s name; the second tap folds them', async () => {
    await r.click('#b-kubo');
    const cmds = await text(r, '#kubo-cmds');
    const shown = await r.isVisible('#kubo');
    await r.click('#b-kubo');
    return [shown && await r.isHidden('#kubo') && cmds.includes(link.match(/#c=([^&]+)/)[1]), '', cmds];
  });
  let car, rec;
  await step(A, 'Download channel.car, record', 'tap both', 'the bytes the owner serves', async () => {
    await r.click('#b-kubo');
    const [d1] = await Promise.all([r.waitForEvent('download'), r.click('#b-dl-car')]);
    const [d2] = await Promise.all([r.waitForEvent('download'), r.click('#b-dl-record')]);
    car = fs.readFileSync(await d1.path());
    rec = fs.readFileSync(await d2.path());
    const mine = Buffer.from(await o.evaluate(() => Array.from(globalThis.ephemChannel.record(0))));
    return [d1.suggestedFilename() === 'channel.car' && d2.suggestedFilename() === 'record.bin' && rec.equals(mine) && car.length > 4096, `record ${mine.length} B`, `car ${car.length} B, record ${rec.length} B`];
  });
  await step(A, 'Read without Tor', 'tap, twice', 'the IP address warning opens, then folds', async () => {
    await r.click('#b-gateway');
    const w = await text(r, '#gateway-warn');
    const shown = await r.isVisible('#gateway-warn');
    await r.click('#b-gateway');
    return [shown && /sees your IP address/.test(w) && await r.isHidden('#gateway-warn'), '', w];
  });
  await step(A, 'Read through the gateway', 'tap, no Internet here', 'an error in words within 25 s, the posts stay', async () => {
    await r.click('#b-gateway');
    const t0 = Date.now();
    await r.click('#b-gateway-go');
    await until(r, () => !document.querySelector('#error').hidden, null, 25_000);
    return [/Not available through the gateway/.test(await err(r)) && (await rBodies(r)).includes('news three'), '', `${await err(r)} (${Date.now() - t0} ms)`];
  });

  // ---- mirror ----
  let mirror = '';
  await step(A, 'Mirror this channel', 'tap', 'an address to send to the owner; the channel is followed', async () => {
    await r.click('#b-mirror');
    await r.waitForSelector('#mirror-note:not([hidden])', { timeout: 60_000 });
    mirror = (await text(r, '#mirror-text')).match(/[a-z2-7]{56}\.onion/)[0];
    await until(r, () => /mirroring/.test(document.querySelector('#follows').textContent));
    return [await r.isHidden('#b-mirror') && await r.isVisible('#b-unfollow'), '', await text(r, '#follows')];
  });
  await step(A, 'Sign mirror list', 'an address that is no onion', 'refused in words a user understands', async () => {
    await o.fill('#i-mirrors', 'example.com');
    await o.click('#b-mirrors');
    await until(o, () => !document.querySelector('#error').hidden);
    const e = await err(o);
    return [/onion|address/i.test(e), `“${e}”`];
  });
  await step(A, 'Sign mirror list', 'a mistyped onion (62 characters, wrong checksum)', 'refused', async () => {
    await noErr(o);
    await o.fill('#i-mirrors', `${'a'.repeat(56)}.onion`);
    await o.click('#b-mirrors');
    await sleep(800);
    const signed = (await o.inputValue('#o-link')).includes('aaaa');
    return [!signed, signed ? 'signed into the channel and the link' : await err(o)];
  });
  await step(A, 'Sign mirror list', 'the reader\'s mirror address', 'the link names it; the reader sees a new version', async () => {
    await o.fill('#i-mirrors', mirror);
    await o.click('#b-mirrors');
    await until(o, (m) => document.querySelector('#o-link').value.includes(`,${m}&q=`), mirror);
    const v = await o.evaluate(() => JSON.parse(globalThis.ephemChannel.view(0)).sequence);
    await r.click('#b-refresh');
    await until(r, (n) => document.querySelector('#r-source').textContent.includes(`version ${n}`), v, T);
    return [true, (await o.inputValue('#o-link')).slice(-66), await text(r, '#r-source')];
  });

  // ---- publish, export ----
  await step(A, 'Publish to IPFS routing', 'tap (the lab\'s routing host)', '“published (version n)”; the host got the record', async () => {
    await o.click('#b-publish');
    await until(o, () => /published|failed/.test(document.querySelector('#publish-state').textContent), null, T);
    const n = link.match(/#c=([^&]+)/)[1];
    return [/^published \(version \d+\)/.test(await text(o, '#publish-state')) && routed.some((q) => q.method === 'PUT' && q.url.endsWith(n)), await text(o, '#publish-state')];
  });
  let backup;
  await step(A, 'Export backup', 'tap', 'channel.car and record.bin', async () => {
    const got = [];
    o.on('download', (d) => got.push(d));
    await o.click('#b-export');
    for (let i = 0; i < 50 && got.length < 2; i++) await sleep(100);
    backup = await Promise.all(got.map(async (d) => ({ name: d.suggestedFilename(), mimeType: 'application/octet-stream', buffer: fs.readFileSync(await d.path()) })));
    return [backup.map((b) => b.name).sort().join() === 'channel.car,record.bin', backup.map((b) => `${b.name} ${b.buffer.length} B`).join(', ')];
  });

  // ---- a channel without a title; the ＋ New channel button ----
  await step(A, '＋ New channel, Create', 'no title', 'refused: a channel needs a title (as a board does)', async () => {
    await o.click('#b-own-new');
    await until(o, () => !document.querySelector('#v-own-new').hidden);
    await o.check('#c-understood');
    await o.click('#b-create');
    await sleep(800);
    const made = await o.isVisible('#v-own');
    return [!made, made ? `created; the list says “${await text(o, '#owns')}”` : await err(o)];
  });
  await step(A, 'My channels row', 'tap', 'that channel opens', async () => {
    await o.locator('#owns li', { hasText: 'News' }).click();
    return [(await text(o, '#o-title')) === TITLE, await text(o, '#o-title')];
  });
  await step(A, 'Sync details', 'open', 'this device, the version and the list', async () => {
    await o.evaluate(() => { document.querySelector('#own-diag').open = true; });
    return [/this device/.test(await text(o, '#own-diag-text')) && /writes the channels/.test(await text(o, '#own-diag-text')), await text(o, '#own-diag-text')];
  });

  // ---- the owner goes offline: the mirror ----
  await o.shut();
  await step(A, 'Refresh', 'owner offline, this tab is the mirror', 'the posts stay readable', async () => {
    await r.click('#b-refresh');
    await until(r, () => ['read', 'unreachable'].includes(document.querySelector('#status').textContent), null, T);
    return [(await rBodies(r)).includes('news three'), 'closed', `${await text(r, '#status')}; ${await err(r)}`];
  });
  const withMirror = link.replace('&q=', `,${mirror}&q=`);
  const n = await newPage('new reader', { lab });
  await step(A, 'Open by link', 'a new reader, owner offline, the link names the mirror', 'read and verified from the mirror', async () => {
    const t0 = Date.now();
    await up(n, withMirror);
    await verified(n);
    return [(await rBodies(n)).includes('news three'), 'closed', `${Date.now() - t0} ms`];
  });
  await step(A, 'Unfollow (a mirrored channel)', 'tap, then OK', 'the page stops saying it mirrors, and Mirror is offered again', async () => {
    await r.click('#b-unfollow');
    await until(r, () => document.querySelectorAll('#follows li').length === 0);
    return [await r.isVisible('#b-mirror') && await r.isHidden('#mirror-note'), '', `mirror note ${await r.isVisible('#mirror-note') ? 'still shown' : 'gone'}, Mirror button ${await r.isVisible('#b-mirror') ? 'shown' : 'hidden'}`];
  });
  await r.shut();
  await step(A, 'Open by link', 'owner and mirror both offline', 'an error in words, and the page no longer says it is reading', async () => {
    const c = await n.context().newPage();
    await c.goto(`${link.replace('tor.html', 'tor.html?x')}`);
    await until(c, () => !document.querySelector('#error').hidden, null, 6 * 60_000);
    const s = [await err(c), await text(c, '#r-source')];
    await c.close();
    return [/not reachable right now/.test(s[0]) && !/^Reading/.test(s[1]), 'closed', s.join(' / ')];
  });
  await n.shut();

  // ---- import on another device ----
  const o2 = await newPage('owner, another device', { lab: { routing: { ...cfg, host: '127.0.0.1:9' }, publishDelayMs: 2_000, restoreMs: 10_000 } });
  await up(o2, `${base}/tor.html`);
  await signInFile(o2, chat, 'Owner');
  await o2.click('#tab-own');
  await o2.click('#b-own-new');
  await until(o2, () => !document.querySelector('#ch-new').hidden);
  await step(A, 'Restore from a backup', 'only channel.car chosen', 'asks for both files', async () => {
    await o2.setInputFiles('#i-import', backup.filter((b) => b.name.endsWith('.car')));
    await until(o2, () => !document.querySelector('#error').hidden);
    return [/both files/.test(await err(o2)), await err(o2)];
  });
  await step(A, 'Restore from a backup', 'the backup of another identity\'s channel', 'refused, says why', async () => {
    await noErr(o2);
    await o2.setInputFiles('#i-import', backup);
    await until(o2, () => !document.querySelector('#error').hidden);
    return [/not a channel of the signed-in identity/.test(await err(o2)), await err(o2)];
  });
  // A slow disk: signing in is still reading this browser's channels when the backup comes back.
  await o2.evaluate(() => {
    const real = FileSystemDirectoryHandle.prototype.getDirectoryHandle;
    FileSystemDirectoryHandle.prototype.getDirectoryHandle = async function (...a) { await new Promise((r) => setTimeout(r, 250)); return real.apply(this, a); };
  });
  await signInFile(o2, second, 'Separate');
  await o2.click('#tab-own');
  await o2.click('#b-own-new');
  await until(o2, () => /“Separate”/.test(document.querySelector('#ch-identity').textContent));
  await step(A, 'Restore from a backup', 'both files, the right identity', 'the channel is back with its posts and online', async () => {
    await o2.setInputFiles('#i-import', backup);
    await o2.waitForSelector('#v-own:not([hidden])');
    await until(o2, () => /Online through Tor/.test(document.querySelector('#o-serving').textContent), null, T);
    return [(await oBodies(o2)).includes('news three') && (await o2.inputValue('#o-link')).startsWith(link.split('&q=')[0]), (await o2.inputValue('#o-link')).slice(-70)];
  });
  await step(A, 'Restore from a backup', 'while the store is still being read (slow disk)', 'the channel stays in My channels', async () => {
    const seen = [];
    for (let i = 0; i < 15; i++) { seen.push(await o2.locator('#owns li').count()); await o2.waitForTimeout(1000); }
    return [seen.every((n) => n === 1), seen.join('')];
  });
  await step(A, 'Publish to IPFS routing', 'tap, the routing host does not answer', '“failed: …”, no hang', async () => {
    const t0 = Date.now();
    await o2.click('#b-publish');
    await until(o2, () => /published|failed/.test(document.querySelector('#publish-state').textContent), null, T);
    return [/^failed: /.test(await text(o2, '#publish-state')), `${await text(o2, '#publish-state')} (${Date.now() - t0} ms)`];
  });
  await step(A, 'Reload of the owner', 'reload, sign in again', 'the channel is back from this browser and online', async () => {
    await o2.reload();
    await signInSlot(o2, 'Separate');
    await o2.click('#tab-own');
    await until(o2, () => document.querySelectorAll('#owns li').length === 1);
    await o2.locator('#owns li').first().click();
    await until(o2, () => /Online through Tor/.test(document.querySelector('#o-serving').textContent), null, T);
    return [(await oBodies(o2)).includes('news three'), await text(o2, '#owns')];
  });
  await step(A, 'Post after the reload', 'post; a new reader opens the old link', 'the reader gets the new post', async () => {
    await post(o2, 'after the reload');
    await posted(o2, 'after the reload');
    const q = await newPage('reader 3', { lab });
    const t0 = Date.now();
    await up(q, link);
    await verified(q);
    const b = await rBodies(q);
    await q.shut();
    return [b[0] === 'after the reload', 'posted', `${b[0]} (${Date.now() - t0} ms)`];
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
