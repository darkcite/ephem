// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright 2026 Anton (darkcite)
// Ephem UI glue. Rust (pkg/ephem_bg.wasm) owns every piece of protocol and chat state; this file
// renders the DOM and forwards input. Event contract: crates/wasm/src/lib.rs `ev` / `meta`.
// Re-entrancy rule: an ephemEvent handler never calls into `app` synchronously (use `later`).
// Tor mode (§28): tor.html (html data-mode="tor") loads the Tor build, pkg/ephem_tor*, instead;
// the direct page loads it only for its channel tabs (channels.js).
//
// Several chats at once (Appendix F.3): every event names its chat (meta CHAT); each chat has a
// `Chat` here (its state and its own copy of the chat views, #t-chat), and only the chat on
// screen is attached to the page. A call for a chat selects it first, in the same task:
// `A(c).send(…)` (network events may load another chat in Rust between two tasks).
import { L, LANGS, Ln, lang, setLang, translate } from './i18n.js';
import * as slots from './slots.js';
import * as bridges from './bridges.js';
import * as channels from './channels.js';
import * as boards from './boards.js';
import * as tunnel from './tunnel.js';
import * as files from './files.js';
import * as device from './device.js';
import * as wake from './wake.js';
import * as mail from './mail.js';
import * as ring from './ring.js';
import * as intro from './intro.js';
import * as lock from './lock.js';
import * as tips from './tips.js';
import * as sites from './sites.js';
import * as voice from './voice.js';
import * as call from './call.js';
import * as perf from './perf.js';
import { avatar, rowButton } from './ui.js';

document.documentElement.lang = lang;
translate(document.body);
if (lang !== 'en') document.querySelector('#about a[href="../guide.html"]').href = `../guide.${lang}.html`;

const TOR = document.documentElement.dataset.mode === 'tor';
let App, qr_svg_path, photo_info, audio_info, mod;

const EV = { CODE: 1, CONNECTED: 2, HELLO: 3, CHAT: 4, DELIVERED: 5, DEGRADED: 6, ALIVE: 7, PEER_HIDDEN: 8, CLOSED: 9, ERROR: 10,
  PROGRESS: 11, PATH: 12, SETTING: 13, EDITED: 14, DELETED: 15, EXPIRED: 16, READ: 17, TYPING: 18, SUSPENDED: 19,
  REACTION: 20, PEER_READY: 21, IDENTITY_SENT: 22, IDENTITY_RECEIVED: 23, ROOM: 24, ROOM_CLOSED: 25, TOR: 26, CARD: 27, REDIAL: 28,
  RESTARTED: 29, MISSED: 30, NO_PATH: 31, TUNNEL: 32, FILE: 33, FILE_GET: 34, FILE_DATA: 35, FILE_GONE: 36, WAKE: 37, CALL: 38, MAIL: 39, RING: 40, INTRO: 41 };
// Meta block offsets (crates/wasm/src/lib.rs `meta`).
const META = { TTL: 0, HAS_REPLY: 4, SENDER: 5, REPLY_SEQ: 8, RESUMED: 0, MEMBER: 16, CHAT: 17, SIZE: 20, OFFSET: 24, WIDTH: 24, HEIGHT: 26, KIND: 28, LEN: 32 };
const PENDING = 0xff;           // member index of a joiner the owner has not admitted yet
const OWNER = 0;
const ROLE = [L('owner'), L('member'), L('observer')];
const REACTIONS = ['👍', '❤️', '😂', '😮', '😢', '🙏'];
const FLAG_LAN = 1;
const FLAG_GROUP = 2;
const FLAG_TRANSFER = 4;
const FLAG_OBSERVER = 8;
const CONTACT_HAS_ONION = 2; // contact flags (crates/crypto/src/contacts.rs `cflags`)
const FRAG = { 1: 'i', 2: 'a', 3: 'r', 4: 'q', 5: 't', 6: 'k' };
const TTL_LABEL = { 5: L('5 seconds'), 30: L('30 seconds'), 60: L('1 minute'), 300: L('5 minutes'), 3600: L('1 hour'), 86400: L('1 day') };
const TTL_SHORT = { 5: '5s', 30: '30s', 60: '1m', 300: '5m', 3600: '1h', 86400: '1d' };
// ErrorCode values (§19) for negative return values.
const ERR = { 0x11: 'E_ROOM_FULL', 0x12: 'E_ROOM_DISPOSED', 0x13: 'E_NOT_OWNER', 0x23: 'E_DUPLICATE_SESSION', 0x24: 'E_NOT_A_CONTACT', 0x25: 'E_NOT_PROVED', 0x01: 'E_INVALID_INVITE', 0x02: 'E_EXPIRED_INVITE', 0x03: 'E_INVITE_CONSUMED', 0x04: 'E_ANSWER_MISMATCH', 0x10: 'E_INVALID_ROOM',
  0x20: 'E_AUTH_FAILED', 0x21: 'E_CRYPTO_FAILED', 0x22: 'E_SAS_REJECTED', 0x30: 'E_ICE_FAILED', 0x31: 'E_NO_DIRECT_PATH', 0x32: 'E_RELAY_REJECTED',
  0x35: 'E_PEER_OFFLINE', 0x36: 'E_TOR_UNAVAILABLE', 0x40: 'E_PROTOCOL_MISMATCH', 0x41: 'E_MESSAGE_TOO_LARGE', 0x42: 'E_BACKPRESSURE', 0x43: 'E_NOT_PERMITTED', 0x44: 'E_TOO_MANY_CHATS', 0x60: 'E_KEYFILE_INVALID' };
const MESSAGES = {
  E_INVALID_INVITE: L('This is not a valid Ephem code. Copy the whole link again.'),
  E_EXPIRED_INVITE: L('This code has expired. Ask for a new one.'),
  E_INVITE_CONSUMED: L('This invite was already answered. Each invite connects one person.'),
  E_ANSWER_MISMATCH: L('This answer does not belong to any invite open in this tab. Open it in the tab that created the invite.'),
  E_INVALID_ROOM: L('This reconnect code belongs to a chat that is not open here.'),
  E_AUTH_FAILED: L('This reconnect code was made by someone else, not by your peer.'),
  E_PROTOCOL_MISMATCH: L('You and your peer run different versions of Ephem. Both of you: reload the page and tap Update if it is offered, then try again.'),
  E_CRYPTO_FAILED: L('The encrypted handshake failed. The codes may have been altered.'),
  E_SAS_REJECTED: L('You reported that the safety codes differ. The chat was closed: the exchange may have been intercepted.'),
  E_NO_DIRECT_PATH: L('No direct path between you and your peer. Common causes: a VPN such as WARP, or a strict router or mobile network on either side. Try another network, LAN only on the same Wi-Fi, or your own relay server (Settings).'),
  E_ICE_FAILED: L('The direct connection was lost.'),
  E_TOR_UNAVAILABLE: L('Tor is not reachable from here (the Snowflake broker may be blocked on this network: try your own bridges in the settings). Tor mode never falls back to a direct connection.'),
  E_RELAY_REJECTED: L('The connection went through a relay server that neither of you entered. The chat was closed.'),
  E_PEER_OFFLINE: L('Your peer left the chat. Nothing was stored.'),
  E_MESSAGE_TOO_LARGE: L('Message too long (max 4096 bytes).'),
  E_BACKPRESSURE: L('Too many messages are waiting for your peer. Wait until they reconnect.'),
  E_NOT_PERMITTED: L('That is not possible right now.'),
  E_TOO_MANY_CHATS: L('This tab already holds 16 chats and rooms. Close one first.'),
  E_KEYFILE_INVALID: L('Wrong passphrase, or the key file is damaged.'),
  E_BROWSER_UNSUPPORTED: L('This browser does not support WebRTC data channels.'),
  E_DUPLICATE_SESSION: L('This identity is already open in another tab. Close it there first.'),
  E_NOT_PROVED: L('This could not be proved to be the person you know: their post-quantum signature is missing or wrong. Nothing was sent. If they use an older version of Ephem, ask them to update; otherwise somebody may be posing as them.'),
  E_NOT_A_CONTACT: L('That contact does not exist any more.'),
  E_ROOM_FULL: L('The room is full (16 people).'),
  E_ROOM_DISPOSED: L('The owner closed the room. Nothing was stored.'),
  E_NOT_OWNER: L('Only the room owner can do that.'),
};
// The same codes in Tor mode, where they mean something else.
const TOR_MESSAGES = {
  E_ICE_FAILED: L('Their Ephem did not take this connection. An invite: it was already used, cancelled or has expired; ask for a new one. A contact: they must be signed in with you in their contacts (adding someone works one way; send them your contact card or an invite). Both of you also need the current version of Ephem (tap Update if it is offered).'),
};
// In a room, a member's link to the owner ending means the room is gone for it.
const ROOM_MESSAGES = { E_PEER_OFFLINE: 'E_ROOM_DISPOSED', E_NOT_PERMITTED: L('You were removed from the room. Nothing was stored.') };

const $ = (id) => document.getElementById(id);
const dec = new TextDecoder();
/** Nobody can see what is on the page: another tab or program is in front, or the lock. */
const unseen = () => document.hidden || lock.locked();
const enc = new TextEncoder();
let wasm, app;
let metaPtr = 0;               // event side-channel block (never moves: boxed at start)
let scanStop = null;
let torReady = false;
let torStarted = false, torCustom = false; // Tor runs, on the user's own bridges
let torSince = 0; // when Tor was started
let torDown = false; // the last start failed; it is tried again
let lockHeld = null;           // { name, release, done }: the Web Lock of the saved identity in use (§7.2)
let leaving = false;           // a page change the user already agreed to: no second question
let updateWorker = null;

