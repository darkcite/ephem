// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright 2026 Anton (darkcite)
// "Your computer answers for you" (docs/P2P-CHAT.md §7.7, Tor mode). One device of a person, the
// *home* device, holds the identity's Tor address and so takes every call. Another one that is
// signed in to the same identity, the *away* device, links to it (crates/wasm/src/device.rs: an
// onion service and keys that only the identity's seed leads to), shows its 1:1 chats and acts in
// them through it. Without a home device, a device answers for itself, as ever.
//
// The home device describes each chat as it is on its screen: a head (names, state, timer) and
// items (messages and lines), each sent again whole when it changes. The away device keeps what it
// has the same. So nothing depends on having seen every change, and after a reconnect the home
// device just describes everything once more. What the user does on the away device is sent as a
// numbered command, kept until it was carried out. All of it lives in the memory of the two tabs.
import * as wake from './wake.js';
import * as files from './files.js';
import { L, Ln } from './i18n.js';

// Tunnel callback kinds (crates/wasm/src/tunnel.rs), DeviceLink's (device.rs).
const OPEN = 1, FRAME = 2, LOST = 3, DIAL = 4;
const UP = 1, DOWN = 2, DATA = 3, CLOSED = 4;
// What a record holds: the end of a JSON message, an earlier part of one, a piece of a file for
// the away device, a piece of one from it.
const JSON_END = 0, JSON_PART = 1, PIECE_DOWN = 2, PIECE_UP = 3;

const KEY = 'ephem-devices';
const WAIT_S = 45;                 // without the home device for this long, we answer ourselves
const TRIES = 3;                   // looks for a home device where none was ever seen
const LOOK_AGAIN_MS = 600_000;
const QUEUE = 200_000;             // bytes on their way before more is handed over
const PART_MAX = 4_000_000;        // the longest JSON message taken
const ITEMS = 30;                  // per message
const LAST_ITEMS = 300;            // of a chat, for a device that just came
const FORGET_S = 600;              // the home device drops a link that is down
const IDLE_MS = 120_000;           // nobody is at the home device
const FIRST_ID = 1000;             // chat ids of ours are below 256
const OFFLINE = -0x35;             // E_PEER_OFFLINE

let h;                             // what app.js provides (see `init`)
let who = '';                      // the identity (its lock name), '' = none that is saved
let set = {};                      // its settings on this device: home, alone, seen, sync
let role = '';                     // 'home' | 'away' | ''
let tunnel = null;
let base = 1;                      // every tunnel numbers its streams in a range of its own
let text = '';                     // what Settings says

const tab = [...crypto.getRandomValues(new Uint8Array(9))].map((b) => b.toString(36)).join('');
const enc = new TextEncoder();
const dec = new TextDecoder();
const later = (fn) => queueMicrotask(fn);
const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));

/** `host`: what this module uses of app.js (see the call there). */
export function init(host) {
  h = host;
  for (const e of ['pointerdown', 'pointermove', 'keydown']) {
    addEventListener(e, () => {
      const was = unattended();
      lastInput = Date.now();
      if (was) h.flushRead();
    }, { passive: true });
  }
}

// ---- settings and roles ----------------------------------------------------------------------

function load() {
  try { return JSON.parse(localStorage.getItem(KEY)) || {}; } catch { return {}; }
}

function store(patch) {
  Object.assign(set, patch);
  try { localStorage.setItem(KEY, JSON.stringify({ ...load(), [who]: set })); } catch { /* private mode: this tab only */ }
}

/** The identity of the tab may have changed. */
export function onIdentity() {
  const id = h.app.identity_label() ? h.app.lock_name() : '';
  if (id !== who) {
    stop();
    who = id;
    set = who ? load()[who] || {} : {};
    begin();
  }
  render();
}

/** Tor was asked to start, or the identity is known: whichever comes last. */
export function begin() {
  if (!who || role || !h.torStarted()) return;
  if (set.home) beHome();
  else if (!set.alone) look();
}

function stop() {
  role = '';
  for (const p of peers) p.link.close();
  peers = [];
  if (away) {
    away.link.close();
    away = null;
  }
  tunnel?.close();
  tunnel = null;
  for (const c of remotes.values()) h.drop(c);
  remotes.clear();
  left.clear();
  todo.clear();
  uploads.clear();
  wanted.clear();
  boot = '';
}

