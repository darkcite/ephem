// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright 2026 Anton (darkcite)
// The public directory (docs/P2P-CHAT.md §33) in the offline lab, with a stand-in pkarr relay that
// checks every record itself:
//
//   a channel's owner turns it on → its record names the channel's address, and its mirror once that
//   is signed → the owner goes → a reader with an old link finds the mirror there → the relay
//   forgets the record (they expire) → the mirror sends the owner's own again.
//   A board opened by a link with a dead address is found the same way.
//   Two devices of one identity whose routing service is down find each other's channel list.
//
// Needs `checks/tor-lab/lab.sh up` and `./build.sh`. PART=channel|board|vault runs one part.
import * as crypto from 'node:crypto';
import { check, finish, problems } from '../e2e_lib.mjs';
import { T, dumpLogs, pkarrStandIn, routingStandIn, unexpected } from './tor_env.mjs';
import { base, newPage, saveIdentity, signInFile, sleep, start, stop, until, up } from './ui_tor_lib.mjs';

const PART = process.env.PART || '';
const relay = await pkarrStandIn({ everyMs: 15_000, patienceMs: 3_000 });
const { server: routing, cfg } = await routingStandIn();
const lab = { routing: cfg, pkarr: relay.cfg };
await start();

const waitFor = async (f, ms = T) => {
  for (const t0 = Date.now(); Date.now() - t0 < ms; await sleep(200)) if (f()) return true;
  return false;
};
/** An onion address that belongs to nobody. */
const nobody = () => {
  const pk = crypto.generateKeyPairSync('ed25519').publicKey.export({ format: 'der', type: 'spki' }).subarray(-32);
  const sum = crypto.createHash('sha3-256').update('.onion checksum').update(pk).update(Buffer.from([3])).digest().subarray(0, 2);
  let bits = '';
  for (const b of Buffer.concat([pk, sum, Buffer.from([3])])) bits += b.toString(2).padStart(8, '0');
  return `${bits.match(/.{5}/g).map((x) => 'abcdefghijklmnopqrstuvwxyz234567'[parseInt(x, 2)]).join('')}.onion`;
};

async function owner(who, label, extra = lab) {
  const o = await newPage(who, { lab: extra });
  await up(o, `${base}/tor.html`);
  const file = await saveIdentity(o, label);
  await o.click('#tab-own');
  await until(o, () => !document.querySelector('#v-own-new').hidden && !document.querySelector('#ch-new').hidden, null, 60_000);
  return { o, file };
}

async function newChannel(o, title) {
  await o.fill('#i-title', title);
  await o.check('#c-understood');
  await o.click('#b-create');
  await until(o, () => /Online through Tor/.test(document.querySelector('#o-serving').textContent), null, T);
}

async function channel() {
  const { o } = await owner('owner', 'Where owner');
  await newChannel(o, 'Moving news');
  await o.fill('#t-post', 'first');
  await o.click('#b-post');
  await until(o, () => /first/.test(document.querySelector('#o-posts').textContent));
  const link = await o.inputValue('#o-link');
  await sleep(2_000);
  const mine = () => relay.puts.filter((p) => p.body.length < 400); // the list's copy is larger
  check('nothing about the channel goes there unless its owner asks', !(await o.isChecked('#o-where')) && mine().length === 0, `${mine().length} records`);
  await o.check('#o-where');
  const told = await waitFor(() => mine().length === 1, 60_000);
  check('turned on: a record signed with the channel key, valid by an independent check', told && !relay.bad.length, `${mine()[0]?.body.length} bytes under ${mine()[0]?.name.slice(0, 12)}…`);
  const name = mine()[0].name;

  const m = await newPage('mirror', { lab });
  await up(m, link.replace('/tor.html#', '/tor.html?m#'));
  await until(m, () => /first/.test(document.querySelector('#r-posts').textContent), null, T);
  await m.click('#b-mirror');
  await m.waitForSelector('#mirror-note:not([hidden])', { timeout: 60_000 });
  const at = (await m.textContent('#mirror-text')).match(/[a-z2-7]{56}\.onion/)[0];
  const before = relay.kept.get(name).length;
  await o.fill('#i-mirrors', at);
  await o.click('#b-mirrors');
  check('a new mirror list goes there at once', await waitFor(() => relay.kept.get(name).length === before + 32, 60_000), `${before} → ${relay.kept.get(name).length} bytes`);
  // The mirror's own address answers before the owner leaves.
  await m.click('#b-refresh');
  await until(m, () => /version [3-9]/.test(document.querySelector('#r-source').textContent), null, T);
  await sleep(16_000); // one round of the mirror's: it has the owner's record
  await o.shut();
  const last = Buffer.from(relay.kept.get(name));

  const r = await newPage('reader', { lab });
  await up(r, `${base}/tor.html`);
  const t0 = Date.now();
  await r.goto(link.replace('/tor.html#', '/tor.html?r#'));
  await until(r, () => /first/.test(document.querySelector('#r-posts').textContent), null, T);
  check('the owner is gone; a reader with the old link finds the mirror through the directory', relay.gets.includes(name) && await r.textContent('#r-title') === 'Moving news', `${Date.now() - t0} ms`);

  relay.kept.delete(name);
  check('the record expired there: the mirror sends the owner\'s own again, unchanged', await waitFor(() => relay.kept.has(name), 60_000) && relay.kept.get(name).equals(last));
  await Promise.all([m.shut(), r.shut()]);
}

