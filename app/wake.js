// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright 2026 Anton (darkcite)
// Waking a contact's sleeping device with Web Push (docs/P2P-CHAT.md §30). Off by default.
//
// A device that allows it subscribes at its browser's push service and tells its saved contacts,
// inside the encrypted chat, where: the address, the keys to write to it, and their own name
// sealed for this device. A contact whose call finds nobody posts one encrypted message there,
// through a Tor exit; the service worker (sw.js) opens the seal and shows a notification. No
// server of ours, no message text, and nothing about contacts in the clear on the device.
import { L } from './i18n.js';

const TLV_WAKE = 0x08;               // key-file section: { own: { device: … }, theirs: { contact: … } }
const WAKE = 0x14;                   // record type (crates/proto/src/frame.rs `rtype`)
const MAX_SECTION = 24 * 1024;       // of the key file's 64 KiB; the contacts heard longest ago go first
const MAX_BODY = 4096;               // MAX_NOTE (crates/proto/src/frame.rs)
const MAX_DEVICES = 4;
const NAME = 32;                     // a contact's name, padded: every message has one size
const SEALED = 12 + NAME + 16;
const READY_MS = 15_000;
const EVERY_MS = 10 * 60_000;        // between two notifications to one contact
// Who sends (RFC 8292 wants it; Apple refuses a message without): the app, the same for everyone.
const SUBJECT = 'https://darkcite.github.io/ephem/';
const enc = new TextEncoder();
const subtle = crypto.subtle;
const $ = (id) => document.getElementById(id);

let h = null;                        // what app.js lends us (init)
let who = '';                        // lock name of the signed-in identity
let state = { own: {}, theirs: {} };
let me = null;                       // this browser's record (see `record`)
let busy = false;
const sent = new Map();              // contact → when we last woke them

export function init(host) {
  h = host;
  $('c-wake').onchange = () => turn($('c-wake').checked);
  $('c-wake-name').onchange = async () => { await record({ ...me, names: $('c-wake-name').checked }); };
  $('b-wake-test').onclick = test;
}

// ---- this browser's record: what the service worker needs, in IndexedDB (not secret from this
// device; erased by wipe.js). { dev, owner, key, names, texts } --------------------------------

function db(mode, fn) {
  return new Promise((ok, fail) => {
    const req = indexedDB.open('ephem-wake', 1);
    req.onupgradeneeded = () => req.result.createObjectStore('me');
    req.onerror = () => fail(req.error);
    req.onsuccess = () => {
      const t = req.result.transaction('me', mode);
      const r = fn(t.objectStore('me'));
      t.oncomplete = () => { req.result.close(); ok(r.result); };
      t.onerror = () => { req.result.close(); fail(t.error); };
    };
  });
}

async function record(r) {
  me = r;
  await db('readwrite', (s) => s.put(r, 'me'));
}

const texts = () => ({
  named: L`${'{0}'} wants to talk`, // the service worker puts the name in
  title: L('A contact wants to talk'),
  body: L('Tap to open Ephem in Tor mode, then sign in.'),
  test: L('Test: your contacts can wake this device'),
});

// ---- the key-file section ----------------------------------------------------------------------

const plain = (o) => (o && typeof o === 'object' && !Array.isArray(o) ? o : {});
function parse(text) {
  try {
    const s = plain(JSON.parse(text));
    return { own: plain(s.own), theirs: plain(s.theirs) };
  } catch {
    return { own: {}, theirs: {} };
  }
}

/** Into the key file; the caller saves it. */
function write() {
  let text = JSON.stringify(state);
  const old = Object.entries(state.theirs).sort((a, b) => a[1].at - b[1].at);
  while (text.length > MAX_SECTION && old.length) {
    delete state.theirs[old.shift()[0]];
    text = JSON.stringify(state);
  }
  h.app.set_section(TLV_WAKE, text);
}

/** The identity of the tab may have changed. */
export async function onIdentity() {
  const id = h.app.identity_label() ? h.app.lock_name() : '';
  if (id === who) return render();
  who = id;
  sent.clear();
  state = parse(id ? h.app.section(TLV_WAKE) : '');
  me = await db('readonly', (s) => s.get('me')).catch(() => null) || { dev: h.b64u(crypto.getRandomValues(new Uint8Array(9))) };
  if (id !== who) return;
  render();
  if (mine()) check();
}

const mine = () => !!who && me?.owner === who;
const on = () => mine() && !!state.own[me.dev]?.e;

/** Browsers end subscriptions (and a restored key file has an old one): a new one, silently. */
async function check() {
  const id = who;
  const reg = await navigator.serviceWorker?.getRegistration('./');
  const sub = await reg?.pushManager?.getSubscription();
  if (id !== who || busy) return;
  if (sub && sub.endpoint === state.own[me.dev]?.e) return record({ ...me, texts: texts() });
  await renew().catch(async () => {
    if (id !== who) return;
    await off();
    h.error(L('Your contacts cannot wake this device any more: the browser ended it. Turn it on again in Settings.'));
  });
}

