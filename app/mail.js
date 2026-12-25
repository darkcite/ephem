// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright 2026 Anton (darkcite)
// Messages for a contact who is away, left at public Nostr relays (docs/P2P-CHAT.md §34). Off by
// default; both people must have it on.
//
// In a chat each side hands the other a key (chains.js). When the other one is away, each message
// becomes a letter: sealed with a key of its own, signed as a stranger's event that expires after two
// weeks, and sent through Tor to every relay in HOSTS. The reader asks the relays for the strangers
// its chains name. A key is dropped once its letter was sent or shown, so nothing on either device
// opens it again.
import { Chains, noteOf } from './chains.js';
import { L, Ln } from './i18n.js';

const TLV_MAIL = 0x0a;               // this device's copy of the key file
const MAIL = 0x17;                   // record type (crates/proto/src/frame.rs `rtype`)
const KIND = 8437;                   // event kind (crates/mail)
const lab = globalThis.ephemTorLab?.relays;
export const HOSTS = lab?.hosts || (globalThis.ephemTorLab?.network ? [] : ['relay.damus.io', 'nos.lol', 'relay.primal.net', 'nostr.mom']);
export const ROOT = lab ? Uint8Array.from(atob(lab.root), (x) => x.charCodeAt(0)) : new Uint8Array();
const KEEP_MS = 14 * 24 * 3600_000;  // a letter's life at the relays
const AWAY_MS = lab?.awayMs || 20_000; // unreachable for this long: away
const TICK_MS = lab ? 1000 : 5000;
const LOOK_MS = lab?.lookMs || 5 * 60_000;
const AGAIN_MS = lab ? 5000 : 60_000; // a relay that did not take a letter is asked again
const WINDOW = 16;                   // letters looked for past the last one read
const ROUNDS = 16;
const PAD = 64;                      // names asked for, in multiples of this
const ASK = 256;                     // names in one question
const TRIES = 4;                     // events of one name that a relay may send
const MAX_NAMED = 1000;              // letters of one contact that also arrived in a chat
const MAX_DEAD = 500;                // letters a relay has still to delete

let h = null;                        // what app.js lends us (init)
const inbox = new Map();             // contact → Map(place → letter found, not shown yet)
const named = new Map();             // contact → { soon, done }: letters (starts of ids) whose messages arrive in a chat, or did
const dead = new Map(HOSTS.map((host) => [host, []])); // what each relay has still to be told to delete
let swept = 0;
let looking = false;
let looked = 0;

const now = () => Date.now();
/** What relays see as an event's time: up to an hour ago, so not when it was written. */
const when = () => Math.floor(now() / 1000) - Math.floor(Math.random() * 3600);

const keys = new Chains({
  tlv: TLV_MAIL, record: MAIL, field: 'mailKeys', box: 'c-mail', line: 'mail-state', keepMs: KEEP_MS,
  may: () => true,
  reset() {
    inbox.clear();
    named.clear();
    looked = 0;
  },
});
export const onIdentity = () => keys.onIdentity();
export const forgotten = (id) => keys.forgotten(id);
export const restarted = (c) => keys.restarted(c);
export const saved = (c) => keys.saved(c);

export function init(host) {
  h = host;
  keys.init(host);
  setInterval(tick, TICK_MS);
}

/** A contact was removed: neither side's letters are opened or written any more. Returns what
 *  undoes that. */
export function removed(hex) {
  const back = keys.removed(hex), all = [inbox, named].map((m) => [m, m.get(hex)]);
  for (const [m] of all) m.delete(hex);
  const { state } = keys;
  return () => {
    if (state !== keys.state) return;
    for (const [m, x] of all) if (x !== undefined && !m.has(hex)) m.set(hex, x);
    back();
  };
}

// ---- in the chat ------------------------------------------------------------------------------

/** The connection of `c` is up: how to write to this device, and which messages the peer may also
 *  find at relays, although they come in this chat now. */
export function tell(c) {
  keys.tell(c);
  name(c, [...c.msgs.values()].flatMap((m) => m.left?.all.map((e) => e.id) || []), true);
}

/** Tells the peer of these letters. `soon`: their messages are still to arrive. */
function name(c, ids, soon) {
  if (!keys.rowOf(c)) return;
  const l = ids.map((id) => id.slice(0, 16));
  while (l.length) keys.note(c, { l: l.splice(0, 150), s: soon ? 1 : undefined });
}