function open(home) {
  const seed = h.app.device_seed();
  try {
    // Streams of the page's other tunnels never meet these.
    tunnel = new h.mod.Tunnel(h.ch(), seed, home, base++ << 16, home ? atHome : atAway);
  } finally {
    seed.fill(0);
  }
}

/** Settings → “This device answers for me”. */
export async function setHome(on) {
  if (!on) {
    store({ home: false });
    stop();
    begin();
    return render();
  }
  // Two that answer would take turns at the address: look for another one first.
  if (role !== 'away') { stop(); look(); }
  const t = tunnel;
  text = L('Looking whether another device of yours answers already… this takes up to a minute.');
  render();
  for (let s = 0; s < WAIT_S * 2 && t === tunnel && !away?.up && !(h.torReady() && away?.tries > 2); s++) await sleep(1000);
  text = '';
  if (t !== tunnel) return render();
  if (away?.up) {
    h.error(L('Another device of yours answers already. Switch it off there first: only one can.'));
    return render();
  }
  store({ home: true });
  stop();
  h.app.tor_answer(true);
  beHome();
  render();
}

/** Settings → “Use my other device”. */
export function setAlone(alone) {
  store({ alone });
  if (role === 'home') return;
  stop();
  h.app.tor_answer(true);
  begin();
  render();
}

function render() {
  const $ = (id) => document.getElementById(id);
  if (!$('devices')) return;
  $('devices').hidden = !who;
  if (!text) $('c-home').checked = role === 'home';
  $('c-home').disabled = !!text;
  $('c-other').checked = !set.alone;
  $('c-other').disabled = role === 'home' || !!text;
  const n = peers.filter((p) => p.up).length;
  $('dev-state').textContent = text
    || (role === 'home' ? L`This device answers for you while this tab is open. ${n ? Ln(n, 'One other device of yours is connected to it.', '{0} other devices of yours are connected to it.') : L('No other device of yours is connected right now.')}`
      : away?.up ? L('Connected to your other device: it answers for you, and its chats are in your list.')
        : set.seen && away ? (away.hosting ? L('Your other device is not reachable. This device answers for itself; Ephem keeps looking.') : L('Looking for your other device…'))
          : L('No other device of yours answers. This one answers for itself.'));
}

/** Whether nobody is at this home device: what arrives must not count as read. */
let lastInput = Date.now();
export const unattended = () => role === 'home' && Date.now() - lastInput > IDLE_MS;

/** Every second. */
export function tick() {
  const hidden = document.hidden;
  if (role === 'home') {
    for (const p of [...peers]) {
      if (!p.link.tick(hidden)) tunnel.end(p.link.sid());
      p.down = p.up ? 0 : p.down + 1;
      if (p.down > FORGET_S) forget(p);
    }
    for (const c of h.chats().values()) touch(c);
  } else if (away) {
    const sid = away.link.sid();
    if (!away.link.tick(hidden)) tunnel.end(sid);
    if (away.up || !h.torReady()) return;
    // Counted here and not by the clock: a phone that slept has only just begun to look.
    away.down++;
    if (away.down === WAIT_S && !away.hosting) {
      h.app.tor_answer(true);
      away.hosting = away.took = true;
      render();
    }
  } else if (who && !set.alone && !hidden && Date.now() - lookedAt > LOOK_AGAIN_MS) look();
}

/** The page goes away: our other device connects again at once, not after a silence of 45 s. */
export function leave() {
  for (const p of peers) p.link.close();
  away?.link.close();
}

/** The page is back on screen, or the network changed. */
export function hurry() {
  tunnel?.hurry();
}

// ---- the link ----------------------------------------------------------------------------------

/** The end of a link here: what it sends, and what it has got of a message. */
function end(home, on) {
  const p = { link: null, up: false, down: 0, run: 0, out: [], pumping: false, parts: [], size: 0 };
  p.link = h.app.device_link(home, tunnel, (kind, n, bytes) => {
    // Rust is in the middle of a call: everything waits until it is done.
    if (kind === UP || kind === DOWN) {
      p.run++;
      p.out = [];
      p.parts = [];
      p.size = 0;
      p.up = kind === UP;
      p.down = 0;
      later(() => { on(p, kind); render(); });
    } else if (kind === DATA) {
      const b = bytes.slice(); // the one copy out of WebAssembly memory
      later(() => received(p, n, b, on));
    } else if (kind === CLOSED) {
      p.up = false;
      p.run++;
      later(() => { on(p, kind); render(); });
    }
  });
  return p;
}

