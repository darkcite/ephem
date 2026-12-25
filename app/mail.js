// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright 2026 Anton (darkcite)
// Messages for a contact who is away, left at public Nostr relays (docs/P2P-CHAT.md §34). Off by
// default; both people must have it on.
//
// In a chat each side hands the other a random key: the start of a chain only they know. When the
// other one is away, each message becomes a letter: sealed with a key of its own, signed as a
// stranger's event that expires after two weeks, and sent through Tor to every relay in HOSTS. The
// reader asks the relays for the strangers its chains name. A key is dropped once its letter was
// sent or shown, so nothing on either device opens it again.
import { L, Ln } from './i18n.js';
import * as slots from './slots.js';

const TLV_MAIL = 0x0a;               // this device's copy of the key file: { on, dev, rx, tx }
const MAIL = 0x17;                   // record type (crates/proto/src/frame.rs `rtype`)
const KIND = 8437;                   // event kind (crates/mail)
const lab = globalThis.ephemTorLab?.relays;
const HOSTS = lab?.hosts || (globalThis.ephemTorLab?.network ? [] : ['relay.damus.io', 'nos.lol', 'relay.primal.net', 'nostr.mom']);
const ROOT = lab ? Uint8Array.from(atob(lab.root), (x) => x.charCodeAt(0)) : new Uint8Array();
const MAX_SECTION = 8 * 1024;        // of the key file's 64 KiB; the oldest chains go first
const MAX_DEVICES = 4;               // of one contact
const DAY_MS = 24 * 3600_000;
const KEEP_MS = 14 * DAY_MS;         // a letter's life at the relays
const WRITE_MS = 45 * DAY_MS;        // a chain takes letters for this long after the chat…
const READ_MS = WRITE_MS + KEEP_MS;  // …and is looked at until the last of them is gone
const AWAY_MS = lab?.awayMs || 20_000; // unreachable for this long: away
const TICK_MS = lab ? 1000 : 5000;
const LOOK_MS = lab?.lookMs || 5 * 60_000;
const AGAIN_MS = lab ? 5000 : 60_000; // a relay that did not take a letter is asked again
const WINDOW = 16;                   // letters looked for past the last one read
const ROUNDS = 16;
const PAD = 64;                      // names asked for, in multiples of this
const ASK = 256;                     // names in one question
const enc = new TextEncoder();
const $ = (id) => document.getElementById(id);

let h = null;                        // what app.js lends us (init)
let who = '';                        // lock name of the signed-in identity
let state = { v: 2, rx: {}, tx: {} };      // rx: contact → [chain]: letters to us; tx: contact → { device: chain }
const inbox = new Map();             // contact → Map(place → letter found, not shown yet)
const skip = new Set();              // ids (their start) of letters that arrived in a chat after all
let looking = false;
let looked = 0;

const now = () => Date.now();
const uid = (n) => h.b64u(crypto.getRandomValues(new Uint8Array(n)));
/** What relays see as an event's time: up to an hour ago, so not when it was written. */
const when = () => Math.floor(now() / 1000) - Math.floor(Math.random() * 3600);
const on = () => !!who && !!state.on;

export function init(host) {
  h = host;
  $('c-mail').onchange = () => turn($('c-mail').checked);
  setInterval(tick, TICK_MS);
}

// ---- this device's section --------------------------------------------------------------------

const plain = (o) => (o && typeof o === 'object' && !Array.isArray(o) ? o : {});
function parse(text) {
  try {
    const s = plain(JSON.parse(text));
    // Keys to write with from before `v` 2 may be a stranger's who imitated a contact's handle.
    return { v: 2, on: s.on, dev: s.dev, rx: plain(s.rx), tx: s.v === 2 ? plain(s.tx) : {} };
  } catch {
    return { v: 2, rx: {}, tx: {} };
  }
}