/** The peer of `c` said how to write to its device, or which letters are in this chat too. */
export function heard(c, bytes) {
  const o = noteOf(bytes);
  if (!o) return;
  if (Array.isArray(o.l) && keys.on() && keys.rowOf(c)) taken(c, o.l.filter((x) => /^[0-9a-f]{16}$/.test(x)), !!o.s);
  keys.heard(c, o);
}

/** The peer sends these messages in the chat: they are not shown twice. */
function taken(c, ids, soon) {
  const hex = c.peerHex;
  let n = named.get(hex);
  if (!n) named.set(hex, n = { soon: new Set(), done: new Set() });
  for (const id of ids) (soon ? n.soon : n.done).add(id);
  for (const set of [n.soon, n.done]) for (const id of set) {
    if (set.size <= MAX_NAMED) break;
    set.delete(id);
  }
  for (const [message, x] of c.letters || []) {
    if (n.done.has(x.id)) {
      x.li.remove();
      c.letters.delete(message);
    } else x.li.hidden = n.soon.has(x.id);
  }
  if (soon) return keys.renew(c);
  // What relays still have of these is found and deleted now, not by our next visit.
  looked = 0;
  if (inbox.has(hex)) deliver(c);
}

const live = (c) => c.open && !c.over && !c.room && !c.remote;
const up = (c) => live(c) && !c.lost && !c.calling;
const here = (hex) => [...h.chats().values()].some((c) => c.peerHex === hex && up(c));
const done = (x) => !!named.get(x.hex)?.done.has(x.id.slice(0, 16));
/** Its message is about to arrive in the chat, unless the connection drops first. */
const soon = (x) => !!named.get(x.hex)?.soon.has(x.id.slice(0, 16)) && !done(x) && here(x.hex);

// ---- leaving letters --------------------------------------------------------------------------

function tick() {
  if (!h.TOR || !keys.on() || !h.torReady() || !HOSTS.length) return;
  for (const c of h.chats().values()) {
    if (!live(c)) continue;
    if (up(c)) {
      c.mailDown = 0;
      if (!c.mailBusy) tidy(c);
      continue;
    }
    for (const x of c.letters?.values() || []) x.li.hidden = false;
    c.mailDown ||= now();
    if (now() - c.mailDown >= AWAY_MS && !c.mailBusy) {
      c.mailBusy = true;
      leave(c).catch((e) => console.info('mail:', e?.message || e)).finally(() => { c.mailBusy = false; });
    }
  }
  if (now() - looked >= LOOK_MS) look();
  if (now() - swept >= AGAIN_MS) sweep();
}

/** Every message of `c` that waits becomes letters, one for each device of the contact. Files,
 *  voice messages and messages with a timer do not: they go in the chat. */
async function leave(c) {
  const { state } = keys, devs = state.tx[c.peerHex];
  if (!devs || !keys.rowOf(c)) return;
  let wrote = false;
  for (const m of c.msgs.values()) {
    if (!m.mine || m.level || m.file || m.ttl) continue;
    const text = m.deleted ? '' : m.text;
    if (m.left ? m.left.text === text : !text) continue;
    const at = Math.floor((now() - performance.now() + m.sentAt) / 1000);
    const evs = [];
    for (const x of Object.values(devs)) {
      if (!keys.usable(x)) continue;
      const before = m.left?.evs.find((e) => e.x === x);
      const root = before ? before.root : x.n;
      const key = h.unb64u(x.k), created = when();
      const [id, json, next] = h.app.mail_write(key.slice(), text, at, before ? root : -1, created);
      evs.push({ x, root, id, json, del: h.app.mail_delete(key, 0, id, created), todo: new Set(HOSTS) });
      x.k = h.b64u(next);
      x.n++;
    }
    // What came before it for this message stays until the message arrived: a reader looks only so
    // far past the last letter it found.
    m.left = { text, evs, all: [...m.left?.all || [], ...evs], hosts: new Set(), next: 0 };
    wrote = true;
  }
  if ((wrote || keys.dirty) && !await keys.save()) return;
  const list = [...c.msgs.values()].filter((m) => m.left && m.left.next <= now() && m.left.evs.some((e) => e.todo.size));
  if (!list.length || state !== keys.state) return;
  for (const m of list) m.left.next = now() + AGAIN_MS;
  await Promise.all(HOSTS.map(async (host) => {
    const evs = list.flatMap((m) => m.left.evs.filter((e) => e.todo.has(host)));
    for (const [what, eid, ok, why] of await ask(host, evs.map((e) => e.json)) || []) {
      const e = what === 'OK' && evs.find((x) => x.id === eid);
      if (!e) continue;
      if (!ok) console.info(`mail: ${host} refused a letter: ${why}`);
      if (ok || !/^(rate-limited|error)/.test(why)) e.todo.delete(host);
      if (ok) list.find((m) => m.left?.evs.includes(e))?.left.hosts.add(host);
    }
  }));
  if (c.over || !c.open) return;
  const there = list.filter((m) => m.left?.hosts.size && !m.level && !m.deleted);
  for (const m of there) {
    m.tick.textContent = '📮';
    m.tick.title = Ln(m.left.hosts.size, 'Waiting for them at {0} public relay', 'Waiting for them at {0} public relays');
  }
  if (there.length && !c.mailSaid) {
    c.mailSaid = true;
    h.line(c, L`${c.title} is away. Your messages marked 📮 wait for them at public relays, encrypted, for up to 14 days. You can close this tab.`);
  }
}

