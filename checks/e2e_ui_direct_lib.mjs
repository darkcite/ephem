// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright 2026 Anton (darkcite)
// Helpers of the control-by-control UI tests of direct mode (e2e_ui_direct_*.mjs): a page with
// scripted dialogs, a clock that can be moved, a local STUN server, and a matrix row per control
// (UI_MATRIX=<file> appends the rows as JSON lines).
import * as dgram from 'node:dgram';
import * as fs from 'node:fs';
import * as os from 'node:os';
import { check, launch, PASS, problems, serve, toSettings, watch } from './e2e_lib.mjs';

export const SUITE = (process.argv[1] || '').replace(/^.*e2e_ui_direct_?|\.mjs$/g, '');
const short = (x) => String(x ?? '').replace(/\s+/g, ' ').trim().slice(0, 160);

/** One control: what was done, what must happen, what was seen on A (this client) and B (the peer). */
export function row(id, action, expected, ok, a = '', b = '') {
  check(`${id}: ${action} → ${expected}`, !!ok, [a && `A: ${short(a)}`, b && `B: ${short(b)}`].filter(Boolean).join(' · '));
  if (process.env.UI_MATRIX) {
    fs.appendFileSync(process.env.UI_MATRIX, `${JSON.stringify({ suite: SUITE, id, action, expected, a: short(a), b: short(b), ok: !!ok })}\n`);
  }
}

/** A step of the test: an exception fails the step, not the rest of the script. */
export async function step(name, fn) {
  const t = Date.now();
  try {
    await fn();
  } catch (e) {
    row(name, 'step', 'completes', false, e.message.split('\n').slice(0, 3).join(' '));
  }
  if (process.env.UI_TIMES) console.log(`      (${name}: ${((Date.now() - t) / 1000).toFixed(1)} s)`);
}

/** Starts the server and one browser; `open(who, opts)` gives a client in its own profile. */
export async function setup({ args = [], rewrite = null } = {}) {
  const srv = await serve(rewrite);
  const base = `http://127.0.0.1:${srv.address().port}/app/`;
  const browser = await launch(args);
  /** opts: Playwright context options, `ctx` (another tab of that profile), `init` (script run
   *  before the page), `hash`. `p.say(false | true | 'text', …)` queues answers to dialogs
   *  (default: OK); `p.asked` lists what they said. */
  async function open(who, { ctx: same, init, hash = '', wait = true, ...opts } = {}) {
    const ctx = same || await browser.newContext({ acceptDownloads: true, serviceWorkers: 'block', ...opts });
    const p = await ctx.newPage();
    p.setDefaultTimeout(15_000);
    watch(p, who);
    p.who = who;
    p.asked = [];
    p.answers = [];
    p.say = (...x) => { p.answers.push(...x); };
    p.on('dialog', (d) => {
      p.asked.push(d.message());
      const x = p.answers.length ? p.answers.shift() : true;
      (x === false ? d.dismiss() : d.accept(typeof x === 'string' ? x : undefined)).catch(() => {});
    });
    // The page's clock can be moved (`skew`), what was copied, shared and downloaded is kept.
    await p.addInitScript(() => {
      const now = Date.now.bind(Date);
      globalThis.__skew = 0;
      Date.now = () => now() + globalThis.__skew;
      globalThis.__copied = [];
      globalThis.__shared = [];
      const cb = navigator.clipboard;
      if (cb) cb.writeText = async (t) => { globalThis.__copied.push(t); };
      navigator.share = async (d) => { globalThis.__shared.push(d); };
      // The camera is a canvas: `film` draws a QR code on it.
      const cv = document.createElement('canvas');
      cv.width = 800; cv.height = 800;
      globalThis.__cam = (d, n) => {
        const x = cv.getContext('2d');
        x.fillStyle = '#fff'; x.fillRect(0, 0, 800, 800);
        if (!d) return;
        x.save(); x.translate(60, 60); x.scale(680 / n, 680 / n); x.fillStyle = '#000'; x.fill(new Path2D(d)); x.restore();
      };
      globalThis.__cameraOff = false;
      if (navigator.mediaDevices) navigator.mediaDevices.getUserMedia = async () => {
        if (globalThis.__cameraOff) throw new DOMException('no camera', 'NotFoundError');
        globalThis.__cam();
        globalThis.__stream = cv.captureStream(10);
        return globalThis.__stream;
      };
    });
    if (init) await p.addInitScript(init);
    await p.goto(base + hash);
    if (wait) await up(p);
    return p;
  }
  const close = async () => { await browser.close(); srv.close(); };
  return { srv, base, browser, open, close };
}