/** Resolves once it is on the disk: no key is used, and none given away, before that. */
async function save() {
  const t = now();
  for (const [hex, list] of Object.entries(state.rx)) {
    state.rx[hex] = list.filter((e) => t - (e.end || t) < KEEP_MS && t - e.at < READ_MS);
    if (!state.rx[hex].length) delete state.rx[hex];
  }
  for (const [hex, devs] of Object.entries(state.tx)) {
    for (const [d, x] of Object.entries(devs)) if (t - x.at > WRITE_MS) delete devs[d];
    if (!Object.keys(devs).length) delete state.tx[hex];
  }
  let text = JSON.stringify(state);
  while (text.length > MAX_SECTION) {
    const old = [
      ...Object.entries(state.rx).flatMap(([hex, l]) => l.map((e) => [e.at, () => { l.splice(l.indexOf(e), 1); if (!l.length) delete state.rx[hex]; }])),
      ...Object.values(state.tx).flatMap((devs) => Object.entries(devs).map(([d, x]) => [x.at, () => { delete devs[d]; }])),
    ].sort((a, b) => a[0] - b[0])[0];
    old[1]();
    text = JSON.stringify(state);
  }
  h.app.set_section(TLV_MAIL, text);
  await h.persist(false);
}

/** The identity of the tab may have changed. */
export function onIdentity() {
  const id = h.app.identity_label() ? h.app.lock_name() : '';
  if (id !== who) {
    who = id;
    inbox.clear();
    skip.clear();
    looked = 0;
    state = parse(id ? h.app.section(TLV_MAIL) : '');
    say('');
  }
  $('c-mail').checked = on();
}

const say = (t) => { $('mail-state').textContent = t; };

async function turn(want) {
  const id = who;
  if (want && !(id && await slots.get(id))) {
    $('c-mail').checked = false;
    return say(L('Sign in with a saved identity that this device remembers first: the keys for these messages stay on this device.'));
  }
  if (id !== who) return;
  state = { v: 2, on: want, dev: state.dev || uid(6), rx: {}, tx: {} };
  inbox.clear();
  for (const c of h.chats().values()) c.mailMine = null;
  await save();
  h.changed();
  say(want ? L('On. It works with each contact after your next chat with them, if they have it on too.') : '');
  for (const c of h.chats().values()) if (c.open && !c.over) tell(c);
}

/** The device no longer remembers identity `id`: the keys have nowhere to be kept. */
export function forgotten(id) {
  if (id === who && state.on) turn(false).then(() => { $('c-mail').checked = false; });
}

// ---- keys, in the chat ------------------------------------------------------------------------

const rowOf = (c) => h.contactRows().find((r) => r.hex === c.peerHex);

/** Tells the saved contact of a connected 1:1 chat how to write to this device, and which messages
 *  they may also find at relays. */
export async function tell(c) {
  if (!who || state.on === undefined || c.room || c.remote || c.over || c.calling || c.transferring) return;
  const r = rowOf(c);
  if (!r) return;
  const left = [...c.msgs.values()].flatMap((m) => (m.left?.evs || []).map((e) => e.id.slice(0, 16)));
  if (state.on && !c.mailMine) {
    // A new chain for every chat: which of their devices this is, only their answer says, and two
    // of them must never write with one key.
    const e = { u: uid(4), k: uid(32), n: 0, at: now() };
    c.mailMine = { e, k: e.k };
    (state.rx[r.hex] ||= []).push(e);
    await save();
    if (c.over) return;
  }
  const note = (o) => h.A(c).send_note(MAIL, enc.encode(JSON.stringify(o)));
  note({ d: state.dev, k: state.on ? c.mailMine.k : undefined });
  while (left.length) note({ l: left.splice(0, 150) });
  keep(c);
}

/** The peer of `c` said how to write to its device, or which letters are in this chat too. */
export function heard(c, bytes) {
  let o;
  try { o = plain(JSON.parse(new TextDecoder().decode(bytes))); } catch { return; }
  if (Array.isArray(o.l)) taken(c, o.l.filter((x) => /^[0-9a-f]{16}$/.test(x)));
  if (typeof o.d !== 'string' || !/^[\w-]{8}$/.test(o.d)) return;
  c.mailTheirs = { d: o.d, k: typeof o.k === 'string' && /^[\w-]{43}$/.test(o.k) ? o.k : '' };
  keep(c);
}