const later = (fn) => queueMicrotask(fn);
const mem = (ptr, len) => new Uint8Array(wasm.memory.buffer, ptr, len);
const text = (ptr, len) => dec.decode(mem(ptr, len));
const baseUrl = () => location.origin + location.pathname;
const keyOf = (sender, seq) => `${sender}:${seq}`;
const metaView = () => new DataView(wasm.memory.buffer, metaPtr, META.LEN);
const errName = (neg) => ERR[-neg] || L`error 0x${(-neg).toString(16)}`;
const b64u = (u8) => btoa(String.fromCharCode(...u8)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const unb64u = (s) => {
  s = s.trim().replace(/-/g, '+').replace(/_/g, '/');
  return Uint8Array.from(atob(s + '==='.slice((s.length + 3) % 4)), (c) => c.charCodeAt(0));
};

// ---- chats -----------------------------------------------------------------------------------
const chats = new Map();       // chat id → Chat, in order of creation
const gone = new Map();        // chat id → ms: closed here; late events for it are dropped
let shown = null;              // the Chat on screen, or null

class Chat {
  constructor(id) {
    this.id = id;
    this.root = $('t-chat').content.firstElementChild.cloneNode(true);
    this.root.dataset.chat = id;
    this.title = L('New chat');
    this.label = '';              // status chip
    this.cls = '';
    this.preview = '';            // last message (RAM only, like the chat)
    this.peerHex = '';            // 1:1: the peer's whole key; a handle alone can be imitated
    this.unread = 0;
    this.at = Date.now();         // last activity (list order)
    this.open = false;            // a chat view is live (connected at least once)
    this.over = false;            // ended: only its notice is left
    this.codeExpires = 0;         // ms, for the countdown of the code on screen
    this.composing = null;        // { mode: 'reply' | 'edit', sender, seq }
    this.readSent = 0;
    this.typingTimer = 0;
    this.pathText = '';
    this.relayed = new Set(); // whose path goes through a relay server (§9.6)
    this.lan = false;             // the invite was for the local network only
    this.lost = false;            // the path is gone; a reconnect may bring it back
    this.calling = false;         // a contact we call and have never reached: messages wait (§13.6)
    this.viaTor = null;           // a direct chat that goes on through Tor (§13.5): { dials }
    this.cardRequest = false;     // came through our contact card: ask first (§28.4)
    this.transferring = null;     // identity transfer (§7.6): 'receiver' | 'sender'
    this.xferDone = false;
    this.receivedBlob = null;     // the received key file, still passphrase-encrypted
    this.peerNick = '';           // what the peer calls itself (HELLO); never authentication
    this.myIdx = 0;               // our member index: messages are identified by (sender, seq)
    this.room = null;             // { owner, role, confirmed } while in a room (§14)
    this.names = new Map();       // room member index → display name
    this.handles = new Map();     // room member index → its handle, the part of the name nobody chooses
    this.deliveredBy = new Map(); // room member index → cumulative delivered seq of our messages
    this.removedByMe = new Set(); // owner: members just removed
    this.msgs = new Map();        // '<sender>:<seq>' → { li, body, tick, text, meta, sender, seq, mine }
    this.shelf = new Map();       // our files by message seq, given out by files.js
    this.tray = [];               // files chosen and not sent yet (files.js)
    this.visibleTheirs = new Set(); // messages of others on screen, not reported to Rust yet
    this.remote = null;           // a chat of our other device (device.js): what `A(c)` is for it
    this.lines = 0;               // lines of ours in the log so far (each has a number)
    wire(this);
  }

  $(id) {
    return this.root.querySelector(`#${id}`);
  }

  show(view) {
    for (const v of this.root.querySelectorAll('.chatroot > .view')) v.hidden = v.id !== view;
    if (this === shown) $('error').hidden = true;
  }

  status(label, cls = '') {
    this.label = label;
    this.cls = cls;
    if (this === shown) setStatus(label, cls);
    device.touch(this);
    renderList();
  }

  nameOf(idx) {
    return idx === this.myIdx ? L('You') : this.names.get(idx) || (this.room ? L`member ${idx}` : L('Peer'));
  }
}

/** `app` with chat `c` selected (for the call that follows, in the same task). */
function A(c) {
  device.touch(c);
  if (c.remote) return c.remote;
  app.select(c.id);
  return app;
}

/** The same, or null if Rust does not hold the chat any more. */
const held = (c) => c.remote || (app.select(c.id) ? app : null);

/** The Chat of `id`, created for a chat Rust just started (by the user, or an incoming dial). */
function ensureChat(id) {
  let c = chats.get(id);
  if (c) return c;
  const closed = gone.get(id);
  if (closed && Date.now() - closed < 10_000) return null;
  gone.delete(id);
  c = new Chat(id);
  chats.set(id, c);
  return c;
}

/** Puts chat `c` on screen (the Chats tab, pane = the chat). */
function display(c) {
  if (shown && shown !== c) shown.root.remove();
  shown = c;
  $('chat-slot').replaceChildren(c.root);
  c.unread = 0;
  setTab('chats');
  showPane('chat-slot');
  toBottom(); // the pane scrolls, not the chat: another page has moved it
  setStatus(c.label, c.cls);
  renderList();
  later(() => flushRead(c));
}

/** Whether chat `c` is what the user looks at (not Settings, another tab or a phone's list). */
const onScreen = (c) => c === shown && tab === 'chats' && paneOnScreen('chat-slot');

/** The chat's line in the list: its newest message as it is now (edited, deleted or expired). */
function renderPreview(c) {
  const m = c.msgs.get([...c.$('log').querySelectorAll('li[data-key]')].at(-1)?.dataset.key);
  c.preview = c.cardRequest ? L('Wants to connect') : !m ? '' : m.deleted ? m.body.textContent : `${m.mine ? L('You: ') : c.room ? c.nameOf(m.sender) + ': ' : ''}${m.text.slice(0, 60)}`;
  renderList();
}

/** What the chip says about Tor when no chat is on screen. */
const torChip = () => (torReady ? [L('Tor ready'), 'ok'] : torDown ? [L('Tor failed'), 'bad'] : [torStarted ? L('starting Tor') : L('Tor waits for bridges'), '']);
const TOR_WAITS = L('Tor waits for your own bridges: sign in with your identity, or set them in Settings → Tor connection.');

/** Back to the Chats home (new chat, identity, contacts, settings). */
function home() {
  if (shown) shown.root.remove();
  shown = null;
  setTab('chats');
  showPane('v-start');
  setStatus(...(TOR ? torChip() : [L('ready'), '']));
  renderIdentity();
  renderList();
}

/** Closes chat `c` for good (Rust wipes it) and drops its view. */
function closeChat(c) {
  call.drop(c);
  ring.done(c);
  intro.done(c);
  device.over(c, L('The chat was closed on your other device.'));
  files.clear(c);
  gone.set(c.id, Date.now());
  chats.delete(c.id);
  if (!c.over || !c.remote) later(() => { held(c)?.close(); tunnel.close(c.id); });
  if (shown === c) home();
  else renderList();
}

// ---- shell: tabs, lists, pane ------------------------------------------------------------------
let tab = 'chats';

function setTab(t) {
  tab = t;
  for (const b of document.querySelectorAll('.tabs [role=tab]')) b.setAttribute('aria-selected', String(b.dataset.tab === t));
  $('list-chats').hidden = t !== 'chats';
  $('list-follow').hidden = t !== 'follow';
  $('list-own').hidden = t !== 'own';
  $('list-settings').hidden = t !== 'settings';
}

/** The Settings tab (identity, contacts, connection, about), at section `id` if given. */
function openSettings(id) {
  setTab('settings');
  showPane('v-settings');
  // Phones: Settings has no list to go back to (its section list is the desktop sidebar).
  if (phone()) $('b-back').hidden = true;
  renderIdentity();
  if (id) $(id).scrollIntoView({ block: 'start' });
}

function showPane(id) {
  for (const v of document.querySelectorAll('#pane > .view')) v.hidden = v.id !== id;
  $('error').hidden = true;
  document.body.classList.add('pane-open');
  $('b-back').hidden = false;
}

/** The phone layout (one column: a tab's list, or a pane with Back). */
const phone = () => matchMedia('(max-width: 899px)').matches;

/** Whether one of these panes is what the user looks at. Work that ends in the background
 *  redraws a pane only then: it must not replace another one. */
const paneOnScreen = (...ids) => (!phone() || document.body.classList.contains('pane-open')) && ids.some((id) => !$(id).hidden);

/** Phone layout: back from the pane to the list. */
function backToList() {
  document.body.classList.remove('pane-open');
  $('b-back').hidden = true;
}

function setStatus(label, cls = '') {
  $('status').textContent = label;
  $('status').className = 'pill status ' + cls;
}

const explain = (name) => (TOR && !torStarted && name === 'E_TOR_UNAVAILABLE' && TOR_WAITS) || (TOR && TOR_MESSAGES[name]) || MESSAGES[name] || name;
function error(name) {
  // On a phone's list the pane is not on screen, and the message would not be either.
  const list = phone() && !document.body.classList.contains('pane-open');
  $(list ? 'side' : 'pane').prepend($('error'));
  $('error').textContent = explain(name);
  $('error').hidden = false;
  $('error').title = L('Tap to dismiss');
}

function renderList() {
  const ul = $('chats');
  ul.replaceChildren();
  let unread = 0;
  for (const c of [...chats.values()].sort((a, b) => b.at - a.at)) {
    unread += c.unread;
    const li = document.createElement('li');
    li.dataset.chat = c.id;
    li.className = (c === shown ? 'active ' : '') + (c.cls || '');
    li.innerHTML = '<span class="dot"></span><span class="grow"><b></b><span class="sub"></span></span>';
    li.querySelector('b').textContent = c.title + (c.verified ? ' ✔' : '') + (c.remote ? ' 💻' : '');
    if (c.remote) li.title = L('On your other device');
    li.querySelector('.sub').textContent = c.preview || c.label;
    avatar(li, c.title);
    if (c.unread) {
      const n = document.createElement('span');
      n.className = 'badge';
      n.textContent = String(c.unread);
      li.append(n);
    }
    rowButton(li, () => display(c));
    ul.append(li);
  }
  $('chats-empty').hidden = chats.size > 0;
  // A contact with an open chat is shown by the chat's row. Deferred: the list is redrawn from
  // event handlers, while Rust still holds its state (reading the contacts there would panic).
  later(renderContacts);
  $('badge-chats').hidden = !unread;
  $('badge-chats').textContent = String(unread);
}

// System notifications while in the background: never the message text (P7: it would stay in
// the OS notification store).
const notifyOn = () => { try { return localStorage.getItem('ephem-notify') === '1'; } catch { return false; } };
function notify(title) {
  if (!notifyOn() || !unseen() || !('Notification' in globalThis) || Notification.permission !== 'granted') return;
  // Through the service worker: Android has no `new Notification()`. `renotify`: a second message
  // rings again although it replaces the first notification.
  const o = { tag: 'ephem', renotify: true, silent: false, icon: 'icons/icon-192.png' };
  const plain = () => { try { new Notification(title, { tag: o.tag, silent: false }); } catch { /* not in this context */ } };
  if (!navigator.serviceWorker?.controller) return plain();
  navigator.serviceWorker.ready.then((r) => r.showNotification(title, o)).catch(plain);
}

// In-app notices (docs/P2P-CHAT.md F.6): something happened out of view (another chat, a
// followed channel). One notice per source (a burst of messages updates its count), at most 3
// on screen, gone after 6 s or on a tap, which opens the source. Never the message text: only
// who and how many, as for system notifications (P7 applies to the screen too).
const NOTICE_MS = 6000;
const MAX_NOTICES = 3;
const notices = new Map();           // key → { el, n, timer }
function notice(key, title, sub, open) {
  let x = notices.get(key);
  if (!x) {
    const el = document.createElement('div');
    el.className = 'notice';
    el.setAttribute('role', 'status');
    el.innerHTML = '<span class="grow"><b></b><span class="sub"></span></span><button class="ghost">×</button>';
    el.querySelector('button').setAttribute('aria-label', L('Close'));
    x = { el, n: 0, timer: 0 };
    notices.set(key, x);
    $('notices').prepend(el);
    while (notices.size > MAX_NOTICES) dropNotice(notices.keys().next().value);
  }
  x.n++;
  x.el.querySelector('b').textContent = title;
  x.el.querySelector('.sub').textContent = typeof sub === 'function' ? sub(x.n) : sub;
  x.el.onclick = (e) => { dropNotice(key); if (!e.target.closest('button')) open?.(); };
  clearTimeout(x.timer);
  x.timer = setTimeout(() => dropNotice(key), NOTICE_MS);
}
function dropNotice(key) {
  const x = notices.get(key);
  if (!x) return;
  clearTimeout(x.timer);
  x.el.remove();
  notices.delete(key);
}

/** Settings → About → Display details: what this device reports about the screen (layout bugs
 *  on phones differ per device and mode; these numbers say which). */
function renderDisplay() {
  const probe = (id) => {
    let el = document.getElementById(id);
    if (!el) { el = document.createElement('div'); el.id = id; document.body.append(el); }
    return el;
  };
  const cs = getComputedStyle(probe('safe-probe'));
  const h = (id) => Math.round(probe(id).getBoundingClientRect().height);
  const r = (sel) => { const e = document.querySelector(sel); if (!e) return '-'; const b = e.getBoundingClientRect(); return `${Math.round(b.top)}–${Math.round(b.bottom)}`; };
  const vv = window.visualViewport;
  $('disp-text').textContent = [
    `build            ${document.querySelector('meta[name="ephem-build"]')?.content}`,
    `mode             ${navigator.standalone ? 'home screen app' : matchMedia('(display-mode: standalone)').matches ? 'standalone' : 'browser'}`,
    `screen           ${screen.width} × ${screen.height} @${devicePixelRatio}`,
    `inner            ${innerWidth} × ${innerHeight}; outer ${outerWidth} × ${outerHeight}`,
    `visualViewport   ${vv ? `${Math.round(vv.width)} × ${Math.round(vv.height)} at ${Math.round(vv.offsetTop)}, scale ${vv.scale}` : '-'}`,
    `100dvh/vh/lvh    ${h('dvh-probe')} / ${h('vh-probe')} / ${h('lvh-probe')}`,
    `safe area t/b    ${cs.paddingTop} / ${cs.paddingBottom}`,
    `html / body      ${Math.round(document.documentElement.getBoundingClientRect().height)} / ${r('body')}`,
    `header / tabs    ${r('.bar')} / ${r('.tabs')}`,
    `scrollY          ${scrollY}; body.kbd ${document.body.classList.contains('kbd')}`,
  ].join('\n');
}

function renderCodeBox(box, kind, code) {
  const link = `${baseUrl()}#${FRAG[kind]}=${code}`;
  box.querySelector('.qr').innerHTML = qr_svg_path(link);
  box.querySelector('.link').value = link;
  box.querySelector('.share').hidden = !navigator.share;
  box.hidden = false;
}

function renderExposure(c) {
  if (TOR) return; // nobody sees an address
  const lines = [...new Set(A(c).exposure().trim().split('\n').filter(Boolean))]; // one IP may appear with several ports
  const pretty = lines.map((l) => (l.startsWith('v6') ? 'IPv6 ' : 'IPv4 ') + l.slice(3));
  const box = c.$('exposure');
  box.querySelector('.addrs').textContent = pretty.length ? pretty.join('\n') : L('No public address in this code (LAN only, or STUN was unreachable).');
  box.querySelector('.v6warn').hidden = !(lines.some((l) => l.startsWith('v4')) && lines.some((l) => l.startsWith('v6')));
  box.hidden = false;
  c.$('diag-exposure').textContent = pretty.length ? pretty.join(', ') : L('no public address');
}

// ---- messages ------------------------------------------------------------------------------
// The pane scrolls (the page never does; the composer is sticky): follow new messages only if the
// reader is at the bottom.
const atBottom = () => { const p = $('pane'); return p.scrollTop + p.clientHeight >= p.scrollHeight - 160; };
const toBottom = () => { const p = $('pane'); p.scrollTop = p.scrollHeight; };

/** The frame follows the visible viewport (Appendix F.3.1). On an iPhone the on-screen keyboard
 *  covers the bottom of the page and iOS scrolls the whole page up to show the focused field,
 *  pushing the header off-screen and leaving the tab bar floating over the keyboard. Instead the
 *  frame shrinks to the area above the keyboard (--vvh), the page is held at the top, and the
 *  tab bar is hidden while typing (body.kbd), so the composer sits right on the keyboard. */
function fitViewport() {
  const vv = window.visualViewport;
  if (!vv) return;
  const follow = atBottom();
  const field = document.activeElement?.matches?.('textarea, input:not([type=button]):not([type=checkbox]):not([type=radio]), select');
  const kbd = !!field && phone() && window.innerHeight - vv.height > 120;
  // Only while the keyboard is up: otherwise the frame is 100dvh. (An iPhone Home Screen app
  // reports a visual viewport shorter than the screen, which left a strip under the tab bar.)
  if (kbd) document.documentElement.style.setProperty('--vvh', `${Math.round(vv.height)}px`);
  else document.documentElement.style.removeProperty('--vvh');
  document.body.classList.toggle('kbd', kbd);
  // Only with the keyboard: iOS then slides the page up to show the field.
  if (kbd && (window.scrollY || vv.offsetTop)) window.scrollTo(0, 0);
  if (follow || (kbd && document.activeElement.closest('.composer'))) toBottom();
}
// Installed as a Home Screen app, iOS may give the page less than the screen (a strip at the
// bottom that the page cannot paint, as tall as the status bar): the tab bar then drops its room
// for the home indicator (app.css html.short-view).
function markShortView() {
  const standalone = navigator.standalone === true || matchMedia('(display-mode: standalone)').matches;
  const full = innerHeight >= innerWidth ? Math.max(screen.width, screen.height) : Math.min(screen.width, screen.height);
  const gap = full - innerHeight;
  document.documentElement.classList.toggle('short-view', standalone && gap >= 20 && gap <= 80);
}
markShortView();
addEventListener('resize', markShortView);
if (window.visualViewport) {
  visualViewport.addEventListener('resize', fitViewport);
  visualViewport.addEventListener('scroll', fitViewport);
  document.addEventListener('focusin', () => setTimeout(fitViewport, 50));
  document.addEventListener('focusout', () => setTimeout(fitViewport, 50));
}

function sysLine(c, t) {
  const follow = c === shown && atBottom();
  const li = document.createElement('li');
  li.className = 'sys';
  li.textContent = t;
  li.dataset.sys = `s${++c.lines}`;
  c.$('log').append(li);
  if (follow) toBottom();
  device.touch(c, li.dataset.sys);
  return li;
}

function quoteText(c, sender, seq) {
  const m = c.msgs.get(keyOf(sender, seq));
  if (!m || m.deleted) return L('Message unavailable');
  return `${c.nameOf(sender)}: ${m.text.slice(0, 80)}`;
}

const ttlLabel = (ttl) => (ttl ? `⏱ ${TTL_SHORT[ttl] || ttl + 's'}` : '');

function addMessage(c, sender, seq, body, ttl, reply) {
  const mine = sender === c.myIdx;
  const li = document.createElement('li');
  li.className = mine ? 'me' : 'them';
  li.dataset.key = keyOf(sender, seq);
  li.tabIndex = 0; // Enter opens its menu (see `wire`)
  if (c.room && !mine) {
    const who = document.createElement('span');
    who.className = 'who';
    who.textContent = c.nameOf(sender);
    li.append(who);
  }
  if (reply) {
    const q = document.createElement('span');
    q.className = 'quote';
    q.dataset.ref = keyOf(reply.sender, reply.seq);
    q.textContent = quoteText(c, reply.sender, reply.seq);
    li.append(q);
  }
  const b = document.createElement('span');
  b.className = 'body';
  b.textContent = body;
  li.append(b);
  const meta = document.createElement('span');
  meta.className = 'meta';
  meta.textContent = ttlLabel(ttl);
  li.append(meta);
  let tick = null;
  if (mine) {
    tick = document.createElement('span');
    tick.className = 'tick';
    sending(tick);
    li.append(tick);
  }
  const reacts = document.createElement('span');
  reacts.className = 'reacts';
  li.append(reacts);
  const m = { li, body: b, tick, meta, reacts, text: body, sender, mine, seq, ttl, deleted: false, level: 0, reactions: new Map(), sentAt: mine ? performance.now() : 0 };
  c.msgs.set(li.dataset.key, m);
  const follow = c === shown && (mine || atBottom());
  c.$('log').append(li);
  if (follow) toBottom();
  // 1:1: read receipts and self-destruct. Rooms have no receipts, but a timer starts when the
  // message was seen there too (§11.7).
  if (!mine && (!c.room || ttl)) io.observe(li);
  if (mine && c.room) roomTick(c, m);
  c.at = Date.now();
  if (!mine && !c.remote && (!onScreen(c) || unseen())) {
    if (!onScreen(c)) {
      c.unread++;
      noticeMessage(c, c.room ? L`${c.nameOf(sender)} in ${c.title}` : c.title);
    }
    notify(L`New message in Ephem${c.room ? L(' (room)') : ''}`);
  }
  device.touch(c, li.dataset.key);
  renderPreview(c);
  return m;
}

const noticeMessage = (c, title) => notice(`chat:${c.id}`, title, (n) => Ln(n, 'New message', '{0} new messages'), () => display(c));

/** A chat of our other device: what was read neither there nor here is unread. `quiet`: it was
 *  only described to us, so nobody has to be told of each message. */
function countUnread(c, quiet) {
  const was = c.unread;
  c.readSent = Math.max(c.readSent, c.head.read);
  c.unread = onScreen(c) ? 0 : [...c.msgs.values()].filter((m) => !m.mine && !m.old && !m.deleted && m.seq > c.readSent).length;
  if (c.unread > was) {
    if (!quiet) noticeMessage(c, c.title);
    notify(L('New message in Ephem'));
  }
  renderPreview(c);
}

// Room delivery: "✓ k/N", N = the other members now in the room (§14.3).
function roomTick(c, m) {
  const others = [...c.names.keys()].filter((i) => i !== c.myIdx);
  const k = others.filter((i) => (c.deliveredBy.get(i) || 0) >= m.seq).length;
  m.tick.textContent = others.length ? `✓ ${k}/${others.length}` : '🕓';
  m.tick.title = others.length ? L`Delivered to ${k} of ${others.length}` : L('Nobody else in the room yet');
  m.tick.classList.toggle('ok', others.length > 0 && k === others.length);
}

function setTick(c, upto, level) {
  for (const m of c.msgs.values()) {
    if (!m.mine || m.seq > upto || m.level >= level || m.deleted) continue;
    if (level === 1 && m.level === 0 && m.sentAt) perf.delivered(c, performance.now() - m.sentAt);
    setLevel(m, level);
    device.touch(c, m.li.dataset.key);
  }
}

function setLevel(m, level) {
  m.level = level;
  m.tick.textContent = level === 1 ? '✓' : '✓✓';
  m.tick.title = level === 1 ? L('Delivered') : L('Read');
  m.tick.classList.add('ok');
}

// Re-renders every quote of message `key` (after an edit, a delete or an expiry).
function refreshQuotes(c, key) {
  const [sender, seq] = key.split(':').map(Number);
  for (const q of c.root.querySelectorAll(`.quote[data-ref="${key}"]`)) q.textContent = quoteText(c, sender, seq);
}

function markDeleted(c, key, label) {
  const m = c.msgs.get(key);
  if (!m) return;
  m.deleted = true;
  m.text = '';
  files.forget(c, m, false);
  m.li.classList.add('deleted');
  m.body.textContent = label;
  m.meta.textContent = '';
  forgetText(c, m);
}

/** Message `m` has no text any more: neither has its menu, its quotes, the reply bar or the list. */
function forgetText(c, m) {
  for (const x of m.li.querySelectorAll('.acts, .picker')) x.remove();
  if (c.composing?.sender === m.sender && c.composing.seq === m.seq) stopComposing(c);
  refreshQuotes(c, m.li.dataset.key);
  device.touch(c, m.li.dataset.key);
  renderPreview(c);
}

/** Message `m` was edited, by us or by its sender. */
function sending(tick) {
  tick.textContent = '🕓';
  tick.title = L('Pending');
}

function setEdited(c, m, t) {
  m.text = m.body.textContent = t;
  m.edited = true;
  if (m.left && !mail.isLeft(m)) sending(m.tick); // the relays have the text before it
  m.meta.textContent = L`${ttlLabel(m.ttl)} edited`.trim();
  refreshQuotes(c, m.li.dataset.key);
  device.touch(c, m.li.dataset.key);
  renderPreview(c);
}

function removeMessage(c, key) {
  const m = c.msgs.get(key);
  if (!m) return;
  io.unobserve(m.li);
  c.visibleTheirs.delete(m);
  files.forget(c, m, true);
  m.li.remove();
  c.msgs.delete(key);
  forgetText(c, m);
  device.touch(c, key);
}

function toggleActions(c, m) {
  const old = m.li.querySelector('.acts');
  for (const a of c.root.querySelectorAll('.log .acts, .log .picker')) a.remove();
  if (old || m.deleted) return;
  const acts = document.createElement('div');
  acts.className = 'acts';
  const add = (label, fn) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.textContent = label;
    b.onclick = (e) => { e.stopPropagation(); acts.remove(); fn(); };
    acts.append(b);
  };
  const observer = c.room?.role === 2;
  // `old`: the peer restarted since and does not have the message any more.
  if (!observer && !m.old) {
    add(L('Reply'), () => startComposing(c, 'reply', m));
    add(L('React'), () => showPicker(c, m));
  }
  if (m.file) files.actions(m, add);
  else if (m.mine) add(L('Edit'), () => startComposing(c, 'edit', m));
  if (c.room?.owner && !m.mine) add(L('Delete for everyone'), () => deleteMessage(c, m, true));
  add(m.mine ? L('Delete for everyone') : L('Delete for me'), () => deleteMessage(c, m, false));
  if (!m.file) add(L('Copy'), () => navigator.clipboard?.writeText(m.text).catch(() => {}));
  m.li.append(acts);
  if (document.activeElement === m.li) acts.firstChild.focus();
}

// One reaction per person per message; the latest wins, empty removes (§11.7).
function renderReactions(c, m) {
  m.reacts.replaceChildren();
  for (const [by, e] of m.reactions) {
    if (!e) continue;
    const t = document.createElement('span');
    t.textContent = `${e} ${by === c.myIdx ? L('you') : c.room ? c.nameOf(by) : L('peer')}`;
    m.reacts.append(t);
  }
  device.touch(c, m.li.dataset.key);
}

function showPicker(c, m) {
  const picker = document.createElement('div');
  picker.className = 'picker';
  for (const e of [...REACTIONS, '✕']) {
    const b = document.createElement('button');
    b.type = 'button';
    b.textContent = e;
    b.title = e === '✕' ? L('Remove my reaction') : L('React');
    b.onclick = (ev) => {
      ev.stopPropagation();
      picker.remove();
      react(c, m, e === '✕' ? '' : e);
    };
    picker.append(b);
  }
  m.li.append(picker);
  picker.firstChild.focus({ preventScroll: true });
}

function react(c, m, emoji) {
  const n = writeText(emoji);
  const r = A(c).react(m.sender, m.seq, n);
  if (r < 0) return refused(r);
  m.reactions.set(c.myIdx, emoji);
  renderReactions(c, m);
}

// "Anything that renders as more than one grapheme is rejected" (§11.7).
const oneGrapheme = (s) => !s || !globalThis.Intl?.Segmenter || [...new Intl.Segmenter().segment(s)].length === 1;

function startComposing(c, mode, m) {
  stopComposing(c);
  // An edit borrows the field: what was being written comes back after it.
  c.composing = { mode, sender: m.sender, seq: m.seq, draft: mode === 'edit' ? c.$('t-msg').value : null };
  c.$('composing-text').textContent = mode === 'edit' ? L('Editing your message') : L`Reply to ${quoteText(c, m.sender, m.seq)}`;
  c.$('composing').hidden = false;
  if (mode === 'edit') c.$('t-msg').value = m.text;
  c.$('t-msg').focus();
}

function stopComposing(c) {
  if (c.composing?.mode === 'edit') c.$('t-msg').value = c.composing.draft;
  c.composing = null;
  c.$('composing').hidden = true;
  c.$('composing-text').textContent = '';
}

// Ours: for everyone. Someone else's: for me only, or for everyone by the room owner.
function deleteMessage(c, m, moderate) {
  if (!m.mine && !moderate) {
    if (!c.room?.owner) A(c).delete(m.sender, m.seq); // local only: drops its self-destruct timer (an owner's call would moderate)
    return removeMessage(c, m.li.dataset.key);
  }
  const r = A(c).delete(m.sender, m.seq);
  if (r < 0) return refused(r);
  markDeleted(c, m.li.dataset.key, m.mine ? L('You deleted this message') : L('You removed this message'));
}

// Read receipts: a message counts as read when it is on screen and the page is visible (§11.7).
function flushRead(c) {
  if (!c || c !== shown || unseen() || !c.visibleTheirs.size || device.unattended()) return;
  let max = 0;
  for (const m of c.visibleTheirs) {
    if (c.room || m.old) {
      // Only its own timer: no receipt, and nothing about the messages before it.
      A(c).seen(m.sender, m.seq);
      io.unobserve(m.li);
    } else {
      max = Math.max(max, m.seq);
    }
  }
  readUpTo(c, max);
  for (const m of c.visibleTheirs) files.seen(c, m);
  c.visibleTheirs.clear();
}

/** The user has seen the peer's messages up to `max`, here or on another device of theirs. */
function readUpTo(c, max) {
  if (max > c.readSent) {
    c.readSent = max;
    A(c).mark_read(max);
  }
  // A receipt covers the messages before it, so their timers run too.
  for (const m of c.msgs.values()) if (!m.mine && !m.old && m.seq <= max) files.seen(c, m);
}

