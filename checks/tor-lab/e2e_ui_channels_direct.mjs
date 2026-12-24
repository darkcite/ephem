// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright 2026 Anton (darkcite)
// Channels and boards from the direct page (index.html, which loads the Tor part for them) and
// on a phone: an owner in direct mode, a reader on a 390×844 screen in Tor mode, then the direct
// page as reader and poster; opening by QR code; the rows by keyboard; a separate identity for
// channels and what boards then say.
//
// Needs `checks/tor-lab/lab.sh up` and `./build.sh`. MATRIX=<file>: the rows as JSON lines.
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import QRCode from 'qrcode';
import { finish } from '../e2e_lib.mjs';
import { dumpLogs, routingStandIn } from './tor_env.mjs';
import { base, err, newPage, noErr, openByPaste, pageErrors, saveIdentity, signInSlot, sleep, start, step, stop, T, PASS, text, until, up } from './ui_tor_lib.mjs';

const D = 'direct page';
const PH = 'phone 390×844';
const K = 'keyboard';
await start();
const { server: routing, cfg } = await routingStandIn();
const lab = { routing: cfg, publishDelayMs: 2_000 };
const PHONE = { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, deviceScaleFactor: 2 };
const verified = (p) => until(p, () => /Verified/.test(document.querySelector('#r-source').textContent), null, T);
/** The board is read and lists a thread (a version from before the first one: Refresh, as a user would). */
const bThreads = async (p) => {
  await bVerified(p);
  while (!(await p.locator('#bd-catalog li').count())) { await p.click('#b-bd-refresh'); await sleep(2_000); }
};
const bVerified = (p) => until(p, () => /Verified through Tor/.test(document.querySelector('#bd-source').textContent), null, T);
/** Visible controls of pane `id` that stick out of the screen, and whether the page scrolls sideways. */
const fits = (p, id) => p.evaluate((x) => {
  const out = [...document.querySelectorAll(`${x} button, ${x} input, ${x} textarea, ${x} select`)].filter((e) => e.offsetParent && (e.getBoundingClientRect().right > innerWidth + 1 || e.getBoundingClientRect().left < -1)).map((e) => e.id || e.textContent);
  return { out, sideways: document.documentElement.scrollWidth > innerWidth + 1 };
}, id);

/** A Y4M video for Chrome's fake camera, showing `t` as a QR code. */
function qrVideo(t, file) {
  const q = QRCode.create(t, { errorCorrectionLevel: 'M' });
  const n = q.modules.size;
  const [W, H] = [1280, 960];
  const s = Math.floor((H * 0.9) / (n + 8));
  const [x0, y0] = [Math.floor((W - n * s) / 2), Math.floor((H - n * s) / 2)];
  const Y = Buffer.alloc(W * H, 235);
  for (let r = 0; r < n; r++) for (let c = 0; c < n; c++) if (q.modules.get(r, c)) for (let d = 0; d < s; d++) Y.fill(16, (y0 + r * s + d) * W + x0 + c * s, (y0 + r * s + d) * W + x0 + (c + 1) * s);
  const uv = Buffer.alloc((W * H) / 2, 128);
  fs.writeFileSync(file, Buffer.concat([Buffer.from(`YUV4MPEG2 W${W} H${H} F10:1 Ip A1:1 C420\n`), Buffer.from('FRAME\n'), Y, uv, Buffer.from('FRAME\n'), Y, uv]));
}