// ---- our address -------------------------------------------------------------------------------

/** A new subscription with new keys: the address contacts had before is dead. */
async function renew() {
  const id = who;
  // Not ready while the app's files are still being stored, or if that failed.
  const reg = await Promise.race([navigator.serviceWorker.ready, new Promise((ok) => setTimeout(ok, READY_MS))]);
  if (!reg) throw new Error(L('Ephem is not installed in this browser yet. Reload the page and try again in a minute.'));
  const pair = await subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign']);
  const q = await subtle.exportKey('raw', pair.publicKey);
  await (await reg.pushManager.getSubscription())?.unsubscribe();
  const sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: q });
  if (!service(sub.endpoint)) {
    await sub.unsubscribe();
    throw new Error(L('Ephem does not know the notification service of this browser.'));
  }
  const raw = crypto.getRandomValues(new Uint8Array(32));
  if (id !== who) return sub.unsubscribe();
  await record({ dev: me.dev, owner: who, names: !!me.names, texts: texts(), key: await subtle.importKey('raw', raw, 'AES-GCM', false, ['decrypt']) });
  state.own[me.dev] = {
    e: sub.endpoint,
    p: h.b64u(new Uint8Array(sub.getKey('p256dh'))),
    u: h.b64u(new Uint8Array(sub.getKey('auth'))),
    d: (await subtle.exportKey('jwk', pair.privateKey)).d,
    q: h.b64u(new Uint8Array(q)),
    k: h.b64u(raw),
    at: Date.now(),
  };
  write();
  await h.persist(false);
  tellAll();
}

/** Ends this browser's subscription. */
async function unsubscribe() {
  const reg = await navigator.serviceWorker?.getRegistration('./');
  await (await reg?.pushManager?.getSubscription())?.unsubscribe().catch(() => {});
  await record({ dev: me.dev, names: !!me.names });
}

async function off() {
  await unsubscribe();
  state.own[me.dev] = { at: Date.now() };
  write();
  await h.persist(false);
  tellAll();
  render();
}

async function turn(want) {
  if (busy) return;
  busy = true;
  say(want ? L('Asking your browser…') : '');
  try {
    if (!want) await off();
    else {
      const why = await refusal();
      if (why) say(why);
      else {
        await renew();
        say(L('On. Each contact learns it in your next chat with them.'));
      }
    }
  } catch (e) {
    console.error(e);
    say(L`Your browser refused: ${e?.message || e}`);
  }
  busy = false;
  render();
}

/** Why this browser cannot, or ''. Asks for the permission: call it from a tap. */
async function refusal() {
  if (!who) return L('Sign in with a saved identity first: only saved contacts can wake you.');
  if (!('PushManager' in globalThis) || !navigator.serviceWorker) {
    return /iPhone|iPad|Macintosh/.test(navigator.userAgent) && navigator.maxTouchPoints > 1
      ? L('On an iPhone or iPad, first add Ephem to the Home Screen (Share → Add to Home Screen) and open it from there.')
      : L('This browser cannot be woken by a notification.');
  }
  if ((await Notification.requestPermission()) !== 'granted') return L('Notifications are blocked for this site. Allow them in your browser\'s settings, then try again.');
  return '';
}

const say = (t) => { $('wake-state').textContent = t; };

function render() {
  $('c-wake').checked = on();
  $('c-wake').disabled = busy;
  $('c-wake-name').checked = !!me?.names;
  $('wake-more').hidden = !on();
  if (!on() && me?.owner && who && me.owner !== who) say(L('On for another identity of yours in this browser. Turning it on here moves it to this one.'));
}

// ---- telling contacts --------------------------------------------------------------------------

const rowOf = (c) => h.contactRows().find((r) => r.hex === c.peerHex);

/** `name`, sealed for our service worker. The IV comes from what is sealed, so it stays the same. */
async function seal(k, name) {
  const key = h.unb64u(k);
  const text = new Uint8Array(NAME);
  enc.encodeInto(name, text);
  const mix = new Uint8Array(key.length + NAME);
  mix.set(key);
  mix.set(text, key.length);
  const iv = new Uint8Array(await subtle.digest('SHA-256', mix)).slice(0, 12);
  const box = await subtle.encrypt({ name: 'AES-GCM', iv }, await subtle.importKey('raw', key, 'AES-GCM', false, ['encrypt']), text);
  const out = new Uint8Array(SEALED);
  out.set(iv);
  out.set(new Uint8Array(box), 12);
  return out;
}

