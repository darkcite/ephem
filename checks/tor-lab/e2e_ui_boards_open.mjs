// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright 2026 Anton (darkcite)
// Reliability: a new reader (a new browser, nothing cached) opens an existing board and an
// existing channel, N times each (default 12), one after the other; how many verify, and how
// long from the link to “Verified”. Only the owner's onion is in the link, no mirror.
//
// Needs `checks/tor-lab/lab.sh up` and `./build.sh`. N=<n>.
import { check, finish } from '../e2e_lib.mjs';
import { base, newPage, saveIdentity, start, stop, T, text, until, up } from './ui_tor_lib.mjs';

const N = Number(process.env.N || 12);
await start();
const runs = { board: [], channel: [] };
try {
  const o = await newPage('owner');
  await up(o, `${base}/tor.html`);
  await saveIdentity(o, 'Host');
  await o.click('#tab-own');
  await until(o, () => !document.querySelector('#ch-new').hidden && !document.querySelector('#v-own-new').hidden);
  await o.fill('#i-title', 'Open me');
  await o.check('#c-understood');
  await o.click('#b-create');
  await until(o, () => /&o=/.test(document.querySelector('#o-link').value), null, T);
  await o.fill('#t-post', 'hello');
  await o.click('#b-post');
  await until(o, () => /hello/.test(document.querySelector('#o-posts').textContent));
  const channel = await o.inputValue('#o-link');
  await o.click('#b-board-new');
  await o.fill('#bn-title', 'Open me too');
  await o.check('#bn-understood');
  await o.click('#b-board-create');
  await until(o, () => /&o=/.test(document.querySelector('#bo-link').value), null, T);
  await o.fill('#bo-sub', 'A thread');
  await o.click('#f-bo-thread button[type=submit]');
  const board = await o.inputValue('#bo-link');
  await until(o, () => globalThis.ephemBoards.app.reach(0) === 'reachable' && globalThis.ephemChannel.reach(0) === 'reachable', null, T).catch(() => console.log('  (the owner\'s onions do not say reachable yet)'));
  for (let i = 0; i < N; i++) {
    for (const [kind, link, src] of [['board', board, '#bd-source'], ['channel', channel, '#r-source']]) {
      const r = await newPage(`${kind} ${i + 1}`);
      const t0 = Date.now();
      await r.goto(link);
      const tor = until(r, () => /Reachable|ready/i.test(document.querySelector('#tor-state').textContent), null, T).then(() => Date.now() - t0, () => 0);
      const ok = await until(r, ([s]) => /Verified/.test(document.querySelector(s).textContent) || /not reachable|could not be read|did not answer/.test(document.querySelector(s).textContent + document.querySelector('#error').textContent), [src], 6 * 60_000)
        .then(async () => /Verified/.test(await text(r, src)), () => false);
      const ms = Date.now() - t0;
      runs[kind].push({ ok, ms });
      console.log(`  ${kind} ${i + 1}: ${ok ? 'verified' : 'FAILED'} after ${ms} ms (Tor up: ${await Promise.race([tor, Promise.resolve('later')])}) ${ok ? '' : `${await text(r, src)} ${await text(r, '#error')}`}`);
      await r.shut();
    }
  }
} catch (e) {
  check('open', false, e.message.split('\n')[0]);
} finally {
  await stop();
}
for (const [kind, l] of Object.entries(runs)) {
  const t = l.filter((x) => x.ok).map((x) => x.ms).sort((a, b) => a - b);
  check(`${kind}: ${N} new readers open it`, t.length === N, `n ${l.length}, verified ${t.length}, median ${t[Math.floor(t.length / 2)]} ms, worst ${t.at(-1)} ms`);
}
finish();