function received(p, kind, b, on) {
  if (!p.up) return;
  if (kind === PIECE_DOWN || kind === PIECE_UP) return on(p, DATA, null, kind, b);
  p.parts.push(b);
  p.size += b.length;
  if (p.size > PART_MAX) return tunnel?.end(p.link.sid());
  if (kind === JSON_PART) return;
  const all = p.parts.length === 1 ? b : new Uint8Array(p.size);
  if (p.parts.length > 1) p.parts.reduce((at, x) => (all.set(x, at), at + x.length), 0);
  p.parts = [];
  p.size = 0;
  on(p, DATA, JSON.parse(dec.decode(all)));
}

function post(p, msg) {
  if (!p.up) return;
  const b = enc.encode(JSON.stringify(msg));
  const n = h.mod.device_chunk();
  for (let i = 0; i < b.length; i += n) p.out.push([i + n < b.length ? JSON_PART : JSON_END, b.subarray(i, i + n)]);
  pump(p);
}

async function pump(p) {
  if (p.pumping) return;
  p.pumping = true;
  await null; // never inside a call of Rust's
  while (p.up && p.out.length) {
    if (tunnel.queued(p.link.sid()) > QUEUE) {
      await sleep(50);
      continue;
    }
    if (p.link.send(...p.out[0]) !== 0) break;
    p.out.shift();
  }
  p.pumping = false;
}

/** Sends `blob` from `off` as pieces of file `id`, behind everything else. */
async function stream(p, kind, id, blob, off, going) {
  const run = p.run;
  const n = h.mod.device_chunk() - 8;
  while (off < blob.size && p.run === run && going()) {
    if (p.out.length > 4 || tunnel.queued(p.link.sid()) > QUEUE / 2) {
      await sleep(30);
      continue;
    }
    const data = new Uint8Array(await blob.slice(off, off + n).arrayBuffer());
    if (p.run !== run) return;
    const b = new Uint8Array(8 + data.length);
    const v = new DataView(b.buffer);
    v.setUint32(0, id, true);
    v.setUint32(4, off, true);
    b.set(data, 8);
    p.out.push([kind, b]);
    pump(p);
    off += data.length;
  }
}

// ---- contacts ----------------------------------------------------------------------------------

/** Our contacts, for the other device. */
const contacts = () => ({ t: 'contacts', now: Math.floor(Date.now() / 1000), tlv: h.b64u(h.app.export_contacts()), wake: wake.section() });

/** They changed here. */
export function contactsChanged() {
  for (const p of peers) post(p, contacts());
  if (away) post(away, contacts());
}

function takeContacts(msg) {
  // Added there before the last time we heard of it, and not here: it was removed here.
  const people = h.app.merge_contacts(h.unb64u(msg.tlv), set.sync || 0);
  const news = wake.merge(msg.wake) || people; // after the contacts: addresses of others are not kept
  store({ sync: msg.now });
  if (news) h.persist().then(h.contactsNew);
}

// ---- the home device ---------------------------------------------------------------------------

let peers = [];                    // one `end` per away device
const boots = tab;                 // tells this tab from the one before it
const serials = new WeakMap();     // Chat → its number on the away devices
let nextSerial = 1;
const dirty = new Map();           // Chat → keys of its changed items
let flushing = false;
const heard = new Map();           // tab of an away device → { last: its last command, files }

function beHome() {
  role = 'home';
  open(true);
}

function forget(p) {
  peers = peers.filter((x) => x !== p);
  p.link.close();
}

function atHome(kind, sid, data) {
  if (role !== 'home') return;
  if (kind === FRAME) {
    const p = peers.find((x) => x.link.sid() === sid);
    if (p) return p.link.frame(sid, data);
    // A new stream: one of the devices again, or a new one. (A new link may move the memory that
    // `data` looks at.)
    const first = data.slice();
    if (peers.some((x) => x.link.frame(sid, first))) return;
    const n = end(true, homeEvent);
    if (n.link.frame(sid, first)) peers.push(n);
    else tunnel.end(sid);
  } else if (kind === LOST) for (const p of peers) p.link.lost(sid);
}