// The peer behind member index `from` reloaded its tab (same key, a new session): it lost the
// chat and numbers its messages from 1 again. Its old ones move out of the way (seq + `shift`, as
// in Rust), so a new message never takes an old one's edits, reactions or place.
function peerRestarted(c, from, shift) {
  const old = [...c.msgs.values()].filter((m) => m.sender === from && !m.mine);
  for (const m of old) {
    const key = m.li.dataset.key;
    m.seq += shift;
    m.old = true;
    m.li.dataset.key = keyOf(from, m.seq);
    m.li.querySelector('.acts')?.remove();
    c.msgs.delete(key);
    for (const q of c.root.querySelectorAll(`.quote[data-ref="${key}"]`)) q.dataset.ref = m.li.dataset.key;
  }
  for (const m of old) c.msgs.set(m.li.dataset.key, m);
  for (const m of old) files.lost(c, m);
  if (c.composing?.sender === from) stopComposing(c);
  if (!c.room) c.readSent = 0;
  device.again(c);
  let line = L`${c.room ? c.nameOf(from) : L('Your peer')} restarted Ephem: the messages above are gone on their side.`;
  // Their new tab shows a new safety code; ours stays that of the first connection. Comparing
  // the two would look like an attack.
  if (!c.room && !c.$('sas').hidden) {
    c.$('sas').hidden = true;
    line += L(' The safety code was not confirmed and can no longer be compared here: start a new chat to compare codes.');
  }
  sysLine(c, line);
}

// ---- events from Rust ----------------------------------------------------------------------
// Every event names its chat (meta CHAT) and the link it came from (meta MEMBER: the peer's
// member index). In a 1:1 chat there is one link; in a room the member's link to the owner plays
// that part (the "primary").
const primary = (c, idx) => !c.room || (!c.room.owner && idx === OWNER);

/** The message that the one in the meta block answers, or null. */
const replyOf = (mv) => (mv.getUint8(META.HAS_REPLY) ? { sender: mv.getUint8(META.SENDER), seq: mv.getFloat64(META.REPLY_SEQ, true) } : null);

globalThis.ephemEvent = (kind, num, ptr, len) => {
  const mv = metaView();
  // Events of the tab, not of a chat.
  if (kind === EV.TOR) return torEvent(num, text(ptr, len));
  if (kind === EV.ERROR) return error(text(ptr, len));
  if (kind === EV.CARD && num === 2) return later(persist); // our own card changed
  if (kind === EV.CARD && num === 4) return later(() => persist(false).then(renderContacts)); // a contact's Tor address
  if (kind === EV.TUNNEL) return tunnel.send(mv.getUint8(META.CHAT), num, mem(ptr, len)); // also the last frame of a chat just closed
  const c = ensureChat(mv.getUint8(META.CHAT));
  if (kind === EV.CARD && num === 3) { // the first connection through somebody's card
    if (c) sysLine(c, L('You came through their contact card, so they are asked first: they see your messages only after they accept.'));
    return later(persist);
  }
  if (!c) return;
  device.touch(c);
  // A chat that started without the user (a contact or card dial): on screen if nothing else
  // is (the Chats home, or a chat that ended).
  const free = () => (!shown && !$('v-start').hidden) || (shown?.over && !$('chat-slot').hidden);
  if (c !== shown && free() && (kind === EV.CONNECTED || kind === EV.CARD)) later(() => { if (free() && chats.has(c.id)) display(c); });
  const from = mv.getUint8(META.MEMBER);
  switch (kind) {
    case EV.CODE: {
      const code = text(ptr, len);
      if (c.room?.owner && (num === 1 || num === 5)) {
        showRoomInvite(c, num, code);
        break;
      }
      c.codeExpires = num === 1 || num === 3 || num === 5 ? Date.now() + Number($('s-ttl').value) * 1000 : 0;
      if (ring.code(c, num, code) || intro.code(c, num, code)) break;
      if (num <= 2 || num === 5) showCode(c, num, code);
      else showResumeCode(c, num, code);
      later(() => renderExposure(c));
      break;
    }
    case EV.PROGRESS:
      if (primary(c, from)) c.status(['', L('gathering'), L('connecting'), L('handshake')][num] || '');
      break;
    case EV.CONNECTED: {
      const b = mem(ptr, len);
      const resumed = mv.getUint8(META.RESUMED) === 1;
      if (!primary(c, from)) {
        if (c.room.owner && from === PENDING) {
          hideRoomInvite(c);
          sysLine(c, L('Someone answered your invite. Admitting them to the room…'));
        }
        if (c.room.owner && resumed) {
          c.$('resume').hidden = true;
          c.status(L('room open'), 'ok');
        }
        later(() => renderRoom(c));
        break;
      }
      c.status(L('connected'), 'ok');
      c.codeExpires = 0;
      if (c === shown) $('error').hidden = true; // about a code before this one
      c.lost = false;
      if (resumed) {
        c.$('resume').hidden = true;
        dialling(c, false);
        c.$('peer-state').textContent = '';
        c.pathText = c.viaTor ? L('through Tor') : c.pathText;
        renderPath(c);
        sysLine(c, L`Reconnected ${overTor(c) ? L('through Tor') : L('directly')}. Pending messages are being delivered.`);
        break;
      }
      const d = String(num).padStart(6, '0');
      const digits = d.slice(0, 3) + ' ' + d.slice(3);
      const emoji = Array.from(b.subarray(0, 4), (x) => String.fromCodePoint(0x1f400 + x) + '️').join(' ');
      const handle = dec.decode(b.subarray(36));
      if (!c.room) c.peerHex = Array.from(b.subarray(4, 36), (x) => x.toString(16).padStart(2, '0')).join('');
      const { peerHex } = c;
      later(() => { ring.done(c, peerHex); intro.done(c, peerHex); });
      c.peerNick = '';
      if (c.transferring) {
        later(() => showTransfer(c, digits, emoji));
        break;
      }
      if (!c.room) setMyIdx(c, from === 0 ? 1 : 0); // 1:1: the offerer is 0, the answerer 1
      c.$('sas-digits').textContent = digits;
      c.$('sas-emoji').textContent = emoji;
      c.$('sas-help').textContent = c.room
        ? L('Compare it with the room owner on another channel, for example a call. It proves the room (and its member list) comes from them.')
        : L('Compare it with your peer on another channel, for example a call. If it differs, someone may be in the middle.');
      c.$('peer').textContent = handle;
      c.$('peer').dataset.handle = handle;
      c.title = c.room ? L`Room of ${handle}` : handle;
      c.$('imp-warn').hidden = true;
      c.$('sas').hidden = false;
      c.$('sas').classList.remove('optional');
      c.$('verified').textContent = L('unverified');
      c.$('verified').className = 'pill';
      if (c.cardRequest) later(() => showCardRequest(c));
      if (c.viaTor) {
        c.pathText = L('through Tor');
        renderPath(c);
      }
      if (c.calling) {
        // The chat view is open already, with the messages written meanwhile.
        c.calling = false;
        dialling(c, false);
        c.$('peer-state').textContent = '';
        c.$('s-chat-ttl').disabled = false;
        sysLine(c, L('Connected through Tor. Messages that waited are being delivered.'));
        later(() => renderPeer(c));
      } else openChat(c, c.room ? L('Connected to the room owner. The member list arrives next.')
        : c.viaTor ? L('Connected through Tor. The codes you exchanged contained your network addresses, so each of you may have seen the other\'s. Messages are end-to-end encrypted and exist only in these two tabs.')
        : TOR ? L('Connected through Tor: neither of you sees the other\'s IP address. Messages are end-to-end encrypted and exist only in these two tabs.')
          : L('Connected directly. Messages are end-to-end encrypted and exist only in these two tabs.'));
      if (c !== shown) {
        notify(L('A chat connected in Ephem'));
        notice(`chat:${c.id}`, c.title || L('A chat'), L('Connected'), () => display(c));
      }
      break;
    }
    case EV.RESTARTED:
      peerRestarted(c, from, num);
      later(() => { mail.restarted(c); ring.restarted(c); });
      break;
    case EV.MISSED:
      sysLine(c, num
        ? L`${c.nameOf(from)} receives messages again, but missed ${num} of yours.`
        : L`${c.nameOf(from)} has too many messages waiting: they miss your new ones until they catch up.`);
      break;
    case EV.HELLO: {
      if (c.transferring) break;
      // A message can follow in the same task, before the member list is drawn again.
      if (c.room && c.handles.has(from)) c.names.set(from, memberName(text(ptr, len), c.handles.get(from)));
      if (!primary(c, from)) {
        later(() => renderRoom(c));
        break;
      }
      c.peerNick = text(ptr, len);
      if (c.cardRequest) later(() => showCardRequest(c));
      later(() => fillContactNick(c));
      // Both codes scanned in person: the SAS is shown but not prompted (§10.4).
      if (num === 1 && c.$('verified').textContent === L('unverified')) {
        c.$('sas').classList.add('optional');
        c.$('verified').textContent = L('met in person');
      }
      later(() => renderPeer(c));
      if (c.room) later(() => renderRoom(c));
      later(() => { wake.tell(c); mail.tell(c); ring.tell(c); });
      break;
    }
    case EV.CALL: {
      const said = mem(ptr, len).slice(); // a view of wasm memory, valid during the call only
      later(() => call.heard(c, said));
      break;
    }
    case EV.WAKE: {
      const told = mem(ptr, len).slice(); // a view of wasm memory, valid during the call only
      later(() => wake.heard(c, told));
      break;
    }
    case EV.MAIL: {
      const told = mem(ptr, len).slice(); // a view of wasm memory, valid during the call only
      later(() => mail.heard(c, told));
      break;
    }
    case EV.RING: {
      const told = mem(ptr, len).slice(); // a view of wasm memory, valid during the call only
      later(() => ring.heard(c, told));
      break;
    }
    case EV.INTRO: {
      const told = mem(ptr, len).slice(); // a view of wasm memory, valid during the call only
      later(() => intro.heard(c, told));
      break;
    }
    case EV.REACTION: {
      const m = c.msgs.get(keyOf(mv.getUint8(META.SENDER), num));
      const e = text(ptr, len);
      if (m && !m.deleted && oneGrapheme(e)) {
        m.reactions.set(from, e);
        renderReactions(c, m);
      }
      break;
    }
    case EV.PEER_READY:
      c.$('xfer-state').textContent = L('The new device confirmed the code.');
      break;
    case EV.IDENTITY_SENT:
      c.xferDone = true;
      c.$('xfer-state').textContent = '';
      c.$('xfer-sent').hidden = false;
      later(() => held(c)?.close());
      break;
    case EV.IDENTITY_RECEIVED:
      c.xferDone = true;
      c.receivedBlob = mem(ptr, len).slice(); // documented copy: the key file leaves wasm to be kept by JS until unlocked
      c.$('xfer-state').textContent = '';
      c.$('xfer-unlock').hidden = false;
      later(() => { held(c)?.close(); c.$('i-xfer-pass').focus(); });
      break;
    case EV.CHAT: {
      addMessage(c, from, num, text(ptr, len), mv.getUint32(META.TTL, true), replyOf(mv));
      if (!c.room) c.$('peer-state').textContent = '';
      break;
    }
    case EV.FILE: {
      const f = { name: text(ptr, len), size: mv.getUint32(META.SIZE, true), photo: mv.getUint8(META.KIND) === 1, w: mv.getUint16(META.WIDTH, true), h: mv.getUint16(META.HEIGHT, true) };
      f.voice = mv.getUint8(META.KIND) === 2 ? f.w || 1 : 0; // seconds
      files.announced(c, addMessage(c, from, num, files.label(f), mv.getUint32(META.TTL, true), replyOf(mv)), f);
      if (!c.room) c.$('peer-state').textContent = '';
      break;
    }
    case EV.FILE_GET: {
      const [off, n] = [mv.getUint32(META.OFFSET, true), mv.getUint32(META.SIZE, true)];
      later(() => files.wanted(c, from, num, off, n));
      break;
    }
    case EV.FILE_DATA:
      files.piece(c, c.msgs.get(keyOf(from, num)), mv.getUint32(META.OFFSET, true), mem(ptr, len));
      break;
    case EV.FILE_GONE:
      files.lost(c, c.msgs.get(keyOf(from, num)));
      break;
    case EV.DELIVERED:
      if (!c.room) {
        setTick(c, num, 1);
        break;
      }
      c.deliveredBy.set(from, Math.max(num, c.deliveredBy.get(from) || 0));
      for (const m of c.msgs.values()) if (m.mine && !m.deleted && m.seq <= num) roomTick(c, m);
      break;
    case EV.READ:
      setTick(c, num, 2);
      break;
    case EV.SETTING:
      c.$('s-chat-ttl').value = String(num);
      if (c.room) sysLine(c, num ? L`The owner set messages to disappear after ${TTL_LABEL[num]}.` : L('The owner turned off disappearing messages.'));
      else sysLine(c, num ? L`Your peer set messages to disappear after ${TTL_LABEL[num]}.` : L('Your peer turned off disappearing messages.'));
      break;
    case EV.EDITED: {
      const m = c.msgs.get(keyOf(from, num));
      if (m && !m.deleted && !m.file) setEdited(c, m, text(ptr, len));
      break;
    }
    case EV.DELETED: {
      const sender = mv.getUint8(META.SENDER);
      markDeleted(c, keyOf(sender, num), sender !== from && from === OWNER ? L('Removed by the room owner') : L('Message deleted'));
      break;
    }
    case EV.EXPIRED:
      removeMessage(c, keyOf(mv.getUint8(META.SENDER), num));
      break;
    case EV.TYPING:
      c.$('peer-state').textContent = num ? L('typing…') : '';
      break;
    case EV.DEGRADED:
      if (!primary(c, from)) break;
      c.status(L('no response'), 'bad');
      c.$('peer-state').textContent = c.room ? L('owner not responding…') : L('connection problem…');
      break;
    case EV.ALIVE:
      if (!primary(c, from)) break;
      c.status(L('connected'), 'ok');
      c.$('peer-state').textContent = '';
      dialling(c, false);
      break;
    case EV.PEER_HIDDEN:
      if (!c.room) c.$('peer-state').textContent = num ? L('in background') : '';
      break;
    case EV.PATH:
      if (num && !c.relayed.has(from)) {
        sysLine(c, c.room ? L`Your connection to ${c.names.get(from) || L('a member')} goes through a relay server that one of you two entered. It sees both IP addresses and when you write, never what.`
          : L('Connected through a relay server that one of you entered. It sees both IP addresses and when you write, never what.'));
      }
      num ? c.relayed.add(from) : c.relayed.delete(from);
      if (!primary(c, from)) break;
      c.pathText = text(ptr, len);
      renderPath(c);
      break;
    case EV.SUSPENDED:
      if (!primary(c, from)) {
        later(() => renderRoom(c));
        break;
      }
      if (c.calling || (overTor(c) && !c.open)) {
        // A first dial that did not get through yet: it is dialled again.
        c.status(L('connecting via Tor'));
        break;
      }
      c.status(L('disconnected'), 'bad');
      c.lost = true;
      later(() => call.drop(c, true));
      c.$('peer-state').textContent = c.room ? L('owner unreachable') : '';
      if (overTor(c)) {
        // No reconnect codes over Tor: whoever dialled dials the onion again (§28.5); the host
        // waits for it. In a room the member dials its owner.
        const dialler = c.room ? !c.room.owner : c.viaTor ? c.viaTor.dials : c.myIdx === 1;
        if (c.open) sysLine(c, dialler ? L('The Tor connection dropped. Reconnecting through Tor…') : L('The Tor connection dropped. Waiting for your peer to reconnect: their Ephem dials yours again (their tab must be open).'));
        c.$('peer-state').textContent = dialler ? L('reconnecting…') : L('waiting for your peer…');
        dialling(c, dialler, true);
      } else if (c.open) {
        c.$('resume').hidden = false;
        c.$('resume-tor').hidden = !!c.room;
        c.$('resume').querySelector('.codebox').hidden = true;
        sysLine(c, c.room ? L('Direct path to the room owner lost. Share a reconnect code with the owner to continue.') : L('Direct path lost. Continue through Tor, or share a reconnect code.'));
      }
      break;
    case EV.NO_PATH:
      if (num === 0) c.$('slow-path').hidden = false; // no path yet; the answer may still be on its way
      else noPath(c, text(ptr, len));
      break;
    case EV.CLOSED: {
      const name = text(ptr, len);
      if (c.room && !primary(c, from)) {
        for (const m of c.msgs.values()) if (m.sender === from && !m.mine) files.lost(c, m);
        later(() => renderRoom(c));
        break;
      }
      // The core ends a chat nobody reconnected in time with the same code as one the peer left.
      if (c.rejected) break; // our own report, already on screen
      const why = name === 'E_SAS_REJECTED' ? L('Your peer reported that the safety codes differ. The chat was closed: the exchange may have been intercepted. Compare the codes over another channel before you try again.')
        : name === 'E_PEER_OFFLINE' && c.lost && !c.room ? L('Nobody reconnected in time, so the chat ended. Nothing was stored.')
          : c.room ? ROOM_MESSAGES[name] || name : name;
      c.status(L('closed'), 'bad');
      if (!c.xferDone) later(() => ended(c, why));
      break;
    }
    case EV.ROOM:
      later(() => renderRoom(c));
      break;
    case EV.ROOM_CLOSED: {
      const name = text(ptr, len);
      if (c.room) later(() => ended(c, ROOM_MESSAGES[name] || name));
      break;
    }
    case EV.REDIAL:
      redialling(c, num, text(ptr, len));
      break;
    case EV.CARD:
      c.cardRequest = true;
      c.title = L('From your contact card');
      later(() => showCardRequest(c));
      notify(L('Someone wants to connect through your contact card'));
      if (c !== shown) notice(`chat:${c.id}`, L('Someone has your contact card'), L('Wants to connect: tap to answer'), () => display(c));
      break;
  }
};

/** Whether chat `c` runs over Tor: every chat of Tor mode, and direct ones that went on through it. */
const overTor = (c) => TOR || !!c.viaTor;

/** Our member index in 1:1 chat `c`. It can change at the first connection (both people called each
 *  other): messages written before it, all ours, move along (as `Pending::renumber` in Rust). */
function setMyIdx(c, idx) {
  const was = c.myIdx;
  c.myIdx = idx;
  if (was === idx || !c.msgs.size) return;
  const old = [...c.msgs.values()];
  c.msgs.clear();
  for (const m of old) {
    m.sender = idx;
    m.li.dataset.key = keyOf(idx, m.seq);
    c.msgs.set(m.li.dataset.key, m);
  }
  for (const q of c.root.querySelectorAll(`.quote[data-ref^="${was}:"]`)) q.dataset.ref = keyOf(idx, q.dataset.ref.split(':')[1]);
  if (c.composing) c.composing.sender = idx;
  device.again(c);
}

// ---- a direct chat without a path goes on through Tor (§13.5) ----------------------------------
function noPath(c, name) {
  c.codeExpires = 0;
  c.status(L('no direct path'), 'bad');
  c.$('note-title').textContent = L('No direct path');
  c.$('note-text').textContent = L`${explain(name)} You can also go on through Tor: no new code is needed, if both of you tap the button within 15 minutes. It is slower.`;
  c.$('b-continue-tor').hidden = false;
  c.$('b-again').textContent = L('Close');
  c.show('v-note');
  if (c !== shown) notice(`chat:${c.id}`, c.title, L('No direct path: continue through Tor?'), () => display(c));
}

/** The user agreed: the session moves to its meeting point, which only the two of them know. */
function continueTor(c) {
  const role = A(c).continue_tor();
  if (!role.length) return;
  call.drop(c);
  callButtons(c);
  c.viaTor = { dials: role[0] === 0 };
  c.codeExpires = 0;
  c.$('b-continue-tor').hidden = true;
  c.$('b-restart').hidden = true;
  c.status(L('connecting via Tor'));
  torWait(c, L('Starting Tor… this can take a minute.'));
  if (c.open) {
    c.$('resume').hidden = true;
    sysLine(c, L('Continuing through Tor. Your peer must tap “Continue through Tor” too. Messages you write now are sent then.'));
  } else {
    c.$('note-title').textContent = L('Connecting through Tor…');
    c.$('b-again').textContent = L('Cancel');
    c.show('v-note'); // from the answer's page
  }
  tunnel.open(app, c.id, role, (n, why) => redialling(c, n, why)).catch((e) => {
    console.error(e);
    if (chats.has(c.id)) torWait(c, L('The Tor part of Ephem did not start. Check your connection, then reload the page.'));
  });
  channels.torIsUp().then(() => {
    if (c.viaTor && !c.over && c.label !== L('connected')) torWait(c, L('Waiting for your peer: they must tap “Continue through Tor” too. Keep this tab open.'));
  });
}

