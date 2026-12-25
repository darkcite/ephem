// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright 2026 Anton (darkcite)
// Introducing two people to each other in direct mode (docs/P2P-CHAT.md §37).
//
// Usage: node checks/e2e_intro.mjs   (build first with ./build.sh)
import { check, connect, finish, launch, problems, serve, watch } from './e2e_lib.mjs';
import { introduce } from './intro_scenario.mjs';

const srv = await serve();
const browser = await launch();
async function person(name) {
  const p = await (await browser.newContext()).newPage();
  p.setDefaultTimeout(20_000);
  watch(p, name);
  await p.goto(`http://127.0.0.1:${srv.address().port}/app/`);
  await p.click('#tab-settings');
  await p.fill('#i-nick', name);
  await p.press('#i-nick', 'Tab');
  return p;
}
const [u, a, b] = await Promise.all(['Uma', 'Alice', 'Bob'].map(person));
await connect(u, a);
await u.waitForSelector('#v-chat:not([hidden])');
await u.click('#b-intro');
check('with one chat only, the sheet says what is missing', await u.isVisible('#intro-none') && await u.isHidden('#intro-how'));
await u.keyboard.press('Escape');
check('Escape closes it', await u.isHidden('#intro-sheet'));
await connect(u, b);
await u.waitForSelector('#v-chat:not([hidden])');
await introduce({ u, a, b }, 20_000);
check('no page errors', problems.length === 0, problems.join(' | '));
await browser.close();
srv.close();
finish();
