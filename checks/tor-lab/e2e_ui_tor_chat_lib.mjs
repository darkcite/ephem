// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright 2026 Anton (darkcite)
// Helpers of the control-by-control UI tests of private messaging in Tor mode
// (e2e_ui_tor_chat*.mjs): clients with scripted dialogs, a page clock that can be moved, a
// matrix row per control (UI_MATRIX=<file> appends JSON lines) and timings (UI_TIMES=<file>).
import * as fs from 'node:fs';
import { check, finish, launch, openCode, PASS, problems, toChats, toHome, toSettings, watch } from '../e2e_lib.mjs';
import { connected, T, dumpLogs, record, serveTor, torContext, torReady, unexpected } from './tor_env.mjs';

export const SUITE = (process.argv[1] || '').replace(/^.*e2e_ui_tor_|\.mjs$/g, '');
export { T };
const short = (x) => String(x ?? '').replace(/\s+/g, ' ').trim().slice(0, 200);

/** One control: what was done, what must happen, what was seen on A and on B. */
export function row(id, action, expected, ok, a = '', b = '') {
  check(`${id}: ${action} → ${expected}`, !!ok, [a && `A: ${short(a)}`, b && `B: ${short(b)}`].filter(Boolean).join(' · '));
  if (process.env.UI_MATRIX) {
    fs.appendFileSync(process.env.UI_MATRIX, `${JSON.stringify({ suite: SUITE, id, action, expected, a: short(a), b: short(b), ok: !!ok })}\n`);
  }
}

export function time(what, ms) {
  console.log(`TIME  ${what}: ${Math.round(ms)} ms`);
  if (process.env.UI_TIMES) fs.appendFileSync(process.env.UI_TIMES, `${JSON.stringify({ suite: SUITE, what, ms: Math.round(ms) })}\n`);
}

const pages = [];
/** What every page shows (printed when a step fails). */
async function dump() {
  for (const p of pages) {
    if (p.isClosed()) continue;
    const st = await p.evaluate(() => ({
      status: document.querySelector('#status')?.textContent,
      error: document.querySelector('#error:not([hidden])')?.textContent,
      views: [...document.querySelectorAll('.view:not([hidden])')].map((v) => v.id).join(','),
      note: document.querySelector('#v-note:not([hidden])')?.textContent.trim().replace(/\s+/g, ' ').slice(0, 160),
      peer: document.querySelector('#peer')?.textContent, state: document.querySelector('#peer-state')?.textContent,
      log: [...document.querySelectorAll('#log li')].slice(-4).map((l) => l.textContent.slice(0, 80)),
      chats: [...document.querySelectorAll('#chats li')].map((l) => l.textContent.slice(0, 60)),
      contacts: [...document.querySelectorAll('#contacts li')].map((l) => l.textContent.slice(0, 40)),
    })).catch((e) => e.message);
    console.log(`      ${p.who}: ${JSON.stringify(st)}`);
  }
}

/** A step of the test: an exception fails the step, not the rest of the script. */
export async function step(name, fn) {
  const only = process.env.UI_ONLY;
  if (only && !new RegExp(only).test(name)) return;
  console.log(`---- ${name}`);
  try {
    await fn();
  } catch (e) {
    row(name, 'step', 'completes', false, e.message.split('\n').slice(0, 3).join(' '));
    await dump();
    dumpLogs(25);
  }
}

