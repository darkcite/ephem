// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright 2026 Anton (darkcite)
// Direct mode: a saved contact is called without sending codes by hand (docs/P2P-CHAT.md §35).
// Off by default; both people must have it on.
//
// The invite and its answer, sealed with one-time keys swapped in an earlier direct chat
// (chains.js), go through public Nostr relays as short-lived events. Two things keep a relay from
// learning who calls whom, although it sees the addresses of everybody who connects:
//  - everyone listens to all calls there are and picks out their own, so no one names a contact;
//  - calls go to one half of the relays and answers to the other, so none sees both ends of a call.
import { Chains, noteOf } from './chains.js';
import { L } from './i18n.js';

const RING = 0x18;                   // record type (crates/proto/src/frame.rs `rtype`)
const TLV_RING = 0x0b;               // this device's copy of the key file
const KIND = 28437;                  // event kind (crates/mail `KIND_RING`): relays pass it on and forget it
const CALLS = ['wss://nos.lol', 'wss://relay.primal.net'];
const ANSWERS = ['wss://nostr.mom', 'wss://offchain.pub'];
const WINDOW = 32;                   // events we may have missed on one chain
const RING_MS = 45_000;              // a call rings for this long
const BACK_S = 120;                  // calls this old are still asked for (clocks differ, too)
const POST_MS = 10_000;
const FIRST_WAIT_MS = 5000;          // a relay that hangs up is tried again after this, doubling…
const LAST_WAIT_MS = 5 * 60_000;     // …up to this
const MAX_EVENT = 8 * 1024;
const MAX_BYTES = 4 * 1024 * 1024;   // from one relay in COUNT_MS; more is a flood: leave it alone for a while
const COUNT_MS = 10 * 60_000;
const FLOOD_WAIT_MS = 30 * 60_000;
const ALIVE_MS = 60_000;             // a relay is asked again after this; one that does not answer by the next time is gone
const $ = (id) => document.getElementById(id);

let h = null;                        // what app.js lends us (init)
const relays = new Map();            // url → Relay
const expected = new Map();          // name → what an event of that name is: { hex, e, i } on a chain of ours, { c, key } an answer
const names = new Map();             // key of a chain → its next names (each costs some computing)
const ringing = [];                  // calls to us, the first one on screen: { hex, name, key, code }
const posts = new Map();             // event id → resolve

const keys = new Chains({
  tlv: TLV_RING, record: RING, field: 'ringKeys', box: 'c-ring', line: 'ring-state', keepMs: 24 * 3600_000,
  // Only people who have seen each other's address already, and never from Tor mode: a relay must
  // not be able to tie a Tor identity to an address.
  may: (c) => !h.TOR && !c.viaTor,
  reset() {
    while (ringing.length) drop(ringing[0]);
    listen();
  },
  moved: () => listen(),
});

export const onIdentity = () => keys.onIdentity();
export const forgotten = (id) => keys.forgotten(id);
export const removed = (hex) => keys.removed(hex);
export const tell = (c) => keys.tell(c);
export const saved = (c) => keys.saved(c);
export function heard(c, bytes) {
  const o = noteOf(bytes);
  if (o) keys.heard(c, o);
}

export const restarted = (c) => keys.restarted(c);

export function init(host) {
  h = host;
  keys.init(host);
  $('b-ring-yes').onclick = () => answer(ringing[0]);
  $('b-ring-no').onclick = () => decline(ringing[0]);
  addEventListener('online', () => { for (const r of relays.values()) r.hurry(); });
}

// ---- the relays -------------------------------------------------------------------------------

class Relay {
  constructor(url) {
    this.url = url;
    this.wait = FIRST_WAIT_MS;
    this.timer = 0;
    this.pulse = 0;
    this.listens = false;            // it said that we get what comes
    this.asked = 0;                  // times it was asked since it last said so
    this.bytes = 0;
    this.since = Date.now();
    this.queue = [];                 // said before the connection was up
    this.open();
  }

