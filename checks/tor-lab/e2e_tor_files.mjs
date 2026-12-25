// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright 2026 Anton (darkcite)
// Photos, voice messages and files (docs/P2P-CHAT.md §11.8) through Tor, in the offline lab:
//
//   chat: an invite, a photo and a voice message from somebody verified, a 3 MB file with messages passing meanwhile,
//     the stream dropped in the middle, the 10 MB limit; then a photo and a voice message to
//     a contact who is away, who comes back and gets both.
//   direct: a file half-way over a direct path that is lost goes on through Tor.
//
// Usage: node e2e_tor_files.mjs [chat|direct]. Needs `lab.sh up` and `./build.sh`.
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import { check, connect, finish, launch, msgWith, openCode, PASS, problems, results, toChats, toHome, toSettings, watch } from '../e2e_lib.mjs';
import { T, connected, dumpLogs, record, serveTor, torContext, torReady, unexpected } from './tor_env.mjs';

const only = process.argv[2];
const srv = await serveTor();
const base = `http://127.0.0.1:${srv.address().port}/app`;
const browsers = [];
const is = (p, f, arg, timeout = T) => p.waitForFunction(f, arg, { timeout }).then(() => true, () => false);
const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
const secs = (t) => `${((Date.now() - t) / 1000).toFixed(1)} s`;

async function newTab(ctx, who, page) {
  const p = await ctx.newPage();
  watch(p, who);
  record(p, who);
  p.on('dialog', (d) => d.accept());
  await p.goto(`${base}/${page}`);
  return p;
}
async function open(who, page) {
  const b = await launch(['--use-fake-device-for-media-stream']);
  browsers.push(b);
  return newTab(await torContext(await b.newContext({ acceptDownloads: true, permissions: ['microphone'] })), who, page);
}
async function save(p, nick) {
  await toSettings(p);
  await p.fill('#i-nick', nick);
  await p.dispatchEvent('#i-nick', 'change');
  await p.click('#b-id-save');
  await p.fill('#i-label', nick);
  await p.fill('#i-pass', PASS);
  await p.fill('#i-pass2', PASS);
  await p.setChecked('#c-remember', true);
  await Promise.all([p.waitForEvent('download'), p.click('#b-id-do-save')]);
}
const picture = async (p, w = 1200, h = 900) => Buffer.from(await p.evaluate(([x, y]) => {
  const cv = Object.assign(document.createElement('canvas'), { width: x, height: y });
  const g = cv.getContext('2d');
  for (let i = 0; i < 4000; i++) { g.fillStyle = `hsl(${(i * 47) % 360} 70% 50%)`; g.fillRect((i * 97) % x, (i * 61) % y, 40, 30); }
  return cv.toDataURL('image/jpeg', 0.9).split(',')[1];
}, [w, h]), 'base64');
async function sendFile(p, name, buffer, mimeType = 'application/octet-stream') {
  await p.setInputFiles('#i-files', [{ name, mimeType, buffer }]);
  await is(p, () => document.querySelector('#tray li') && !/Preparing/.test(document.querySelector('#tray').textContent), null, 20_000);
  await p.click('#b-send');
}
async function speak(p, ms) {
  await p.click('#b-voice');
  await p.waitForSelector('#rec:not([hidden])');
  await p.waitForTimeout(ms);
  await p.click('#b-rec-send');
}
const voices = (p) => is(p, () => document.querySelector('#log li.them .voice'));
const say = async (p, t) => { await p.fill('#t-msg', t); await p.click('#b-send'); };
const got = (p, t) => msgWith(p, 'them', t).waitFor({ timeout: T }).then(() => true, () => false);
const photos = (p, n) => is(p, (k) => [...document.querySelectorAll('#log li.them .file img')].filter((i) => i.complete && i.naturalWidth).length === k, n);
const download = (p, name) => p.locator('#log li.them', { hasText: name }).locator('button', { hasText: 'Download' }).click({ timeout: T });
const share = (p) => p.evaluate(() => Math.max(0, ...[...document.querySelectorAll('#log progress')].map((x) => x.value / x.max)));