export const up = (p) => p.waitForFunction(() => document.querySelector('#me')?.textContent !== '…', null, { timeout: 30_000 });
export const skew = (p, ms) => p.evaluate((x) => { globalThis.__skew = x; }, ms);
export const copied = (p) => p.evaluate(() => globalThis.__copied.at(-1));
export const shared = (p) => p.evaluate(() => globalThis.__shared.at(-1)?.url);
/** Points `p`'s camera at the QR code in `sel` of page `from` (null: at a blank wall). */
export async function film(p, from, sel) {
  const q = from && await from.evaluate((s) => {
    const svg = document.querySelector(`${s} .qr svg`);
    return [svg.querySelector('path').getAttribute('d'), Number(svg.getAttribute('viewBox').split(' ')[2])];
  }, sel);
  // Kept redrawing: a still canvas sends no new frames.
  await p.evaluate((x) => {
    clearInterval(globalThis.__film);
    globalThis.__film = setInterval(() => globalThis.__cam(x?.[0], x?.[1]), 100);
  }, q);
}
export const errText = (p) => p.evaluate(() => (document.querySelector('#error').hidden ? '' : document.querySelector('#error').textContent));
/** Text of `sel` once it matches `re` (or what it is after `timeout`). */
export async function textIs(p, sel, re, timeout = 8000) {
  await p.waitForFunction(([s, r, f]) => new RegExp(r, f).test(document.querySelector(s)?.textContent || ''), [sel, re.source, re.flags], { timeout }).catch(() => {});
  return (await p.evaluate((s) => document.querySelector(s)?.textContent ?? '(none)', sel)).trim();
}
/** True once `fn(arg)` holds in the page. */
export const holds = (p, fn, arg = null, timeout = 8000) => p.waitForFunction(fn, arg, { timeout }).then(() => true, () => false);

export async function nick(p, name) {
  await toSettings(p);
  await p.fill('#i-nick', name);
  await p.dispatchEvent('#i-nick', 'change');
}

/** Settings → Save this identity; returns the key text. */
export async function saveIdentity(p, label, name, remember = true) {
  if (name) await nick(p, name);
  await toSettings(p);
  await p.click('#b-id-save');
  await p.fill('#i-label', label);
  await p.fill('#i-pass', PASS);
  await p.fill('#i-pass2', PASS);
  await p.setChecked('#c-remember', remember);
  const [dl] = await Promise.all([p.waitForEvent('download'), p.click('#b-id-do-save')]);
  p.lastDownload = dl;
  return p.inputValue('#t-keytext');
}

export const chatUp = (...ps) => Promise.all(ps.map((p) => p.waitForSelector('#v-chat:not([hidden])', { timeout: 30_000 })));
export const say = async (p, t) => {
  await p.fill('#t-msg', t);
  await p.press('#t-msg', 'Enter');
};
export const msg = (p, cls, t) => p.locator(`#log li.${cls}`, { hasText: t }).first();
/** Opens a message's menu and returns its labels. */
export async function menu(p, cls, t) {
  if (await msg(p, cls, t).locator('.acts').count() === 0) await msg(p, cls, t).locator('.body').click();
  return msg(p, cls, t).locator('.acts button').allTextContents();
}
export const act = async (p, cls, t, label) => {
  await menu(p, cls, t);
  await msg(p, cls, t).locator('.acts button', { hasText: label }).first().click();
};
/** No console errors, page errors or CSP violations (network failures of the test bed aside). */
export function clean() {
  const bad = problems.filter((x) => !/ERR_(NAME|INTERNET|CONNECTION|PROXY|TUNNEL|TIMED|ADDRESS)|WebSocket|Failed to load resource/.test(x));
  row('page', 'whole script', 'no page errors or CSP violations', bad.length === 0, bad.join(' | '));
}

// ---- a STUN server that reports the address it is told to (TEST-NET / documentation ranges) ----
export const localIp = () => Object.values(os.networkInterfaces()).flat().find((i) => i.family === 'IPv4' && !i.internal)?.address;
/** `mapped`: the address reported, IPv4 or IPv6. `.count()` = requests seen. */
export function stunServer(mapped) {
  const sock = dgram.createSocket('udp4');
  let n = 0;
  const key = (tid) => Buffer.concat([Buffer.from([0x21, 0x12, 0xa4, 0x42]), tid]);
  sock.on('message', (m, from) => {
    if (m.length < 20 || m.readUInt16BE(0) !== 1) return;
    n++;
    const tid = m.subarray(8, 20);
    const v6 = mapped.includes(':');
    const ip = v6
      ? Buffer.from(mapped.replace('::', `:${'0:'.repeat(9 - mapped.split(':').length)}`).split(':').map((h) => h.padStart(4, '0')).join(''), 'hex')
      : Buffer.from(mapped.split('.').map(Number));
    const attr = Buffer.alloc(8 + ip.length);
    attr.writeUInt16BE(0x0020, 0);
    attr.writeUInt16BE(4 + ip.length, 2);
    attr[5] = v6 ? 2 : 1;
    attr.writeUInt16BE(from.port ^ 0x2112, 6);
    const k = key(tid);
    ip.forEach((b, i) => { attr[8 + i] = b ^ k[i]; });
    const head = Buffer.alloc(20);
    head.writeUInt16BE(0x0101, 0);
    head.writeUInt16BE(attr.length, 2);
    m.copy(head, 4, 4, 20);
    sock.send(Buffer.concat([head, attr]), from.port, from.address);
  });
  return new Promise((res) => sock.bind(0, '0.0.0.0', () => res({
    url: `stun:${localIp() || '127.0.0.1'}:${sock.address().port}`, count: () => n, reset: () => { n = 0; }, close: () => sock.close(),
  })));
}