/** Tells the saved contact of a connected 1:1 chat where our devices can be woken. */
export async function tell(c) {
  if (!who || c.room || c.remote || c.over || !Object.keys(state.own).length) return;
  const r = rowOf(c);
  if (!r) return;
  const mineNow = Object.values(state.own).filter((o) => o.e).sort((a, b) => b.at - a.at).slice(0, MAX_DEVICES);
  const list = await Promise.all(mineNow.map(async (o) => [o.e, o.p, o.u, o.d, o.q, h.b64u(await seal(o.k, r.name))]));
  let body = enc.encode(list.length ? JSON.stringify(list) : '');
  while (body.length > MAX_BODY) {
    list.pop();
    body = enc.encode(JSON.stringify(list));
  }
  if (!c.over) h.A(c).send_note(WAKE, body);
}

function tellAll() {
  for (const c of h.chats().values()) if (c.open && !c.over) tell(c);
}

// ---- contacts' addresses -----------------------------------------------------------------------

/** Who runs the push service at `url` ('' = none we know). The lab has its own. */
function service(url) {
  let u;
  try { u = new URL(url); } catch { return ''; }
  if (u.protocol !== 'https:' || u.username || u.password) return '';
  if (globalThis.ephemTorLab?.push?.host === u.host) return 'Lab';
  return u.port ? '' : h.app.push_service(u.hostname);
}

/** One address as a contact sent it, or null. */
function valid(t) {
  if (!Array.isArray(t) || t.length !== 6 || !t.every((x) => typeof x === 'string' && x.length <= 1024) || !service(t[0])) return null;
  const sizes = [65, 16, 32, 65, SEALED];
  try {
    return sizes.every((n, i) => h.unb64u(t[i + 1]).length === n) ? t : null;
  } catch {
    return null;
  }
}

/** The peer of `c` told where it can be woken. Kept once they are a contact. */
export function heard(c, bytes) {
  let list = [];
  try { list = bytes.length ? JSON.parse(new TextDecoder().decode(bytes)) : []; } catch { return; }
  if (!Array.isArray(list)) return;
  c.wake = list.slice(0, MAX_DEVICES).map(valid).filter(Boolean);
  keep(c);
}

/** `c`'s peer may just have become a contact. */
export function saved(c) {
  keep(c);
  tell(c);
}

function keep(c) {
  const r = who && c.wake && rowOf(c);
  if (!r || JSON.stringify(state.theirs[r.hex]?.t || []) === JSON.stringify(c.wake)) return;
  state.theirs[r.hex] = { t: c.wake, at: Date.now() };
  write();
  h.persist(false);
}

/** A contact was removed: this device's address changes, so they cannot wake it any more. (On our
 *  other device they stay a contact until they are removed there too, §7.7.) */
export async function removed(hex) {
  if (state.theirs[hex]) {
    delete state.theirs[hex];
    write();
    h.persist(false);
  }
  if (on()) await renew().catch(off);
}

/** The identity `id` was forgotten on this device. */
export async function forgotten(id) {
  if (id === who) return on() ? off() : undefined;
  me ||= await db('readonly', (s) => s.get('me')).catch(() => null);
  if (me?.owner === id) await unsubscribe();
}

/** What our other device knows (§7.7). True if it was news: the caller saves the key file. */
export function merge(text) {
  if (!who || !text) return false;
  const other = parse(text);
  const known = new Set(h.contactRows().map((r) => r.hex));
  let news = false, own = false;
  for (const [dev, o] of Object.entries(other.own)) {
    if (dev === me?.dev || !(o?.at > (state.own[dev]?.at || 0))) continue;
    state.own[dev] = o;
    news = own = true;
  }
  for (const [hex, o] of Object.entries(other.theirs)) {
    if (!known.has(hex) || !Array.isArray(o?.t) || !(o.at > (state.theirs[hex]?.at || 0))) continue;
    state.theirs[hex] = { t: o.t.map(valid).filter(Boolean), at: o.at };
    news = true;
  }
  if (news) write();
  if (own) tellAll();
  return news;
}

export const section = () => (who ? h.app.section(TLV_WAKE) : '');

// ---- waking (Tor mode only: the request must not carry our address) ------------------------------

const join = (...parts) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) { out.set(p, at); at += p.length; }
  return out;
};

const hkdf = async (salt, ikm, info, n) => new Uint8Array(await subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt, info }, await subtle.importKey('raw', ikm, 'HKDF', false, ['deriveBits']), n * 8));