async function chat() {
  let [a, b] = await Promise.all([open('alice', 'tor.html'), open('bob', 'tor.html')]);
  await Promise.all([save(a, 'Alice'), save(b, 'Bob')]);
  await Promise.all([torReady(a, 'alice'), torReady(b, 'bob')]);
  await toHome(a);
  await a.click('#b-invite');
  await is(a, () => document.querySelector('#v-code .link')?.value.includes('#t='), null, 15_000);
  await openCode(b);
  await b.fill('#t-code', await a.inputValue('#v-code .link'));
  await b.click('#b-apply');
  await Promise.all([connected(a), connected(b)]);
  await Promise.all([a.click('#b-save-contact'), b.click('#b-save-contact')]);

  const jpg = await picture(a, 3000, 2000);
  let t0 = Date.now();
  await sendFile(a, 'x.jpg', jpg, 'image/jpeg');
  check('a photo from a contact is shown without a tap', await photos(b, 1), secs(t0));
  check('no calls through Tor', await a.isHidden('#b-call') && await a.isHidden('#b-call-video'));
  const side = await b.locator('#log .file img').evaluate((i) => i.naturalWidth);
  check('photos through Tor are made smaller', side === 1600, `${jpg.length} bytes, ${side} pixels wide`);

  t0 = Date.now();
  await a.click('#b-voice');
  await a.waitForSelector('#rec:not([hidden])');
  check('while recording: a note that Tor does not hide a voice', /not your voice/.test(await a.locator('#rec').innerText()));
  await a.click('#b-rec-drop');
  await speak(a, 5000);
  check('a voice message from a contact arrives without a tap', await voices(b), secs(t0));
  await b.locator('#log li.them .voice button').click();
  check('and plays to its end', await is(b, () => Number(document.querySelector('#log .voice input').value) > 3, null, 9000) && await is(b, () => document.querySelector('#log .voice button').textContent === '▶', null, 9000));

  const doc = crypto.randomBytes(3_000_123);
  await sendFile(a, 'doc.bin', doc);
  await got(b, 'doc.bin');
  t0 = Date.now();
  const saved = b.waitForEvent('download', { timeout: T });
  await download(b, 'doc.bin');
  await is(b, () => (document.querySelector('#log progress')?.value || 0) > 300_000);
  const t1 = Date.now();
  await say(a, 'meanwhile');
  check('messages pass during a download', await got(b, 'meanwhile') && await share(b) < 1, `${secs(t1)}, download at ${Math.round(await share(b) * 100)} %`);
  await b.click('#b-info');
  await b.click('#b-drop');
  const bytes = fs.readFileSync(await (await saved).path());
  check('the stream drops in the middle: the file arrives complete', sha(bytes) === sha(doc) && /econnect/.test(await b.textContent('#log')), `3 MB in ${secs(t0)}`);
  check('the sender sees that it was received', await is(a, () => /doc\.bin.*received/.test(document.querySelector('#log').textContent), null, 30_000));

  await a.setInputFiles('#i-files', [{ name: 'big.bin', mimeType: 'application/octet-stream', buffer: Buffer.alloc(10 * 1024 * 1024 + 1) }]);
  check('more than 10 MB is refused', await is(a, () => /10 MB through Tor/.test(document.querySelector('#error').textContent), null, 10_000), await a.textContent('#error'));

  await a.click('#b-leave');
  await b.waitForSelector('#v-note:not([hidden])', { timeout: T });
  await a.click('#b-again');
  const cb = b.context();
  await b.close();
  await toChats(a);
  await a.locator('#contacts li', { hasText: 'Bob' }).locator('button', { hasText: 'Connect' }).click();
  await say(a, 'see this');
  await sendFile(a, 'x.jpg', jpg, 'image/jpeg');
  await speak(a, 1500);
  await say(a, 'nice, no?');
  check('to somebody away: the photo and the voice message wait', await is(a, () => document.querySelectorAll('#log li.me').length === 4 && !/✓/.test(document.querySelector('#log').textContent), null, 10_000));
  b = await newTab(cb, 'bob', 'tor.html');
  await toSettings(b);
  await b.click('#b-id-load').catch(() => {});
  const li = b.locator('#slots li').first();
  await li.locator('button', { hasText: 'Sign in' }).click();
  if (await li.locator('input').isVisible()) {
    await li.locator('input').fill(PASS);
    await li.locator('button', { hasText: 'Sign in' }).click();
  }
  await toHome(b);
  check('he comes back: the messages in order, the photo shown, the voice message ready', await photos(b, 1) && await voices(b) && await got(b, 'nice, no?')
    && (await b.locator('#log li.them .body').evaluateAll((l) => l.map((x) => (x.querySelector('img') ? 'IMG' : x.querySelector('.voice') ? 'VOICE' : x.textContent)).join('|'))) === 'see this|IMG|VOICE|nice, no?', await b.locator('#log').textContent());
}

async function direct() {
  const [a, b] = await Promise.all([open('dora', 'index.html'), open('emil', 'index.html')]);
  await connect(a, b);
  for (const p of [a, b]) await p.waitForSelector('#v-chat:not([hidden])', { timeout: 60_000 });
  const doc = crypto.randomBytes(3_000_123);
  // The sender reads slowly, so that the path can be cut in the middle.
  await a.evaluate(() => { const f = Blob.prototype.arrayBuffer; globalThis.__slow = 700; Blob.prototype.arrayBuffer = async function () { await new Promise((r) => setTimeout(r, globalThis.__slow)); return f.call(this); }; });
  await sendFile(a, 'doc.bin', doc);
  await got(b, 'doc.bin');
  const saved = b.waitForEvent('download', { timeout: T });
  await download(b, 'doc.bin');
  await is(b, () => (document.querySelector('#log progress')?.value || 0) > 400_000);
  await a.click('#b-info');
  await a.click('#b-drop');
  for (const p of [a, b]) await p.waitForSelector('#resume:not([hidden])', { timeout: 90_000 });
  const at = await share(b);
  await a.evaluate(() => { globalThis.__slow = 0; });
  await a.click('#b-resume-tor');
  await b.click('#b-resume-tor');
  const bytes = fs.readFileSync(await (await saved).path());
  check('a direct path lost in the middle of a file: it goes on through Tor', at > 0 && at < 1 && sha(bytes) === sha(doc) && /Reconnected through Tor/.test(await b.textContent('#log')), `cut at ${Math.round(at * 100)} %`);
  const small = crypto.randomBytes(900_000);
  const back = a.waitForEvent('download', { timeout: T });
  await sendFile(b, 'back.bin', small);
  await got(a, 'back.bin');
  await download(a, 'back.bin');
  check('and a file the other way', sha(fs.readFileSync(await (await back).path())) === sha(small));
}

try {
  if (only !== 'direct') await chat();
  if (only !== 'chat') await direct();
  const bad = unexpected(problems);
  check('no page errors or CSP violations', !bad.length, bad.slice(0, 5).join(' | '));
} catch (e) {
  check('flow completed', false, e.stack.split('\n').filter((l) => /Timeout|waiting|e2e_tor_files|Error/.test(l)).join(' ').slice(0, 500));
}
if (results.some((r) => !r.ok) || process.env.LOGS) dumpLogs(120);
await Promise.all(browsers.map((b) => b.close()));
srv.close();
finish();
