// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright 2026 Anton (darkcite)
// A browser in each home of the NAT lab (lab.sh), with the app served from this checkout without
// any network: the page is answered by Playwright, so only WebRTC goes through the routers.
import * as cp from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { chromium } from 'playwright';
import { openCode, ROOT, toSettings, watch } from '../e2e_lib.mjs';

const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.wasm': 'application/wasm', '.json': 'application/json', '.webmanifest': 'application/manifest+json', '.png': 'image/png', '.svg': 'image/svg+xml' };
export const STUN = 'stun:203.0.113.10:3478 stun:203.0.113.11:3478';
export const RELAY = 'turn:203.0.113.10:3479';
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const lab = (...a) => cp.execFileSync('bash', [path.join(ROOT, 'checks/nat-lab/lab.sh'), ...a], { encoding: 'utf8' });

export async function homeBrowser(home, args = []) {
  const exe = path.join(os.tmpdir(), `ephem-nat-chromium-${process.env.LAB || ''}${home}.sh`);
  fs.writeFileSync(exe, `#!/bin/bash\nexec env -u HTTPS_PROXY -u https_proxy -u HTTP_PROXY -u http_proxy -u ALL_PROXY -u all_proxy ip netns exec nl${process.env.LAB || ''}-h${home} "${process.env.CHROMIUM_PATH || chromium.executablePath()}" "$@"\n`, { mode: 0o755 });
  return chromium.launch({ executablePath: exe, args: ['--disable-features=WebRtcHideLocalIpsWithMdns', '--no-sandbox', '--use-fake-device-for-media-stream', ...args] });
}

/** A page of the app in that home; `relay` = the address of its own relay server. */
export async function open(browser, who, relay = '') {
  const ctx = await browser.newContext({ serviceWorkers: 'block', permissions: ['microphone'] });
  await ctx.route(/^http:\/\/127\.0\.0\.1:8000\//, (r) => {
    let p = decodeURIComponent(new URL(r.request().url()).pathname);
    if (p.endsWith('/')) p += 'index.html';
    const f = path.join(ROOT, path.normalize(p));
    if (!f.startsWith(ROOT + path.sep) || !fs.existsSync(f)) return r.fulfill({ status: 404 });
    return r.fulfill({ body: fs.readFileSync(f), contentType: TYPES[path.extname(f)] || 'application/octet-stream' });
  });
  const p = await ctx.newPage();
  p.setDefaultTimeout(20_000);
  watch(p, who);
  await p.goto('http://127.0.0.1:8000/app/index.html');
  await toSettings(p);
  await set(p, 't-stun', STUN);
  if (relay) for (const [id, v] of [['t-relay', relay], ['t-relay-user', 'me'], ['t-relay-pass', 'secret']]) await set(p, id, v);
  return p;
}

const set = (p, id, v) => p.evaluate(([id, v]) => { const t = document.getElementById(id); t.value = v; t.dispatchEvent(new Event('change')); }, [id, v]);

export const link = async (p, frag) => {
  await p.waitForFunction((f) => document.querySelector('#v-code .link')?.value.includes(f), frag, { timeout: 20_000 });
  return p.inputValue('#v-code .link');
};
export async function invite(a) {
  await a.click('#tab-chats');
  await a.click('#b-invite');
  return link(a, '#i=');
}
export async function answer(b, code) {
  await openCode(b);
  await b.fill('#t-code', code);
  await b.click('#b-apply');
  return link(b, '#a=');
}
export async function accept(a, code) {
  await a.fill('#t-answer', code);
  await a.click('#b-answer');
}
export const up = (ps, ms) => Promise.all(ps.map((p) => p.waitForSelector('#v-chat:not([hidden])', { timeout: ms }).then(() => true, () => false))).then((r) => r.every(Boolean));