function homeEvent(p, kind, msg, piece, bytes) {
  if (kind === CLOSED) return forget(p);
  if (kind !== DATA) return;
  if (piece) return upload(p, bytes);
  switch (msg.t) {
    case 'hello':
      p.dev = heard.get(msg.tab) || { last: 0, files: new Map() };
      heard.set(msg.tab, p.dev);
      p.heads = new Map();
      // It took the address meanwhile: it leads here again.
      if (msg.took) h.app.tor_answer(true);
      post(p, { t: 'home', boot: boots });
      post(p, contacts());
      for (const c of h.chats().values()) if (mirrored(c)) describe(p, c);
      post(p, { t: 'all', ids: [...p.heads.keys()] });
      break;
    case 'contacts':
      takeContacts(msg);
      break;
    case 'do':
      if (p.dev && msg.n > p.dev.last) {
        p.dev.last = msg.n;
        carryOut(p, msg);
      }
      post(p, { t: 'done', n: msg.n });
      break;
    case 'now': // not kept, so not numbered
      carryOut(p, msg);
      break;
  }
}

const mirrored = (c) => !c.room && !c.transferring && !c.over && (c.open || c.cardRequest);

function serial(c) {
  if (!serials.has(c)) serials.set(c, nextSerial++);
  return serials.get(c);
}

const chatOf = (id) => [...h.chats().values()].find((c) => serials.get(c) === id && mirrored(c));

/** Something of chat `c` may have changed: its head, and item `key` if given. */
export function touch(c, key) {
  if (role !== 'home' || !peers.length) return;
  if (!dirty.has(c)) dirty.set(c, new Set());
  if (key) dirty.get(c).add(key);
  if (flushing) return;
  flushing = true;
  setTimeout(flush, 30);
}

/** Chat `c` numbers its messages anew: it is described again. */
export function again(c) {
  for (const p of peers) p.heads?.delete(serials.get(c));
  touch(c);
}

/** Chat `c` ended here; `why` as its notice says it. */
export function over(c, why) {
  if (c.remote || !serials.has(c)) return;
  for (const p of peers) if (p.heads?.delete(serials.get(c))) post(p, { t: 'over', id: serials.get(c), why });
}

function flush() {
  flushing = false;
  const now = [...dirty];
  dirty.clear();
  for (const [c, keys] of now) {
    if (!h.chats().has(c.id) || !mirrored(c)) continue;
    let items = null;
    for (const p of peers) {
      if (!p.up || !p.heads) continue;
      const id = serial(c);
      if (!p.heads.has(id)) {
        describe(p, c);
        continue;
      }
      const head = headOf(c);
      const s = JSON.stringify(head);
      const msg = { t: 'chat', id };
      if (s !== p.heads.get(id)) {
        p.heads.set(id, s);
        msg.head = head;
      }
      items ||= [...keys].map((k) => itemOf(c, k));
      if (items.length) msg.items = items;
      if (msg.head || msg.items) post(p, msg);
    }
  }
}

/** All of chat `c`, for a device that does not know it yet, or not any more. */
function describe(p, c) {
  const id = serial(c);
  const head = headOf(c);
  p.heads.set(id, JSON.stringify(head));
  const all = h.itemKeys(c);
  const keys = all.slice(-LAST_ITEMS);
  post(p, { t: 'chat', id, head });
  for (let i = 0; i < keys.length; i += ITEMS) post(p, { t: 'chat', id, items: keys.slice(i, i + ITEMS).map((k) => itemOf(c, k)) });
  post(p, { t: 'chat', id, keys, more: all.length > keys.length });
}

function headOf(c) {
  const $ = (id) => c.$(id);
  return {
    me: c.myIdx, title: c.title, handle: $('peer').dataset.handle || '', peer: c.peerHex, nick: c.peerNick, label: c.label, cls: c.cls,
    state: $('peer-state').textContent, ttl: $('s-chat-ttl').value, ttlOff: $('s-chat-ttl').disabled,
    sas: $('sas').hidden ? null : [$('sas-digits').textContent, $('sas-emoji').textContent, $('sas-help').textContent, $('sas').classList.contains('optional')],
    ver: [$('verified').textContent, $('verified').className], ask: !!c.cardRequest, calling: c.calling,
    redial: !$('b-redial').hidden, read: c.readSent, at: c.at, imp: c.imp || '', knows: h.knows(c),
    files: h.A(c).takes_files(),
  };
}