/** What a chat that waits for Tor says. */
function torWait(c, t) {
  if (c.open) c.$('peer-state').textContent = t;
  else c.$('note-text').textContent = t;
}

/** Direct mode: the page's Tor part could not connect (it tries again by itself). */
function tunnelTorFailed() {
  if (tab === 'follow' || tab === 'own') setStatus(L('Tor failed'), 'bad');
  for (const c of chats.values()) if (c.viaTor && !c.over && c.label !== L('connected')) torWait(c, L('Tor cannot connect right now. Ephem keeps trying while this tab is open.'));
}

/** The buttons of a chat without its peer: dial again now (`redial`: we do the dialling), and
 *  notify them. */
function dialling(c, redial, away = redial) {
  c.$('b-redial').hidden = !redial;
  c.away = away;
  c.$('b-wake').hidden = true;
  // Not now: this runs inside an event of the core, which must not be called back from there.
  if (away) later(() => { c.$('b-wake').hidden = !c.away || !wake.can(c); });
}

/** Shows a notification on the devices of `c`'s contact, where they allowed it (wake.js). */
function wakePeer(c) {
  wake.wake(c, (t) => { if (!c.over) sysLine(c, t); });
  c.$('b-wake').hidden = true;
}

/** Attempt `num` to reach the peer's onion; `why` the last one failed. */
function redialling(c, num, why) {
  if (c.calling) {
    if (num < 2) return;
    if (num === 2) sysLine(c, L`${c.title} is not reachable yet: their Ephem must be open in Tor mode and signed in, with you in their contacts. Ephem keeps calling while this tab is open.`);
    // Once per call, by itself: whoever calls wants to be noticed.
    // Not when it was opened to read what they left.
    if (num === 2 && !c.reading) later(() => wakePeer(c));
    c.$('peer-state').textContent = L`calling… attempt ${num}`;
    dialling(c, true);
  } else if (c.open) c.$('peer-state').textContent = L`reconnecting… attempt ${num}${num > 2 ? L('. Their tab may be closed: a reloaded tab cannot continue this chat') : ''}${why ? L` (last: ${why.slice(0, 80)})` : ''}`;
  else c.$('note-text').textContent = L`Not reached yet: attempt ${num}. ${c.viaTor ? L('Your peer must tap “Continue through Tor” too, and keep their tab open.') : L('Their Ephem must be open in Tor mode.')} It keeps trying; Cancel stops it.`;
}

// Our onion is fully reachable once arti has its descriptor on both HSDir rings (current and next
// time period); until then peers whose clock or consensus picks the other ring cannot reach it.
let torOnion = '';
function renderReach() {
  if (!torOnion) return;
  const r = app.tor_reach();
  const at = `${torOnion.slice(0, 8)}….onion`;
  const full = r === 'reachable' || r === 'degraded';
  $('tor-state').textContent = L`Reachable through Tor while this tab is open (${at}): by your invites, and by your contacts when you are signed in.${full ? '' : L(' Tor is still publishing your address: some peers may not reach you for a minute or two.')}`;
}

function torEvent(num, t) {
  if (num === 2) {
    torReady = true;
    torDown = false;
    later(saveTorCache);
    later(() => channels.torReady());
    torOnion = t;
    renderReach();
    // The chip shows the chat on screen; anywhere else, Tor's state.
    if (!shown) setStatus(...torChip());
    for (const c of chats.values()) if (c.inviting && !c.open && !c.over) c.status(L('waiting for peer'));
  } else if (num === 3) {
    $('tor-state').textContent = L`Tor failed: ${t}. Ephem keeps trying while this tab is open.`;
    if (!torDown) error('E_TOR_UNAVAILABLE'); // said once, not at every try
    torDown = true;
    if (!shown) setStatus(...torChip());
    channels.torFailed();
  }
}

// ---- views of a chat ---------------------------------------------------------------------------
function showCode(c, kind, code) {
  c.$('code-title').textContent = c.transferring === 'receiver' ? L('Receive an identity') : kind === 1 || kind === 5 ? L('Your invite') : L('Your answer');
  c.$('code-help').textContent = c.transferring === 'receiver'
    ? L('On the old device, sign in with the identity you want to move, then scan this code (or open the link) and send back the answer.')
    : c.transferring === 'sender'
      ? L('Show this answer to the new device (QR or link). Both devices then show a safety code to compare.')
      : kind === 5
        ? L('Let your peer scan this QR code, or send them the link (they open it in Tor mode). It works once, and no answer is needed: keep this tab open until they connect through Tor.')
        : kind === 1
          ? L('Let your peer scan this QR code, or send them the link. It works once.')
          : L('Send this answer back to the person who invited you (QR or link). The chat opens as soon as they apply it.');
  renderCodeBox(c.root.querySelector('#v-code .codebox'), kind, code);
  c.$('answer-box').hidden = kind !== 1;
  c.$('slow-path').hidden = true;
  c.title = c.transferring ? L('Identity transfer') : kind === 1 || kind === 5 ? L('Invite (waiting)') : L('Answer (waiting)');
  // Over Tor nobody reaches the invite before Tor is up (torEvent says when it is).
  c.status(kind === 1 ? L('waiting for answer') : kind === 5 && !torReady ? torChip()[0] : L('waiting for peer'));
  c.inviting = kind === 5;
  c.show('v-code');
}

function showResumeCode(c, kind, code) {
  const box = c.$('resume').querySelector('.codebox');
  box.querySelector('.resume-help').textContent = kind === 3
    ? L('Send this reconnect code to your peer. Then scan or paste their answer below.')
    : L('Send this answer back to your peer. The chat reconnects as soon as they apply it.');
  renderCodeBox(box, kind, code);
  c.$('resume').hidden = false;
  c.status(kind === 3 ? L('waiting for answer') : L('waiting for peer'));
}

// The chat view, fresh: a 1:1 chat or a room (member: once its owner link is up).
function openChat(c, line) {
  c.$('log').replaceChildren();
  c.msgs.clear();
  c.visibleTheirs.clear();
  c.deliveredBy.clear();
  c.readSent = 0;
  stopComposing(c);
  c.$('resume').hidden = true;
  c.$('diag').hidden = true;
  c.$('s-chat-ttl').value = '0';
  // Rooms: only the owner sets the timer; observers only read (§11.7).
  c.$('s-chat-ttl').disabled = !!c.room && !c.room.owner;
  c.$('f-send').hidden = c.room?.role === 2;
  c.$('room').hidden = !c.room;
  c.open = true;
  if (line) sysLine(c, line);
  c.show('v-chat');
  renderList();
  later(() => { renderPeer(c); if (c.room) renderRoom(c); if (c === shown) c.$('t-msg').focus(); });
}

// A used or withdrawn invite must never be picked up again.
function hideRoomInvite(c) {
  const box = c.$('room-invite');
  box.hidden = true;
  box.querySelector('.link').value = '';
  box.querySelector('.qr').replaceChildren();
}

function showRoomInvite(c, kind, code) {
  renderCodeBox(c.$('room-invite').querySelector('.codebox'), kind, code);
  c.$('t-room-answer').value = '';
  c.$('room-invite').hidden = false;
}

const memberName = (nick, handle) => (nick ? `${nick} (${handle})` : handle);

// Members, their roles and our direct link to each (§14); the owner can remove members.
function renderRoom(c) {
  if (!c.room || !chats.has(c.id)) return;
  const [me, role, , version, confirmed] = A(c).room_info().split('\t').map(Number);
  if (Number.isNaN(me)) return;
  c.myIdx = me;
  c.room.role = role;
  c.room.confirmed = confirmed === 1;
  const rows = A(c).room_members().split('\n').filter(Boolean).map((l) => l.split('\t'));
  const before = new Map(c.names);
  c.names.clear();
  c.handles = new Map(rows.map(([idx, , handle]) => [Number(idx), handle]));
  for (const [idx, , handle, , nick] of rows) c.names.set(Number(idx), memberName(nick, handle));
  // Departures, whatever the path (left, removed, link lost for good), from the signed state.
  for (const [idx, name] of before) if (!c.names.has(idx) && !c.removedByMe.delete(idx)) sysLine(c, L`${name} is no longer in the room.`);
  const ul = c.$('members');
  ul.replaceChildren();
  const LINK = { me: L('you'), connected: TOR ? L('via Tor') : L('direct'), connecting: L('connecting…'), suspended: L('reconnecting…'), 'no-path': L('no direct path'), none: L('not connected') };
  for (const [idx, r, , link, , sas] of rows) {
    const i = Number(idx);
    const li = document.createElement('li');
    const name = document.createElement('span');
    name.className = 'grow';
    name.innerHTML = '<b></b> <span class="role"></span> <span></span> <span class="dim"></span>';
    name.querySelector('b').textContent = i === c.myIdx ? L`${c.names.get(i)} (you)` : c.names.get(i);
    name.querySelector('.role').textContent = ROLE[Number(r)];
    const st = name.children[2];
    st.textContent = link === 'me' ? '' : LINK[link] || link;
    st.className = link === 'connected' ? 'link-ok' : link === 'no-path' || link === 'suspended' ? 'link-bad' : 'dim';
    // The owner compares each member's safety code with that member (§10.4).
    if (c.room.owner && i !== c.myIdx && sas !== '0') name.querySelector('.dim').textContent = `SAS ${sas.padStart(6, '0').replace(/(\d{3})(\d{3})/, '$1 $2')}`;
    li.append(name);
    if (c.room.owner && i !== OWNER) {
      const rm = document.createElement('button');
      rm.textContent = L('Remove');
      rm.onclick = () => {
        if (!confirm(L`Remove ${c.names.get(i)} from the room?`)) return;
        c.removedByMe.add(i);
        if (A(c).room_remove(i) === 0) sysLine(c, L`You removed ${c.names.get(i)}.`);
        else c.removedByMe.delete(i);
      };
      li.append(rm);
    }
    ul.append(li);
  }
  c.$('room-count').textContent = `${rows.length} / 16`;
  c.$('room-role').textContent = ROLE[role] || '';
  c.$('room-owner').hidden = !c.room.owner;
  c.$('f-send').hidden = role === 2;
  const others = rows.length - 2;
  // Joined as the only member: the invite prompt already said every future member sees our IP.
  if (!c.room.owner && !c.room.confirmed && version > 0 && others <= 0) {
    c.room.confirmed = true;
    A(c).room_connect();
  }
  c.$('room-confirm').hidden = c.room.owner || c.room.confirmed || version === 0 || others <= 0;
  c.$('room-confirm-text').textContent = Ln(others, 'Connect directly to {0} other member? They will see your IP address, and you theirs.', 'Connect directly to {0} other members? Each of them will see your IP address, and you theirs.');
  for (const m of c.msgs.values()) if (m.mine && !m.deleted) roomTick(c, m);
  c.title = c.room.owner ? L`Your room (${rows.length})` : `${c.$('peer').textContent} (${rows.length})`;
  renderList();
}

// Contact name, verification and the impersonation warning in the chat header (§7.5).
/** Calls are for the two people of a direct chat (§32): not in a room, not through Tor, not for a
 *  chat that runs on our other device. */
function callButtons(c) {
  for (const id of ['b-call', 'b-call-video']) c.$(id).hidden = overTor(c) || !!c.room || !!c.remote;
  c.$('b-intro').hidden = !!c.room || !!c.remote;
}

function renderPeer(c) {
  if (!chats.has(c.id)) return;
  callButtons(c);
  if (c.room) {
    c.$('b-save-contact').hidden = true;
    c.$('imp-warn').hidden = true;
    if (!c.room.owner) c.$('peer').textContent = L`Room of ${c.$('peer').dataset.handle || L('the owner')}${c.peerNick ? ` “${c.peerNick}”` : ''}`;
    return;
  }
  const [flags, nick] = (A(c).peer_contact() || '').split('\t');
  const handle = c.$('peer').dataset.handle || '';
  const contact = flags !== undefined && flags !== '';
  const verified = contact && (Number(flags) & 1) === 1;
  c.$('peer').textContent = contact ? `${nick || handle}${verified ? ' ✔' : ''}` : c.peerNick ? `${handle} “${c.peerNick}”` : handle;
  c.$('peer').title = contact ? L`Contact ${handle}` : c.peerNick ? L('The name in quotes is chosen by the peer, not verified') : '';
  c.title = contact ? nick || handle : c.peerNick ? `${c.peerNick} (${handle})` : handle;
  c.verified = verified;
  c.$('b-save-contact').hidden = !app.identity_label() || contact;
  if (verified) {
    // The key is already pinned by a verified contact: no SAS prompt (§10.4).
    c.$('sas').hidden = true;
    c.$('verified').textContent = L('verified contact');
    c.$('verified').className = 'pill ok';
  }
  const imp = c.peerNick ? A(c).impersonates(c.peerNick) : '';
  c.imp = imp;
  device.touch(c);
  c.$('imp-warn').hidden = !imp;
  c.$('imp-warn').textContent = imp ? L`This is not the “${imp}” you verified: the name matches but the key is different. Compare the safety code.` : '';
  renderList();
}

function showTransfer(c, digits, emoji) {
  c.$('xfer-digits').textContent = digits;
  c.$('xfer-emoji').textContent = emoji;
  c.$('xfer-title').textContent = c.transferring === 'receiver' ? L('Receive an identity') : L`Send identity “${app.identity_label()}”`;
  c.$('xfer-help').textContent = c.transferring === 'receiver'
    ? L('Compare the safety code with the old device. After both confirm, the old device sends its encrypted key file.')
    : L('Compare the safety code with the new device. Only confirm if both show the same code and the other device is yours.');
  c.$('xfer-sas-actions').hidden = false;
  c.$('xfer-state').textContent = '';
  c.$('xfer-unlock').hidden = true;
  c.$('xfer-sent').hidden = true;
  c.status(L('connected'), 'ok');
  c.show('v-transfer');
}

function endTransfer(c) {
  c.receivedBlob = null;
  c.$('i-xfer-pass').value = '';
  closeChat(c);
}

/** “They differ”: the peer is told why, and the chat ends on both sides. */
function rejectCodes(c) {
  c.rejected = true;
  later(() => held(c)?.reject_sas());
  ended(c, 'E_SAS_REJECTED');
}

function ended(c, name) {
  call.drop(c);
  ring.done(c);
  intro.done(c);
  if (!chats.has(c.id)) return;
  device.over(c, explain(name));
  c.transferring = null;
  c.cardRequest = false;
  c.over = true;
  later(() => tunnel.close(c.id));
  c.$('b-continue-tor').hidden = true;
  c.$('card-req').hidden = true;
  c.$('log').hidden = false;
  const wasChat = c.open && !c.calling;
  c.calling = false;
  const wasRoom = !!c.room;
  c.open = false;
  c.room = null;
  c.names.clear();
  files.clear(c);
  c.msgs.clear();
  c.visibleTheirs.clear();
  c.$('log').replaceChildren();
  c.$('note-title').textContent = wasChat ? (wasRoom ? L('Room closed') : L('Chat ended')) : L('Could not connect');
  c.$('note-text').textContent = explain(name);
  c.$('b-again').textContent = L('Close');
  c.$('b-again').hidden = false;
  c.preview = wasChat ? (wasRoom ? L('Room closed') : L('Chat ended')) : L('Could not connect');
  c.status(L('closed'), 'bad');
  c.show('v-note');
}

// The UI never shows raw IP addresses unless "show addresses" is on (§18).
function renderPath(c) {
  c.$('diag-path').textContent = c.$('c-addr').checked
    ? c.pathText
    : c.pathText.replace(/\b(?:\d{1,3}\.){3}\d{1,3}\b/g, '•••').replace(/\[[^\]]+\]/g, '[•••]'); // incl. zone ids: [fe80::1%en0] (W-10)
}

function leave(c) {
  later(() => held(c)?.close());
  ended(c, 'E_PEER_OFFLINE');
}

/** The peer becomes a contact, under the name they gave themselves; it can be changed in the
 *  contact's pane (Chats → Contacts). */
function saveContact(c) {
  if (A(c).save_contact(c.peerNick || '') === 0) persist().then(() => { renderPeer(c); wake.saved(c); mail.saved(c); ring.saved(c); });
}

// ---- the controls of one chat (its copy of #t-chat) -------------------------------------------
function wire(c) {
  if (TOR) c.$('diag-path').textContent = L('through Tor');
  const on = (id, fn) => { c.$(id).onclick = fn; };
  for (const box of c.root.querySelectorAll('.codebox')) {
    box.querySelector('.copy').onclick = () => copyLink(box);
    box.querySelector('.share').onclick = () => navigator.share({ url: box.querySelector('.link').value }).catch(() => {});
  }
  on('b-answer', () => applyCode(c.$('t-answer').value, false));
  on('b-scan-answer', () => scan((t) => applyCode(t, true)));
  on('b-cancel', () => closeChat(c));
  on('b-again', () => closeChat(c));
  on('b-leave', () => {
    if (c.room?.owner && c.names.size > 1 && !confirm(L('Close the room for everyone?'))) return;
    const waiting = c.calling || (c.lost && !c.room) ? [...c.msgs.values()].filter((m) => m.mine && !m.level && !m.deleted && !mail.isLeft(m)).length : 0;
    if (waiting && !confirm(Ln(waiting, 'A message is not delivered yet. Leave and delete it?', '{0} messages are not delivered yet. Leave and delete them?'))) return;
    if (files.active(c) && !confirm(L('A file is still being sent or received. Leave and stop it?'))) return;
    const note = c.room ? (c.room.owner ? L('You closed the room. Nothing was stored.') : L('You left the room. Nothing was stored.')) : L('You left the chat. Nothing was stored.');
    leave(c);
    c.$('note-text').textContent = note;
  });
  on('b-attach', () => c.$('i-files').click());
  c.$('i-files').onchange = () => { const list = [...c.$('i-files').files]; c.$('i-files').value = ''; files.add(c, list); };
  c.$('c-original').onchange = () => files.redraw(c);
  on('b-voice', () => voice.start(c));
  on('b-call', () => call.start(c, false));
  on('b-call-video', () => call.start(c, true));
  on('b-rec-drop', () => voice.stop('drop'));
  on('b-rec-keep', () => voice.stop('keep'));
  on('b-rec-send', () => voice.stop('send'));
  c.$('t-msg').addEventListener('paste', (e) => {
    const list = [...e.clipboardData.files];
    // Text copied from an office program brings its picture along: the text is meant.
    if (!list.length || e.clipboardData.types.includes('text/plain')) return;
    e.preventDefault();
    files.add(c, list);
  });
  on('b-room-invite', () => { hideRoomInvite(c); applyPrefs(); A(c).room_invite(false, Number($('s-ttl').value)); });
  on('b-room-observer', () => { hideRoomInvite(c); applyPrefs(); A(c).room_invite(true, Number($('s-ttl').value)); });
  on('b-room-answer', () => applyCode(c.$('t-room-answer').value, false));
  on('b-scan-room', () => scan((t) => applyCode(t, true)));
  on('b-room-connect', () => { A(c).room_connect(); renderRoom(c); });
  on('b-room-decline', () => c.$('b-leave').click());
  on('b-sas-ok', () => {
    c.$('sas').hidden = true;
    c.$('verified').textContent = L('verified');
    c.$('verified').className = 'pill ok';
    A(c).confirm_sas();
    if (A(c).peer_contact()) persist().then(() => renderPeer(c));
  });
  on('b-sas-bad', () => rejectCodes(c));
  on('b-save-contact', () => saveContact(c));
  on('b-card-accept', () => answerCardRequest(c, true));
  on('b-card-decline', () => answerCardRequest(c, false));
  on('b-xfer-ok', () => {
    if (A(c).confirm_sas() !== 0) return;
    c.$('xfer-sas-actions').hidden = true;
    c.$('xfer-state').textContent = c.transferring === 'receiver' ? L('Waiting for the identity…') : L('Waiting for the new device to confirm…');
  });
  on('b-xfer-bad', () => rejectCodes(c));
  on('b-xfer-unlock', () => unlockTransferred(c));
  on('b-xfer-keep', () => endTransfer(c));
  on('b-xfer-remove', async () => {
    if (!confirm(L('Remove this identity from this device? Make sure the other device unlocked it.'))) return;
    const id = app.lock_name();
    if (app.new_temporary_identity() !== 0) return error(L('Close your other chats and rooms first, then remove the identity.'));
    await slots.remove(id);
    lockIdentity();
    endTransfer(c);
  });
  on('b-restart', () => app.restart_ice());
  on('b-intro', () => introSheet(c));
  on('b-info', () => { c.$('diag').hidden = !c.$('diag').hidden; if (!c.$('diag').hidden) renderExposure(c); });
  on('b-drop', () => A(c).drop_path());
  on('b-continue-tor', () => continueTor(c));
  on('b-slow-tor', () => continueTor(c));
  on('b-resume-tor', () => continueTor(c));
  on('b-wake', () => wakePeer(c));
  on('b-redial', () => { if (c.remote) c.remote.redial(); else if (TOR) app.tor_redial_now(); else tunnel.hurry(c.id); c.$('peer-state').textContent = L('reconnecting now…'); });
  c.$('c-addr').onchange = () => renderPath(c);
  on('b-resume', () => A(c).create_resume(Number($('s-ttl').value)));
  on('b-scan-resume', () => scan((t) => applyCode(t, true)));
  on('b-resume-apply', () => { applyCode(c.$('t-resume').value, false); c.$('t-resume').value = ''; });
  on('b-composing-x', () => stopComposing(c));
  c.$('s-chat-ttl').onchange = () => setChatTtl(c);
  c.$('log').onclick = (e) => {
    const li = e.target.closest('li[data-key]');
    const m = li && c.msgs.get(li.dataset.key);
    if (m) toggleActions(c, m);
  };
  c.$('log').onkeydown = (e) => {
    const m = c.msgs.get(e.target.dataset?.key);
    if (!m || (e.key !== 'Enter' && e.key !== ' ')) return;
    e.preventDefault();
    toggleActions(c, m);
  };
  for (const b of c.root.querySelectorAll('.drop-v6')) {
    b.onclick = () => { $('c-v6').checked = true; savePrefs(); b.closest('.v6warn').textContent = L('IPv6 will be left out of your next codes.'); };
  }
  c.$('f-send').onsubmit = (e) => send(e, c);
  c.$('t-msg').addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) send(e, c);
    else if (e.key === 'Escape') stopComposing(c);
  });
  c.$('t-msg').addEventListener('input', () => onTyping(c));
}