/** `c`'s peer may just have become a contact. */
export function saved(c) {
  keep(c);
  tell(c);
}

function keep(c) {
  const t = c.mailTheirs, r = on() && t && rowOf(c);
  if (!r) return;
  const mine = c.mailMine?.e;
  let news = false;
  if (mine && mine.d !== t.d) {
    // That device writes with the new chain from now on.
    for (const e of state.rx[r.hex] || []) if (e.d === t.d && !e.end) e.end = now();
    mine.d = t.d;
    news = true;
  }
  if (!t.k) {
    if (state.tx[r.hex]?.[t.d]) {
      delete state.tx[r.hex][t.d];
      news = true;
    }
  } else if (c.mailKept !== t.k) { // after a reconnect it is the same: letters were written since
    c.mailKept = t.k;
    const devs = state.tx[r.hex] ||= {};
    devs[t.d] = { k: t.k, n: 0, at: now() };
    const old = Object.entries(devs).sort((a, b) => a[1].at - b[1].at);
    while (old.length > MAX_DEVICES) delete devs[old.shift()[0]];
    news = true;
  }
  if (news) save();
}

/** A contact was removed: neither side's letters are opened or written any more. */
export function removed(hex) {
  inbox.delete(hex);
  if (!state.rx[hex] && !state.tx[hex]) return;
  delete state.rx[hex];
  delete state.tx[hex];
  save();
}

// ---- leaving letters --------------------------------------------------------------------------

function tick() {
  if (!h.TOR || !on() || !h.torReady() || !HOSTS.length) return;
  for (const c of h.chats().values()) {
    if (c.over || c.room || c.remote || !c.open) continue;
    if (!c.calling && !c.lost) {
      c.mailDown = 0;
      tidy(c);
      continue;
    }
    c.mailDown ||= now();
    if (now() - c.mailDown >= AWAY_MS && !c.mailBusy) {
      c.mailBusy = true;
      leave(c).catch((e) => console.info('mail:', e?.message || e)).finally(() => { c.mailBusy = false; });
    }
  }
  if (now() - looked >= LOOK_MS) look();
}

/** Every message of `c` that waits becomes letters, one for each device of the contact. Files,
 *  voice messages and messages with a timer do not: they go in the chat. */
async function leave(c) {
  const hex = rowOf(c)?.hex, id = who;
  const devs = hex && state.tx[hex];
  if (!devs) return;
  let wrote = false;
  for (const m of c.msgs.values()) {
    if (!m.mine || m.level || m.file || m.ttl) continue;
    const text = m.deleted ? '' : m.text;
    if (m.left ? m.left.text === text : !text) continue;
    const at = Math.floor((now() - performance.now() + m.sentAt) / 1000);
    const evs = [];
    for (const [d, x] of Object.entries(devs)) {
      if (now() - x.at > WRITE_MS) continue;
      const before = m.left?.evs.find((e) => e.d === d);
      const key = h.unb64u(x.k), created = when();
      const [eid, json, next] = h.ch().mail_write(key.slice(), text, at, before ? before.root : -1, created);
      evs.push({ d, root: before ? before.root : x.n, id: eid, json, del: h.ch().mail_delete(key, 0, eid, created), todo: new Set(HOSTS) });
      x.k = h.b64u(next);
      x.n++;
    }
    m.left = { text, evs, hosts: new Set(), dead: (m.left?.evs || []).map((e) => e.del), next: 0 };
    wrote = true;
  }
  if (wrote) await save();
  const list = [...c.msgs.values()].filter((m) => m.left && m.left.next <= now() && m.left.evs.some((e) => e.todo.size));
  if (!list.length || id !== who) return;
  for (const m of list) m.left.next = now() + AGAIN_MS;
  const dead = list.flatMap((m) => m.left.dead.splice(0));
  await Promise.all(HOSTS.map(async (host) => {
    const evs = list.flatMap((m) => m.left.evs.filter((e) => e.todo.has(host)));
    const said = await ask(host, [...evs.map((e) => e.json), ...dead].map((j) => `["EVENT",${j}]`));
    for (const [what, eid, ok, why] of said || []) {
      const e = what === 'OK' && evs.find((x) => x.id === eid);
      if (!e) continue;
      if (!ok) console.info(`mail: ${host} refused a letter: ${why}`);
      if (ok || !/^(rate-limited|error)/.test(why)) e.todo.delete(host);
      if (ok) list.find((m) => m.left.evs.includes(e)).left.hosts.add(host);
    }
  }));
  if (c.over || !c.open) return;
  const most = Math.max(...list.map((m) => m.left.hosts.size));
  for (const m of list) if (m.left.hosts.size && !m.level && !m.deleted) {
    m.tick.textContent = '📮';
    m.tick.title = Ln(m.left.hosts.size, 'Waiting for them at {0} public relay', 'Waiting for them at {0} public relays');
  }
  if (most && !c.mailSaid) {
    c.mailSaid = true;
    h.line(c, L`${c.title} is away. Your messages marked 📮 wait for them at public relays, encrypted, for up to 14 days. You can close this tab.`);
  }
}

