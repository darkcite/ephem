// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright 2026 Anton (darkcite)
// Introducing two people to each other in Tor mode (docs/P2P-CHAT.md §37), in the offline lab.
//
// Needs `checks/tor-lab/lab.sh up` and `./build.sh`.
import { check, finish, launch, openCode, problems, toHome, toSettings, watch } from '../e2e_lib.mjs';
import { introduce } from '../intro_scenario.mjs';
import { T, connected, dumpLogs, record, serveTor, torContext, torReady, unexpected } from './tor_env.mjs';

const srv = await serveTor();
const browsers = [];
async function person(nick) {
  const b = await launch();
  browsers.push(b);
  const p = await (await torContext(await b.newContext())).newPage();
  watch(p, nick);
  record(p, nick);
  p.on('dialog', (d) => d.accept());
  await p.goto(`http://127.0.0.1:${srv.address().port}/app/tor.html`);
  await toSettings(p);
  await p.fill('#i-nick', nick);
  await p.dispatchEvent('#i-nick', 'change');
  await toHome(p);
  await torReady(p, nick);
  return p;
}
async function chat(u, p) {
  await toHome(u);
  await u.click('#b-invite');
  await u.waitForFunction(() => document.querySelector('#v-code .link')?.value.includes('#t='), null, { timeout: 20_000 });
  const link = await u.evaluate(() => document.querySelector('#v-code .link').value);
  await openCode(p);
  await p.fill('#t-code', link);
  await p.click('#b-apply');
  await Promise.all([connected(u), connected(p)]);
}
try {
  const [u, a, b] = await Promise.all(['Uma', 'Alice', 'Bob'].map(person));
  await chat(u, a);
  await chat(u, b);
  await introduce({ u, a, b }, T);
  check('no word about IP addresses over Tor', await a.locator('#intro-ask .direct-only').first().isHidden());
  check('no page errors', unexpected(problems).length === 0, unexpected(problems).join(' | '));
} catch (e) {
  check('the flow completes', false, String(e).slice(0, 500));
  dumpLogs();
}
for (const b of browsers) await b.close();
srv.close();
finish();