// One saved identity per tab: a Web Lock named after the key (§7.2). Temporary identities are
// unique by construction and need none.
async function lockIdentity() {
  const name = navigator.locks && app.identity_label() ? app.lock_name() : '';
  if (lockHeld?.name === name) return true; // the same identity again (a new label or passphrase)
  const old = lockHeld;
  lockHeld = null;
  if (old) {
    old.release();
    await old.done; // released for real: asking for it again must not find it held by us
  }
  if (!name) return true;
  return new Promise((resolve) => {
    let release;
    const hold = new Promise((r) => { release = r; });
    const done = navigator.locks.request(name, { ifAvailable: true }, (lock) => {
      if (lock) lockHeld = { name, release, done };
      resolve(!!lock);
      return lock ? hold : undefined;
    });
  });
}

function renderIdentity() {
  const label = app.identity_label();
  const h = app.handle();
  $('me').textContent = h;
  $('id-desc').textContent = label
    ? L`Saved identity “${label}” (${h}). Peers see the same identity every time you use it.`
    : L`Temporary identity ${h}. It disappears when you close this tab.`;
  $('b-id-temp').hidden = !label;
  $('b-id-save').textContent = label ? L('Change label or passphrase…') : L('Save this identity…');
  $('card-reset').hidden = !label;
  if (document.activeElement !== $('i-nick')) $('i-nick').value = app.nick();
  renderContacts();
  renderSlots();
  bridgesOnIdentity();
  channels.onIdentity();
  if (TOR) device.onIdentity();
  wake.onIdentity();
  mail.onIdentity();
  ring.onIdentity();
}

// ---- remembered identities (§7.2) and contacts (§7.5) ---------------------------------------
async function renderSlots() {
  const list = await slots.list();
  const current = app.identity_label() ? app.lock_name() : '';
  const ul = $('slots');
  ul.replaceChildren();
  ul.hidden = !list.length;
  for (const slot of list) {
    const li = document.createElement('li');
    const name = document.createElement('span');
    name.className = 'grow';
    name.innerHTML = '<b></b> <span class="dim"></span>';
    name.querySelector('b').textContent = slot.label || L('(no label)');
    name.querySelector('.dim').textContent = slot.handle + (slot.id === current ? L(' · in use') : '');
    li.append(name);
    if (slot.id !== current) {
      const pass = document.createElement('input');
      pass.type = 'password';
      pass.placeholder = L('passphrase');
      pass.autocomplete = 'current-password';
      pass.hidden = true;
      const go = document.createElement('button');
      go.textContent = L('Sign in');
      go.onclick = async () => {
        if (pass.hidden) { pass.hidden = false; pass.focus(); return; }
        const pw = enc.encode(pass.value);
        pass.value = '';
        // Another tab may have saved it since the list was drawn.
        await signIn((await slots.get(slot.id) || slot).blob, pw, false);
      };
      pass.onkeydown = (e) => { if (e.key === 'Enter') go.click(); };
      li.append(pass, go);
    }
    const forget = document.createElement('button');
    forget.textContent = L('Forget');
    forget.title = L('Remove from this device (your key files are not affected)');
    forget.onclick = async () => {
      if (!confirm(L`Forget “${slot.label}” on this device? Without a downloaded key file it is gone for good.`)) return;
      await slots.remove(slot.id);
      wake.forgotten(slot.id);
      mail.forgotten(slot.id);
      ring.forgotten(slot.id);
      renderSlots();
    };
    li.append(forget);
    ul.append(li);
  }
  const mine = list.find((x) => x.id === current);
  $('backup-stale').hidden = !current || !(mine?.stale || backupStale);
}

// ---- contacts: people in the Chats tab (docs/CONTACTS-UX.md) ---------------------------------
// One row per person: a contact with an open chat is shown by its chat row. A row opens the
// person pane; its button does the primary action (Tor: connect; otherwise: invite).
const UNDO_MS = 8000;
let undoTimer = 0;                   // a removed contact can be put back while it runs
let keysBack = [];                   // …and with it the keys for calls and letters
let person = null;                   // the contact whose pane is open (hex)

/** Contacts as [{ hex, flags, nick, handle, name, verified, onion }] (none for a temporary identity). */
function contactRows() {
  if (!app.identity_label()) return [];
  return app.contacts().split('\n').filter(Boolean).map((l) => {
    const [hex, flags, nick, handle] = l.split('\t');
    return { hex, flags: Number(flags), nick, handle, name: nick || handle, verified: (Number(flags) & 1) === 1, onion: (Number(flags) & CONTACT_HAS_ONION) !== 0 };
  });
}

function renderContacts() {
  const saved = !!app.identity_label();
  const rows = contactRows();
  const inChat = new Set([...chats.values()].map((c) => c.peerHex));
  const ul = $('contacts');
  ul.replaceChildren();
  for (const r of rows) {
    // What they left is shown even beside a chat that has ended.
    if (inChat.has(r.hex) && !mail.count(r.hex)) continue;
    const li = document.createElement('li');
    li.dataset.hex = r.hex;
    li.innerHTML = '<span class="dot"></span><span class="grow"><b></b><span class="sub"></span></span><button class="act"></button>';
    li.querySelector('b').textContent = `${r.name}${r.verified ? ' ✔' : ''}`;
    avatar(li, r.name);
    const tor = TOR && r.onion;
    const up = tor ? online.get(r.hex) : undefined;
    li.classList.toggle('ok', up === true);
    const left = mail.count(r.hex);
    li.querySelector('.sub').textContent = left ? Ln(left, '{0} message left for you', '{0} messages left for you') : tor ? (up === undefined ? L('Connect through Tor') : up ? L('Online') : L('Offline: write now, sent when they are back')) : TOR ? L('Invite needed (no Tor address)') : ring.can(r.hex) ? L('Chat without a code') : L('Invite to chat');
    const act = li.querySelector('.act');
    act.textContent = left ? L('Read now') : tor ? L('Connect') : ring.can(r.hex) ? L('Chat') : L('Invite');
    act.onclick = (e) => { e.stopPropagation(); contactAction(r); };
    rowButton(li, () => showPerson(r.hex));
    if (person === r.hex && !$('v-person').hidden) li.classList.add('active');
    ul.append(li);
  }
  $('contacts-note').replaceChildren();
  if (!saved) {
    $('contacts-note').append(L('Contacts are kept in a saved identity. '));
    const b = document.createElement('button');
    b.textContent = L('Save your identity');
    b.onclick = () => openSettings('identity-card');
    $('contacts-note').append(b);
  } else if (!rows.length) {
    $('contacts-note').textContent = L('No contacts yet. Add one from their contact card (＋ New → Add a contact), or with “Add to contacts” in a chat.');
  }
  $('contacts-note').hidden = saved && rows.length > 0;
  $('share-strip').hidden = !saved || rows.length >= 3;
  if (person && !$('v-person').hidden) renderPerson();
  filterPeople();
}

// Who is online (§28.7, Tor mode): each contact's onion is asked for a stream, dropped at once.
// Only while the page is on screen, and only if the setting is on.
const LOOK_MS = 180_000;
const LOOKS = 3;                     // at a time
const LOOK_MAX = 24;                 // per round; the next round goes on from there
const online = new Map();            // contact hex → true | false (as last seen)
let lookAt = 0;                      // where the next round starts
let looked = 0, looking = false;     // when the last round began; one runs
if (globalThis.ephemTorLab) globalThis.ephemLookAtContacts = lookAtContacts; // lab: now
async function lookAtContacts(now = true) {
  if (!TOR) return;
  if (!$('c-reach').checked || !app.identity_label()) {
    if (!online.size) return;
    online.clear();
    return renderContacts();
  }
  if (looking || !torReady || document.hidden || (!now && Date.now() - looked < LOOK_MS)) return;
  const inChat = new Set([...chats.values()].map((c) => c.peerHex));
  const all = contactRows().filter((r) => r.onion && !inChat.has(r.hex));
  if (!all.length) return;
  looking = true;
  looked = Date.now();
  const from = lookAt % all.length;
  const round = [...all.slice(from), ...all.slice(0, from)].slice(0, LOOK_MAX);
  lookAt = from + round.length;
  const who = app.lock_name();
  const worker = async () => {
    for (let r = round.shift(); r; r = round.shift()) {
      const up = await app.contact_probe(r.hex);
      if (who !== app.lock_name() || !$('c-reach').checked) return; // signed out, or switched off, meanwhile
      if (up === undefined || online.get(r.hex) === up) continue;
      online.set(r.hex, up);
      renderContacts();
    }
  };
  await Promise.all(Array.from({ length: LOOKS }, worker));
  looking = false;
}

/** The search field appears once there are 8 rows or more; it filters chats and contacts. */
function filterPeople() {
  const rows = [...document.querySelectorAll('#chats li, #contacts li')];
  $('i-people').hidden = rows.length < 8 && !$('i-people').value;
  const q = $('i-people').value.trim().toLowerCase();
  for (const li of rows) li.hidden = !!q && !li.textContent.toLowerCase().includes(q);
}

function contactAction(r) {
  if (TOR && r.onion) return connectContact(r.hex, r.name);
  if (ring.can(r.hex)) return ring.call(r);
  // An invite: the chat then recognises the pinned key (name and ✔).
  home();
  $('b-invite').click();
  setStatus(L`invite for ${r.name}: send it to them`);
}

function showPerson(hex) {
  person = hex;
  if (shown) shown.root.remove();
  shown = null;
  setTab('chats');
  showPane('v-person');
  renderPerson();
  renderList();
  renderContacts();
}

function renderPerson() {
  const r = contactRows().find((x) => x.hex === person);
  if (!r) {
    person = null;
    return home();
  }
  if (document.activeElement !== $('p-name')) $('p-name').value = r.nick;
  $('p-name').placeholder = r.handle;
  $('p-avatar').className = 'dot';
  avatar($('p-avatar').parentElement, r.name);
  $('p-verified').textContent = r.verified ? L('verified ✔') : L('not verified');
  $('p-verified').className = 'pill' + (r.verified ? ' ok' : '');
  $('p-handle').textContent = L`${r.handle} · the handle comes from their key; the name above is yours for them.`;
  const tor = TOR && r.onion;
  $('b-p-go').textContent = tor ? L('Connect through Tor') : ring.can(r.hex) ? L('Chat') : L('Invite to a chat');
  $('p-tor').hidden = TOR || !r.onion;
  const up = tor ? online.get(r.hex) : undefined;
  $('p-mode').textContent = tor ? `${up === undefined ? '' : up ? L('Online now. ') : L('Not reachable when Ephem last looked: you can call and write, it is sent when they are back. ')}` + L('No code is needed, if their Ephem is open in Tor mode, signed in, and you are in their contacts too.')
    : TOR ? L('This contact has no Tor address yet: send them an invite. After one chat “Connect” works.')
      : ring.can(r.hex) ? L('No code is needed: they are called, if their Ephem is open in direct mode and signed in. You will both see each other’s IP address.') + (ring.silent(r.hex) ? ` ${L('One of their devices has not answered for a long time and is no longer called: chat with it once more to change that.')}` : '')
        : L('Direct mode: a chat still needs an invite (two codes). The contact pins their key and name, so the chat shows who it is.');
  $('p-who').textContent = r.name;
  $('p-fp').textContent = app.contact_fingerprint(r.hex);
  $('b-p-verify').hidden = r.verified;
}

/** Removed at once, also in the saved identity: closing the tab must not bring anyone back. */
function removeContact() {
  const r = contactRows().find((x) => x.hex === person);
  if (!r || app.remove_contact(r.hex) !== 0) return;
  person = null;
  persist();
  wake.removed(r.hex);
  keysBack = [mail.removed(r.hex), ring.removed(r.hex)];
  clearTimeout(undoTimer);
  undoTimer = setTimeout(endUndo, UNDO_MS);
  $('toast-text').textContent = L`${r.name} removed.`;
  $('toast').hidden = false;
  home();
}

function endUndo() {
  keysBack = [];
  clearTimeout(undoTimer);
  $('toast').hidden = true;
}

function undoRemoval() {
  const back = keysBack;
  endUndo();
  if (app.undo_remove_contact() === 0) {
    persist();
    for (const f of back) f();
    for (const c of chats.values()) if (c.open && !c.over && !c.lost && !c.room) { mail.saved(c); ring.saved(c); }
  }
}

/** ＋ New → an invite; the chat it started, or null. */
function invite(show = true) {
  applyPrefs();
  return start(() => app.create_invite(Number($('s-ttl').value)), show);
}

/** ＋ New → Add a contact: paste or scan a card, and share ours. */
function showAdd(text = '') {
  if (shown) shown.root.remove();
  shown = null;
  setTab('chats');
  showPane('v-add');
  const saved = !!app.identity_label();
  $('card').hidden = !saved;
  $('card-none').hidden = saved;
  if (saved) renderCard();
  if (text) {
    $('t-card').value = text;
    $('i-card-name').value = app.card_nick(text) || '';
    $('i-card-name').focus();
  }
}

// After a change of contacts, nickname or settings: re-encrypt (the file key stays in wasm
// memory, §7.3), update the remembered slot, and flag the downloaded backup as out of date.
// Resolves to whether this device's copy is up to date now.
// `matters` = false: only what a refresh learnt (versions seen, addresses): saved, but the
// downloaded backup stays good, so no warning (a warning that is always on is read by nobody).
let backupStale = false; // this identity changed since its key file was downloaded
async function persist(matters = true) {
  backupStale ||= matters && !!app.identity_label();
  device.contactsChanged();
  if (matters) renderIdentity();
  const blob = app.resave_identity(true);
  if (!blob.length) return false;
  const slot = await slots.get(app.lock_name());
  if (slot) await slots.put({ ...slot, blob, stale: slot.stale || matters });
  if (matters) $('backup-stale').hidden = false;
  return !!slot;
}

async function remember(blob) {
  lock.ensure();
  const ok = await slots.put({ id: app.lock_name(), label: app.identity_label(), handle: app.handle(), blob, stale: false });
  if (!ok) error(L`All ${slots.MAX_SLOTS} identity slots on this device are used. Forget one first; the key file still works.`);
}

// Signs in with an encrypted key file; one identity per tab (Web Lock, §7.2).
async function signIn(blob, pw, rememberIt) {
  const typed = dec.decode(pw); // Rust wipes `pw`
  const r = app.load_identity(blob, pw);
  if (r !== 0 && lock.isPanic(typed)) {
    $('error').hidden = true;
    lock.panic(typed, app.key_label(blob), true, rememberIt);
    return false;
  }
  if (r === 0x43) {
    const open = [...chats.values()].filter((c) => !c.over).length;
    error(L`Close your open chats and rooms first (${open} open): the identity can change only while none is open.`);
    return false;
  }
  if (r !== 0) return false; // wrong passphrase or damaged file: the ERROR event said which
  backupStale = false;
  endUndo();
  if (!(await lockIdentity())) {
    app.new_temporary_identity();
    renderIdentity();
    error('E_DUPLICATE_SESSION');
    return false;
  }
  if (rememberIt) await remember(blob);
  renderIdentity();
  if (!shown) setStatus(L`signed in: ${app.identity_label()}`, 'ok');
  return true;
}

/** The relay server the user entered (§9.6): { url, user, pass }. */
let relay = null;

// ---- actions -------------------------------------------------------------------------------
// Kept per browser (not secret, §17.5): what a code reveals must not go back to the default on the
// next visit (a VPN that covers only IPv4 relies on "Drop IPv6").
const PREFS = { p: ['s-privacy', 'value'], v6: ['c-v6', 'checked'], r: ['c-read', 'checked'], t: ['c-typing', 'checked'], ttl: ['s-ttl', 'value'], on: ['c-reach', 'checked'], ph: ['c-photos', 'checked'] };
const PREFS_KEY = 'ephem-prefs';
function applyPrefs() {
  app.set_prefs(Number($('s-privacy').value), $('c-v6').checked, $('c-read').checked, $('c-typing').checked);
}
function savePrefs() {
  applyPrefs();
  try { localStorage.setItem(PREFS_KEY, JSON.stringify(Object.fromEntries(Object.entries(PREFS).map(([k, [id, p]]) => [k, $(id)[p]])))); } catch { /* private mode: this tab only */ }
}
function loadPrefs() {
  let s = null;
  try { s = JSON.parse(localStorage.getItem(PREFS_KEY)); } catch { /* private mode, or damaged */ }
  for (const [k, [id, p]] of Object.entries(PREFS)) {
    const e = $(id);
    const v = s?.[k];
    if (p === 'checked' ? typeof v === 'boolean' : [...e.options].some((o) => o.value === v)) e[p] = v;
  }
}

/** After a call that started a conversation: its Chat, on screen. */
function started(show = true) {
  const c = ensureChat(app.chat());
  if (c && show) display(c);
  return c;
}

/** Runs `create` and shows the chat it started (unless `show` is off); null if none was (the reason
 *  is on screen). */