/** Item `k` of chat `c` as the away device needs it; `gone` if there is none any more. */
function itemOf(c, k) {
  if (k[0] === 's') {
    const li = c.$('log').querySelector(`li[data-sys="${k}"]`);
    return li ? { k, line: li.textContent } : { k, gone: 1 };
  }
  const m = c.msgs.get(k);
  if (!m) return { k, gone: 1 };
  const f = m.file;
  return {
    k, text: m.text, ttl: m.ttl, level: m.level, reacts: [...m.reactions], reply: m.li.querySelector('.quote')?.dataset.ref,
    deleted: m.deleted ? m.body.textContent : undefined, edited: m.edited, old: m.old, cid: m.cid,
    file: f ? { name: f.name, size: f.size, photo: f.photo, voice: f.voice, w: f.w, h: f.h, note: m.mine ? files.note(c, m) : '', lost: f.state === 'gone' } : undefined,
  };
}

/** What the user did on the away device. */
function carryOut(p, cmd) {
  if (cmd.do === 'call') {
    const why = h.call(cmd.hex);
    if (why) post(p, { t: 'error', why });
    return;
  }
  const c = chatOf(cmd.id);
  if (!c) return cmd.cid && post(p, { t: 'refused', cid: cmd.cid, why: L('That chat has ended.') });
  const m = cmd.k ? c.msgs.get(cmd.k) : null;
  switch (cmd.do) {
    case 'say': {
      const r = h.say(c, cmd.text, ref(cmd.reply), cmd.cid);
      if (r) post(p, { t: 'refused', cid: cmd.cid, why: r });
      break;
    }
    case 'edit': if (m) h.edit(c, m, cmd.text); break;
    case 'delete': if (m) h.remove(c, m); break;
    case 'react': if (m) h.react(c, m, cmd.e); break;
    case 'ttl': h.ttl(c, cmd.v); break;
    case 'read': h.read(c, cmd.seq); break;
    case 'seen': if (m) h.A(c).seen(m.sender, m.seq); break;
    case 'shown': if (m) h.A(c).file_shown(m.sender, m.seq); break;
    case 'typing': h.A(c).typing(cmd.on); break;
    case 'save': h.saveContact(c); break;
    case 'sas': c.$('b-sas-ok').click(); break;
    case 'reject': c.$('b-sas-bad').click(); break;
    case 'redial': c.$('b-redial').click(); break;
    case 'leave': h.leave(c); break;
    case 'put': p.dev.files.set(cmd.cid, { c, f: cmd.f, reply: ref(cmd.reply), data: new Uint8Array(cmd.f.size), got: 0 }); break;
    case 'get': give(p, c, m, cmd); break;
    case 'stop': (p.stops ||= new Set()).add(cmd.r); break;
  }
}

const ref = (key) => {
  if (!key) return null;
  const [sender, seq] = key.split(':').map(Number);
  return { sender, seq };
};

/** The away device wants the content of `m`: loaded from the peer first if we do not have it. */
async function give(p, c, m, { r, off }) {
  const run = p.run;
  const blob = m ? await files.content(c, m) : null;
  if (p.run !== run) return;
  if (!blob) return post(p, { t: 'nofile', r });
  stream(p, PIECE_DOWN, r, blob, off, () => !p.stops?.has(r));
}

/** A piece of a file the user sends from the away device. */
function upload(p, b) {
  const v = new DataView(b.buffer, b.byteOffset);
  const [cid, off] = [v.getUint32(0, true), v.getUint32(4, true)];
  const u = p.dev?.files.get(cid);
  if (!u || off + b.length - 8 > u.data.length) return;
  if (off === 0) u.got = 0; // it starts again after a reconnect
  if (off !== u.got) return;
  u.data.set(b.subarray(8), off);
  u.got += b.length - 8;
  if (u.got < u.data.length) return;
  p.dev.files.delete(cid);
  if (!mirrored(u.c) || !h.chats().has(u.c.id) || !files.sendFor(u.c, u.f, u.data, u.reply, cid)) post(p, { t: 'refused', cid, why: L('The file could not be sent: the chat has ended, or is not connected.') });
}