  open() {
    this.timer = 0;
    const s = this.s = new WebSocket(this.url);
    s.onopen = () => {
      this.asked = 0;
      this.ask();
      for (const m of this.queue.splice(0)) s.send(m);
      clearInterval(this.pulse);
      this.pulse = setInterval(() => this.ask(), ALIVE_MS);
    };
    s.onmessage = (e) => { if (this.s === s) this.said(e.data); };
    s.onclose = () => { if (this.s === s) this.retry(); };
  }

  /** Asks for all calls. A connection can be dead without a word (sleep, a router): then nothing
   *  comes back, and there is a new one. */
  ask() {
    if (this.asked) return this.retry();
    this.asked++;
    this.s.send(JSON.stringify(['REQ', 'r', { kinds: [KIND], since: now() - BACK_S }]));
  }

  /** This connection is of no use: another one, later each time. */
  retry() {
    this.close(this.wait);
    this.wait = Math.min(this.wait * 2, LAST_WAIT_MS);
  }

  up() { return this.s?.readyState === WebSocket.OPEN; }

  /** Connects now, if it is waiting to. */
  hurry() {
    if (!this.timer) return;
    clearTimeout(this.timer);
    this.open();
  }

  close(wait = 0) {
    clearTimeout(this.timer);
    clearInterval(this.pulse);
    const s = this.s;
    this.s = null;
    this.timer = wait && setTimeout(() => this.open(), wait);
    this.listens = false;
    this.queue = [];                 // a call that comes minutes late helps nobody
    s?.close();
    state();
  }

  send(message) {
    if (this.up()) return this.s.send(message);
    this.queue.push(message);
    this.hurry();
  }

  said(data) {
    if (typeof data !== 'string') return;
    if (Date.now() - this.since > COUNT_MS) {
      this.since = Date.now();
      this.bytes = 0;
    }
    this.bytes += data.length;
    if (this.bytes > MAX_BYTES) {
      this.bytes = 0;
      return this.close(FLOOD_WAIT_MS);
    }
    if (data.length > MAX_EVENT) return;
    let m;
    try { m = JSON.parse(data); } catch { return; }
    if (!Array.isArray(m)) return;
    const [what, id, body] = m;
    if (id === 'r' && what === 'CLOSED') return this.retry();
    if (id === 'r' && what === 'EOSE') {
      // Still there a minute later: a good one.
      if (this.listens) this.wait = FIRST_WAIT_MS;
      this.listens = true;
      this.asked = 0;
      return state();
    }
    if (what === 'OK' && body === true) posts.get(id)?.();
    if (what !== 'EVENT' || typeof body?.content !== 'string') return;
    const place = expected.get(body.pubkey);
    if (place) take(body.pubkey, place, body.content);
  }
}

/** Listens as long as there is somebody who has our keys, an answer to wait for or something to be
 *  sent; otherwise no relay is told that this device exists. */
function listen() {
  for (const [name, p] of expected) if (p.e) expected.delete(name);
  if (keys.on() && !h.TOR) {
    for (const [hex, list] of Object.entries(keys.state.rx)) for (const e of list) if (e.d) {
      if (!names.has(e.k)) names.set(e.k, h.app.mail_names(h.unb64u(e.k), WINDOW).split(','));
      names.get(e.k).forEach((name, i) => expected.set(name, { hex, e, i }));
    }
  }
  const used = new Set([...expected.values()].map((p) => p.e?.k));
  for (const k of names.keys()) if (!used.has(k)) names.delete(k);
  if (expected.size || posts.size) {
    dial();
    return state();
  }
  if (!relays.size) return;
  for (const r of relays.values()) r.close();
  relays.clear();
  keys.say('');
}

function dial() {
  if (!relays.size) for (const url of [...CALLS, ...ANSWERS]) relays.set(url, new Relay(url));
}

function state() {
  if (!keys.on() || !relays.size) return;
  const up = [...relays.values()].filter((r) => r.listens).length;
  keys.say(L`Listening for calls: ${up} of ${relays.size} relays connected.`);
}