function start(create, show = true) {
  const was = app.chat();
  create();
  return app.chat() === was ? null : started(show);
}

/** The "Got a code?" sheet (header button), from every tab. */
function openCodeSheet(text = '') {
  if (text) $('t-code').value = text;
  $('code-sheet').hidden = false;
  $('t-code').focus();
}
/** The dialog that is open, if any. */
const dialog = () => ['intro-sheet', 'code-sheet'].map($).find((d) => !d.hidden);
const closeCodeSheet = () => { $('code-sheet').hidden = true; };

/** Opens `ephem:example.com`; false if `text` is something else. */
function openSite(text) {
  const name = sites.siteIn(text);
  if (name) sites.openSite(name);
  return !!name;
}

function applyCode(raw, scanned, fromLink = false) {
  const v = raw.trim();
  if (!v) return;
  closeCodeSheet();
  if (openSite(v)) return;
  if (app.card_nick(v) !== undefined) return showAdd(v);
  if (/#c=/.test(v)) return channels.openLink(v);
  if (/#B=/.test(v)) return boards.openLink(v);
  const bridge = /#b=[\w-]+/.exec(v)?.[0];
  if (bridge) return openBridgeLink(bridge);
  const code = /[iarqt]=[\w-]+/.exec(v)?.[0];
  if (code && [...chats.values()].some((c) => [...c.root.querySelectorAll('.link')].some((l) => l.value.endsWith(`#${code}`)))) {
    return error(L('This is your own code, from a chat in this tab. Send it to the other person.'));
  }
  const info = app.code_info(v);
  // A code of the other mode (modes never mix, §28.2): open it there instead of failing.
  const wrong = (info & 0xff) && ((info & 0xff) === 5) !== TOR;
  if (wrong) return otherMode(v, info & 0xff);
  let sending = false;
  if ((info & 0xff) === 1 && (info >> 8) & FLAG_TRANSFER) {
    // Someone asks for this identity (§7.6).
    if (!app.identity_label()) return error(L('Sign in with the identity you want to move first, then open this code again.'));
    if (!confirm(L`This code asks for your identity “${app.identity_label()}”. Only continue if the other device is yours. Continue?`)) return;
    sending = true;
  }
  const kind = info & 0xff;
  const group = (kind === 1 || kind === 5) && (info >> 8) & FLAG_GROUP;
  if (group) {
    // Direct rooms connect everyone directly: every member sees every other member's IP
    // (§29.2). Over Tor nobody sees anyone's IP.
    const observer = (info >> 8) & FLAG_OBSERVER;
    const as = observer ? L(', as a read-only observer') : '';
    if (!confirm(kind === 5 ? L`This is an invite to a room${as}, through Tor. Join?`
      : L`This is an invite to a room${as}. Every member of the room will see your IP address, and you theirs. Join?`)) return;
  }
  if (kind === 1 && namesRelay(info)) {
    if (!relayAgreed()) return;
  } else if (fromLink && kind === 1 && !group && !sending) {
    // Opening a direct invite starts connectivity checks to its creator at once, which shows
    // them this device's IP address (security audit F-02): a link opened on page load waits for
    // a yes. A pasted or scanned code is already a deliberate act.
    if (!confirm(L('Open this chat invite? Its creator will see your IP address (LAN only shows just your local address).'))) return;
  }
  applyPrefs();
  if (app.apply_code(v, scanned) !== 0) return;
  // Answers and reconnect codes go to the chat that made the invite (Rust finds it).
  if (kind !== 1 && kind !== 5) return;
  const c = answering(info);
  if (!c) return;
  c.transferring = sending ? 'sender' : null;
  c.room = group ? { owner: false, role: (info >> 8) & FLAG_OBSERVER ? 2 : 1, confirmed: kind === 5 } : null;
  c.title = group ? L('Room (joining)') : L('Chat (connecting)');
  if (kind === 5) {
    c.status(L('connecting via Tor'));
    waiting(c, L('Connecting through Tor…'), L('Reaching your peer\'s onion service. This usually takes 10–60 seconds; their tab must be open.'));
  }
  $('t-code').value = '';
}

/** The chat that an invite with `info` just started here. */
/** Whether opening a code makes our browser try the address of a relay server at once (§9.6). */
const namesRelay = (info) => info >> 16 && $('s-privacy').value !== '0';
const relayAgreed = () => confirm(L('This invite names a relay server its creator uses. If there is no direct path, the chat goes through it. The server and the creator will see your IP address; the server never sees what you write. Go on?'));

function answering(info, show = true) {
  const c = started(show);
  if (!c) return null;
  c.lan = !!((info >> 8) & FLAG_LAN);
  c.myIdx = 1;
  return c;
}

/** Whom to introduce the person in `c` to. */
function introSheet(c) {
  const list = intro.others(c), close = () => { $('intro-sheet').hidden = true; };
  $('intro-title').textContent = L`Introduce ${c.title} to…`;
  $('intro-none').hidden = list.length > 0;
  $('intro-how').hidden = !list.length;
  $('intro-list').replaceChildren(...list.map((x) => {
    const li = document.createElement('li'), b = document.createElement('button');
    b.textContent = x.title;
    b.onclick = () => { close(); intro.propose(c, x); };
    li.append(b);
    return li;
  }));
  $('b-intro-x').onclick = close;
  $('intro-sheet').hidden = false;
  ($('intro-list').querySelector('button') || $('b-intro-x')).focus();
}

/** Instead of codes: what `c` waits for, and "Cancel". */
function waiting(c, title, text) {
  c.$('note-title').textContent = title;
  c.$('note-text').textContent = text;
  c.$('b-again').textContent = L('Cancel');
  c.show('v-note');
}

/** `v` is a code of the other mode. An invite opens there (a page change, so it asks when a chat
 *  would end); an answer or reconnect code belongs to a tab in that mode. */
function otherMode(v, kind) {
  const frag = /#[it]=[\w-]+/.exec(v)?.[0];
  if ((kind !== 1 && kind !== 5) || !frag) {
    return error(TOR ? L('This is a direct mode code. Open it in the tab, in direct mode, that made the invite.') : L('This is a Tor mode code. Open it in the tab, in Tor mode, that made the invite.'));
  }
  const live = [...chats.values()].some((c) => c.open) ? L(' Your open chats here end.') : '';
  const ask = TOR ? L('This is a direct mode invite. Open it in direct mode? There the other person can see your IP address.') : L('This is a Tor mode invite. Open it in Tor mode?');
  if (!confirm(ask + live)) return;
  leaving = true;
  location.href = (TOR ? './' : 'tor.html') + frag;
}

// ---- erasing Ephem from this device (wipe.html, §17.6) ----------------------------------------
const wiping = globalThis.BroadcastChannel ? new BroadcastChannel('ephem-wipe') : null;

/** Leaves the app for the page that erases; `mark`: 'all' = it does, 'tab' = another tab does. */
function toWipe(mark) {
  leaving = true;
  try { sessionStorage.setItem('ephem-wipe', mark); } catch { /* it asks again there */ }
  location.replace('wipe.html'); // no way back into this page with the Back button
}

function wipe() {
  if (!confirm(L('Erase Ephem from this device? Every chat ends, and your identities, contacts, channels and boards stored here are deleted. This cannot be undone.'))) return;
  leaveAll('all');
}

/** Ends every chat and erases: in the open on a page of its own ('all'), or without a word
 *  ('quiet', lock.js). */
function leaveAll(how) {
  wiping?.postMessage(how);
  // The people in the chats see them end. Chats of our other device go on there.
  for (const c of chats.values()) if (!c.remote) held(c)?.close();
  setTimeout(how === 'all' ? toWipe : startAgain, 300, 'all');
}

function startAgain() {
  leaving = true;
  location.replace(location.pathname); // without the fragment: a new start
}

async function copyLink(box) {
  // Best-effort clipboard clear after 60 s (§8.7).
  if (await copyField(box.querySelector('.link'), box.querySelector('.copy'))) setTimeout(() => navigator.clipboard.writeText('').catch(() => {}), 60000);
}

/** Copies a link field and says so on its “Copy link” button; without clipboard access the text
 *  is selected instead. */
async function copyField(field, btn) {
  try {
    await navigator.clipboard.writeText(field.value);
    btn.textContent = L('Copied');
    setTimeout(() => (btn.textContent = L('Copy link')), 1500);
    return true;
  } catch {
    field.select();
    return false;
  }
}

/** The `n` bytes of text that `writeText` put into the slot. */
const typed = (n) => text(app.text_ptr(), n);

function writeText(msg) {
  // Zero-copy on our side: UTF-8 goes straight into the wasm text slot (§11.6).
  const { read, written } = enc.encodeInto(msg, mem(app.text_ptr(), app.text_cap()));
  return read < msg.length ? -1 : written;
}

/** An action the core refused with code `r`. */
function refused(r) {
  const name = errName(r);
  error(name === 'E_PEER_OFFLINE' ? L('You are not connected right now. Try again once the chat has reconnected.') : name);
}

function send(ev, c) {
  ev.preventDefault();
  const box = c.$('t-msg');
  if (c.tray.length && !files.sendTray(c)) return;
  const msg = box.value;
  if (!msg.trim()) return box.focus();
  const n = writeText(msg);
  if (n < 0) return error('E_MESSAGE_TOO_LARGE');
  if (c.composing?.mode === 'edit') {
    const r = A(c).edit(c.composing.seq, n);
    if (r < 0) return refused(r);
    const m = c.msgs.get(keyOf(c.myIdx, c.composing.seq));
    if (m) setEdited(c, m, msg);
    stopComposing(c); // brings back the draft
  } else {
    const reply = replying(c);
    if (c.remote) c.remote.say(msg, reply);
    else {
      const seq = A(c).send(n, reply?.sender ?? 0, reply?.seq ?? 0);
      if (seq < 0) return refused(seq);
      addMessage(c, c.myIdx, seq, msg, A(c).chat_ttl(), reply);
    }
    stopComposing(c);
    box.value = '';
  }
  box.focus();
  clearTimeout(c.typingTimer);
}

/** The message that is being answered in chat `c`, or null. */
const replying = (c) => (c.composing?.mode === 'reply' ? { sender: c.composing.sender, seq: c.composing.seq } : null);

/** Announces file `f` in chat `c`, as an answer to `reply` (or null). Its message, or null. */
function announce(c, f, reply) {
  A(c);
  const seq = app.file_send(writeText(f.name), f.size, f.photo ? 1 : f.voice ? 2 : 0, f.photo ? f.w | (f.h << 16) : f.voice, reply?.sender ?? 0, reply?.seq ?? 0);
  if (seq < 0) {
    refused(seq);
    return null;
  }
  return addMessage(c, c.myIdx, seq, files.label(f), A(c).chat_ttl(), reply);
}

function onTyping(c) {
  if (!c.open) return;
  A(c).typing(true);
  clearTimeout(c.typingTimer);
  c.typingTimer = setTimeout(() => { if (chats.has(c.id)) A(c).typing(false); }, 4000);
}

function setChatTtl(c) {
  const v = Number(c.$('s-chat-ttl').value);
  const r = A(c).set_ttl(v);
  if (r < 0) {
    c.$('s-chat-ttl').value = String(A(c).chat_ttl());
    return error(errName(r));
  }
  // The other device says so itself.
  if (!c.remote) sysLine(c, v ? L`You set messages to disappear after ${TTL_LABEL[v]}.` : L('You turned off disappearing messages.'));
}

// ---- identity (§7.2, §7.3) -----------------------------------------------------------------
const download = (bytes, name) => saveBlob(new Blob([bytes], { type: 'application/octet-stream' }), name);

function saveBlob(blob, name) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = name;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
}

function saveIdentity() {
  const label = $('i-label').value.trim();
  if (!label) return error(L('Give the identity a label, for example “Home”. It is how you find it when you sign in.'));
  const p1 = $('i-pass').value;
  if ([...p1].length < 12) return error(L('The passphrase must be at least 12 characters.'));
  if (p1 !== $('i-pass2').value) return error(L('The passphrases differ.'));
  $('i-pass').value = $('i-pass2').value = '';
  if (lock.isPanic(p1)) return error(L('This cannot be the passphrase. Choose something else.'));
  const pw = enc.encode(p1);
  let blob = app.save_identity(label, pw); // pw is wiped by Rust
  if (!blob.length) return;
  // Settings kept under the temporary identity move into the new key file.
  let moved = false;
  if (ramBridges && app.set_section(0x05, ramBridges) === 0) {
    ramBridges = '';
    moved = true;
  }
  moved = channels.moveToKeyFile() || moved;
  if (moved) blob = app.resave_identity(false);
  download(blob, keyFileName());
  $('t-keytext').value = b64u(blob);
  $('id-saved').hidden = false;
  backupStale = false;
  lockIdentity();
  if ($('c-remember').checked) remember(app.resave_identity(true)).then(renderIdentity);
  renderIdentity();
}

const keyFileName = () => `ephem-${app.identity_label().replace(/[^\w-]+/g, '_') || 'identity'}.p2pkey`;

async function downloadBackup() {
  const blob = app.resave_identity(false);
  if (!blob.length) return;
  download(blob, keyFileName());
  const slot = await slots.get(app.lock_name());
  if (slot) await slots.put({ ...slot, blob: app.resave_identity(true), stale: false });
  backupStale = false;
  $('backup-stale').hidden = true;
}

async function loadIdentity() {
  let bytes;
  const f = $('i-file').files[0];
  try {
    bytes = f ? new Uint8Array(await f.arrayBuffer()) : unb64u($('t-keyin').value);
  } catch {
    return error('E_KEYFILE_INVALID');
  }
  const pw = enc.encode($('i-pass-in').value);
  $('i-pass-in').value = '';
  if (await signIn(bytes, pw, $('c-remember-in').checked)) {
    $('id-load').hidden = true;
    $('i-file').value = '';
    $('t-keyin').value = '';
  }
}

async function unlockTransferred(c) {
  const pw = enc.encode(c.$('i-xfer-pass').value);
  c.$('i-xfer-pass').value = '';
  if (!c.receivedBlob || !(await signIn(c.receivedBlob, pw, c.$('c-xfer-remember').checked))) return;
  if (confirm(L('Signed in. Download a backup of the key file now?'))) download(c.receivedBlob, keyFileName());
  endTransfer(c);
}

// ---- QR scanner (§8.2): BarcodeDetector where it really supports QR, else rqrr in wasm (iOS) --
async function qrDetector() {
  // iOS can expose BarcodeDetector without QR support; trust it only if it lists qr_code.
  if (!('BarcodeDetector' in globalThis)) return null;
  try {
    const formats = await globalThis.BarcodeDetector.getSupportedFormats();
    return formats.includes('qr_code') ? new globalThis.BarcodeDetector({ formats: ['qr_code'] }) : null;
  } catch {
    return null;
  }
}

// One frame through the wasm decoder. Even frames: the whole picture (long side ≤ 1280 px);
// odd frames: a centre square at native resolution, which doubles the pixels per QR module.
function wasmScan(video, ctx, n) {
  const [vw, vh] = [video.videoWidth, video.videoHeight];
  let sx = 0, sy = 0, sw = vw, sh = vh;
  if (n % 2) {
    sw = sh = Math.round(Math.min(vw, vh) * 0.7);
    sx = Math.round((vw - sw) / 2);
    sy = Math.round((vh - sh) / 2);
  }
  const k = Math.min(1, 1280 / Math.max(sw, sh));
  const w = Math.round(sw * k);
  const h = Math.round(sh * k);
  ctx.canvas.width = w;
  ctx.canvas.height = h;
  ctx.drawImage(video, sx, sy, sw, sh, 0, 0, w, h);
  const img = ctx.getImageData(0, 0, w, h);
  // One documented copy (§11.6): camera frame → preallocated wasm scan buffer.
  const ptr = app.scan_buf(img.data.length);
  mem(ptr, img.data.length).set(img.data);
  return { text: app.scan(w, h), size: `${w}×${h}` };
}

async function scan(onText) {
  const video = $('scan-video');
  $('scanner').hidden = false;
  $('scan-status').textContent = L('Starting the camera…');
  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: 'environment', width: { ideal: 1920 }, height: { ideal: 1080 } },
      audio: false,
    });
  } catch {
    $('scanner').hidden = true;
    return error(L('The camera is not available. Paste the code instead.'));
  }
  let active = true;
  scanStop = () => {
    active = false;
    for (const t of stream.getTracks()) t.stop();
    video.srcObject = null;
    $('scanner').hidden = true;
    scanStop = null;
  };
  video.srcObject = stream;
  await video.play().catch(() => {});
  let detector = await qrDetector();
  const ctx = document.createElement('canvas').getContext('2d', { willReadFrequently: true });
  let frames = 0;
  while (active) {
    await new Promise((r) => setTimeout(r, 150));
    if (!active || !video.videoWidth) continue;
    const t0 = performance.now();
    let found = '';
    let info = '';
    if (detector) {
      try {
        found = (await detector.detect(video))[0]?.rawValue || '';
        info = L('native detector');
      } catch {
        detector = null; // broken detector: fall back to wasm for good
      }
    }
    if (!found && !detector) {
      const r = wasmScan(video, ctx, frames);
      found = r.text;
      info = `wasm ${r.size}`;
    }
    frames++;
    $('scan-status').textContent = L`Looking for a code… ${frames} frames · ${info} · ${Math.round(performance.now() - t0)} ms`;
    if (found && /#[iarqtkbcB]=/.test(found)) {
      scanStop();
      onText(found);
    } else if (found) {
      $('scan-status').textContent = L('That QR code is not an Ephem code.');
    }
  }
}

// ---- codes arriving by link (§8.7) ---------------------------------------------------------
const bc = 'BroadcastChannel' in globalThis ? new BroadcastChannel('p2pchat-codes') : null;

const FRAGMENT = /^#([iarqtkbcB]=|tab=)/;
function takeFragment() {
  const h = location.hash;
  if (!FRAGMENT.test(h)) return null;
  history.replaceState(null, '', location.pathname);
  return h;
}

// Answers and reconnect codes belong to the tab that holds the chat: hand them over.
function forward(code) {
  return new Promise((resolve) => {
    if (!bc) return resolve(false);
    const t = setTimeout(() => resolve(false), 500);
    bc.onmessage = (e) => {
      if (e.data?.ack === code) {
        clearTimeout(t);
        resolve(true);
      }
    };
    bc.postMessage({ code });
  });
}

if (bc) {
  bc.addEventListener('message', (e) => {
    const code = e.data?.code;
    if (typeof code !== 'string' || !app || !app.code_fits(code)) return;
    bc.postMessage({ ack: code });
    applyCode(code, false);
  });
}

// ---- version pinning (§17.1): a new build waits until the user agrees ------------------------
let workerRegistered = false;
async function registerWorker() {
  if (workerRegistered || !('serviceWorker' in navigator)) return;
  workerRegistered = true;
  $('b-update').onclick = applyUpdate;
  $('b-update-later').onclick = () => { $('update').hidden = true; };
  const reg = await navigator.serviceWorker.register('sw.js', { updateViaCache: 'none' }).catch(() => null);
  if (!reg) return;
  let reloading = false;
  const reload = () => { if (!reloading) { reloading = leaving = true; location.reload(); } };
  const offer = (w, version) => {
    updateWorker = w;
    $('update-text').textContent = version ? L`A new version of Ephem is available (build ${version}).` : L('A new version of Ephem is available.');
    $('update').hidden = false;
  };
  navigator.serviceWorker.addEventListener('message', (e) => {
    const d = e.data || {};
    if (d.accepted && updateWorker && e.source === updateWorker && !d.version) return reload(); // the user said yes
    if (d.failed) return error(L('The update could not be downloaded completely, so nothing was changed. Try Update again in a few minutes.'));
    // A worker reports its build and the build the user accepted: a newer worker that is already
    // running (the app was closed and reopened) still serves the accepted build until Update.
    if (d.version && (e.source !== navigator.serviceWorker.controller || d.version !== d.accepted)) offer(e.source, d.version);
  });
  const ask = (w) => { if (w && navigator.serviceWorker.controller) w.postMessage('version'); }; // first install: nothing to replace
  ask(reg.waiting);
  ask(navigator.serviceWorker.controller);
  reg.addEventListener('updatefound', () => {
    const w = reg.installing;
    w?.addEventListener('statechange', () => { if (w.state === 'installed') ask(w); });
  });
  navigator.serviceWorker.addEventListener('controllerchange', () => { if (updateWorker) reload(); });
  document.addEventListener('visibilitychange', () => { if (!document.hidden) reg.update().catch(() => {}); });
}

