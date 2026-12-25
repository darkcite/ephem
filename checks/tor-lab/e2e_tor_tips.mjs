// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright 2026 Anton (darkcite)
// Private messages to a channel's owner (docs/P2P-CHAT.md §40), in the offline lab: off by default,
// turned on by the owner, a first message with its proof of work, answers while the writer's page is
// open, a lost answer, two writers apart, the owner deleting a conversation, turning it off.
//
// Needs `checks/tor-lab/lab.sh up` and `./build.sh`.
import { check, finish, launch, PASS, problems, toSettings, watch } from '../e2e_lib.mjs';
import { T, dumpLogs, record, routingStandIn, serveTor, torContext, unexpected } from './tor_env.mjs';

const srv = await serveTor();
const { server: routing, cfg } = await routingStandIn();
const base = `http://127.0.0.1:${srv.address().port}/app/`;
const browsers = [];
const ASK_MS = 15_000;

async function open(who, path) {
  const b = await launch();
  browsers.push(b);
  const p = await (await torContext(await b.newContext({ acceptDownloads: true }), { routing: cfg })).newPage();
  watch(p, who);
  record(p, who);
  p.on('dialog', (d) => d.accept());
  await p.goto(base + path);
  return p;
}
const until = (p, f, arg = null, ms = T) => p.waitForFunction(f, arg, { timeout: ms }).then(() => true, () => false);
const said = (p, sel) => p.$$eval(sel, (ls) => ls.map((l) => `${l.className}: ${l.textContent}`));
const has = (p, sel, text, ms = T) => until(p, ([s, t]) => [...document.querySelectorAll(s)].some((l) => l.textContent.includes(t)), [sel, text], ms);
const write = async (p, text) => { await p.fill('#t-tip', text); await p.click('#b-tip-send'); };

try {
  const o = await open('owner', 'tor.html');
  await toSettings(o);
  await o.click('#b-id-save');
  await o.fill('#i-label', 'Channels');
  await o.fill('#i-pass', PASS);
  await o.fill('#i-pass2', PASS);
  await Promise.all([o.waitForEvent('download'), o.click('#b-id-do-save')]);
  await o.click('#tab-own');
  await o.waitForSelector('#v-own-new:not([hidden]) #ch-new:not([hidden])', { timeout: 30_000 });
  await o.fill('#i-title', 'Watchdog');
  await o.check('#c-understood');
  await o.click('#b-create');
  await o.waitForSelector('#v-own:not([hidden])', { timeout: 30_000 });
  check('off by default', !(await o.isChecked('#o-tips')) && await o.isHidden('#o-talks-card'));
  await o.waitForFunction(() => /Online through Tor/.test(document.querySelector('#o-serving')?.textContent), null, { timeout: T });
  const link = (await o.inputValue('#o-link')).replace(/^.*#/, 'tor.html#');

  const [r, q] = await Promise.all([open('reader', link), open('reader 2', link)]);
  const read = (p) => has(p, '#r-title', 'Watchdog');
  check('two readers read the channel', (await Promise.all([read(r), read(q)])).every(Boolean));
  check('the owner takes no messages: no button', await r.isHidden('#b-tip'));
  await o.check('#o-tips');
  await o.waitForTimeout(500);
  const offered = async (p) => { for (let i = 0; i < 6 && await p.isHidden('#b-tip'); i++) { await p.click('#b-refresh'); await until(p, () => !document.querySelector('#b-tip').hidden, null, 20_000); } return p.isVisible('#b-tip'); };
  check('turned on: readers see the button after a refresh', (await Promise.all([offered(r), offered(q)])).every(Boolean));

  await r.click('#b-tip');
  check('the writer is told what the owner can and cannot see', /no name, no address/.test(await r.textContent('#tip')));
  const t0 = Date.now();
  await write(r, 'The bridge is unsafe. <b>x</b>');
  check('the device works for the first message', await until(r, () => /solves a puzzle/.test(document.querySelector('#tip-state').textContent)));
  check('it is delivered', await until(r, () => /^Delivered/.test(document.querySelector('#tip-state').textContent)), `${Math.round((Date.now() - t0) / 1000)} s`);
  check('the owner reads it, as plain text', await has(o, '#o-talks .them', 'The bridge is unsafe. <b>x</b>', 20_000) && await o.locator('#o-talks b').count() === 0);
  check('…and sees that the page is open', /page is open/.test(await o.textContent('#o-talks .there')));

  await o.fill('#o-talks textarea', 'Which bridge?');
  await o.waitForTimeout(3000);
  check('what the owner types survives the screen drawing itself again', await o.inputValue('#o-talks textarea') === 'Which bridge?');
  await o.click('#o-talks button.primary');
  check('the answer reaches the writer', await has(r, '#tip-log .them', 'Which bridge?', ASK_MS + T));
  check('…and the owner sees that it did', await has(o, '#o-talks .me', '✓✓', 2 * ASK_MS + 30_000));

  // An answer that gets lost: the message arrives once.
  await r.evaluate(() => {
    const T = globalThis.ephemTipTalk.prototype, send = T.send;
    T.send = async function lost(text) { T.send = send; await send.call(this, text); throw new Error('the stream ended'); };
  });
  await write(r, 'The old one');
  check('a lost answer: not shown as sent', await until(r, () => /^Not sent/.test(document.querySelector('#tip-state').textContent)));
  check('…a little later the page learns that it had arrived', await has(r, '#tip-log .me', 'The old one', ASK_MS + T) && await r.inputValue('#t-tip') === '');
  await write(r, 'by the station');
  await has(o, '#o-talks .them', 'by the station');
  const log = await said(o, '#o-talks .talk:first-child li');
  check('every message is there once, in order', log.length === 4 && /unsafe/.test(log[0]) && /Which/.test(log[1]) && /old one/.test(log[2]) && /station/.test(log[3]), log.join(' / '));

  await q.click('#b-tip');
  await write(q, 'Hello from somebody else');
  check('a second writer has a conversation of their own', await has(o, '#o-talks .them', 'somebody else') && await o.locator('#o-talks .talk').count() === 2);
  check('writers see nothing of each other', !(await q.textContent('#tip')).includes('bridge'));

  await o.locator('#o-talks .talk', { hasText: 'station' }).locator('button.ghost').click();
  check('the owner deletes a conversation: the writer is told', await until(r, () => /is over/.test(document.querySelector('#tip-state').textContent) && document.querySelector('#f-tip').hidden, null, ASK_MS + T));
  check('the other one goes on', await o.locator('#o-talks .talk').count() === 1);
  await o.uncheck('#o-tips');
  check('turned off: the second conversation ends, too', await until(q, () => /is over/.test(document.querySelector('#tip-state').textContent), null, ASK_MS + T));
  check('no page errors', unexpected(problems).length === 0, unexpected(problems).join(' | '));
} catch (e) {
  check('the flow completes', false, String(e).slice(0, 500));
  dumpLogs();
}
for (const b of browsers) await b.close();
routing.close();
srv.close();
finish();