// ---- the away device ---------------------------------------------------------------------------

let away = null;                   // its `end`, with `tries`, `hosting` (we answer ourselves), `took`
let lookedAt = 0;
let boot = '';                     // the home tab we know the chats of
let syncing = false;
const remotes = new Map();         // number of a chat at home → its Chat here
const left = new Set();            // chats the user left, until the home device knows
const todo = new Map();            // command number → command, until it was carried out
let nextCmd = 1;
const uploads = new Map();         // cid → { blob, li } of files on their way to the home device
const wanted = new Map();          // request → { c, key } of files on their way from it
let nextFile = 1;
/** Names a message on its way; other devices of ours name theirs too. */
const newCid = () => crypto.getRandomValues(new Uint32Array(1))[0];
let expected = '';                 // handle of a contact called from here

function look() {
  role = 'away';
  lookedAt = Date.now();
  open(false);
  away = end(false, awayEvent);
  away.tries = 0;
  // Where a home device was seen before, it is given the time to answer first.
  away.hosting = away.took = !set.seen;
  if (set.seen) {
    tunnel.be_patient();
    h.app.tor_answer(false);
  }
}

function atAway(kind, sid, data) {
  if (role !== 'away' || !away) return;
  if (kind === OPEN) away.link.open(sid);
  else if (kind === FRAME) away.link.frame(sid, data);
  else if (kind === LOST) away.link.lost(sid);
  else if (kind === DIAL) {
    away.tries = sid;
    if (sid > TRIES && !set.seen && !text) later(giveUp);
  }
}

/** No home device, and never was: Ephem looks again later. */
function giveUp() {
  if (away?.up || set.seen || role !== 'away') return;
  stop();
  lookedAt = Date.now();
  render();
}

function awayEvent(p, kind, msg, piece, bytes) {
  if (p !== away) return;
  if (kind === UP) {
    post(p, { t: 'hello', tab, took: p.took });
    p.took = false;
    post(p, contacts());
    for (const c of todo.values()) post(p, c);
    for (const [cid, u] of uploads) stream(p, PIECE_UP, cid, u.blob, 0, () => uploads.has(cid));
    for (const [r, { c, key }] of wanted) {
      const f = c.msgs.get(key)?.file;
      if (f?.state === 'loading') post(p, { t: 'now', do: 'get', id: c.serial, k: key, r, off: f.got });
      else wanted.delete(r);
    }
  } else if (kind === DOWN || kind === CLOSED) {
    for (const c of remotes.values()) unreachable(c);
    // The session gave up on a stream that is still open: the tunnel dials again once it ends.
    if (p.link.sid()) tunnel.end(p.link.sid());
    if (kind === CLOSED) {
      // A session that ended is not dialled again: a new one is.
      const { tries, hosting, took } = p;
      away = Object.assign(end(false, awayEvent), { tries, hosting, took });
    }
  } else if (piece) {
    const v = new DataView(bytes.buffer, bytes.byteOffset);
    const w = wanted.get(v.getUint32(0, true));
    if (!w) return;
    const m = w.c.msgs.get(w.key);
    files.piece(w.c, m, v.getUint32(4, true), bytes.subarray(8));
    if (m?.file?.state !== 'loading') wanted.delete(v.getUint32(0, true));
  } else fromHome(msg);
}

function unreachable(c) {
  h.status(c, L('computer not reachable'), 'bad');
  c.$('peer-state').textContent = L('What you write goes to your other device when it is back.');
}