function applyUpdate() {
  const live = [...chats.values()].some((c) => c.open);
  if (live && !confirm(L('Updating reloads Ephem and ends your open chats. Update now?'))) return;
  updateWorker?.postMessage('activate');
}

// ---- contact cards (§7.5) ----------------------------------------------------------------------
function renderCard() {
  const code = app.my_card(false, Number($('s-card-ttl').value));
  if (!code) return;
  renderCodeBox($('card').querySelector('.codebox'), 6, code);
  const exp = app.card_expires();
  $('card-expiry').textContent = exp ? L`This card works until ${new Date(exp * 1000).toLocaleDateString()}.` : L('This card never expires.');
  // The choice is for the next card: this one keeps the date it was shared with.
  if ((Number($('s-card-ttl').value) === 0) !== (exp === 0)) $('card-expiry').textContent += L(' To change that, reset your card in Settings → Your identity: the cards you shared then stop working.');
}

/** Says so if `name` does not fit (names are kept as at most 32 bytes of UTF-8). */
function longName(name) {
  const long = enc.encode(name.trim()).length > 32;
  if (long) error(L('That name is too long: at most 32 Latin letters, or about 16 in other alphabets.'));
  return long;
}

function addCard(text, name) {
  if (name && longName(name)) return;
  if (!app.identity_label()) return error(L('Sign in with a saved identity first: contacts live in its key file.'));
  const code = app.add_card(text, name ?? app.card_nick(text) ?? '');
  if (ERR[code] === 'E_NOT_PERMITTED') error(L('That is your own contact card: send it to the people who should reach you.'));
  if (code !== 0) return;
  persist();
  $('t-code').value = '';
  $('t-card').value = '';
  $('i-card-name').value = '';
  home();
  if (phone()) backToList(); // the new contact is in the list
  setStatus(TOR ? L('contact added: Connect to chat') : L('contact added'), 'ok');
}

// The chat came through our card from someone who is not a contact yet (§28.4 case 3).
function showCardRequest(c) {
  if (!c.cardRequest || !c.open) return;
  c.$('card-req-text').textContent = L`${c.peerNick || c.$('peer').dataset.handle || L('Someone')} (from your contact card) wants to connect. Compare the safety code, then accept or decline.`;
  c.$('card-req').hidden = false;
  // Nothing of the chat is shown before the user accepts.
  c.$('f-send').hidden = true;
  c.$('log').hidden = true;
}

/** A contact saved before the peer's HELLO has no name yet: give it the nickname it sent. */
function fillContactNick(c) {
  if (!c.peerNick || !c.peerHex || !app.identity_label()) return;
  const row = contactRows().find((r) => r.hex === c.peerHex);
  if (row && !row.nick && app.rename_contact(row.hex, c.peerNick) === 0) persist();
}

function answerCardRequest(c, accept) {
  c.cardRequest = false;
  c.$('card-req').hidden = true;
  if (!accept) return c.$('b-leave').click();
  c.$('f-send').hidden = false;
  c.$('log').hidden = false;
  renderPreview(c);
  // Their nickname may not have arrived yet (the request can come before HELLO over a slow
  // Tor path): saved without one, it is filled in when HELLO comes (fillContactNick).
  saveContact(c);
}

// ---- Tor mode (§28) --------------------------------------------------------------------------
function connectContact(hex, name) {
  const r = contactRows().find((x) => x.hex === hex);
  if (r && device.call(r)) return;
  if (app.contact_connect(hex) !== 0) return;
  const c = started();
  if (!c) return;
  // The chat opens at once: what is written before they answer waits in this tab (§13.6).
  c.calling = true;
  c.myIdx = 1;
  c.title = name;
  c.peerHex = hex;
  c.$('peer').dataset.handle = r?.handle || '';
  c.$('sas').hidden = true;
  openChat(c, L`Calling ${name} through Tor: usually 10–60 seconds, if their Ephem is open in Tor mode and signed in. You can write already: it is sent when they are reached, today or later, as long as this tab stays open. Nothing is stored.`);
  c.$('s-chat-ttl').disabled = true;
  c.status(L('connecting via Tor'));
  c.reading = mail.count(hex) > 0;
  mail.deliver(c);
}

/** A message the contact left at relays (mail.js), as a line of its own: it is no message of this
 *  chat, so it cannot be answered to or reacted to. */
function letterLine(c, body, at) {
  const li = sysLine(c, body);
  li.className = 'them';
  const text = document.createElement('span');
  text.className = 'body';
  text.textContent = body;
  const meta = document.createElement('span');
  meta.className = 'meta';
  meta.textContent = L`left ${new Date(at * 1000).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' })}`;
  li.replaceChildren(text, meta);
  if (!onScreen(c)) {
    c.unread++;
    noticeMessage(c, c.title);
    renderList();
  }
  return li;
}

/** `n` messages that contact `hex` left were found at relays, and no chat with them is open. */
function lettersArrived(hex, n) {
  const r = contactRows().find((x) => x.hex === hex);
  if (!r || !n) return;
  notify(L('New message in Ephem'));
  notice(`mail:${hex}`, r.name, Ln(n, '{0} message left for you', '{0} messages left for you'), () => contactAction(r));
}

// Test hooks, set before the page loads (a page script cannot set them: the CSP allows only our
// files): `ephemTorLab`, the offline lab's bridge lines, NAT hint and Tor network
// (checks/tor-lab; `bridges: null` = use the settings as a user would); `ephemTorLog`, an arti
// log level for the console (diagnostics of live runs).
let torBegun = null; // resolves once the Tor client was asked to start (or waits for bridges)
let ramBridges = '';
function beginTor() {
  const lab = globalThis.ephemTorLab;
  if (lab?.bridges) return startTor(lab.bridges, false);
  if (bridges.waiting()) {
    $('tor-state').textContent = TOR_WAITS;
    setStatus(...torChip());
    return;
  }
  return startTor(bridges.DEFAULT_BRIDGES, false);
}

async function startTor(lines, custom) {
  if (torStarted) return;
  const lab = globalThis.ephemTorLab;
  const log = lab?.log || globalThis.ephemTorLog;
  if (log) app.tor_log(log);
  const check = JSON.parse(app.bridges_check(lines));
  if (!check.usable) {
    $('tor-state').textContent = L('Your bridges cannot be used: fix them under Settings → Tor connection.');
    return;
  }
  const key = `dir:${check.bridges.join(',')}`;
  const cache = await torCache(key);
  // Only now: who sees `torStarted` uses the client at once (the link to our other device).
  if (torStarted) return;
  torStarted = true;
  torSince = Date.now();
  torCustom = custom;
  torCacheKey = key;
  app.tor_start(lines, lab?.nat || '', lab?.network || '', cache);
  setInterval(saveTorCache, 30 * 60 * 1000);
  renderBridges();
  device.begin();
}

// ---- Tor bridges (Appendix F.2) ----
const savedBridges = () => (app.identity_label() ? app.section(0x05) : ramBridges);

function renderBridges(text = savedBridges()) {
  if (!TOR) return;
  const { lines, fallback } = bridges.unsaved(text);
  if (document.activeElement !== $('t-bridges') && !$('t-bridges').dataset.draft) {
    $('r-br-custom').checked = !!lines;
    $('r-br-auto').checked = !lines;
    $('t-bridges').value = lines;
    $('c-br-fallback').checked = fallback;
  }
  $('br-custom').hidden = !$('r-br-custom').checked;
  $('b-br-share').hidden = !lines;
  const using = !torStarted ? '' : torCustom ? L('Tor is using your bridges.') : L('Tor is using the Tor Project\'s Snowflake.');
  const differs = torStarted && !!lines !== torCustom;
  const fromLink = $('t-bridges').dataset.draft === 'link' ? L('Bridges from a link: check them, then “Use this setting”.') : '';
  $('br-state').textContent = [fromLink, using, differs ? L('Your saved setting differs: it applies after a reload.') : ''].filter(Boolean).join(' ');
}

function showBridgeProblems(check) {
  const ul = $('br-problems');
  ul.replaceChildren();
  for (const p of check.problems) {
    const li = document.createElement('li');
    li.className = p.error ? 'bad' : 'dim';
    li.textContent = L`Line ${p.line}: ${p.error ? L('not used') : L('note')}: ${p.text}.`;
    ul.append(li);
  }
  if (!check.usable) {
    const li = document.createElement('li');
    li.className = 'bad';
    li.textContent = L('No usable snowflake bridge: a line needs the bridge fingerprint (url= and ice= are optional: without them, the Tor Project\'s broker and public STUN servers are used).');
    ul.append(li);
  }
  ul.hidden = !ul.children.length;
}

async function applyBridges() {
  const custom = $('r-br-custom').checked;
  const text = custom ? bridges.saved($('t-bridges').value, $('c-br-fallback').checked) : '';
  if (custom) {
    const check = JSON.parse(app.bridges_check($('t-bridges').value));
    showBridgeProblems(check);
    if (!check.usable) return;
  } else $('br-problems').hidden = true;
  if (app.identity_label()) {
    if (app.set_section(0x05, text) !== 0) return;
    await persist();
  } else ramBridges = text;
  bridges.setWaiting(custom);
  delete $('t-bridges').dataset.draft;
  renderBridges(text);
  if (!torStarted) {
    startTor(custom ? bridges.effective(text) : bridges.DEFAULT_BRIDGES, custom);
  } else if (custom !== torCustom || custom) {
    const again = app.identity_label() ? L('sign in again') : L('paste your bridges again (a temporary identity keeps them only in this tab)');
    if (confirm(L`Tor restarts with this setting: the page reloads, open chats end, and you ${again}. Reload now?`)) location.reload();
  }
}

// A `#b=` link fills the setting (not applied until the user says so).
function openBridgeLink(frag) {
  const lines = bridges.fromLink(frag);
  if (lines === null) return error(L('This bridge link is damaged.'));
  openSettings('settings');
  $('r-br-custom').checked = true;
  $('br-custom').hidden = false;
  $('t-bridges').value = lines;
  $('t-bridges').dataset.draft = 'link';
  showBridgeProblems(JSON.parse(app.bridges_check(lines)));
  renderBridges();
  $('bridges-box').scrollIntoView();
}

// After a sign-in: the identity's bridges start a waiting Tor, or are offered for the next start.
function bridgesOnIdentity() {
  if (!TOR) return;
  const text = savedBridges();
  renderBridges(text);
  if (!torStarted && bridges.waiting() && text) startTor(bridges.effective(text), true);
}

// Warm start (§28.3): the public Tor directory (consensus, authority certificates,
// microdescriptors) is kept in IndexedDB between sessions. Nothing about chats, peers or keys.
let torCacheKey = '';
function torDb(mode, fn) {
  return new Promise((resolve) => {
    const req = indexedDB.open('ephem-tor', 1);
    req.onupgradeneeded = () => req.result.createObjectStore('dir');
    req.onerror = () => resolve(undefined);
    req.onsuccess = () => {
      const db = req.result;
      const t = db.transaction('dir', mode);
      const r = fn(t.objectStore('dir'));
      t.oncomplete = () => { db.close(); resolve(r.result); };
      t.onerror = () => { db.close(); resolve(undefined); };
    };
  });
}
// A snapshot is gzip bytes; anything else (an older format) is ignored.
const torCache = (key) => torDb('readonly', (s) => s.get(key)).then((v) => (v instanceof Uint8Array ? v : new Uint8Array())).catch(() => new Uint8Array());
function saveTorCache() {
  const snap = app.tor_cache();
  if (snap.length) torDb('readwrite', (s) => s.put(snap, torCacheKey)).catch(() => {});
}

// ---- boot ----------------------------------------------------------------------------------
const io = new IntersectionObserver((entries) => {
  const touched = new Set();
  for (const e of entries) {
    const c = chats.get(Number(e.target.closest('.chatroot')?.dataset.chat));
    if (!c) continue;
    const m = c.msgs.get(e.target.dataset.key);
    if (!m) continue;
    if (e.isIntersecting) c.visibleTheirs.add(m);
    else c.visibleTheirs.delete(m);
    touched.add(c);
  }
  for (const c of touched) flushRead(c);
}, { threshold: 0.6 });