/** Whether message `m` reaches the contact without this tab. */
export const isLeft = (m) => !!m.left?.hosts.size && m.left.text === m.text;

/** What arrived in the chat after all is deleted at the relays. */
function tidy(c) {
  const done = [...c.msgs.values()].filter((m) => m.left && (m.level || m.deleted));
  if (!done.length) return;
  const dels = done.flatMap((m) => m.left.evs.map((e) => e.del));
  for (const m of done) m.left = null;
  forget(dels);
}

const forget = (dels) => Promise.all(HOSTS.map((host) => ask(host, dels.map((j) => `["EVENT",${j}]`))));

/** Says `messages` to `host`; what it answers, or null if it could not be reached. */
async function ask(host, messages) {
  if (!messages.length) return [];
  try {
    return (await h.ch().relay(host, messages, ROOT)).map((t) => {
      try {
        const a = JSON.parse(t);
        return Array.isArray(a) ? a : [];
      } catch {
        return [];
      }
    });
  } catch (e) {
    console.info(`mail: ${host}:`, e?.message || e);
    return null;
  }
}

// ---- finding letters --------------------------------------------------------------------------

/** Looks for new letters at every relay, now. */
export async function look() {
  if (looking || !on()) return;
  looking = true;
  looked = now();
  const id = who;
  try {
    let open = Object.entries(state.rx).flatMap(([hex, l]) => l.map((e) => ({ hex, e, k: e.k, n: e.n, from: 0 })));
    const answered = new Set();
    let fresh = [];
    for (let i = 0; i < ROUNDS && open.length && id === who; i++) {
      const found = await round(open, answered);
      if (id !== who) return;
      fresh = fresh.concat(found.filter(keepLetter));
      const more = new Set(found.map((x) => x.t));
      open = open.filter((t) => more.has(t));
      for (const t of open) t.from += WINDOW;
    }
    if (answered.size || Object.keys(state.rx).length) {
      const time = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
      say(L`Last look at ${time}: ${answered.size} of ${HOSTS.length} relays answered.`);
    }
    const hexes = new Set(fresh.filter((x) => !skip.has(x.id.slice(0, 16))).map((x) => x.t.hex));
    for (const hex of hexes) {
      const c = [...h.chats().values()].find((x) => x.open && !x.over && !x.room && !x.remote && rowOf(x)?.hex === hex);
      if (c) await deliver(c);
      else h.arrived(hex, count(hex));
    }
    if (hexes.size) h.changed();
  } finally {
    looking = false;
  }
}