try {
  // ---- the owner on the direct page ----
  const d = await newPage('direct owner', { lab });
  await d.goto(`${base}/`);
  await saveIdentity(d, 'Direct owner');
  await step(D, 'My channels', 'first tap', 'the Tor part loads, then the passphrase is asked once', async () => {
    const t0 = Date.now();
    await d.click('#tab-own');
    await until(d, () => !document.querySelector('#v-own-new').hidden, null, T);
    return [await d.isVisible('#signin') && /passphrase once/.test(await text(d, '#signin-why')), `${await text(d, '#signin-why')} (${Date.now() - t0} ms)`];
  });
  await step(D, '▦ New board', 'before the channels part has the passphrase', 'says what is missing, or works', async () => {
    await d.click('#b-board-new');
    const note = await text(d, '#bn-identity');
    await d.fill('#bn-title', 'Too early');
    await d.check('#bn-understood');
    return [await d.isDisabled('#b-board-create') && /passphrase once/.test(note), note];
  });
  await step(D, 'Sign in', 'the remembered identity and its passphrase', 'channels are owned by it', async () => {
    await d.click('#b-own-new');
    await until(d, () => document.querySelectorAll('#ch-slots button').length > 0);
    await d.locator('#ch-slots button').first().click();
    await d.fill('#i-ch-pass', PASS);
    await d.click('#b-signin');
    await until(d, () => !document.querySelector('#ch-new').hidden && /Direct owner/.test(document.querySelector('#ch-identity').textContent), null, 60_000);
    return [await d.isHidden('#signin'), await text(d, '#ch-identity')];
  });
  let link = '';
  await step(D, 'Create channel, Post', 'from the direct page', 'online through Tor; the link opens the Tor page', async () => {
    await d.fill('#i-title', 'Direct news');
    await d.fill('#i-about', 'From index.html');
    await d.check('#c-understood');
    await d.click('#b-create');
    await until(d, () => /Online through Tor/.test(document.querySelector('#o-serving').textContent), null, T);
    await d.fill('#t-post', 'hello from the direct page');
    await d.click('#b-post');
    await until(d, () => /hello from the direct page/.test(document.querySelector('#o-posts').textContent));
    link = await d.inputValue('#o-link');
    return [/\/tor\.html#c=k51.*&o=/.test(link), link.slice(-70)];
  });
  let board = '';
  await step(D, 'Create board, Post thread', 'from the direct page, after the sign-in', 'online, with a link', async () => {
    await d.click('#b-board-new');
    await d.fill('#bn-title', 'Direct board');
    await d.check('#bn-understood');
    await d.click('#b-board-create');
    await until(d, () => /#B=k51/.test(document.querySelector('#bo-link').value), null, T);
    await d.evaluate(() => globalThis.ephemBoards.app.set_efforts(0, 20, 40));
    await d.fill('#bo-sub', 'Welcome');
    await d.fill('#bo-body', 'thread by the owner');
    await d.click('#f-bo-thread button[type=submit]');
    await until(d, () => /Welcome/.test(document.querySelector('#bo-catalog').textContent));
    board = await d.inputValue('#bo-link');
    return [true, await text(d, '#board-owns')];
  });

  // ---- a phone in Tor mode ----
  const video = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ephem-qr-')), 'link.y4m');
  qrVideo(board, video);
  const r = await newPage('phone', { lab, context: { ...PHONE, permissions: ['camera', 'clipboard-read'] }, args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', `--use-file-for-fake-video-capture=${video}`] });
  await up(r, `${base}/tor.html`);
  await step(PH, 'Following tab', 'tap', 'the list with ＋ Follow, no pane over it', async () => {
    await r.tap('#tab-follow');
    return [await r.isVisible('#b-follow-new') && await r.isVisible('#follows-empty'), '', await text(r, '#follows-empty')];
  });
  await step(PH, '＋ Follow, Open', 'paste the channel link', 'verified, every control inside the screen', async () => {
    await r.tap('#b-follow-new');
    await r.fill('#t-channel', link);
    await r.tap('#b-channel-open');
    await verified(r);
    const f = await fits(r, '#v-read');
    return [/hello from the direct page/.test(await text(r, '#r-posts')) && !f.out.length && !f.sideways, 'direct page', `${await text(r, '#r-title')}; outside: ${f.out.join() || 'none'}; sideways ${f.sideways}`];
  });
  await step(PH, 'Follow, Back, the row', 'tap each', 'back to the list; the row opens the channel', async () => {
    await r.tap('#b-follow');
    await until(r, () => document.querySelectorAll('#follows li').length === 1);
    await r.tap('#b-back');
    const list = await r.isVisible('#follows li') && await r.isHidden('#v-read');
    await r.locator('#follows li').first().tap();
    await until(r, () => document.querySelector('#v-read').offsetParent !== null);
    return [list, '', await text(r, '#follows')];
  });
  await step(PH, 'Kubo, Without Tor, Mirror', 'tap each', 'the cards open inside the screen', async () => {
    await r.tap('#b-kubo');
    await r.tap('#b-gateway');
    await r.tap('#b-mirror');
    await r.waitForSelector('#mirror-note:not([hidden])', { timeout: 60_000 });
    const f = await fits(r, '#v-read');
    return [await r.isVisible('#kubo') && await r.isVisible('#gateway-warn') && !f.sideways && !f.out.length, '', `outside: ${f.out.join() || 'none'}; sideways ${f.sideways}`];
  });
  await step(PH, 'Scan QR code (Following)', 'a QR code of the board link before the camera', 'the board opens, verified', async () => {
    await r.tap('#b-back');
    await r.tap('#b-follow-new');
    await r.tap('#b-channel-scan');
    await bVerified(r);
    const f = await fits(r, '#v-board');
    return [/Direct board/.test(await text(r, '#bd-title')) && await r.isHidden('#scanner') && !f.out.length && !f.sideways, 'direct page', `${await text(r, '#bd-title')}; outside: ${f.out.join() || 'none'}; sideways ${f.sideways}`];
  });
  await step(PH, 'A thread, reply, ← Catalog', 'tap a row, reply, go back', 'the reply is on both sides', async () => {
    await bThreads(r);
    await r.locator('#bd-catalog li').first().tap();
    await until(r, () => document.querySelectorAll('#bd-posts li').length === 1, null, T);
    await r.fill('#bd-body', 'from a phone');
    await r.tap('#b-bd-post');
    await until(r, () => /from a phone/.test(document.querySelector('#bd-posts').textContent), null, T);
    await d.locator('#bo-catalog li').first().click();
    await until(d, () => /from a phone/.test(document.querySelector('#bo-thread').textContent));
    const f = await fits(r, '#v-board');
    await r.tap('#b-bd-catalog');
    return [await r.isVisible('#bd-catalog li') && !f.sideways, await text(d, '#bo-thread li:last-child'), `sideways ${f.sideways}`];
  });
  await step(PH, '＋ New thread', 'tap, write, post', 'No. 3, on both sides', async () => {
    await r.tap('#b-bd-new');
    await r.fill('#bd-sub', 'Phone thread');
    await r.fill('#bd-body', 'typed on glass');
    await r.tap('#b-bd-post');
    await until(r, () => /typed on glass/.test(document.querySelector('#bd-posts').textContent) && document.querySelector('#bd-posts').offsetParent, null, T);
    await until(d, () => /Phone thread/.test(document.querySelector('#bo-catalog').textContent));
    return [true, await text(d, '#bo-catalog'), await text(r, '#bd-post-state')];
  });
  await step(PH, 'Mirror note of another board', 'mirror this board, then open a second board', 'the second board does not say it is mirrored', async () => {
    await r.tap('#b-bd-mirror');
    await until(r, () => /Mirroring on/.test(document.querySelector('#bd-mirror-note').textContent), null, T);
    await d.click('#b-board-new');
    await d.fill('#bn-title', 'Second board');
    await d.check('#bn-understood');
    await d.click('#b-board-create');
    await until(d, () => /Second board/.test(document.querySelector('#bo-title').textContent) && /#B=k51/.test(document.querySelector('#bo-link').value), null, T);
    const two = await d.inputValue('#bo-link');
    await r.tap('#b-back');
    await r.tap('#b-follow-new');
    await r.fill('#t-channel', two);
    await r.tap('#b-channel-open');
    await until(r, () => /Second board/.test(document.querySelector('#bd-title').textContent), null, T);
    const shown = await r.isVisible('#bd-mirror-note');
    return [!shown, '', shown ? `“Second board” shows: ${await text(r, '#bd-mirror-note')}` : 'no note'];
  });
  await r.shut();

  // ---- keyboard (desktop width) ----
  const kbd = async (sel, opened) => {
    const li = d.locator(sel).first();
    await li.waitFor({ timeout: 30_000 });
    const focus = await li.evaluate((e) => { const t = e.matches('button,a,[tabindex]') ? e : e.querySelector('button,a,[tabindex]') || e; t.focus(); return document.activeElement === t; });
    if (focus) await d.keyboard.press('Enter');
    await sleep(800);
    return [focus && await d.isVisible(opened), `${sel}: ${focus ? 'takes focus' : 'cannot take focus'}`];
  };
  await step(K, 'My channels row', 'Tab to it, Enter', 'opens', () => kbd('#owns li', '#v-own'));
  await step(K, 'My boards row', 'Tab to it, Enter', 'opens', () => kbd('#board-owns li', '#v-board-own'));

  // ---- the direct page as a reader ----
  await step(D, 'Open (⌗ Code sheet)', 'paste the board link', 'the board opens in Following', async () => {
    await d.click('#b-code');
    await d.fill('#t-code', board);
    await d.click('#b-apply');
    await bVerified(d);
    return [await d.isVisible('#v-board') && /Direct board/.test(await text(d, '#bd-title')), '', await text(d, '#bd-title')];
  });
  await step(K, 'Catalog row (a thread)', 'Tab to it, Enter', 'opens the thread', () => kbd('#bd-catalog li', '#bd-posts li'));
  await step(D, 'Follow (channel and board)', 'tap; look at Following', 'both rows', async () => {
    await d.click('#b-bd-follow');
    await d.click('#b-code');
    await d.fill('#t-code', link);
    await d.click('#b-apply');
    await verified(d);
    await d.click('#b-follow');
    await until(d, () => document.querySelectorAll('#follows li').length === 1 && document.querySelectorAll('#board-follows li').length === 1);
    return [true, '', `${await text(d, '#follows')} / ${await text(d, '#board-follows')}`];
  });
  await step(K, 'Following row (channel)', 'Tab to it, Enter', 'opens', () => kbd('#follows li', '#v-read'));
  await step(K, 'Following row (board)', 'Tab to it, Enter', 'opens', () => kbd('#board-follows li', '#v-board'));

  // ---- the direct page after a reload: signed in for chats, not for channels ----
  await d.reload();
  await signInSlot(d, 'Direct owner');
  await step(D, 'Following after a reload', 'sign in, open Following', 'the followed rows are back and refresh', async () => {
    await d.click('#tab-follow');
    await until(d, () => document.querySelectorAll('#follows li').length === 1 && document.querySelectorAll('#board-follows li').length === 1, null, 60_000);
    return [true, '', `${await text(d, '#follows')} / ${await text(d, '#board-follows')}`];
  });
  const other = await newPage('host', { lab });          // a board that is online while `d` only reads
  await up(other, `${base}/tor.html`);
  await saveIdentity(other, 'Chat id');
  await other.click('#tab-own');
  await until(other, () => !document.querySelector('#ch-new').hidden);
  await other.click('#b-board-new');
  await other.fill('#bn-title', 'Host board');
  await other.check('#bn-understood');
  await other.click('#b-board-create');
  await until(other, () => /#B=k51/.test(document.querySelector('#bo-link').value), null, T);
  await other.evaluate(() => globalThis.ephemBoards.app.set_efforts(0, 20, 40));
  await other.fill('#bo-sub', 'One');
  await other.click('#f-bo-thread button[type=submit]');
  const hostLink = await other.inputValue('#bo-link');
  await step(D, 'Open, Post (reply)', 'a board of someone else, from the direct page', 'verified, the reply is on the board', async () => {
    await openByPaste(d, hostLink);
    await bVerified(d);
    await bThreads(d);
    await d.locator('#bd-catalog li').first().click();
    await until(d, () => document.querySelectorAll('#bd-posts li').length === 1, null, T);
    await d.fill('#bd-body', 'direct reply');
    await d.click('#b-bd-post');
    await until(d, () => /direct reply/.test(document.querySelector('#bd-posts').textContent), null, T);
    return [true, '', await text(d, '#bd-post-state')];
  });
  await step(D, 'trip label', 'post under a trip, before the channels part has the passphrase', 'posts, or says in words what is missing (or hides the field)', async () => {
    if (!(await d.isVisible('#bd-trip-row'))) return [true, '', 'field hidden'];
    await d.fill('#bd-trip', 'lab');
    await d.dispatchEvent('#bd-trip', 'change');
    await d.fill('#bd-body', 'tripped');
    await d.click('#b-bd-post');
    await until(d, () => !document.querySelector('#b-bd-post').disabled && /No\.|Not posted|identity/.test(document.querySelector('#bd-post-state').textContent), null, T);
    const s = await text(d, '#bd-post-state');
    return [/No\. \d+/.test(s) || /passphrase/i.test(s), '', s];
  });
  await step(D, 'Mirror this board', 'before the channels part has the passphrase', 'mirrors, or says in words what is missing', async () => {
    await d.click('#b-bd-mirror');
    await until(d, () => /Mirroring on|could not/.test(document.querySelector('#bd-mirror-note').textContent), null, T);
    const s = await text(d, '#bd-mirror-note');
    return [/Mirroring on/.test(s) || /passphrase/i.test(s), '', s];
  });

  // ---- a separate identity for channels: whose are the boards? ----
  const file = await (async () => { const m = await newPage('maker'); await m.goto(`${base}/`); const f = await saveIdentity(m, 'Other id'); await m.shut(); return f; })();
  await step('channel (Tor)', 'Use a separate identity', 'sign in with it while a board is hosted, then ▦ New board', 'the note names the identity whose keys the board gets', async () => {
    const chatName = await other.evaluate(() => globalThis.ephemBoards.app.name(1));
    await other.click('#b-own-new');
    await other.click('#b-ch-separate');
    await other.setInputFiles('#i-ch-file', { name: 'x.p2pkey', mimeType: 'application/octet-stream', buffer: file });
    await other.fill('#i-ch-pass', PASS);
    await noErr(other);
    await other.click('#b-signin');
    await until(other, () => /Other id/.test(document.querySelector('#ch-identity').textContent), null, 60_000);
    const name = await other.evaluate(() => globalThis.ephemBoards.app.name(1));
    await other.click('#b-board-new');
    const note = await text(other, '#bn-identity');
    const really = name === chatName ? 'Chat id' : 'Other id';
    return [note.includes(really), `note: “${note}”; the keys come from “${really}”; boards open: ${await other.evaluate(() => globalThis.ephemBoards.app.open_boards().length)}`];
  });
  await pageErrors(D);
} catch (e) {
  await step(D, 'script', 'run to the end', 'no exception', async () => [false, e.message.split('\n')[0]]);
  dumpLogs();
} finally {
  await stop();
  routing.close();
}
finish();