function fromHome(msg) {
  switch (msg.t) {
    case 'home':
      if (!set.seen) {
        store({ seen: true });
        tunnel.be_patient();
      }
      if (away.hosting) h.app.tor_answer(false);
      away.hosting = false;
      if (boot && boot !== msg.boot) {
        // Its tab was reloaded: its chats ended, and what we had for them is void.
        for (const c of [...remotes.values()]) ended(c, L('Ephem was restarted on your other device, so the chat ended. Nothing was stored.'));
        todo.clear();
        uploads.clear();
      }
      boot = msg.boot;
      syncing = true;
      render();
      break;
    case 'contacts':
      takeContacts(msg);
      break;
    case 'chat':
      if (!left.has(msg.id)) show(msg);
      break;
    case 'all': {
      syncing = false;
      const ids = new Set(msg.ids);
      for (const [id, c] of [...remotes]) if (!ids.has(id)) ended(c, 'E_PEER_OFFLINE');
      for (const id of [...left]) if (!ids.has(id)) left.delete(id);
      break;
    }
    case 'over':
      left.delete(msg.id);
      if (remotes.has(msg.id)) ended(remotes.get(msg.id), msg.why);
      break;
    case 'done':
      todo.delete(msg.n);
      break;
    case 'refused':
      settle(msg.cid);
      h.error(msg.why);
      break;
    case 'nofile': {
      const w = wanted.get(msg.r);
      wanted.delete(msg.r);
      if (w) files.lost(w.c, w.c.msgs.get(w.key));
      break;
    }
    case 'error':
      h.error(msg.why);
      break;
  }
}

function ended(c, why) {
  remotes.delete(c.serial);
  h.ended(c, why);
}

/** Whether contacts are called through the home device, and the call, if so. */
export function call(r) {
  if (!away?.up) return false;
  expected = r.handle;
  command({ do: 'call', hex: r.hex });
  h.setStatus(L`calling ${r.name} from your other device`);
  return true;
}

function command(cmd) {
  const msg = { t: 'do', n: nextCmd++, ...cmd };
  todo.set(msg.n, msg);
  if (away) post(away, msg);
}

const now = (cmd) => { if (away) post(away, { t: 'now', ...cmd }); };

/** Message `cid` of ours arrived in the chat, or was refused: its waiting line goes. */
function settle(cid) {
  uploads.delete(cid);
  document.querySelector(`li[data-cid="${cid}"]`)?.remove();
  for (const c of remotes.values()) c.$('log').querySelector(`li[data-cid="${cid}"]`)?.remove();
}

/** The part of the Rust `App` that a chat of the home device needs here (`A(c)` in app.js). */
function acts(c) {
  const id = c.serial;
  const act = (cmd) => { command({ id, ...cmd }); return 0; };
  const key = (sender, seq) => `${sender}:${seq}`;
  return {
    say(text, reply) {
      const cid = newCid();
      h.waiting(c, cid, text);
      act({ do: 'say', cid, text, reply: reply && key(reply.sender, reply.seq) });
    },
    upload(f, blob, reply) {
      const cid = newCid();
      uploads.set(cid, { blob, f });
      h.waiting(c, cid, files.label(f));
      act({ do: 'put', cid, f, reply: reply && key(reply.sender, reply.seq) });
      if (away?.up) stream(away, PIECE_UP, cid, blob, 0, () => uploads.has(cid));
    },
    edit: (seq, n) => act({ do: 'edit', k: key(c.myIdx, seq), text: h.typed(n) }),
    delete: (sender, seq) => act({ do: 'delete', k: key(sender, seq) }),
    react: (sender, seq, n) => act({ do: 'react', k: key(sender, seq), e: h.typed(n) }),
    set_ttl: (v) => act({ do: 'ttl', v }),
    chat_ttl: () => Number(c.head.ttl),
    typing: (on) => now({ do: 'typing', id, on }),
    mark_read: (seq) => act({ do: 'read', seq }),
    seen: (sender, seq) => act({ do: 'seen', k: key(sender, seq) }),
    knows: () => c.head.knows,
    takes_files: () => c.head.files,
    peer_contact: () => {
      const r = h.contactRows().find((x) => x.hex === c.peerHex);
      return r ? `${r.flags}\t${r.nick}` : '';
    },
    impersonates: () => c.head.imp,
    save_contact: () => act({ do: 'save' }),
    confirm_sas: () => act({ do: 'sas' }),
    reject_sas: () => act({ do: 'reject' }),
    redial: () => now({ do: 'redial', id }),
    close() {
      remotes.delete(id);
      left.add(id);
      act({ do: 'leave' });
    },
    file_fetch(sender, seq, size, off) {
      if (!away?.up) return OFFLINE;
      const r = nextFile++;
      wanted.set(r, { c, key: key(sender, seq) });
      now({ do: 'get', id, k: key(sender, seq), r, off });
      return 0;
    },
    file_cancel(sender, seq) {
      for (const [r, w] of wanted) {
        if (w.c !== c || w.key !== key(sender, seq)) continue;
        wanted.delete(r);
        now({ do: 'stop', id, r });
      }
    },
    file_shown: (sender, seq) => act({ do: 'shown', k: key(sender, seq) }),
    diag: () => L('This chat runs on your other device.'),
    drop_path: () => 0,
  };
}