/** Whether message `m` reaches the contact without this tab. */
export const isLeft = (m) => !!m.left?.hosts.size && m.left.text === m.text;

/** What arrived in the chat after all is deleted at the relays, and the peer told to pass over it. */
function tidy(c) {
  const all = [...c.msgs.values()].filter((m) => m.left && (m.level || m.deleted)).flatMap((m) => {
    const list = m.left.all;
    m.left = null;
    return list;
  });
  if (!all.length) return;
  name(c, all.map((e) => e.id), false);
  forget(all.map((e) => e.del));
}

/** Has every relay delete letters, one that cannot be reached now later. */
function forget(dels) {
  for (const list of dead.values()) {
    list.push(...dels);
    list.splice(0, list.length - MAX_DEAD);
  }
  sweep();
}

function sweep() {
  swept = now();
  for (const [host, list] of dead) {
    const dels = list.splice(0);
    if (dels.length) ask(host, dels).then((said) => { if (!said) list.unshift(...dels); });
  }
}

const event = (json) => `["EVENT",${json}]`;

/** Hands events to `host`; what it answers, or null if it could not be reached. */
const ask = (host, events) => talk(host, events.map(event));

async function talk(host, messages) {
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
  if (looking || !keys.on()) return;
  looking = true;
  looked = now();
  const { state } = keys;
  try {
    let open = Object.entries(state.rx).flatMap(([hex, l]) => l.map((e) => ({ hex, e, k: e.k, n: e.n, from: 0 })));
    const chains = open.length;
    const answered = new Set();
    const fresh = new Set(); // contacts
    for (let i = 0; i < ROUNDS && open.length; i++) {
      const found = await round(open, answered);
      if (state !== keys.state) return;
      for (const x of found) if (keepLetter(x)) fresh.add(x.hex);
      const more = new Set(found.map((x) => x.e));
      open = open.filter((t) => more.has(t.e));
      for (const t of open) t.from += WINDOW;
    }
    if (chains) {
      const time = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
      keys.say(L`Last look at ${time}: ${answered.size} of ${HOSTS.length} relays answered.`);
    }
    for (const hex of fresh) {
      await pass(hex);
      if (state !== keys.state) return;
      const c = [...h.chats().values()].find((x) => x.peerHex === hex && live(x));
      if (c) await deliver(c);
      else if (count(hex)) h.arrived(hex, count(hex));
    }
    if (fresh.size) h.changed();
  } finally {
    looking = false;
  }
}

/** One question to every relay about the next names of the chains in `open`: the letters found. */
async function round(open, answered) {
  const places = new Map();
  for (const t of open) {
    const k = h.app.mail_advance(h.unb64u(t.k), t.from);
    h.app.mail_names(k, WINDOW).split(',').forEach((name, i) => places.set(name, { t, i: t.from + i }));
  }
  const names = [...places.keys()];
  const extra = (PAD - (names.length % PAD)) % PAD;
  if (extra) names.push(...h.app.mail_names(crypto.getRandomValues(new Uint8Array(32)), extra).split(','));
  names.sort(); // they are random: this mixes them
  const asked = [];
  for (let i = 0; i < names.length; i += ASK) asked.push(JSON.stringify(['REQ', `${i / ASK}`, { kinds: [KIND], authors: names.slice(i, i + ASK) }]));
  const found = [];
  await Promise.all(HOSTS.map(async (host) => {
    const said = await talk(host, asked), tries = new Map();
    if (said?.some(([what]) => what === 'EOSE')) answered.add(host);
    for (const [what, , ev] of said || []) {
      const p = what === 'EVENT' && typeof ev?.content === 'string' && /^[0-9a-f]{64}$/.test(ev.id) && places.get(ev.pubkey);
      if (!p || p.done) continue;
      const n = (tries.get(p) || 0) + 1;
      if (n > TRIES) continue;
      tries.set(p, n);
      const l = h.app.mail_open(h.unb64u(p.t.k), p.i, ev.content);
      if (!l) continue;
      p.done = true;
      found.push({ hex: p.t.hex, e: p.t.e, n: p.t.n + p.i, id: ev.id, at: l[0], r: l[1], text: l[2] });
    }
  }));
  return found;
}