async function main() {
  // Never inside another page's frame (security audit W-9): GitHub Pages cannot send
  // `frame-ancestors`, and a framing page could overlay clicks on ours (codes, "Codes match").
  if (window.top !== window.self) {
    document.body.textContent = L('Ephem does not run inside another page. Open it in its own tab.');
    return;
  }
  // A Tor invite or bridge link opens in Tor mode, every other code in direct mode (modes never
  // mix, §28.2). Channel links open where they are (channels always go through Tor).
  if (/^#[tb]=/.test(location.hash) !== TOR && /^#[iarqtb]=/.test(location.hash)) {
    location.replace((TOR ? './' : 'tor.html') + location.hash);
    return;
  }
  const erased = await lock.begin();
  const frag = takeFragment();
  mod = await import(TOR ? './pkg/ephem_tor.js' : './pkg/ephem.js');
  ({ App, qr_svg_path, photo_info, audio_info } = mod);
  // The wasm module is fetched with the SHA-384 pinned in the page (§17.2).
  const wasmSri = document.querySelector('meta[name="ephem-wasm"]')?.content;
  const wasmUrl = new URL(TOR ? './pkg/ephem_tor_bg.wasm' : './pkg/ephem_bg.wasm', import.meta.url);
  wasm = await mod.default({ module_or_path: fetch(wasmUrl, wasmSri ? { integrity: wasmSri } : {}) });
  app = new App();
  metaPtr = app.meta_ptr();
  perf.init({
    memories: () => [['wasm (app)', wasm.memory.buffer.byteLength], ...channels.memories()],
    chats: () => [...chats.values()].filter((c) => c.open && !c.room).map((c) => ({
      name: c.title || 'chat', via: TOR ? 'Tor' : 'direct', lat: c.lat || [],
      rtt: (/RTT (\d+) ms/.exec(c.pathText || '') || [])[1] ? `${/RTT (\d+) ms/.exec(c.pathText)[1]} ms` : '',
    })),
  });
  channels.init({ TOR, phone, app, copyField, mod: TOR ? mod : null, showPane, paneOnScreen, setTab, setStatus, torFailed: tunnelTorFailed, error, persist, scan, download, notify, notice, openSite, ramSections: () => !app.identity_label() });
  boards.init({ TOR, app, copyField, mod: TOR ? mod : null, ch: channels.channelApp(), showPane, paneOnScreen, setTab, error, persist });
  tips.init({
    TipTalk: mod.TipTalk, engine: channels.engineNow, solve: boards.solve, owned: channels.ownedChannels, openOwn: channels.showOwner, setTab, paneOnScreen, error, notify, notice,
  });
  sites.init({
    showPane, setTab, download, open: channels.openFound, addContact: showAdd,
    cardName: (code) => app.card_nick(code),
    card: () => {
      const code = app.identity_label() && app.my_card(false, Number($('s-card-ttl').value));
      return code ? `${baseUrl()}#k=${code}` : '';
    },
    own: () => [...channels.ownLinks(), ...boards.ownLinks()],
  });
  wake.init({
    app, A, TOR, ch: channels.channelApp, chats: () => chats, contactRows, persist, error, b64u, unb64u, torReady: () => torReady,
  });
  mail.init({
    app, A, TOR, ch: channels.channelApp, chats: () => chats, contactRows, persist, b64u, unb64u, torReady: () => torReady,
    line: sysLine, letter: letterLine, arrived: lettersArrived, changed: renderContacts,
  });
  // Codes that reach the other side by themselves (ring.js, intro.js).
  const codes = {
    // What a code is; 0 if it is for a room or moves an identity: nobody may start those this way.
    kindOf: (code) => { const info = app.code_info(code); return (info >> 8) & (FLAG_GROUP | FLAG_TRANSFER) ? 0 : info & 0xff; },
    apply: (code) => app.apply_code(code, false),
    wait: (c, name, title, text) => { c.title = name; c.status(L('connecting')); waiting(c, title, text); renderList(); },
    chats: () => chats, b64u, later, error, notify, close: closeChat,
  };
  const answer = (code, show) => {
    // Nobody can be asked under the lock: then it is a no.
    if (namesRelay(app.code_info(code)) && (lock.locked() || !relayAgreed())) return null;
    applyPrefs();
    return app.apply_code(code, false) === 0 ? answering(app.code_info(code), show) : null;
  };
  ring.init({ ...codes, app, A, TOR, contactRows, persist, unb64u, display, invite: () => invite(), answer: (code) => answer(code, true), changed: renderContacts, show: showCode });
  // The new chat does not take the screen: the other person may agree minutes later.
  intro.init({
    ...codes, sysLine, invite: () => invite(false), answer: (code) => answer(code, false), nameOf: (c) => c.title, cleanName: files.cleanName,
    can: (c) => !!held(c) && app.can_introduce(), send: (c, kind, bytes) => (held(c) ? app.send_note(kind, bytes) : 1),
  });
  device.init({
    app, mod, ch: channels.channelApp, A, chats: () => chats, error, b64u, unb64u, persist, contactRows, setStatus, display, typed, react, saveContact, leave, ended,
    torReady: () => torReady, torStarted: () => torStarted,
    flushRead: () => flushRead(shown),
    contactsNew: () => { for (const c of chats.values()) renderPeer(c); },
    // The home device: its chats as they are, and what the user does in them from elsewhere.
    itemKeys: (c) => [...c.$('log').children].map((li) => li.dataset.key || li.dataset.sys).filter(Boolean),
    knows: (c) => !!held(c)?.knows(1 - c.myIdx),
    call: (hex) => {
      const r = contactRows().find((x) => x.hex === hex);
      if (!r?.onion) return L('Your other device does not have this contact, or no Tor address for them.');
      const open = [...chats.values()].find((c) => !c.over && !c.room && c.peerHex === hex);
      if (!open) connectContact(hex, r.name);
      return '';
    },
    say: (c, msg, reply, cid) => {
      const n = writeText(msg);
      const seq = A(c).send(n, reply?.sender ?? 0, reply?.seq ?? 0);
      if (seq < 0) return explain(errName(seq));
      addMessage(c, c.myIdx, seq, msg, A(c).chat_ttl(), reply).cid = cid;
      return '';
    },
    edit: (c, m, msg) => { const n = writeText(msg); if (A(c).edit(m.seq, n) >= 0) setEdited(c, m, msg); },
    remove: (c, m) => deleteMessage(c, m, false),
    ttl: (c, v) => { c.$('s-chat-ttl').value = String(v); setChatTtl(c); },
    read: (c, seq) => { readUpTo(c, seq); c.unread = 0; renderList(); },
    // The other devices: a chat of the home device on this screen.
    create: ensureChat,
    drop: (c) => { c.over = true; closeChat(c); },
    opened: (c) => { openChat(c, ''); c.pathText = L('through Tor, by your other device'); renderPath(c); c.$('b-drop').hidden = true; },
    status: (c, label, cls) => { if (c.label !== label || c.cls !== cls) c.status(label, cls); renderPeer(c); },
    asked: (c, on) => {
      if (on === c.cardRequest) return;
      c.cardRequest = on;
      if (on) return showCardRequest(c);
      c.$('card-req').hidden = true;
      c.$('f-send').hidden = c.$('log').hidden = false;
    },
    line: sysLine, expire: removeMessage, add: addMessage, deleted: markDeleted, edited: setEdited, level: setLevel, unread: countUnread,
    reacted: (c, m, list) => { m.reactions = new Map(list); renderReactions(c, m); },
    waiting: (c, cid, t) => {
      const li = document.createElement('li');
      li.className = 'me waiting';
      li.dataset.cid = cid;
      li.textContent = `${t} 🕓`;
      li.title = L('On its way to your other device');
      c.$('log').append(li);
      if (c === shown) toBottom();
    },
  });
  $('b-erase').onclick = wipe;
  if (wiping) wiping.onmessage = ({ data }) => {
    if (data !== 'quiet') return toWipe('tab');
    lock.makeWay();
    startAgain();
  };
  lock.init({
    app, b64u, unb64u, error, wipe, leave: leaveAll, minPass: 12, remember: () => remember(app.resave_identity(true)),
    busy: () => call.active() || voice.active(), locking: () => { files.closeViewer(); voice.stop('keep'); }, unlocked: () => later(() => {
      flushRead(shown);
      const f = heldLink;
      heldLink = '';
      if (f) openFragment(f);
    }),
  }, !!erased);
  if (erased) {
    await lock.restore(erased);
    lockIdentity();
  }
  $('c-home').onchange = () => device.setHome($('c-home').checked);
  $('c-other').onchange = () => device.setAlone(!$('c-other').checked);
  renderIdentity();
  if (TOR) torBegun = beginTor();

  for (const box of document.querySelectorAll('#v-start .codebox, #v-add .codebox')) {
    box.querySelector('.copy').onclick = () => copyLink(box);
    box.querySelector('.share').onclick = () => navigator.share({ url: box.querySelector('.link').value }).catch(() => {});
  }
  for (const b of document.querySelectorAll('.tabs [role=tab]')) {
    b.onclick = () => {
      setTab(b.dataset.tab);
      if (b.dataset.tab === 'settings') return openSettings();
      // Phones: a tab opens on its list; a row (or its + button) opens a page with Back.
      if (phone()) {
        backToList();
        if (b.dataset.tab !== 'chats') channels.prepare();
        return;
      }
      if (b.dataset.tab === 'chats') return shown ? display(shown) : home();
      channels.openTab(b.dataset.tab);
    };
  }
  $('b-back').onclick = backToList;
  $('error').onclick = () => { $('error').hidden = true; };
  for (const li of document.querySelectorAll('#list-settings [data-go]')) rowButton(li, () => openSettings(li.dataset.go));
  $('b-new').onclick = home;
  $('b-invite').onclick = invite;
  $('b-code').onclick = () => ($('code-sheet').hidden ? openCodeSheet() : closeCodeSheet());
  $('b-code-close').onclick = closeCodeSheet;
  $('code-sheet').onclick = (e) => { if (e.target === $('code-sheet')) closeCodeSheet(); };
  $('b-apply').onclick = () => applyCode($('t-code').value, false);
  const notCard = () => error(L('That is not a contact card. Cards are links with #k=; invites go in ⌗ Code.'));
  $('b-add-card').onclick = () => {
    const t = $('t-card').value.trim();
    if (app.card_nick(t) === undefined) return notCard();
    addCard(t, $('i-card-name').value.trim() || app.card_nick(t) || '');
  };
  $('t-card').oninput = () => { if (!$('i-card-name').value) $('i-card-name').value = app.card_nick($('t-card').value.trim()) || ''; };
  const cardOnly = (t) => (app.card_nick(t.trim()) !== undefined ? showAdd(t.trim()) : notCard());
  $('r-br-auto').onchange = $('r-br-custom').onchange = () => { $('br-custom').hidden = !$('r-br-custom').checked; };
  $('b-br-apply').onclick = applyBridges;
  $('t-bridges').oninput = () => { $('t-bridges').dataset.draft = '1'; };
  $('b-br-share').onclick = () => {
    $('br-link').value = bridges.shareLink($('t-bridges').value);
    $('br-link').hidden = false;
    $('br-link').select();
  };
  $('b-scan-card').onclick = () => scan(cardOnly);
  $('b-scan').onclick = () => { closeCodeSheet(); scan((t) => applyCode(t, true)); };
  $('b-scan-cancel').onclick = () => scanStop?.();
  files.init({
    select: (c) => (chats.has(c.id) ? held(c) : null), changed: (c, m) => device.touch(c, m.li.dataset.key), replying, stopComposing,
    enc, photoInfo: photo_info, audioInfo: audio_info, overTor, error, announce, toBottom, save: saveBlob,
    autoShow: () => $('c-photos').checked,
    atBottom: (c) => c === shown && atBottom(),
  });
  $('viewer').onclick = files.closeViewer;
  call.init({
    error, sysLine, notify, display, b64u, unb64u,
    can: (c) => (c.remote || overTor(c) || !held(c) ? 0 : app.can_call()),
    send: (c, bytes) => (held(c) && app.send_call(bytes) === 0 ? '' : L('The other person cannot be reached right now.')),
    iceServers: () => [...app.stun().split('\n').filter(Boolean).map((urls) => ({ urls })), ...(relay ? [{ urls: relay.url, username: relay.user, credential: relay.pass }] : [])],
    lanOnly: (c) => c.lan || $('s-privacy').value === '0',
    noV6: () => $('c-v6').checked,
    busy: () => voice.stop('keep'),
  });
  voice.init({ error, onScreen, canSend: files.canSend, done: files.addVoice });
  $('c-photos').onchange = savePrefs;
  // A file dropped beside a chat would replace the page, and every chat with it.
  const fileDrag = (e) => e.dataTransfer?.types.includes('Files');
  addEventListener('dragover', (e) => { if (fileDrag(e)) e.preventDefault(); });
  addEventListener('drop', (e) => {
    if (!fileDrag(e)) return;
    e.preventDefault();
    if (shown && !$('chat-slot').hidden && !lock.locked()) files.add(shown, [...e.dataTransfer.files]);
  });
  $('b-room').onclick = () => {
    applyPrefs();
    if (app.create_room() !== 0) return;
    const c = started();
    if (!c) return;
    c.room = { owner: true, role: 0, confirmed: true };
    c.myIdx = OWNER;
    c.title = L('Your room');
    c.$('sas').hidden = true;
    c.$('peer').textContent = L('Your room');
    c.$('peer').dataset.handle = '';
    c.$('verified').textContent = L('owner');
    // A room has a path to every member, not one of its own.
    c.pathText = L('Every member has their own connection to you.');
    renderPath(c);
    c.$('b-drop').hidden = true;
    c.$('verified').className = 'pill ok';
    c.status(L('room open'), 'ok');
    openChat(c, L`Room created. Invite members one at a time; everyone connects ${TOR ? L('through Tor') : L('directly')} to everyone else.`);
  };
  $('b-id-receive').onclick = () => {
    if (!confirm(L('Receive an identity from your other device? This tab switches to it once received.'))) return;
    applyPrefs();
    const c = start(() => app.create_transfer_invite(Number($('s-ttl').value)));
    if (c) c.transferring = 'receiver';
  };
  $('b-backup').onclick = downloadBackup;
  $('disp').ontoggle = () => { if ($('disp').open) renderDisplay(); };
  // Performance: refreshed every second while open; the overlay while switched on.
  let hudOn = false;
  try { hudOn = localStorage.getItem('ephem-hud') === '1'; } catch { /* private mode */ }
  $('c-hud').checked = hudOn;
  $('hud').hidden = !hudOn;
  $('c-hud').onchange = () => {
    hudOn = $('c-hud').checked;
    $('hud').hidden = !hudOn;
    try { hudOn ? localStorage.setItem('ephem-hud', '1') : localStorage.removeItem('ephem-hud'); } catch { /* private mode */ }
  };
  setInterval(() => {
    if ($('perf').open) $('perf-text').textContent = perf.report();
    if (hudOn) $('hud').textContent = perf.brief();
  }, 1000);
  $('b-disp-copy').onclick = () => navigator.clipboard?.writeText($('disp-text').textContent).catch(() => {});
  $('b-go-add').onclick = () => showAdd();
  $('b-share-card').onclick = () => showAdd();
  $('b-card-save').onclick = () => openSettings('identity-card');
  $('i-people').oninput = filterPeople;
  $('p-name').onchange = () => { if (person && !longName($('p-name').value) && app.rename_contact(person, $('p-name').value) === 0) persist(); };
  $('b-p-go').onclick = () => { const r = contactRows().find((x) => x.hex === person); if (r) contactAction(r); };
  $('b-p-verify').onclick = () => { if (person && app.verify_contact(person) === 0) persist(); };
  $('b-p-remove').onclick = removeContact;
  $('b-undo').onclick = undoRemoval;
  $('b-card-reset').onclick = () => {
    if (!confirm(L('Reset your contact card? Every card you shared stops working for a first contact.'))) return;
    app.my_card(true, Number($('s-card-ttl').value));
    renderCard();
  };
  $('s-card-ttl').onchange = renderCard;
  $('i-nick').onchange = () => {
    if (longName($('i-nick').value)) return;
    if (app.set_nick($('i-nick').value) === 0 && app.identity_label()) persist();
  };
  // Network change (§13): try an in-band ICE restart while the channel may still be up.
  // Tor: lost links we dialled are dialled again at once (a phone coming back from the
  // background, a new network), instead of waiting out the backoff.
  const netChanged = () => {
    if (TOR) { app.tor_redial_now(); device.hurry(); }
    else if ([...chats.values()].some((c) => c.open)) { app.restart_ice(); tunnel.hurry(); }
  };
  addEventListener('online', netChanged);
  navigator.connection?.addEventListener?.('change', netChanged);
  $('s-lang').append(...Object.entries(LANGS).map(([l, name]) => new Option(name, l, false, l === lang)));
  $('s-lang').onchange = (e) => {
    const busy = app.identity_label() || [...chats.values()].some((c) => c.open);
    if (busy && !confirm(L('Changing the language reloads Ephem: open chats end, and you sign in again. Reload now?'))) {
      e.target.value = lang;
      return;
    }
    setLang(e.target.value);
    leaving = true;
    location.reload();
  };
  // Switching mode loads the other page: open chats end (§28.2). Ask only when one is live.
  for (const a of document.querySelectorAll('a.mode-switch')) {
    a.onclick = (e) => {
      if (![...chats.values()].some((c) => c.open && !c.remote)) return;
      if (confirm(L('Switching mode reloads Ephem and ends your open chats. Switch now?'))) leaving = true;
      else e.preventDefault();
    };
  }
  // Leaving or reloading the page ends every chat for good: the browser asks first.
  addEventListener('beforeunload', (e) => {
    if (!leaving && [...chats.values()].some((c) => c.open && !c.remote)) e.preventDefault();
  });
  $('b-id-save').onclick = () => {
    // After a save the form still shows the key file's text: the next tap starts anew.
    $('id-save').hidden = !$('id-save').hidden && $('id-saved').hidden;
    $('id-load').hidden = $('id-saved').hidden = true;
  };
  $('b-id-load').onclick = () => { $('id-load').hidden = !$('id-load').hidden; $('id-save').hidden = true; };
  $('b-id-temp').onclick = () => {
    if (app.new_temporary_identity() !== 0) return error(L('Close your open chats first: an identity can only change while none is open.'));
    endUndo();
    lockIdentity();
    renderIdentity();
  };
  $('b-id-do-save').onclick = saveIdentity;
  $('b-id-do-load').onclick = loadIdentity;
  loadPrefs();
  for (const [id] of Object.values(PREFS)) $(id).onchange = savePrefs;
  $('c-reach').onchange = () => { savePrefs(); lookAtContacts(); };
  // Own STUN servers (§9.3; direct mode): kept in localStorage, not secret (§17.5).
  const stun = (text, save) => {
    const n = app.set_stun(text);
    $('stun-state').textContent = n === 0 ? L('Not used: only stun:host[:port] addresses, at most 4 (a relay server goes into the next field).')
      : text.trim() ? Ln(n, 'New chats use this STUN server.', 'New chats use these {0} STUN servers.') : L('New chats use the default STUN servers.');
    if (n && save) try { text.trim() ? localStorage.setItem('ephem-stun', text.trim()) : localStorage.removeItem('ephem-stun'); } catch { /* private mode */ }
  };
  try { $('t-stun').value = localStorage.getItem('ephem-stun') || ''; } catch { /* private mode */ }
  if ($('t-stun').value) stun($('t-stun').value, false);
  $('t-stun').onchange = () => stun($('t-stun').value, true);
  // Own relay server (§9.6; direct mode). Its password is a login of the user's, not a key: it is
  // kept like the rest here, and erased with it.
  const setRelay = (save) => {
    const v = { url: $('t-relay').value.trim(), user: $('t-relay-user').value.trim(), pass: $('t-relay-pass').value };
    $('relay-login').hidden = !v.url;
    const ok = app.set_relay(v.url, v.user, v.pass);
    if (!ok) app.set_relay('', '', ''); // not the one entered before, either: the screen says none is used
    relay = ok && v.url ? v : null;
    $('relay-state').textContent = !v.url ? ''
      : ok ? L('New chats and calls go through this server when there is no direct path. It sees both IP addresses, when you talk and how much, never what. The other person is told. One of you having a server is enough.')
      : L('Not used yet: it needs an address like turn:host:port or turns:host:port, a user name and a password.');
    if (save) try { relay ? localStorage.setItem('ephem-relay', JSON.stringify(relay)) : localStorage.removeItem('ephem-relay'); } catch { /* private mode */ }
  };
  try {
    const v = JSON.parse(localStorage.getItem('ephem-relay'));
    if (v) [$('t-relay').value, $('t-relay-user').value, $('t-relay-pass').value] = [v.url, v.user, v.pass];
  } catch { /* private mode, or damaged: none */ }
  setRelay(false);
  for (const id of ['t-relay', 't-relay-user', 't-relay-pass']) $(id).onchange = () => setRelay(true);
  $('c-notify').checked = notifyOn();
  $('c-notify').onchange = async () => {
    let on = $('c-notify').checked;
    if (on && 'Notification' in globalThis) on = (await Notification.requestPermission().catch(() => 'denied')) === 'granted';
    $('c-notify').checked = on;
    try { on ? localStorage.setItem('ephem-notify', '1') : localStorage.removeItem('ephem-notify'); } catch { /* private mode */ }
  };
  document.addEventListener('visibilitychange', () => {
    flushRead(shown);
    if (TOR && !document.hidden) { app.tor_redial_now(); device.hurry(); lookAtContacts(false); }
  });
  // Keyboard: Alt+1/2/3 the tabs, Alt+↑/↓ the previous/next chat, Escape back to the list (phone).
  document.addEventListener('keydown', (e) => {
    if (lock.locked()) return;
    if (e.altKey && ['1', '2', '3'].includes(e.key)) {
      e.preventDefault();
      document.querySelectorAll('.tabs [role=tab]')[Number(e.key) - 1].click();
    } else if (e.altKey && (e.key === 'ArrowUp' || e.key === 'ArrowDown')) {
      const list = [...document.querySelectorAll('#chats li')];
      if (!list.length) return;
      e.preventDefault();
      const i = list.findIndex((l) => l.classList.contains('active'));
      list[(i + (e.key === 'ArrowDown' ? 1 : list.length - 1)) % list.length].click();
    } else if (e.key === 'Escape' && !$('viewer').hidden) {
      files.closeViewer();
    } else if (e.key === 'Escape' && dialog()) {
      dialog().hidden = true;
    } else if (e.key === 'Tab' && dialog()) {
      // The dialog is modal: Tab goes round inside it.
      const f = [...dialog().querySelectorAll('textarea, button')].filter((x) => x.offsetParent);
      const i = f.indexOf(document.activeElement) + (e.shiftKey ? -1 : 1);
      e.preventDefault();
      f[(i + f.length) % f.length].focus();
    } else if (e.key === 'Escape' && !$('b-back').hidden && phone() && !e.target.closest('textarea, input')) {
      backToList();
    }
  });

  setInterval(() => {
    app.tick(document.hidden);
    if (TOR) device.tick();
    lookAtContacts(false);
    const c = shown;
    if (c && !c.$('diag').hidden) c.$('diag-core').textContent = A(c).diag();
    if (TOR && !torReady) {
      const t = app.tor_status();
      if (t && !torDown) $('tor-state').textContent = L`Connecting to Tor through Snowflake: ${t}${t.startsWith('0%') && Date.now() - torSince > 30_000 ? L('. Nothing answers yet: the Snowflake broker may be blocked on this network, or no volunteer proxy is free. Ephem keeps trying; you can set your own bridges in Settings → Tor connection.') : ''}`;
    } else if (TOR) renderReach();
    if (c) {
      const s = c.codeExpires ? Math.max(0, Math.round((c.codeExpires - Date.now()) / 1000)) : -1;
      c.$('expiry').textContent = s >= 0 && !c.$('v-code').hidden ? L`Code expires in ${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}` : '';
    }
  }, 1000);
  addEventListener('pagehide', () => {
    app.close_all();
    device.leave();
  });

  $('ios-note').hidden = navigator.standalone !== true;
  const build = document.querySelector('meta[name="ephem-build"]')?.content;
  if (build) $('build').textContent = L`Build ${build}.`;
  registerWorker();

  home();
  // Phones start on the list (Appendix F.3.1); a link opens its pane below.
  if (phone()) backToList();
  if (TOR) setStatus(L('starting Tor'));
  // A link opened into this tab (or, installed on Android, into this window) changes only the
  // fragment: no load, so it is handled here.
  addEventListener('hashchange', () => { const f = takeFragment(); if (f) openFragment(f); });
  globalThis.launchQueue?.setConsumer((p) => {
    const h = p.targetURL && new URL(p.targetURL).hash;
    if (h && h !== frag && FRAGMENT.test(h)) openFragment(h);
  });
  if (frag) await openFragment(frag);
  if (erased?.settings) openSettings();
}

let heldLink = ''; // came while Ephem was locked: opened after it

/** Opens what a link's fragment names: a tab, a channel, a board, bridges or a code. */
async function openFragment(frag) {
  if (lock.locked()) {
    heldLink = frag;
    return;
  }
  if (frag.startsWith('#tab=')) {
    const t = frag.slice(5);
    if (t === 'follow' || t === 'own') {
      setTab(t);
      if (phone()) channels.prepare();
      else channels.openTab(t);
    }
    return;
  }
  if (frag.startsWith('#c=')) return channels.openLink(frag);
  if (frag.startsWith('#B=')) return boards.openLink(frag);
  if (frag.startsWith('#b=')) return openBridgeLink(frag);
  if (TOR && frag.startsWith('#t=')) {
    // The invite is dialled by the Tor client, so that has to exist first.
    await torBegun;
    if (!torStarted) {
      openCodeSheet(baseUrl() + frag);
      return error(L('Tor waits for your own bridges. Set them in Settings → Tor connection, then tap “Open code”.'));
    }
  }
  if (frag.startsWith('#i=') || frag.startsWith('#t=') || frag.startsWith('#k=')) return applyCode(frag, false, true);
  if (await forward(frag)) {
    $('handoff-title').textContent = L('Code delivered');
    $('handoff-text').textContent = L('The code was passed to your open Ephem tab. You can close this tab.');
    showPane('v-handoff');
    return;
  }
  // An answer or reconnect code for a chat of this tab (none here: a fresh tab holds none).
  if (app.code_fits(frag)) return applyCode(frag, false);
  openCodeSheet(baseUrl() + frag);
  error(L('Open this code in the tab that holds the chat (or that created the invite), or paste it there.'));
}

main().catch((e) => {
  setStatus(L('error'), 'bad');
  // The Tor build of the accepted version is fetched on first use (sw.js); once a newer version is
  // deployed the host no longer serves it and the integrity check fails. The worker is registered
  // even then, so a newer version can be offered (Update), never switched to without the user.
  const msg = `${e?.message || e}`;
  error(L`Ephem could not start: ${msg}${/import|module|integrity|fetch|load/i.test(msg) ? L(' — this version\'s files may no longer be on the server. If an Update bar appears, tap Update; otherwise reload in a minute.') : ''}`);
  registerWorker();
});