/** Server and one browser; `open(who, opts)` gives a client in its own profile. */
export async function setup(args = []) {
  const srv = await serveTor();
  const base = `http://127.0.0.1:${srv.address().port}/app`;
  const browser = await launch(args);
  /** opts: `ctx` (another tab of that profile), `tor` (settings merged into ephemTorLab),
   *  `hash`, `page` ('tor.html' or '' for direct mode), `init`, and Playwright context options.
   *  `p.say(false | true | 'text')` queues dialog answers (default OK); `p.asked` lists them. */
  async function open(who, { ctx: same, tor = {}, hash = '', page = 'tor.html', init, ...opts } = {}) {
    const ctx = same || await torContext(await browser.newContext({ acceptDownloads: true, serviceWorkers: 'block', ...opts }), tor);
    // Offline: the built-in brokers (the fallback checkbox) are never contacted.
    if (!same) await ctx.route(/^https:/, (r) => r.abort());
    const p = await ctx.newPage();
    p.setDefaultTimeout(20_000);
    pages.push(p);
    p.who = who;
    p.asked = [];
    p.answers = [];
    p.say = (...x) => { p.answers.push(...x); };
    watch(p, who);
    record(p, who);
    p.on('dialog', (d) => {
      p.asked.push(d.message());
      const x = p.answers.length ? p.answers.shift() : true;
      (x === false ? d.dismiss() : d.accept(typeof x === 'string' ? x : undefined)).catch(() => {});
    });
    await p.addInitScript(() => {
      const now = Date.now.bind(Date);
      globalThis.__skew = 0;
      Date.now = () => now() + globalThis.__skew;
      globalThis.__copied = [];
      globalThis.__shared = [];
      const cb = navigator.clipboard;
      if (cb) cb.writeText = async (t) => { globalThis.__copied.push(t); };
      navigator.share = async (d) => { globalThis.__shared.push(d); };
      // `document.hidden` can be set by the test (a tab in the background).
      globalThis.__hidden = false;
      Object.defineProperty(document, 'hidden', { get: () => globalThis.__hidden });
      // The status texts of the page, in order.
      globalThis.__states = [];
      addEventListener('DOMContentLoaded', () => {
        const see = () => {
          const s = `${document.querySelector('#status')?.textContent} | ${document.querySelector('#tor-state')?.textContent}`;
          if (globalThis.__states.at(-1)?.s !== s) globalThis.__states.push({ t: Math.round(performance.now()), s });
        };
        see();
        for (const id of ['status', 'tor-state']) {
          const el = document.getElementById(id);
          if (el) new MutationObserver(see).observe(el, { childList: true, characterData: true, subtree: true });
        }
      });
    });
    if (init) await p.addInitScript(init);
    await p.goto(`${base}/${page}${hash}`);
    await up(p);
    return p;
  }
  const close = async () => { await browser.close(); srv.close(); };
  return { srv, base, browser, open, close };
}

/** Runs the script's body, then the common checks and the summary. */
export async function run(body, args) {
  const s = await setup(args);
  try {
    await body(s);
  } catch (e) {
    row('script', 'whole flow', 'completes', false, e.message.split('\n')[0]);
    await dump();
    dumpLogs(60);
  }
  const bad = unexpected(problems).filter((x) => !/Failed to load resource/.test(x));
  row('page', 'whole script', 'no page errors or CSP violations', bad.length === 0, bad.slice(0, 5).join(' | '));
  await s.close();
  finish();
}

export const up = (p) => p.waitForFunction(() => document.querySelector('#me')?.textContent !== '…', null, { timeout: 60_000 });
export const reach = (p) => torReady(p, p.who);
export const setSkew = (p, ms) => p.evaluate((x) => { globalThis.__skew = x; }, ms);
export const setHidden = (p, on) => p.evaluate((x) => { globalThis.__hidden = x; document.dispatchEvent(new Event('visibilitychange')); }, on);
export const copied = (p) => p.evaluate(() => globalThis.__copied.at(-1));
export const shared = (p) => p.evaluate(() => globalThis.__shared.at(-1)?.url);
export const errText = (p) => p.evaluate(() => { const e = document.querySelector('#error'); return !e || e.hidden ? '' : e.textContent; });
export const dismissErr = (p) => p.evaluate(() => { if (!document.querySelector('#error').hidden) document.querySelector('#error').click(); });
/** The text of `sel` ('' while its view is not on screen, for a view). */
export const text = (p, sel) => p.evaluate((s) => { const e = document.querySelector(s); return !e ? '(none)' : e.classList.contains('view') && e.hidden ? '' : e.textContent.replace(/\s+/g, ' ').trim(); }, sel);
/** The text of `sel` that is on screen ('' when hidden, by CSS or attribute). */
export const seen = (p, sel) => p.evaluate((s) => {
  const e = document.querySelector(s);
  if (!e || !e.getClientRects().length) return '';
  const w = document.createTreeWalker(e, NodeFilter.SHOW_TEXT);
  let t = '';
  while (w.nextNode()) if (w.currentNode.parentElement.getClientRects().length) t += ` ${w.currentNode.data}`;
  return t.replace(/\s+/g, ' ').trim();
}, sel);
/** True once `fn(arg)` holds in the page. */
export const holds = (p, fn, arg = null, timeout = 10_000) => p.waitForFunction(fn, arg, { timeout }).then(() => true, () => false);
/** Text of `sel` once it matches `re` (or what it is after `timeout`). */
export async function textIs(p, sel, re, timeout = 10_000) {
  await p.waitForFunction(([s, r, f]) => { const e = document.querySelector(s); return new RegExp(r, f).test(!e || (e.classList.contains('view') && e.hidden) ? '' : e.textContent); }, [sel, re.source, re.flags], { timeout }).catch(() => {});
  return text(p, sel);
}
export const sysCount = (p, t) => p.locator('#log li.sys', { hasText: t }).count();