/** One question to every relay about the next names of the chains in `open`: the letters found. */
async function round(open, answered) {
  const places = new Map();
  for (const t of open) {
    const k = h.ch().mail_advance(h.unb64u(t.k), t.from);
    h.ch().mail_names(k, WINDOW).split(',').forEach((name, i) => places.set(name, { t, i: t.from + i }));
  }
  const names = [...places.keys()];
  const extra = (PAD - (names.length % PAD)) % PAD;
  if (extra) names.push(...h.ch().mail_names(crypto.getRandomValues(new Uint8Array(32)), extra).split(','));
  names.sort(); // they are random: this mixes them
  const asked = [];
  for (let i = 0; i < names.length; i += ASK) asked.push(JSON.stringify(['REQ', `${i / ASK}`, { kinds: [KIND], authors: names.slice(i, i + ASK) }]));
  const found = [];
  await Promise.all(HOSTS.map(async (host) => {
    const said = await ask(host, asked);
    if (said?.some(([what]) => what === 'EOSE')) answered.add(host);
    for (const [what, , ev] of said || []) {
      const p = what === 'EVENT' && typeof ev?.content === 'string' && /^[0-9a-f]{64}$/.test(ev.id) && places.get(ev.pubkey);
      if (!p || p.done) continue;
      const l = h.ch().mail_open(h.unb64u(p.t.k), p.i, ev.content);
      if (!l) continue;
      p.done = true;
      found.push({ t: p.t, n: p.t.n + p.i, id: ev.id, at: l[0], r: l[1], text: l[2] });
    }
  }));
  return found;
}

/** Into the inbox; false if it was there, or shown meanwhile. */
function keepLetter(x) {
  if (x.n < x.t.e.n) return false;
  let box = inbox.get(x.t.hex);
  if (!box) inbox.set(x.t.hex, box = new Map());
  const place = `${x.t.e.u}:${x.n}`;
  if (box.has(place)) return false;
  box.set(place, x);
  return true;
}

/** How many letters of contact `hex` wait to be read. */
export function count(hex) {
  const last = new Map(); // message → its newest letter
  for (const x of inbox.get(hex)?.values() || []) if (!(last.get(rootOf(x))?.n > x.n)) last.set(rootOf(x), x);
  return [...last.values()].filter((x) => x.text && !skip.has(x.id.slice(0, 16))).length;
}

/** The message letter `x` is about: an edit or a deletion names the first letter of it. */
const rootOf = (x) => `${x.t.e.u}:${x.r >= 0 ? x.r : x.n}`;

/** Shows the letters of `c`'s contact in `c`, and drops their keys. */
export async function deliver(c) {
  const hex = rowOf(c)?.hex, box = inbox.get(hex);
  if (!box) return;
  inbox.delete(hex);
  c.letters ||= new Map();
  const list = [...box.values()].sort((a, b) => a.t.e.at - b.t.e.at || a.n - b.n);
  const dels = [];
  for (const e of new Set(list.map((x) => x.t.e))) {
    const mine = list.filter((x) => x.t.e === e);
    const end = mine.at(-1).n + 1;
    for (const x of mine) {
      dels.push(h.ch().mail_delete(h.unb64u(e.k), x.n - e.n, x.id, when()));
      const message = rootOf(x), id = x.id.slice(0, 16);
      c.letters.get(message)?.li.remove();
      c.letters.delete(message);
      if (x.text && !skip.has(id)) c.letters.set(message, { id, li: h.letter(c, x.text, x.at) });
    }
    // An edit or a deletion had what came before it for that message deleted at the relays.
    const there = new Set(mine.map((x) => x.n));
    let lost = 0;
    for (let n = e.n; n < end; n++) if (!there.has(n) && !mine.some((x) => x.r >= 0 && x.r <= n && n < x.n)) lost++;
    if (lost > 0) h.line(c, Ln(lost, '{0} message they left did not arrive: the relays no longer have it.', '{0} messages they left did not arrive: the relays no longer have them.'));
    e.k = h.b64u(h.ch().mail_advance(h.unb64u(e.k), end - e.n));
    e.n = end;
  }
  h.changed();
  await save();
  forget(dels);
}

/** The peer sends these messages in the chat: they are not shown twice. */
function taken(c, ids) {
  for (const id of ids) {
    skip.add(id);
    for (const [place, x] of c.letters || []) if (x.id === id) {
      x.li.remove();
      c.letters.delete(place);
    }
  }
}