/** Web Push message encryption (RFC 8291, one `aes128gcm` record). */
async function encrypt(p, u, message) {
  const theirs = h.unb64u(p);
  const pair = await subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits']);
  const ours = new Uint8Array(await subtle.exportKey('raw', pair.publicKey));
  const shared = new Uint8Array(await subtle.deriveBits({ name: 'ECDH', public: await subtle.importKey('raw', theirs, { name: 'ECDH', namedCurve: 'P-256' }, false, []) }, pair.privateKey, 256));
  const ikm = await hkdf(h.unb64u(u), shared, join(enc.encode('WebPush: info\0'), theirs, ours), 32);
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const key = await subtle.importKey('raw', await hkdf(salt, ikm, enc.encode('Content-Encoding: aes128gcm\0'), 16), 'AES-GCM', false, ['encrypt']);
  const iv = await hkdf(salt, ikm, enc.encode('Content-Encoding: nonce\0'), 12);
  const box = new Uint8Array(await subtle.encrypt({ name: 'AES-GCM', iv }, key, join(message, [2])));
  return join(salt, [0, 0, 16, 0, ours.length], ours, box); // record size 4096
}

/** The proof that the address was given to us (VAPID, RFC 8292): signed with its owner's key. */
async function vapid(url, d, q) {
  const pub = h.unb64u(q);
  const jwk = { kty: 'EC', crv: 'P-256', d, x: h.b64u(pub.subarray(1, 33)), y: h.b64u(pub.subarray(33)) };
  const key = await subtle.importKey('jwk', jwk, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  // Whole hours: our clock says nothing about us.
  const exp = (Math.floor(Date.now() / 3_600_000) + 12) * 3600;
  const part = (o) => h.b64u(enc.encode(JSON.stringify(o)));
  const head = `${part({ typ: 'JWT', alg: 'ES256' })}.${part({ aud: url.origin, exp, sub: SUBJECT })}`;
  const sig = new Uint8Array(await subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, enc.encode(head)));
  return `vapid t=${head}.${h.b64u(sig)}, k=${q}`;
}

/** Posts to one address; resolves to [HTTP status, what the service said]. */
async function post([e, p, u, d, q, tag]) {
  const url = new URL(e);
  const lab = globalThis.ephemTorLab?.push;
  const root = lab ? Uint8Array.from(atob(lab.root), (x) => x.charCodeAt(0)) : new Uint8Array();
  const said = await h.ch().wake(url.host, url.pathname + url.search, await vapid(url, d, q), await encrypt(p, u, h.unb64u(tag)), root);
  const i = said.indexOf(' ');
  return [Number(said.slice(0, i)), said.slice(i + 1)];
}

const taken = (status) => status >= 200 && status < 300;
const gone = (status) => status === 404 || status === 410;

/** Whether the contact of `c` can be woken from here, and may be now. */
export function can(c) {
  const r = h.TOR && who && !c.room && !c.remote && rowOf(c);
  return !!r && !!state.theirs[r.hex]?.t.length && Date.now() - (sent.get(r.hex) || 0) > EVERY_MS;
}

/** Wakes the contact of `c`: a notification on each device they allowed it on. `line` shows how
 *  it went. */
export async function wake(c, line) {
  if (!can(c)) return;
  const r = rowOf(c), id = who;
  sent.set(r.hex, Date.now());
  const list = state.theirs[r.hex].t;
  const results = await Promise.all(list.map((t) => post(t).catch((e) => { console.warn(e); return [0, '']; })));
  if (id !== who) return;
  const dead = list.filter((_, i) => gone(results[i][0]));
  if (dead.length && state.theirs[r.hex]) {
    state.theirs[r.hex].t = state.theirs[r.hex].t.filter((t) => !dead.includes(t));
    write();
    h.persist(false);
  }
  const ok = results.some(([s]) => taken(s));
  if (!ok) sent.delete(r.hex);
  line(ok ? L`Ephem asked ${r.name}'s device to show a notification.`
    : dead.length === list.length ? L`${r.name}'s device can no longer be notified. It works again after your next chat, if they still allow it.`
      : L`${r.name} could not be notified: the notification service did not accept it.`);
}

/** Settings → Send a test: to this device, the way a contact would. */
async function test() {
  const o = state.own[me.dev];
  if (!on() || busy) return;
  const name = service(o.e);
  if (!h.torReady()) return say(L('Tor is still starting. Try again in a moment.'));
  busy = $('b-wake-test').disabled = true;
  say(L`Sending through Tor to ${name}…`);
  try {
    const [status, said] = await post([o.e, o.p, o.u, o.d, o.q, h.b64u(await seal(o.k, ''))]);
    say(taken(status) ? L`${name} accepted it. The notification should appear within a few seconds.`
      : L`${name} refused it (${status} ${said.trim()}). Your contacts cannot wake this device this way.`);
  } catch (e) {
    say(L`It did not get through Tor: ${e?.message || e}`);
  }
  busy = $('b-wake-test').disabled = false;
}