export async function nick(p, name) {
  await toSettings(p);
  await p.fill('#i-nick', name);
  await p.dispatchEvent('#i-nick', 'change');
}

/** Settings → Save this identity; returns the key text. */
export async function saveIdentity(p, label, name) {
  if (name) await nick(p, name);
  await toSettings(p);
  await p.click('#b-id-save');
  await p.fill('#i-label', label);
  await p.fill('#i-pass', PASS);
  await p.fill('#i-pass2', PASS);
  await Promise.all([p.waitForEvent('download'), p.click('#b-id-do-save')]);
  return p.inputValue('#t-keytext');
}

/** Create invite; returns its link. */
export async function invite(p) {
  await toHome(p);
  await p.click('#b-invite');
  await p.waitForFunction(() => document.querySelector('#v-code .link')?.value.includes('#t='), null, { timeout: 15_000 });
  return p.inputValue('#v-code .link');
}

/** Pastes `link` in the code sheet of `p`. */
export async function paste(p, link) {
  await openCode(p);
  await p.fill('#t-code', link);
  await p.click('#b-apply');
}
export const chatUp = (...ps) => Promise.all(ps.map((p) => connected(p)));

/** An invite of `a` opened by `b` (pasted); both chats are open. Returns ms. */
export async function join(a, b) {
  const link = await invite(a);
  await toHome(b);
  const t = Date.now();
  await paste(b, link);
  await chatUp(a, b);
  return Date.now() - t;
}
export const say = async (p, t) => {
  await p.fill('#t-msg', t);
  await p.press('#t-msg', 'Enter');
};
export const msg = (p, cls, t) => p.locator(`#log li.${cls}`, { hasText: t }).last();
export const got = (p, t, timeout = 60_000) => msg(p, 'them', t).waitFor({ timeout }).then(() => true, () => false);
/** Opens a message's menu and returns its labels. */
export async function menu(p, cls, t) {
  if (await msg(p, cls, t).locator('.acts').count() === 0) await msg(p, cls, t).locator('.body').click();
  return msg(p, cls, t).locator('.acts button').allTextContents();
}
export const act = async (p, cls, t, label) => {
  await menu(p, cls, t);
  await msg(p, cls, t).locator('.acts button', { hasText: label }).first().click();
};
/** Leaves and closes every chat of `p`, whatever its state. */
export async function clear(...ps) {
  for (const p of ps) {
    await toChats(p);
    for (let i = 0; i < 20 && await p.locator('#chats li').count(); i++) {
      await p.locator('#chats li').first().click();
      const b = p.locator('#chat-slot').locator('#b-leave:visible, #b-again:visible, #b-cancel:visible, #b-card-decline:visible').first();
      // Short: a chat that opens at this moment hides the button, and the click would wait for it.
      await b.click({ timeout: 3000 }).catch((e) => { if (i === 19) throw e; });
      if (await p.locator('#b-again:visible').count()) await p.locator('#b-again:visible').click();
    }
  }
}
export const contact = (p, name) => p.locator('#contacts li', { hasText: name });
/** Presses Connect on the contact's row. */
export async function call(p, name) {
  await toChats(p);
  await contact(p, name).locator('button', { hasText: 'Connect' }).click();
}
/** Pauses the page's JavaScript (as iOS stops a background app); returns the resume function. */
export async function freeze(p) {
  const cdp = await p.context().newCDPSession(p);
  await cdp.send('Debugger.enable');
  await cdp.send('Debugger.pause');
  return async () => {
    await cdp.send('Debugger.resume').catch(() => {});
    await cdp.send('Debugger.disable').catch(() => {});
    await cdp.detach().catch(() => {});
  };
}