/** Hands an event to `urls`; whether one of them took it. */
async function post(urls, json) {
  const { id } = JSON.parse(json);
  const took = new Promise((ok) => {
    posts.set(id, () => ok(true));
    setTimeout(() => ok(false), POST_MS);
  });
  dial();
  for (const url of urls) relays.get(url).send(`["EVENT",${json}]`);
  const ok = await took;
  posts.delete(id);
  if (!posts.size) listen();
  return ok;
}

/** An event with a name we wait for. */
async function take(name, p, content) {
  const key = p.e ? keys.after(p.e.k, p.i) : p.key;
  const text = h.app.mail_open(h.unb64u(key), 0, content)?.[2];
  const o = text && noteOf(new TextEncoder().encode(text));
  if (!o) return;
  if (!p.e) {
    expected.delete(name);
    return answered(p.c, o, p.x);
  }
  const { hex, e, i } = p, { state } = keys;
  e.k = keys.after(key, 1);
  e.n += i + 1;
  const saved = await keys.save();
  const r = h.contactRows().find((x) => x.hex === hex);
  if (!saved || !r || state !== keys.state) return;
  if (o.x) return drop(ringing.find((x) => x.hex === hex));
  if (typeof o.c === 'string') rung({ hex, name: r.name, key: h.b64u(h.app.ring_reply(h.unb64u(key))), code: o.c });
}

const now = () => Math.floor(Date.now() / 1000);

// ---- calling ----------------------------------------------------------------------------------

const devices = (hex) => Object.values(keys.state.tx[hex] || {}).filter((x) => keys.usable(x));
/** After too many calls that this device did not answer, it would not find the next one. */
const heeds = (x) => x.n - (x.ok || 0) < WINDOW - 2;
/** The chains of contact `hex` that a call can go out on: one for each of their devices. */
const lines = (hex) => devices(hex).filter(heeds);

/** Whether contact `hex` can be called without a code. */
export const can = (hex) => !h.TOR && keys.on() && lines(hex).length > 0;

/** Whether one of their devices is no longer called, until a chat with it brings new keys. */
export const silent = (hex) => !h.TOR && keys.on() && !devices(hex).every(heeds);

/** Calls contact `r`: an invite as always, which `code` then sends by itself. */
export function call(r) {
  const open = [...h.chats().values()].find((c) => c.peerHex === r.hex && c.open && !c.over);
  if (open) return h.display(open);
  const c = h.invite();
  if (!c) return;
  c.ring = { hex: r.hex, name: r.name, out: true, names: [] };
  h.wait(c, r.name, L`Calling ${r.name}…`, L('Their Ephem must be open in direct mode, signed in, and they have to answer. You will both see each other’s IP address.'));
}

/** The core made code `num` for chat `c`: true if it goes out through the relays, not on screen. */
export function code(c, num, text) {
  const g = c.ring;
  if (!g || g.code || num !== (g.out ? 1 : 2)) return false;
  g.code = text;
  h.later(() => (g.out ? send(c, g) : reply(g.key, { c: text }).then((ok) => { if (!ok) fallback(c, g); }))
    .catch((e) => { console.warn(e); fallback(c, g); }));
  return true;
}

/** `o` on every chain of `g`'s contact, once the keys used are gone; whether a relay took it.
 *  `each(x)` first sees the chain, and nothing is sent unless it `still()` should. */
async function shout(g, o, each = () => {}, still = () => true) {
  const events = lines(g.hex).map((x) => {
    each(x);
    const [, json, next] = h.app.ring_write(h.unb64u(x.k), JSON.stringify(o), now());
    x.k = h.b64u(next);
    x.n++;
    return json;
  });
  if (!await keys.save() || !still()) return false;
  return (await Promise.all(events.map((json) => post(CALLS, json)))).some(Boolean);
}