const placeOf = (x) => `${x.e.u}:${x.n}`;

/** Into the inbox; false if it was there, or shown meanwhile. */
function keepLetter(x) {
  if (x.n < x.e.n) return false;
  let box = inbox.get(x.hex);
  if (!box) inbox.set(x.hex, box = new Map());
  if (box.has(placeOf(x))) return false;
  box.set(placeOf(x), x);
  return true;
}

/** How many letters of contact `hex` wait to be read. */
export function count(hex) {
  const last = new Map(); // message → its newest letter
  for (const x of inbox.get(hex)?.values() || []) if (!(last.get(rootOf(x))?.n > x.n)) last.set(rootOf(x), x);
  return [...last.values()].filter((x) => x.text && !done(x) && !soon(x)).length;
}

/** The message letter `x` is about: an edit or a deletion names the first letter of it. */
const rootOf = (x) => `${x.e.u}:${x.r >= 0 ? x.r : x.n}`;

/** Letters `list` in the order they were written, by chain. */
function byChain(list) {
  const out = new Map();
  for (const x of [...list].sort((a, b) => a.e.at - b.e.at || a.n - b.n)) {
    if (!out.has(x.e)) out.set(x.e, []);
    out.get(x.e).push(x);
  }
  return out;
}

/** What makes relays delete letter `x`: only as long as its chain has not moved past it. */
const deletion = (x) => h.app.mail_delete(h.unb64u(x.e.k), x.n - x.e.n, x.id, when());

/** Chain `e` moves on to place `n`: the keys before it are gone. */
function moveTo(e, n) {
  e.k = keys.after(e.k, n - e.n);
  e.n = n;
}

/** Letters of `hex` whose messages arrived in a chat: passed over for good, also at our next visit,
 *  as long as nothing unread is before them. */
async function pass(hex) {
  const box = inbox.get(hex), dels = [];
  for (const [e, list] of byChain(box?.values() || [])) {
    let end = e.n;
    for (const x of list) {
      if (!done(x)) break;
      dels.push(deletion(x));
      box.delete(placeOf(x));
      end = x.n + 1;
    }
    if (end > e.n) moveTo(e, end);
  }
  if (box && !box.size) inbox.delete(hex);
  if (dels.length && await keys.save()) forget(dels);
}

/** Shows the letters of `c`'s contact in `c`, and drops their keys. */
export async function deliver(c) {
  const hex = c.peerHex, box = inbox.get(hex);
  // Some of these messages arrive in the chat at this moment: then `taken` calls again.
  if (!box || !keys.rowOf(c) || [...box.values()].some(soon)) return;
  inbox.delete(hex);
  c.letters ||= new Map();
  const dels = [];
  for (const [e, list] of byChain(box.values())) {
    const end = list.at(-1).n + 1;
    for (const x of list) {
      dels.push(deletion(x));
      const message = rootOf(x);
      c.letters.get(message)?.li.remove();
      c.letters.delete(message);
      if (x.text && !done(x)) c.letters.set(message, { id: x.id.slice(0, 16), li: h.letter(c, x.text, x.at) });
    }
    const there = new Set(list.map((x) => x.n));
    let lost = 0;
    // Those that a later one replaces are not missed.
    for (let n = e.n; n < end; n++) if (!there.has(n) && !list.some((x) => x.r >= 0 && x.r <= n && n < x.n)) lost++;
    if (lost > 0) h.line(c, Ln(lost, '{0} message they left did not arrive: the relays no longer have it.', '{0} messages they left did not arrive: the relays no longer have them.'));
    moveTo(e, end);
  }
  h.changed();
  if (await keys.save()) forget(dels);
}
