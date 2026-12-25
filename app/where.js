// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright 2026 Anton (darkcite)
// The second way to find a channel or board (docs/P2P-CHAT.md §33): its owner may keep a small
// signed record of its addresses in BitTorrent's public directory, through pkarr relays and Tor. A
// reader looks there when the addresses it knows do not answer; a mirror sends the owner's record
// again, because records expire within hours and only the owner can sign one.

const RELAYS = 'pkarr.pubky.app,relay.pkarr.org';
const lab = globalThis.ephemTorLab?.pkarr;
const EVERY_MS = lab?.everyMs || 60 * 60_000;       // a record lives for a few hours
const LOOK_MS = 60_000;                             // how often we look for one that is due
const PATIENCE_MS = lab?.patienceMs || 30_000;      // the known addresses' head start
const ASK_AGAIN_MS = lab ? 0 : 10 * 60_000;         // the same name, asked again

let h = null;              // from boards.js: ready, names() to announce, save(names), mirrored() names, stored(n), store(n, body)
let engine = null;         // ChannelApp
const sent = new Map();    // name → when its record was last sent
const asked = new Map();   // name → { at, found }
const back = new Set();    // names whose record is to be taken back

/** The engine is loaded: it learns the relays. */
export function use(ch) {
  engine = ch;
  // The offline lab has a stand-in, or none.
  ch.set_relays(lab?.host || (globalThis.ephemTorLab?.network ? '' : RELAYS), lab ? Uint8Array.from(atob(lab.root), (c) => c.charCodeAt(0)) : new Uint8Array());
}

export function init(c) {
  h = c;
  setInterval(tick, lab ? 1000 : LOOK_MS);
}

/** Whether the owner has Ephem keep a record for `name`. */
export const on = (name) => h.names().includes(name);

export function set(name, want) {
  h.save(h.names().filter((n) => n !== name).concat(want ? [name] : []));
  if (want) back.delete(name);
  else back.add(name);
  renew(name);
}

/** The addresses changed, or this was just turned on: tell the relays now. */
export function renew(name) {
  sent.delete(name);
  tick();
}

function tick() {
  if (!engine || !h.ready()) return;
  const due = (n) => Date.now() - (sent.get(n) || 0) >= EVERY_MS;
  for (const n of h.names().filter(due)) announce(n);
  // Once is enough: mirrors stop sending the one before it.
  for (const n of [...back].filter(due)) announce(n, true).then((done) => { if (done) back.delete(n); });
  for (const n of h.mirrored().filter(due)) again(n);
}

async function announce(n, over = false) {
  sent.set(n, Date.now());
  try {
    return await engine.announce(n, over);
  } catch (e) {
    // In five minutes once more.
    sent.set(n, Date.now() - EVERY_MS + Math.min(EVERY_MS, 5 * 60_000));
    console.info('where:', e?.message || e);
    return null;
  }
}

/** A mirror: the owner's newest record, or the one kept from an earlier visit, goes out again. */
async function again(n) {
  sent.set(n, Date.now());
  const kept = await h.stored(n);
  if (kept) engine.keep_where(n, kept);
  try { await engine.find(n); } catch (e) { console.info('where:', e?.message || e); }
  const body = await announce(n);
  if (body?.length) h.store(n, body);
}

/** Where the owner of `n` says it is: `{ at, o }`, or null. */
async function find(n) {
  const had = asked.get(n);
  if (had && Date.now() - had.at < ASK_AGAIN_MS) return had.found;
  const j = await engine.find(n);
  const found = j ? JSON.parse(j) : null;
  asked.set(n, { at: Date.now(), found });
  return found;
}

/** `read(onions)` at the `known` addresses; if they have not answered after a while (or there are
 *  none), also at those the owner's record names. The first answer counts; without any, the error of
 *  the known ones. */
export async function readAnywhere(n, known, read) {
  let over = false;
  const main = known.length ? read(known) : Promise.reject(new Error('no address'));
  const side = (async () => {
    await Promise.race([main.catch(() => {}), new Promise((r) => setTimeout(r, PATIENCE_MS))]);
    if (over) throw new Error('not needed');
    const more = (await find(n))?.o.filter((o) => !known.includes(o)) || [];
    if (over || !more.length) throw new Error('no other address');
    return read(more);
  })();
  try {
    return await Promise.any([main, side]);
  } catch (e) {
    throw e.errors?.[0] || e;
  } finally {
    over = true;
  }
}
