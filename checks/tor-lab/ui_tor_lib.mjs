// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright 2026 Anton (darkcite)
// Shared helpers of the control-by-control UI tests of channels and boards (e2e_ui_channels*.mjs,
// e2e_ui_boards*.mjs): pages, identities, and `step`, which runs one row of the test matrix
// (control | action | expected | owner | reader | PASS/FAIL), reports a failure and goes on.
// MATRIX=<file> appends every row as a JSON line.
import * as fs from 'node:fs';
import { check, launch, PASS, problems, toSettings, watch } from '../e2e_lib.mjs';
import { T, record, serveTor, torContext, torReady, unexpected } from './tor_env.mjs';

const MATRIX = process.env.MATRIX || '';
const browsers = [];
let srv = null;
export let base = '';

export async function start(route = null) {
  srv = await serveTor(route);
  base = `http://127.0.0.1:${srv.address().port}/app`;
  return base;
}

export async function stop() {
  for (const b of browsers) await b.close().catch(() => {});
  srv?.close();
}

/** A new browser with one page. Every confirm() is recorded in `p.asked` and answered with
 *  `p.answer` (true at first). `lab`: extra lab settings; `context`: Playwright options. */
export async function newPage(who, { lab = {}, context = {}, args = [], init = null } = {}) {
  const b = await launch(args);
  browsers.push(b);
  const ctx = await torContext(await b.newContext({ acceptDownloads: true, permissions: ['clipboard-read', 'clipboard-write'], ...context }), lab);
  if (init) await ctx.addInitScript(init);
  const p = await ctx.newPage();
  p.answer = true;
  p.asked = [];
  p.who = who;
  p.shut = () => b.close();
  watch(p, who);
  record(p, who);
  p.on('dialog', (d) => { p.asked.push(d.message()); return p.answer ? d.accept() : d.dismiss(); });
  return p;
}

export const text = (p, sel) => p.textContent(sel).then((t) => (t || '').trim());
export const err = async (p) => ((await p.isVisible('#error')) ? text(p, '#error') : '');
export const noErr = (p) => p.evaluate(() => { document.querySelector('#error').hidden = true; });
export const until = (p, fn, arg = null, timeout = 30_000) => p.waitForFunction(fn, arg, { timeout });
export const clip = (p) => p.evaluate(() => navigator.clipboard.readText());
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const short = (s) => String(s ?? '').replace(/\s+/g, ' ').slice(0, 160);
/** One matrix row. `fn` resolves to `[ok, owner, reader]`: what was seen on each side. */
export async function step(area, control, action, expected, fn) {
  let ok = false, owner = '', reader = '';
  try {
    [ok, owner = '', reader = ''] = await fn();
  } catch (e) {
    owner = `(${e.message.split('\n')[0]})`;
  }
  check(`${area}: ${control}: ${action}`, !!ok, `${short(owner)}${reader !== '' ? ` | ${short(reader)}` : ''}${ok ? '' : ` [expected: ${expected}]`}`);
  if (MATRIX) fs.appendFileSync(MATRIX, `${JSON.stringify({ area, control, action, expected, owner: short(owner), reader: short(reader), ok: !!ok })}\n`);
  return !!ok;
}

export const pageErrors = (area) => step(area, 'page', 'console during the whole run', 'no page error, no CSP violation', async () => {
  const bad = unexpected(problems).filter((x) => !/trustless-gateway\.link|net::ERR_FAILED|ERR_INTERNET|ERR_NAME_NOT|ERR_TUNNEL/.test(x)); // no Internet here
  return [bad.length === 0, bad.join(' | ') || 'none'];
});

/** Saves the page's identity under `label` (Settings); resolves to the key file's bytes. */
export async function saveIdentity(p, label) {
  await toSettings(p);
  await p.click('#b-id-save');
  await p.fill('#i-label', label);
  await p.fill('#i-pass', PASS);
  await p.fill('#i-pass2', PASS);
  const [dl] = await Promise.all([p.waitForEvent('download'), p.click('#b-id-do-save')]);
  await until(p, (l) => document.querySelector('#id-desc').textContent.includes(l), label);
  return fs.readFileSync(await dl.path());
}

/** After a reload: the remembered identity `label`, from Settings. */
export async function signInSlot(p, label) {
  await toSettings(p);
  const li = p.locator('#slots li', { hasText: label });
  await li.locator('button', { hasText: 'Sign in' }).click();
  await li.locator('input[type=password]').fill(PASS);
  await li.locator('button', { hasText: 'Sign in' }).click();
  await until(p, (l) => document.querySelector('#id-desc').textContent.includes(l), label);
}

/** Signs in with a key file (Settings → Use a saved identity). */
export async function signInFile(p, file, label) {
  await toSettings(p);
  await p.click('#b-id-load');
  await p.setInputFiles('#i-file', { name: 'id.p2pkey', mimeType: 'application/octet-stream', buffer: file });
  await p.fill('#i-pass-in', PASS);
  await p.click('#b-id-do-load');
  await until(p, (l) => document.querySelector('#id-desc').textContent.includes(l), label);
}

export async function openByPaste(p, link) {
  await p.click('#tab-follow');
  await p.click('#b-follow-new');
  await p.waitForSelector('#v-follow-new:not([hidden])', { timeout: 60_000 });
  await p.fill('#t-channel', link);
  await p.click('#b-channel-open');
}

export { T, PASS };

/** Opens `url` in page `p` and waits for Tor. A start that finds no free Snowflake proxy (the lab
 *  has four, polled every 20 s, shared by every running test) is tried again, up to 4 times. */
export async function up(p, url) {
  for (let i = 1; ; i++) {
    await p.goto('about:blank');
    await p.goto(url);
    try {
      return await torReady(p, p.who);
    } catch (e) {
      if (i === 4) throw e;
      console.log(`FLAKE ${e.message}: opened again (${i})`);
      await sleep(10_000);
    }
  }
}