async function board() {
  const { o } = await owner('board owner', 'Where board');
  await o.click('#b-board-new');
  await o.waitForSelector('#v-board-new:not([hidden])');
  await o.fill('#bn-title', 'Lost board');
  await o.check('#bn-understood');
  await o.click('#b-board-create');
  await until(o, () => /#B=k51/.test(document.querySelector('#bo-link')?.value));
  const link = await o.inputValue('#bo-link');
  const had = relay.puts.length;
  await o.evaluate(() => { document.querySelector('#bo-settings').open = true; });
  await o.check('#bo-where');
  check('a board: its record goes there when its owner asks', await waitFor(() => relay.puts.slice(had).some((p) => p.body.length < 400), 90_000));
  const r = await newPage('board reader', { lab });
  await up(r, `${base}/tor.html`);
  const t0 = Date.now();
  await r.goto(link.replace('/tor.html#', '/tor.html?b#').replace(/&o=[a-z2-7]{56}\.onion/, `&o=${nobody()}`));
  await until(r, () => /Verified through Tor/.test(document.querySelector('#bd-source')?.textContent), null, T);
  check('a link with a dead address still opens the board', (await r.textContent('#bd-title')).includes('Lost board'), `${Date.now() - t0} ms`);
  await o.uncheck('#bo-where');
  await sleep(1_000);
  const n = relay.puts.length;
  await sleep(17_000);
  check('turned off: nothing more is sent', !relay.puts.slice(n).some((p) => p.body.length < 400), `${relay.puts.length - n} records since`);
  await Promise.all([o.shut(), r.shut()]);
}

async function vault() {
  const down = { ...lab, routing: { ...cfg, host: '127.0.0.1:9' } };
  const { o: a, file } = await owner('device A', 'Where devices', down);
  await newChannel(a, 'On two devices');
  const parts = () => relay.puts.filter((p) => p.body.length > 400);
  check('the routing service is down: the list of the channels goes to the directory', await waitFor(() => parts().length > 0, 60_000), `${parts().length} parts of ${parts()[0]?.body.length} bytes`);
  check('sealed: no title in it', parts().every((p) => !p.body.includes('two devices')));
  await until(a, () => { const v = globalThis.ephemChannel.vault(); return v && JSON.parse(v).channels.some((c) => c.title === 'On two devices'); }, null, 60_000);
  const b = await newPage('device B', { lab: down });
  await up(b, `${base}/tor.html`);
  await signInFile(b, file, 'Where devices');
  await b.click('#tab-own');
  const t0 = Date.now();
  await until(b, () => /On two devices/.test(document.querySelector('#owns')?.textContent) && /written by your other device/.test(document.querySelector('#owns').textContent), null, T);
  check('the other device finds it there, and that this one writes', true, `${Date.now() - t0} ms`);
  await b.locator('#owns li').first().click();
  await b.waitForSelector('#v-own-away:not([hidden])');
  await b.click('#b-takeover');
  await until(b, () => !document.querySelector('#v-own').hidden && /Online through Tor/.test(document.querySelector('#o-serving').textContent), null, T);
  const seq = await b.evaluate(() => globalThis.ephemChannel.vault_seq());
  check('and takes the channel over', seq > 0, `list version ${seq}`);
  await Promise.all([a.shut(), b.shut()]);
}

try {
  for (const [name, part] of Object.entries({ channel, board, vault })) if (!PART || PART === name) await part();
  const bad = unexpected(problems);
  check('no page errors or CSP violations', bad.length === 0, bad.join(' | '));
} catch (e) {
  dumpLogs();
  check('finished', false, String(e?.stack || e).split('\n').slice(0, 4).join(' '));
} finally {
  await stop();
  routing.close();
  relay.server.close();
}
finish();