async function send(c, g) {
  const sent = await shout(g, { c: g.code }, (x) => {
    const key = h.b64u(h.app.ring_reply(h.unb64u(x.k))), name = h.app.mail_names(h.unb64u(key), 1);
    expected.set(name, { key, c, x });
    g.names.push(name);
  }, () => c.ring === g && (g.handed = true));
  if (c.ring !== g) return;
  g.sent = sent;
  if (!sent) return fallback(c, g);
  g.timer = setTimeout(() => fallback(c, g), RING_MS);
}

/** Nobody answered, or no relay could be reached: the code is on screen, to be sent by hand. An
 *  answer that still comes is taken. */
function fallback(c, g) {
  if (c.ring !== g || g.shown || c.over) return;
  g.shown = true;
  h.show(c, g.out ? 1 : 2, g.code);
  h.error(!g.out ? L('Your answer could not be sent: no relay was reached. Send them this code instead.')
    : g.sent ? L`${g.name} did not answer. You can send them this code instead.`
      : L`${g.name} could not be called: no relay was reached. You can send them this code instead.`);
}

/** `x`: the chain of the device that answered. */
function answered(c, o, x) {
  const g = c.ring;
  if (!g || c.over || g.answered) return;
  x.ok = x.n;
  const yes = typeof o.c === 'string' && h.kindOf(o.c) === 2;
  // An answer that is of no use: another device may give a better one, or it goes on by hand.
  if (yes && h.apply(o.c) !== 0) return fallback(c, g);
  clearTimeout(g.timer);
  g.answered = true;
  // Their other devices stop ringing.
  if (lines(g.hex).length > 1) shout(g, { x: 1 });
  if (yes) return;
  h.close(c);
  h.error(L`${g.name} cannot chat right now.`);
}

/** The path of `c` is up (`peer`: whose it is), or the chat is over. */
export function done(c, peer = '') {
  const g = c.ring;
  if (!g) return;
  c.ring = null;
  clearTimeout(g.timer);
  for (const n of g.names || []) expected.delete(n);
  // Hung up while it may ring there, whether or not a relay has said so yet.
  if (!peer && g.handed && !g.answered) h.later(() => shout(g, { x: 1 }));
  else h.later(listen);
  // An invite says who made it, but only the connection proves it: it must be who called.
  if (peer && peer !== g.hex) h.later(() => {
    h.close(c);
    h.error(L`That was not ${g.name}: the connection was closed.`);
  });
}

// ---- being called -----------------------------------------------------------------------------

const reply = (key, o) => post(ANSWERS, h.app.ring_write(h.unb64u(key), JSON.stringify(o), now())[1]);

function rung(g) {
  if (h.kindOf(g.code) !== 1) return;
  // Both call each other: one call is enough, and the same one gives way on both sides.
  const mine = [...h.chats().values()].find((c) => c.ring?.out && c.ring.hex === g.hex && !c.over);
  if (mine) {
    if (mine.ring.code < g.code) return;
    h.close(mine);                   // …also at their other devices
    return answer(g);
  }
  // Also while we have a chat with them: theirs may be gone, or they call from another device.
  drop(ringing.find((x) => x.hex === g.hex));
  g.timer = setTimeout(() => drop(g), RING_MS);
  ringing.push(g);
  h.notify(L('Someone wants to chat with you'));
  draw();
}

function drop(g) {
  if (!g) return;
  clearTimeout(g.timer);
  ringing.splice(ringing.indexOf(g), 1);
  draw();
}

function draw() {
  $('ring-sheet').hidden = !ringing.length;
  if (ringing.length) $('ring-who').textContent = L`${ringing[0].name} wants to chat`;
}

function answer(g) {
  if (!g) return;
  if (ringing.includes(g)) drop(g);
  const c = h.answer(g.code);
  if (!c) return void reply(g.key, { no: 1 });
  c.ring = { hex: g.hex, name: g.name, key: g.key };
  h.wait(c, g.name, L`Connecting to ${g.name}…`, L('This usually takes a few seconds.'));
}

function decline(g) {
  if (!g) return;
  drop(g);
  reply(g.key, { no: 1 });
}