/** What the home device says about a chat. */
function show(msg) {
  let c = remotes.get(msg.id);
  if (!c) {
    if (!msg.head) return;
    c = h.create(FIRST_ID + msg.id);
    c.serial = msg.id;
    c.head = msg.head;
    c.remote = acts(c);
    remotes.set(msg.id, c);
    h.opened(c);
  }
  if (msg.head) head(c, msg.head);
  for (const it of msg.items || []) item(c, it);
  if (msg.keys) order(c, msg.keys, msg.more);
  h.unread(c, syncing || !msg.items);
  if (expected && expected === c.head.handle) {
    expected = '';
    h.display(c);
  }
}

function head(c, d) {
  c.head = d;
  const $ = (id) => c.$(id);
  c.myIdx = d.me;
  c.title = d.title;
  c.peerNick = d.nick;
  c.at = d.at;
  c.calling = d.calling;
  c.peerHex = d.peer || '';
  $('peer').dataset.handle = d.handle;
  if (!$('peer').textContent) $('peer').textContent = d.handle;
  $('peer-state').textContent = d.state;
  $('s-chat-ttl').value = d.ttl;
  $('s-chat-ttl').disabled = d.ttlOff;
  $('sas').hidden = !d.sas;
  if (d.sas) {
    [$('sas-digits').textContent, $('sas-emoji').textContent, $('sas-help').textContent] = d.sas;
    $('sas').classList.toggle('optional', d.sas[3]);
  }
  [$('verified').textContent, $('verified').className] = d.ver;
  $('b-redial').hidden = !d.redial;
  h.status(c, d.label, d.cls);
  h.asked(c, d.ask);
}

function item(c, it) {
  if (it.k[0] === 's') {
    let li = c.$('log').querySelector(`li[data-sys="${it.k}"]`);
    if (it.gone) return li?.remove();
    li ||= h.line(c, it.line);
    li.dataset.sys = it.k;
    li.textContent = it.line;
    return;
  }
  let m = c.msgs.get(it.k);
  if (it.gone) return m && h.expire(c, it.k);
  if (!m) {
    const { sender, seq } = ref(it.k);
    m = h.add(c, sender, seq, it.text, it.ttl, ref(it.reply));
    if (it.file) {
      const own = uploads.get(it.cid);
      if (own) files.kept(c, m, it.file, own.blob);
      else files.announced(c, m, it.file);
    }
    if (it.cid) settle(it.cid);
  }
  m.old = it.old;
  if (it.deleted !== undefined) {
    if (!m.deleted) h.deleted(c, it.k, it.deleted);
    return;
  }
  if (it.edited && m.text !== it.text) h.edited(c, m, it.text);
  if (it.level > m.level) h.level(m, it.level);
  if (JSON.stringify([...m.reactions]) !== JSON.stringify(it.reacts)) h.reacted(c, m, it.reacts);
  if (it.file && m.file) files.told(c, m, it.file);
}

/** After a description of the whole chat: exactly these items, in this order. `more`: there are
 *  older ones, which were not sent; those we have stay. */
function order(c, keys, more) {
  const log = c.$('log');
  const has = new Set(keys);
  const is = (li) => li.dataset.key || li.dataset.sys;
  let lis = [...log.children].filter((li) => !li.dataset.cid);
  const older = more ? lis.slice(0, Math.max(0, lis.findIndex((li) => has.has(is(li))))) : [];
  lis = lis.slice(older.length);
  for (const li of lis.filter((x) => !has.has(is(x)))) {
    if (li.dataset.key) h.expire(c, li.dataset.key);
    else li.remove();
  }
  lis = lis.filter((li) => has.has(is(li)));
  if (lis.every((li, i) => is(li) === keys[i])) return;
  const by = new Map(lis.map((li) => [is(li), li]));
  const sorted = keys.map((k) => by.get(k)).filter(Boolean);
  if (older.length) older.at(-1).after(...sorted);
  else log.prepend(...sorted);
}
