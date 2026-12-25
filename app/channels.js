// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright 2026 Anton (darkcite)
// Ephem public channels (docs/P2P-CHAT.md §27, Appendix D and F.3.3): the Following and My
// channels tabs. Rust (ChannelApp, part of the Tor build) builds, signs, serves and verifies
// everything; this file keeps the lists, stores channels (OPFS, IndexedDB where OPFS cannot
// write), renders and forwards input.
//
// Tor mode: the chats' Tor client and identity (`App.bind_channels`). Direct mode: the Tor build
// is loaded the first time a channel tab opens, with its own Tor client; owning a channel then
// needs the passphrase once (the direct build cannot hand its identity across).
import { L, Ln } from './i18n.js';
import * as slots from './slots.js';
import * as bridges from './bridges.js';
import * as where from './where.js';
import * as find from './find.js';
import * as tips from './tips.js';
import { linksIn, linkTo, textWithLinks } from './links.js';
import { SUGGESTED } from './suggested.js';
import { avatar, rowButton } from './ui.js';

// Readers without Tor: channels mirrored to public IPFS (§D.6.3).
const GATEWAY = 'https://trustless-gateway.link';
// IPNS publishing (§D.5.2), reached through a Tor exit.
const ROUTING_HOST = 'delegated-ipfs.dev';
const REFRESH_MS = 10 * 60 * 1000;   // followed channels and mirrors
const PARALLEL = 4;                  // channels read at once (Tor circuits are not free)
const PROBE_MS = 2 * 60 * 1000;      // an offline owner, probed for the online notice (F.7)
const MISSES = 2;                    // probes in a row an online owner must miss to be offline
const ONLINE_KEY = 'ephem-notify-online';
const MAX_OWNED = 16;                // channel indices looked for in the store
const TLV_FOLLOWS = 0x06;            // the follow list in the key file (decision D2)

const $ = (id) => document.getElementById(id);
const enc = new TextEncoder();
let ctx = null;                      // from app.js: { TOR, app, mod, showPane, setTab, … }
let ch = null;                       // ChannelApp
let engine = null;                   // Promise of ch (direct mode: loading the Tor build)
let torUp = null;                    // Promise: the channels' Tor client is ready
let torResolve = null;
let follows = [];                    // [{ n, o: [onions], s: seq, t: title, seen, fresh, m }]
let owned = [];                      // [{ i, n, t, onion }]
let current = null;                  // on screen: { read: name } | { own: index }
const readings = new Map();          // name → the latest verified Reading
const sessionHw = new Map();         // name → sequence seen this session (channels not followed)
const signedMirrors = new Map();     // name → the mirror onions its last verified manifest names
let refreshing = false;
let torMod = null;                   // the Tor build's module (boards construct BoardApp from it)
let boardsHook = null;               // boards.js: re-render its rows when the follow list changes
let boardsOpen = null;               // boards.js: show a followed board (the tab has only boards)
let boardsLink = null;               // boards.js: open a board link (#B=…) pasted or scanned here

export function init(c) {
  ctx = c;
  torUp = new Promise((r) => { torResolve = r; });
  wire();
  if (ctx.TOR) {
    ch = new ctx.mod.ChannelApp();
    ctx.app.bind_channels(ch);
    engine = Promise.resolve(ch);
    where.use(ch);
    if (globalThis.ephemTorLab) globalThis.ephemChannel = ch; // lab test hook (C-P3)
  }
  if (globalThis.ephemTorLab) Object.assign(globalThis, { ephemChannelsRefresh: refreshAll, ephemProbeAll: () => probeAll(true) }); // lab: now
}

/** The page's ChannelApp and the Tor build's module, once loaded (direct mode: on first use).
 *  Boards share its identity and Tor client. `quiet`: the screen stays as it is (a chat that goes
 *  on through Tor shows the progress itself). */
export async function torEngine(quiet = false) {
  if (!(await ready(quiet))) throw new Error('the Tor part did not start');
  return { ch, mod: torMod || ctx.mod };
}

/** Tor mode: the page's ChannelApp, made at start (boards share its identity and Tor client). */
export function channelApp() {
  return ctx?.TOR ? ch : null;
}

/** The follow list, boards included (`k: 'board'`; their rows are boards.js's). */
/** Resolves once the channels' Tor client is up (boards read and post over it). */
export const torIsUp = () => torUp;
/** The ChannelApp, once it is loaded. */
export const engineNow = () => ch;
/** Whether it is up now. */
export const torIsUpNow = () => !!ch && !torResolve;
/** The label of the identity that owns channels and boards here ('' when none is signed in): the
 *  chats' identity, or the separate one signed in under “New channel”. */
export const ownerLabel = () => ch?.label() || '';
/** What a channel or board page says while its first read runs. */
export const READING = L('Reading through Tor…');
export const followList = () => follows;
export const saveFollowList = () => saveFollows();
const owners = [];                   // `knowOwner` calls from before the engine was there
/** The owner of channel or board `n` has the post-quantum key `q` (§31): the engine takes nothing
 *  without its signature for theirs. `proved`: from the follow list, not only from a link. False
 *  (and said): it is known to have another key. */
export function knowOwner(n, q, proved = false) {
  if (!q) return true;
  if (!ch) return !!owners.push([n, q, proved]);
  let known = false;
  try { known = ch.pin(n, q, proved); } catch (e) { console.info('owner key:', e?.message || e); }
  if (!known) ctx.error(L('This link names another owner than the one Ephem knows for this address, so it was not opened. It may be forged.'));
  return known;
}
export function setBoardsHook(f, open, link) {
  boardsHook = f;
  boardsOpen = open;
  boardsLink = link;
}
const isChannel = (f) => f.k !== 'board';

/** The vault for boards (docs/BOARDS.md G.13): the last vault read, a fresh read, and the board
 *  side of publishing (each board has its own lease; the channels' stays as read). */
export const vaultApi = {
  last: () => vault,
  routing: () => routing(),
  leaseS: () => LEASE_S,
  device: () => deviceId(),
  async fetch() {
    const j = await ch.vault_fetch(...routing());
    if (j) vault = JSON.parse(j);
    saveFloor();
    return vault;
  },
  async publishBoards(boardApp) {
    // Read, then write: never over a list this device has not seen (the other device's boards
    // and channels stay as they are).
    await this.fetch();
    await boardApp.vault_publish(...routing(), deviceId(), Math.floor(Date.now() / 1000) + LEASE_S);
    vault = JSON.parse(ch.vault());
    saveFloor();
    return vault;
  },
};

/** Direct mode: the Tor part's own WebAssembly memory, once loaded (for the performance readout). */
let torWasm = null;
export function memories() {
  return torWasm ? [['wasm (Tor part)', torWasm.memory.buffer.byteLength]] : [];
}

/** Tor mode: the chats' Tor client is up (ev::TOR 2). */
export function torReady() {
  torResolve?.();
  torResolve = null;
  startAll();
}

/** The chat identity changed (sign-in, sign-out, a new saved identity). */
let boundTo = null;                  // the chat identity last handed to the channels
/** Whether the channels hold the chats' saved identity. Not yet while a sign-in waits for its lock. */
export const identityBound = () => !!boundTo && boundTo === ctx.app.lock_name();
export function onIdentity() {
  if (!ctx) return;
  // Called on every return to the Chats tab: act only when the identity really changed.
  const who = ctx.app.identity_label() ? ctx.app.lock_name() : '';
  if (who === boundTo) return;
  boundTo = who;
  if (ctx.TOR && ch) ctx.app.bind_channels(ch);
  loadFollows();
  renderFollows();
  resetVault();
  if (ch) scanOwned().then(() => {
    if (!torResolve) startAll();
    else if (signedIn()) syncState(L('Starting Tor to look for this identity\'s channels on your other devices…'));
  });
}

/** A temporary identity's follow list moves into its new key file. True if the file changed. */
export function moveToKeyFile() {
  if (!ramFollows.length) return false;
  const ok = ctx.app.set_section(TLV_FOLLOWS, JSON.stringify(ramFollows)) === 0;
  if (ok) ramFollows = [];
  return ok;
}

export async function openTab(tab) {
  ctx.setTab(tab);
  if (!(await ready())) return;
  if (tab === 'follow') {
    if (!torResolve) refreshAll();
    const f = current?.read && follows.find((x) => x.n === current.read && isChannel(x));
    if (f) return showReader(f.n, f.o);
    if (!follows.some(isChannel) && boardsOpen?.()) return;
    return ctx.showPane(follows.some(isChannel) ? 'v-read' : 'v-follow-new');
  }
  const o = current?.own !== undefined && owned.find((x) => x.i === current.own);
  if (o) return showOwner(o.i);
  return owned.length ? showOwner(owned[0].i) : newChannel();
}

/** Phones: a channel tab shows its list; loads what it needs without opening a page. */
export async function prepare() {
  await ready();
}

/** A channel link (`#c=<name>&o=<onion>[,<mirror>…]`): the reader, in the Following tab. */
export async function openLink(text) {
  // A board link pasted or scanned in Following: the board reader (boards.js).
  if (/#B=k51/.test(text) && boardsLink) return boardsLink(text);
  if (ctx.openSite(text)) return; // `ephem:example.com` (sites.js)
  const frag = text.slice(text.indexOf('#') + 1);
  const p = new URLSearchParams(frag);
  const n = p.get('c');
  if (!n) return ctx.error(L('This is not a channel link.'));
  ctx.setTab('follow');
  if (!(await ready()) || !knowOwner(n, p.get('q'))) return;
  showReader(n, (p.get('o') || '').split(',').filter(Boolean));
}

// ---- the engine (Tor build) and its Tor client --------------------------------------------------
async function ready(quiet = false) {
  if (!engine) engine = loadEngine(quiet);
  try {
    await engine;
    return true;
  } catch (e) {
    if (!quiet) ctx.showPane('v-channels-off');
    $('ch-state').textContent = L`Channels could not start: ${e?.message || e}`;
    return false;
  }
}

// Direct mode: the Tor build, fetched with the SHA-384 pinned in the page (§17.2).
async function loadEngine(quiet) {
  // The progress page, unless a phone is showing the tab's list (its page opens on a tap).
  if (!quiet && !ctx.phone()) ctx.showPane('v-channels-off');
  $('ch-state').textContent = L('Loading the Tor part of Ephem…');
  const mod = await import('./pkg/ephem_tor.js');
  torMod = mod;
  const sri = document.querySelector('meta[name="ephem-tor-wasm"]')?.content;
  torWasm = await mod.default({ module_or_path: fetch(new URL('./pkg/ephem_tor_bg.wasm', import.meta.url), sri ? { integrity: sri } : {}) });
  ch = new mod.ChannelApp();
  if (globalThis.ephemTorLab) globalThis.ephemChannel = ch;
  where.use(ch);
  for (const o of owners.splice(0)) knowOwner(...o);
  const lab = globalThis.ephemTorLab;
  const log = lab?.log || globalThis.ephemTorLog;
  if (log) ch.tor_log(log);
  // The user's bridges when signed in (Appendix F.2), else the Tor Project's Snowflake.
  const saved = ctx.app.identity_label() ? ctx.app.section(0x05) : '';
  const lines = lab?.bridges || (saved ? bridges.effective(saved) : bridges.DEFAULT_BRIDGES);
  ch.tor_start(lines, lab?.nat || '', lab?.network || '', new Uint8Array());
  connectTor();
  $('ch-state').textContent = L('Starting Tor…');
  await scanOwned();
  return ch;
}

/** Direct mode: connects the Tor part, again every 5 s until it works. */
async function connectTor() {
  try {
    await ch.tor_connect();
    $('ch-state').textContent = L('Tor ready.');
    torReady();
  } catch (e) {
    $('ch-state').textContent = L`Tor failed: ${e?.message || e}. Ephem keeps trying while this tab is open.`;
    ctx.torFailed();
    torFailed();
    setTimeout(connectTor, 5_000);
  }
}

/** Tor could not connect: a page that waits for it says so (it loads by itself once Tor is up). */
export function torFailed() {
  for (const id of ['r-source', 'bd-source']) {
    if ($(id).textContent === READING) $(id).textContent = L('Tor cannot connect right now. Ephem keeps trying, and this page loads by itself once it is through.');
  }
}

// Once Tor is up: owned channels online, stored mirrors served, followed channels refreshed.
let running = false;
async function startAll() {
  if (!ch || torResolve) return;
  for (const o of owned) if (!o.onion && !o.away && !o.restoring) serveOwned(o);
  syncVault();
  if (running) return;
  running = true;
  // Reachability of owned channels changes on its own (publication, network changes).
  setInterval(() => {
    if (!owned.length) return;
    renderOwned();
    const o = owned.find((x) => x.i === current?.own);
    if (o && !$('v-own').hidden) renderServing(o);
  }, 3000);
  for (const f of follows) if (f.m) resumeMirror(f);
  refreshAll();
  setInterval(refreshAll, REFRESH_MS);
  probeAll();
  setInterval(probeAll, PROBE_MS);
}

// ---- storage: <kind>/<name>/{channel.car, record.bin}; kind = channels (own) | mirrors --------
async function opfsDir(kind, n, create) {
  const root = await navigator.storage.getDirectory();
  const dir = await root.getDirectoryHandle(kind, { create });
  return dir.getDirectoryHandle(n, { create });
}

function idb(mode, fn) {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open('ephem-channels', 1);
    req.onupgradeneeded = () => req.result.createObjectStore('files');
    req.onerror = () => reject(req.error);
    req.onsuccess = () => {
      const t = req.result.transaction('files', mode);
      const r = fn(t.objectStore('files'));
      t.oncomplete = () => { req.result.close(); resolve(r.result); };
      t.onerror = () => { req.result.close(); reject(t.error); };
    };
  });
}

/** A mirror's copy of the owner's address record (where.js). */
export const whereKept = (n) => idb('readonly', (s) => s.get(`where/${n}`)).catch(() => undefined);
export const keepWhere = (n, body) => idb('readwrite', (s) => s.put(body, `where/${n}`)).catch((e) => console.info('where:', e?.message || e));
export const mirroredChannels = () => follows.filter((f) => isChannel(f) && f.m).map((f) => f.n);

async function store(kind, n, car, record) {
  try {
    const dir = await opfsDir(kind, n, true);
    for (const [file, bytes] of [['channel.car', car], ['record.bin', record]]) {
      const w = await (await dir.getFileHandle(file, { create: true })).createWritable();
      await w.write(bytes);
      await w.close();
    }
  } catch {
    // Browsers without writable OPFS files (older Safari): the same bytes in IndexedDB.
    await idb('readwrite', (s) => { s.put(car, `${kind}/${n}/channel.car`); return s.put(record, `${kind}/${n}/record.bin`); });
  }
}

async function load(kind, n) {
  try {
    const dir = await opfsDir(kind, n, false);
    const read = async (f) => new Uint8Array(await (await (await dir.getFileHandle(f)).getFile()).arrayBuffer());
    return { car: await read('channel.car'), record: await read('record.bin') };
  } catch {
    const car = await idb('readonly', (s) => s.get(`${kind}/${n}/channel.car`)).catch(() => undefined);
    const record = await idb('readonly', (s) => s.get(`${kind}/${n}/record.bin`)).catch(() => undefined);
    return car && record ? { car, record } : null;
  }
}

// ---- the follow list (decision D2: in the encrypted key file; RAM for a temporary identity) ----
let ramFollows = [];

function loadFollows() {
  if (ctx.app.identity_label()) {
    try { follows = JSON.parse(ctx.app.section(TLV_FOLLOWS) || '[]'); } catch { follows = []; }
  } else follows = ramFollows;
  for (const f of follows) knowOwner(f.n, f.q, true);
  savedSet = JSON.stringify(follows.map(({ n, m }) => [n, !!m]));
}

let savedSet = '';                    // who is followed or mirrored, as last saved
async function saveFollows() {
  const set = JSON.stringify(follows.map(({ n, m }) => [n, !!m]));
  const matters = set !== savedSet;   // else only versions and addresses a refresh learnt
  savedSet = set;
  // Only what identifies a channel and what was seen; posts are re-read.
  const list = follows.map(({ n, o, s, t, seen, m, k, q }) => ({ n, o, s, t, seen, m, k, q }));
  if (ctx.app.identity_label()) {
    // A refused section (over 64 KiB) is said, not dropped (BF-3: nothing would be saved).
    if (ctx.app.set_section(TLV_FOLLOWS, JSON.stringify(list)) === 0) await ctx.persist(matters);
    else ctx.error(L('The list of channels and boards you follow is too large to save in your key file: unfollow some.'));
  } else ramFollows = follows;
  renderFollows();
}

const highWater = (n) => follows.find((f) => f.n === n)?.s || sessionHw.get(n) || 0;

function renderFollows() {
  if (!$('v-follow-new').hidden) renderFound();
  renderSuggested();
  const ul = $('follows');
  ul.replaceChildren();
  let fresh = 0;
  for (const f of follows) {
    fresh += f.fresh || 0;
    if (!isChannel(f)) continue;
    const li = document.createElement('li');
    li.className = current?.read === f.n ? 'active' : '';
    li.innerHTML = '<span class="dot"></span><span class="grow"><b></b><span class="sub"></span></span>';
    li.querySelector('b').textContent = f.t || `${f.n.slice(0, 12)}…`;
    avatar(li, f.t || f.n);
    li.querySelector('.sub').textContent = f.err ? L('unreachable right now') : `${f.up === false ? L('owner offline · ') : ''}${f.m ? L('mirroring') : f.last || ''}`;
    if (f.fresh) {
      const b = document.createElement('span');
      b.className = 'badge';
      b.textContent = String(f.fresh);
      li.append(b);
    }
    rowButton(li, () => { ctx.setTab('follow'); showReader(f.n, f.o); });
    ul.append(li);
  }
  $('follows-empty').hidden = follows.length > 0;
  $('badge-follow').hidden = !fresh;
  $('badge-follow').textContent = String(fresh);
  boardsHook?.();
}

// Every followed channel, a few at a time; counts the posts newer than the last one seen.
async function refreshAll() {
  if (refreshing || !follows.length) return;
  refreshing = true;
  const queue = follows.filter(isChannel);
  const worker = async () => {
    for (let f = queue.shift(); f; f = queue.shift()) {
      try {
        const r = await readFrom(f.n, f.o, f.s || 0);
        take(f, r);
        f.err = false;
        if (f.m) await serveMirror(f, r);
      } catch {
        f.err = true;
      }
      renderFollows();
    }
  };
  await Promise.all(Array.from({ length: PARALLEL }, worker));
  refreshing = false;
  saveFollows();
}

// ---- the online notice (optional, docs/P2P-CHAT.md F.7) --------------------------------------
// With the setting on, the owner's address of every followed channel and board (the first one:
// the link's `o=`) is probed: every PROBE_MS while it is offline or has just missed a probe,
// every REFRESH_MS while online. A notice when an owner comes back: never at start (unknown →
// online is no news), and online → offline takes MISSES misses in a row (a reload, a lost
// circuit). The state is RAM only.
const onlineOn = () => { try { return localStorage.getItem(ONLINE_KEY) === '1'; } catch { return false; } };
let probing = false;
async function probeAll(all = false) {
  if (probing || !ch || torResolve || !onlineOn()) return;
  probing = true;
  const now = Date.now();
  const queue = follows.filter((f) => f.o?.[0] && (all || f.up !== true || f.miss || now - (f.pt || 0) >= REFRESH_MS));
  const worker = async () => {
    for (let f = queue.shift(); f; f = queue.shift()) {
      f.pt = Date.now();
      sawOwner(f, await ch.probe(f.o[0], false).catch(() => false));
    }
  };
  await Promise.all(Array.from({ length: PARALLEL }, worker));
  probing = false;
  renderFollows();
}

function sawOwner(f, up) {
  if (!up) {
    f.miss = (f.miss || 0) + 1;
    if (f.up === undefined || f.miss >= MISSES) f.up = false;
    return;
  }
  const back = f.up === false;
  f.up = true;
  f.miss = 0;
  if (!back || !follows.includes(f)) return;
  const board = !isChannel(f);
  // The system notification names no channel (the OS keeps it): which ones are followed is private.
  ctx.notify(board ? L('A board you follow is online') : L('A channel you follow is online'));
  ctx.notice(`online:${f.n}`, `${board ? '▦ ' : ''}${f.t || `${f.n.slice(0, 12)}…`}`, L('Online again'), () => {
    if (board) return boardsLink?.(`#B=${f.n}&o=${f.o[0]}&m=${f.o.slice(1).join(',')}`);
    ctx.setTab('follow');
    showReader(f.n, f.o);
  });
}

/** Whether channel `n` is what the user looks at (not another tab or a phone's list). */
const readerOnScreen = (n) => current?.read === n && ctx.paneOnScreen('v-read');

/** What channel `n` shows now has been seen. */
function markSeen(n) {
  const f = follows.find((x) => x.n === n);
  const r = readings.get(n);
  if (!f || !r) return;
  const live = JSON.parse(r.json).posts.filter((p) => !p.deleted);
  f.seen = live.length ? Math.max(...live.map((p) => p.seq)) : 0;
  f.fresh = 0;
  renderFollows();
}

/** A verified reading of followed channel `f`: its title, sequence and new posts. */
function take(f, r) {
  readings.set(f.n, r);
  const v = JSON.parse(r.json);
  // Mirrors the owner signed into the channel become addresses to read from (§D.7.1): the
  // channel stays readable while its owner is offline, even from an old link.
  f.o = [...new Set([...f.o, ...v.mirrors])];
  const before = f.s || 0;
  f.s = r.sequence;
  f.t = v.title;
  f.q = v.q || f.q;
  const live = v.posts.filter((p) => !p.deleted);
  const newest = live.length ? Math.max(...live.map((p) => p.seq)) : 0;
  f.last = live.length ? live[live.length - 1].body.slice(0, 60) : L('no posts yet');
  const onScreen = readerOnScreen(f.n);
  if (onScreen) f.seen = newest;
  f.fresh = onScreen ? 0 : live.filter((p) => p.seq > (f.seen || 0)).length;
  if (f.fresh && r.sequence > before) {
    ctx.notify(L`New post in ${f.t}`);
    const fresh = f.fresh;
    ctx.notice(`channel:${f.n}`, f.t, Ln(fresh, 'New post', '{0} new posts'), () => { ctx.setTab('follow'); showReader(f.n, f.o); });
  }
}

// ---- reader -----------------------------------------------------------------------------------
async function showReader(n, onions) {
  current = { read: n, o: onions };
  $('r-link').hidden = true;
  ctx.showPane('v-read');
  const f = follows.find((x) => x.n === n);
  $('b-follow').hidden = !!f;
  $('b-unfollow').hidden = !f;
  $('b-mirror').hidden = !!f?.m;
  $('mirror-note').hidden = !f?.m;
  $('gateway-warn').hidden = true;
  $('kubo').hidden = true;
  $('b-refresh').onclick = () => read(n, onions);
  $('b-gateway-go').onclick = () => readViaGateway(n);
  $('b-kubo').onclick = () => {
    $('kubo').hidden = !$('kubo').hidden;
    $('kubo-cmds').textContent = `ipfs dag import channel.car\nipfs name put --allow-offline ${n} record.bin`;
  };
  $('b-follow').onclick = () => follow(n, onions);
  $('b-unfollow').onclick = () => unfollow(n);
  $('b-mirror').onclick = () => startMirror(n, onions);
  $('b-unmirror').onclick = () => stopMirror(n);
  tips.reader(n, onions, false);
  const cached = readings.get(n);
  if (cached) showReading(n, cached, L('through Tor'));
  else {
    $('r-title').textContent = f?.t || L('Channel');
    $('r-about').textContent = '';
    $('r-source').textContent = READING;
    $('r-posts').replaceChildren();
  }
  renderFollows();
  return read(n, onions);
}

const READING_STATUS = L('reading through Tor');
/** How the read of channel `n` went; not over the status of what the user went on to. */
function readStatus(n, label, cls) {
  if (readerOnScreen(n) || $('status').textContent === READING_STATUS) ctx.setStatus(label, cls);
}

/** Channel `n` from its known addresses, or from where its owner says it is (where.js). */
const readFrom = (n, onions, min) => where.readAnywhere(n, onions, (o) => ch.read(n, o.join(','), min));

const AGAIN_MS = 20_000; // a channel on screen that nobody delivered is asked for again after this
let againTimer = 0;
function readAgain(n, onions) {
  againTimer = setTimeout(() => {
    if (current?.read !== n || readings.has(n)) return;
    readerOnScreen(n) ? read(n, onions, true) : readAgain(n, onions);
  }, AGAIN_MS);
}

/** `quiet`: nobody asked for this read, so a failure is no news. */
async function read(n, onions, quiet = false) {
  clearTimeout(againTimer);
  if (!quiet) ctx.setStatus(READING_STATUS);
  try {
    await torUp;
    // The link's addresses, those the follow list learnt, and the signed mirrors seen last.
    const known = [...new Set([...onions, ...(follows.find((x) => x.n === n)?.o || []), ...(signedMirrors.get(n) || [])])];
    const r = await readFrom(n, known, highWater(n));
    signedMirrors.set(n, JSON.parse(r.json).mirrors);
    const f = follows.find((x) => x.n === n);
    if (f) {
      take(f, r);
      if (f.m) await serveMirror(f, r); // a newer version reached us: mirror it
      saveFollows();
    }
    readings.set(n, r);
    if (current?.read !== n) return;
    $('gateway-warn').hidden = true;
    showReading(n, r, L('through Tor'));
  } catch (e) {
    readStatus(n, L('unreachable'), 'bad');
    if (current?.read === n) {
      if (!onions.length && readerOnScreen(n)) {
        ctx.setStatus(L('no address'), 'bad');
        ctx.error(L('This channel link names no onion address to read from.'));
        if (!readings.has(n)) $('r-source').textContent = L('Not read: the link names no onion address.');
      } else if (readerOnScreen(n) && !quiet) ctx.error(L`The channel is not reachable right now (its owner and mirrors may be offline): ${e?.message || e}`);
      if (onions.length && !readings.has(n)) {
        // An address that was just published takes a minute or two to be found.
        $('r-source').textContent = L('Not read yet: nobody serving this channel answered. Ephem keeps trying while it is on screen.');
        readAgain(n, onions);
      }
      $('gateway-warn').hidden = false;
    }
  }
}

function showReading(n, r, how) {
  sessionHw.set(n, Math.max(sessionHw.get(n) || 0, r.sequence));
  const v = JSON.parse(r.json);
  $('r-title').textContent = v.title;
  $('r-about').textContent = v.about;
  $('r-source').textContent = L`Verified ${how}: signed by the channel key, version ${v.sequence}, updated ${new Date(v.updated * 1000).toLocaleString()}.`;
  renderPosts($('r-posts'), v, null);
  tips.reader(n, [...new Set([...(follows.find((x) => x.n === n)?.o || []), ...(current?.o || [])])], v.tips);
  readStatus(n, L('read'), 'ok');
  if (!readerOnScreen(n)) return;
  markSeen(n);
  $('error').hidden = true;
}

// A public IPFS gateway (§D.6.2): the reader's IP is visible to it (never the owner's); the
// record and every block are still verified here.
async function readViaGateway(n) {
  ctx.setStatus(L('reading through the gateway'));
  try {
    const gw = globalThis.ephemTorLab?.gateway || GATEWAY;
    const get = async (path, accept) => {
      const r = await fetch(gw + path, { headers: { Accept: accept }, signal: AbortSignal.timeout(20_000) });
      if (!r.ok) throw new Error(`gateway: ${r.status}`);
      return new Uint8Array(await r.arrayBuffer());
    };
    const rec = await get(`/ipns/${n}?format=ipns-record`, 'application/vnd.ipfs.ipns-record');
    const root = ch.record_root(n, rec);
    const car = await get(`/ipfs/${root}?format=car&dag-scope=all`, 'application/vnd.ipld.car');
    const r = ch.verify(n, rec, car, highWater(n));
    readings.set(n, r);
    showReading(n, r, L('through the public gateway'));
    $('gateway-warn').hidden = true;
  } catch (e) {
    ctx.setStatus(L('unreachable'), 'bad');
    ctx.error(L`Not available through the gateway (is it mirrored to IPFS?): ${e?.message || e}`);
  }
}

async function follow(n, onions) {
  if (follows.some((f) => f.n === n)) return;
  const r = readings.get(n);
  const v = r && JSON.parse(r.json);
  const live = v ? v.posts.filter((p) => !p.deleted) : [];
  follows.push({ n, o: onions, s: r?.sequence || 0, t: v?.title || '', seen: live.length ? Math.max(...live.map((p) => p.seq)) : 0, m: false, fresh: 0, q: v?.q });
  await saveFollows();
  $('b-follow').hidden = true;
  $('b-unfollow').hidden = false;
}

async function unfollow(n) {
  if (!confirm(L('Stop following this channel? A mirror of it stops too.'))) return;
  await stopMirror(n);
  follows = follows.filter((f) => f.n !== n);
  await saveFollows();
  $('b-follow').hidden = false;
  $('b-unfollow').hidden = true;
}

// ---- mirrors (§D.7.1) ------------------------------------------------------------------------
// A random seed per mirrored channel, kept in this browser: the mirror's onion address stays the
// same across visits (so the owner can sign it into the mirror list).
function mirrorSeed(n) {
  const key = `ephem-mirror-seed-${n}`;
  try {
    const hex = localStorage.getItem(key);
    if (hex) return Uint8Array.from(hex.match(/../g), (h) => parseInt(h, 16));
  } catch { /* storage blocked: a new address each visit */ }
  const seed = crypto.getRandomValues(new Uint8Array(32));
  try { localStorage.setItem(key, Array.from(seed, (b) => b.toString(16).padStart(2, '0')).join('')); } catch { /* as above */ }
  return seed;
}

/** Takes this tab's mirror of channel `n` offline and forgets its stored copy. */
async function dropMirror(n) {
  ch?.unmirror(n);
  try { await (await (await navigator.storage.getDirectory()).getDirectoryHandle('mirrors')).removeEntry(n, { recursive: true }); } catch { /* none stored */ }
}

async function stopMirror(n) {
  await dropMirror(n);
  const f = follows.find((x) => x.n === n);
  if (f) f.m = false;
  await saveFollows();
  $('mirror-note').hidden = true;
  $('b-mirror').hidden = false;
}

async function serveMirror(f, r) {
  await torUp;
  const at = ch.mirror(r, mirrorSeed(f.n));
  await store('mirrors', f.n, r.car(), r.record());
  f.at = at;
  if (current?.read === f.n) {
    $('mirror-text').textContent = L`Mirroring while this tab is open, at ${at} (also readable in Tor Browser at http://${at}/). Send this address to the owner if you want to be in the signed mirror list.`;
    $('mirror-note').hidden = false;
    $('b-mirror').hidden = true;
  }
  return at;
}

async function startMirror(n, onions) {
  const r = readings.get(n);
  if (!r) return ctx.error(L('Read the channel first.'));
  let f = follows.find((x) => x.n === n);
  if (!f) {
    await follow(n, onions);
    f = follows.find((x) => x.n === n);
  }
  try {
    f.m = true;
    await serveMirror(f, r);
    await saveFollows();
  } catch (e) {
    ctx.error(e?.message || e);
  }
}

// A mirror stored in this browser: served again as soon as Tor is up (kept current by refreshAll).
async function resumeMirror(f) {
  const saved = await load('mirrors', f.n);
  if (!saved) return;
  try {
    const r = ch.verify(f.n, saved.record, saved.car, 0);
    readings.set(f.n, r);
    await serveMirror(f, r);
  } catch (e) {
    ctx.error(L`The stored mirror could not be served: ${e?.message || e}`);
  }
}

// ---- owner ------------------------------------------------------------------------------------
const linkFor = (o, v) => linkTo({ n: o.n, o: [o.onion, ...(v?.mirrors || [])].filter(Boolean), q: v?.q });

// The channels this identity owns: every index whose channel is in the store (no list to keep).
async function scanOwned() {
  const found = [];
  const label = ownerLabel();
  if (!label) {
    owned = found;
    return renderOwned();
  }
  for (let i = 0; i < MAX_OWNED; i++) {
    let n;
    try { n = ch.channel_name(i); } catch { break; }
    const saved = await load('channels', n);
    if (!saved) continue;
    try {
      ch.open(i, saved.car, saved.record);
      await store('channels', n, ch.car(i), ch.record(i)); // a record older than 7 days was re-signed
      // A channel already online keeps its address (serving is idempotent in Rust).
      found.push({ i, n, t: JSON.parse(ch.view(i)).title, onion: owned.find((o) => o.n === n)?.onion || '', away: !writer });
    } catch (e) {
      ctx.error(L`Your channel ${i} could not be opened: ${e?.message || e}`);
    }
  }
  // One created or restored while this read the store is not in `found`.
  owned = found.concat(owned.filter((o) => ch.view(o.i) && o.n === ch.channel_name(o.i) && !found.some((f) => f.i === o.i))).sort((a, b) => a.i - b.i);
  renderOwned();
}

// Online means reachable: arti has published the onion's descriptor (usually under a minute
// after launch); before that, readers' dials fail.
const reachOf = (o) => (o.onion ? ch.reach(o.i) : '');
const REACH = { reachable: L('online through Tor'), degraded: L('online through Tor'), publishing: L('online, still publishing its address'), unreachable: L('online, still publishing its address') };

function renderOwned() {
  const ul = $('owns');
  ul.replaceChildren();
  for (const o of owned) {
    const li = document.createElement('li');
    const r = reachOf(o);
    li.className = (current?.own === o.i ? 'active ' : '') + (o.onion ? 'ok' : '');
    li.innerHTML = '<span class="dot"></span><span class="grow"><b></b><span class="sub"></span></span>';
    li.querySelector('b').textContent = o.t || L`Channel ${o.i}`;
    avatar(li, o.t || o.n);
    li.querySelector('.sub').textContent = o.restoring ? L('restoring from your other device…') : o.away ? L('written by your other device') : REACH[r] || L('offline');
    rowButton(li, () => { ctx.setTab('own'); showOwner(o.i); });
    ul.append(li);
  }
  $('owns-empty').hidden = owned.length > 0;
  // Not signed in for channels: "No channel yet." would read as "this identity has none".
  $('owns-empty').textContent = signedIn() ? L('No channel yet.')
    : ctx.app.identity_label() ? L('Your identity\'s channels show here after you enter its passphrase once (direct mode: the channels part signs in on its own).')
      : L('Sign in with a saved identity to see its channels.');
  renderDiag();
}

async function serveOwned(o) {
  try {
    await torUp;
    o.onion = ch.serve(o.i);
    renderOwned();
    if (current?.own === o.i) renderOwn(o);
  } catch (e) {
    ctx.error(e?.message || e);
  }
}

/** A writer asks for its own channel as a newcomer would. Your devices share a channel's address
 *  and the last upload wins: one that uploaded just before it stood down leaves readers a dead
 *  address. Silent once right after a takeover, or 4 times otherwise: published again (then ever
 *  rarer: a tab without a connection hears nothing either). */
const SILENT = 4;
async function mend(o) {
  if (!o.onion || o.asking || !ch.settled(o.i)) return;
  o.asking = true;
  const ok = await ch.probe(o.onion, true).catch(() => false);
  o.asking = false;
  if (ok) return void Object.assign(o, { silent: 0, patience: SILENT });
  o.silent = (o.silent || 0) + 1;
  const moved = Date.now() - claimedAt < LEASE_S * 1000;
  if ((!moved && o.silent < (o.patience || SILENT)) || !writer || !o.onion) return;
  if (!moved) o.patience = Math.min((o.patience || SILENT) * 2, 32);
  o.silent = 0;
  console.info(`channel ${o.i}: its own address does not answer: publishing it again`);
  ch.republish(o.i);
}

const ownerOnScreen = () => current?.own !== undefined && ctx.paneOnScreen('v-own', 'v-own-away');

export function showOwner(i) {
  const o = owned.find((x) => x.i === i);
  if (!o) return newChannel();
  current = { own: i };
  if (o.away || o.restoring) return showAway(o);
  ctx.showPane('v-own');
  $('publish-state').textContent = '';
  renderOwn(o);
  renderOwned();
}

function renderOwn(o) {
  const v = JSON.parse(ch.view(o.i));
  o.t = v.title;
  $('o-title').textContent = v.title;
  $('o-about').textContent = v.about;
  renderServing(o);
  // A sync in the background redraws the page: never over what is being typed.
  if (document.activeElement !== $('i-mirrors')) $('i-mirrors').value = v.mirrors.join(', ');
  $('o-link').value = o.onion ? linkFor(o, v) : '';
  $('o-where').checked = where.on(o.n);
  $('o-find').checked = find.on(o.n);
  $('o-tips').checked = v.tips;
  tips.owner(o);
  $('o-plain').hidden = !o.onion;
  $('o-plain-url').textContent = o.onion ? `http://${o.onion}/` : '';
  $('o-missing').hidden = !v.missing;
  $('o-missing').textContent = v.missing ? Ln(v.missing, '{0} older post is not on this device yet: it joins when your other device, a mirror or a backup has it. New posts continue the same channel.', '{0} older posts are not on this device yet: they join when your other device, a mirror or a backup has them. New posts continue the same channel.') : '';
  renderPosts($('o-posts'), v, o);
  fillPick(o);
}

function renderServing(o) {
  const r = reachOf(o);
  const at = o.onion ? `${o.onion.slice(0, 8)}….onion` : '';
  $('o-serving').textContent = !o.onion ? L('Not online yet: waiting for Tor.')
    : L`Online through Tor while this tab is open (${at}).${r === 'reachable' || r === 'degraded' ? '' : L(' Tor is still publishing its address: some readers may not reach it for a minute or two.')}`;
}

/** Before writing: if the lease was not read recently, read it now; another device holding it
 *  means this one stopped writing (§D.11.3 step 5, security audit M-2). A failed read lets the
 *  write go ahead, as the lease does on other failures (offline, routing service down). */
async function leaseStillOurs() {
  if (!signedIn() || Date.now() - leaseCheckedAt < LEASE_FRESH_MS) return true;
  try {
    const j = await Promise.race([ch.vault_fetch(...routing()), new Promise((_, no) => setTimeout(() => no(new Error('no answer in 10 s')), 10_000))]);
    vault = j ? JSON.parse(j) : vault;
    leaseCheckedAt = Date.now();
    saveFloor();
  } catch (e) {
    console.info('vault:', e?.message || e);
    return true;
  }
  if (!leasedElsewhere(vault) || Date.now() - claimedAt < LEASE_S * 1000) return true;
  standDown();
  return false;
}

// Every change: Rust rebuilds and re-signs; the page stores the new CAR and record at once.
async function change(o, fn) {
  try {
    if (!(await leaseStillOurs())) return;
    fn();
    await store('channels', o.n, ch.car(o.i), ch.record(o.i));
    renderOwn(o);
    renderOwned();
    $('error').hidden = true;
    publishSoon();
  } catch (e) {
    ctx.error(e?.message || e);
  }
}

/** Who owns new channels here, and whether a sign-in is needed first. */
function renderIdentityNote() {
  const label = ownerLabel();
  const chatId = ctx.app.identity_label();
  const separate = !!$('signin').dataset.separate;
  $('signin').hidden = !!label && !separate;
  $('ch-new').hidden = !label;
  $('ch-identity').textContent = label ? L`Owned by your identity “${label}”: the channel's keys are derived from it.` : '';
  $('b-ch-separate').hidden = !ctx.TOR || !label || separate;
  $('signin-why').textContent = !ctx.TOR
    ? L('In direct mode the Tor part of Ephem needs your passphrase once to own channels.')
    : chatId
      ? L('A separate identity for channels: then its key file links nothing to your chats.')
      : L('A channel\'s keys come from a saved identity: sign in with one (or save this one under Chats → Your identity).');
  renderSlots();
}

async function renderSlots() {
  const ul = $('ch-slots');
  ul.replaceChildren();
  for (const s of await slots.list()) {
    const li = document.createElement('li');
    const b = document.createElement('button');
    b.textContent = `${s.label || L('(no label)')} · ${s.handle}`;
    b.onclick = () => { ul.dataset.pick = s.id; for (const x of ul.querySelectorAll('button')) x.classList.toggle('primary', x === b); };
    li.append(b);
    ul.append(li);
  }
}

function newChannel() {
  current = null;
  ctx.showPane('v-own-new');
  renderIdentityNote();
  renderOwned();
}

async function signIn() {
  try {
    const pick = $('ch-slots').dataset.pick;
    const blob = pick ? (await slots.list()).find((s) => s.id === pick)?.blob : new Uint8Array(await $('i-ch-file').files[0]?.arrayBuffer() ?? new ArrayBuffer(0));
    if (!blob?.length) return ctx.error(L('Choose a remembered identity or a key file.'));
    const pass = enc.encode($('i-ch-pass').value);
    $('i-ch-pass').value = '';
    ch.sign_in(blob, pass);
    delete $('signin').dataset.separate;
    resetVault();
    await scanOwned();
    boardsHook?.();
    for (const o of owned) serveOwned(o);
    syncVault();
    if (owned.length) showOwner(owned[0].i);
    else newChannel();
  } catch (e) {
    ctx.error(e === 'E_KEYFILE_INVALID' ? L('Wrong passphrase, or the key file is damaged.') : e?.message || e);
  }
}

const nextIndex = () => { for (let i = 0; i < MAX_OWNED; i++) if (!owned.some((o) => o.i === i)) return i; return -1; };

async function create() {
  if (!$('c-understood').checked) return ctx.error(L('Please confirm that you understand the warnings.'));
  const title = $('i-title').value.trim();
  if (!title) return ctx.error(L('A channel needs a title.'));
  const i = nextIndex();
  if (i < 0) return ctx.error(L`At most ${MAX_OWNED} channels per identity.`);
  try {
    ch.create(i, title, $('i-about').value.trim());
    const o = { i, n: ch.channel_name(i), t: '', onion: '' };
    await navigator.storage.persist?.().catch(() => false);
    await store('channels', o.n, ch.car(i), ch.record(i));
    owned.push(o);
    publishSoon();
    $('i-title').value = $('i-about').value = '';
    $('c-understood').checked = false;
    showOwner(i);
    serveOwned(o);
  } catch (e) {
    ctx.error(e?.message || e);
  }
}

async function importBackup() {
  const files = [...$('i-import').files];
  const car = files.find((f) => f.name.endsWith('.car'));
  const rec = files.find((f) => !f.name.endsWith('.car'));
  if (!car || !rec) return ctx.error(L('Choose both files of the backup: channel.car and the record.'));
  const [c, r] = [new Uint8Array(await car.arrayBuffer()), new Uint8Array(await rec.arrayBuffer())];
  // The backup is one of this identity's channels: find which.
  for (let i = 0; i < MAX_OWNED; i++) {
    try {
      ch.open(i, c, r);
    } catch {
      continue;
    }
    const o = { i, n: ch.channel_name(i), t: '', onion: '' };
    await store('channels', o.n, ch.car(i), ch.record(i));
    owned = owned.filter((x) => x.i !== i).concat(o);
    showOwner(i);
    serveOwned(o);
    return;
  }
  ctx.error(L('This backup is not a channel of the signed-in identity.'));
}

// ---- one identity on several devices: the vault (§D.11) ---------------------------------------
// The identity's devices share an encrypted IPNS record (Rust: channel::vault) listing its
// channels and which device writes them (the lease). A device that finds a live lease of
// another device shows its channels as "written by your other device" and offers to take
// over; one with no lease (or an expired one) writes: channels missing here are read from their
// onion or mirrors, else continued without their older posts (which join later).
const LEASE_S = globalThis.ephemTorLab?.leaseS || 15 * 60;
const RENEW_MS = (LEASE_S * 1000) / 3;
const RETRY_MS = 20_000;             // after a failed first look at the vault; doubles up to RENEW_MS
const RESTORE_MS = globalThis.ephemTorLab?.restoreMs || 90_000;
let vault = null;                    // { seq, device, until, channels: [{ index, title, count, mirrors }] }
let writer = true;                   // this device writes the identity's channels
let syncing = false;
let renewTimer = 0;
let publishTimer = 0;
let claimedAt = 0;                   // when this device last took over (ms)
let retryMs = 0;                     // the wait before the next look at a vault that could not be read
let leaseCheckedAt = 0;              // when the vault (and so the lease) was last read (ms)
/** Before a change, the lease is read again if it is older than this (§D.11.3 step 5, M-2). */
const LEASE_FRESH_MS = 60_000;

/** The highest vault version this device saw, kept across visits so an older vault record is
 *  refused (§D.11.5, security audit M-2). Keyed by the identity's first channel name. */
function floorKey() {
  try { return `ephem-vault-seq-${ch.channel_name(0).slice(-16)}`; } catch { return ''; }
}
function loadFloor() {
  const k = floorKey();
  if (!k) return;
  try { ch.vault_floor(Number(localStorage.getItem(k)) || 0); } catch { /* storage blocked */ }
}
function saveFloor() {
  const k = floorKey();
  const seq = ch.vault_seq();
  if (!k || !seq) return;
  try { if (seq > (Number(localStorage.getItem(k)) || 0)) localStorage.setItem(k, String(seq)); } catch { /* storage blocked */ }
}

/** A lab stand-in routing host and its test CA, or delegated-ipfs.dev. */
function routing() {
  const lab = globalThis.ephemTorLab?.routing;
  return [lab?.host || ROUTING_HOST, lab ? Uint8Array.from(atob(lab.root), (c) => c.charCodeAt(0)) : new Uint8Array()];
}

/** This browser's device id (random, kept in localStorage; a new one only after it is cleared). */
function deviceId() {
  let d = '';
  try { d = localStorage.getItem('ephem-device') || ''; } catch { /* storage blocked */ }
  if (!/^[0-9a-f]{32}$/.test(d)) {
    d = Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, '0')).join('');
    try { localStorage.setItem('ephem-device', d); } catch { /* per session then */ }
  }
  return d;
}

const signedIn = () => { try { return !!ch?.label(); } catch { return false; } };
const leasedElsewhere = (v) => !!v && v.device !== deviceId() && v.until * 1000 > Date.now();
const timeOf = (s) => new Date(s * 1000).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });

/** The line under My channels that says what the vault sync is doing. */
function syncState(text) {
  $('own-sync').hidden = !text;
  $('own-sync').textContent = text;
  renderDiag();
}

// "Sync details" under My channels: what this device read and published, to compare devices
// when a channel does not show up. Nothing secret: short ids and times only.
const diag = { fetched: '', read: 'not yet', published: 'not yet' };
const hhmm = (d = new Date()) => d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
function renderDiag() {
  const on = signedIn();
  $('own-diag').hidden = !on;
  if (!on) return;
  let name = '';
  try { name = ch.vault_name(); } catch { /* not signed in */ }
  const v = vault;
  $('own-diag-text').textContent = [
    `this device      ${deviceId().slice(0, 8)}${writer ? ' (writes the channels)' : ' (another device writes them)'}`,
    `app version      ${document.querySelector('meta[name="ephem-build"]')?.content || '?'}`,
    `channel list     ${name ? `${name.slice(0, 10)}…${name.slice(-6)}` : '-'}`,
    `last read        ${diag.fetched ? `${diag.fetched}: ` : ''}${diag.read}`,
    `last published   ${diag.published}`,
    `list says        ${v ? `version ${v.seq}, ${v.channels.length} channel(s): ${v.channels.map((c) => c.title).join(', ') || '-'}; written by ${v.device.slice(0, 8)} until ${timeOf(v.until)}` : '-'}`,
    `on this device   ${owned.map((o) => `${o.t || o.i}${o.restoring ? ' (restoring)' : o.away ? ' (other device)' : o.onion ? ' (online)' : ''}`).join(', ') || '-'}`,
  ].join('\n');
}

/** Another identity: nothing known about its vault yet; this device writes until told. */
function resetVault() {
  vault = null;
  writer = true;
  leaseCheckedAt = 0;
  if (signedIn()) loadFloor();
}

/** Fetches the vault and acts on its lease; `takeover`: this device writes from now on. */
async function syncVault(takeover = false) {
  if (!ch || !signedIn() || syncing) return;
  syncing = true;
  let found = null;                  // null: the vault could not be read
  let failed = false;
  try {
    if (torResolve) syncState(L('Starting Tor to look for this identity\'s channels on your other devices…'));
    await torUp;
    syncState(L('Looking for this identity\'s channels (the list your devices share, through Tor)…'));
    const [host, root] = routing();
    try {
      const j = await ch.vault_fetch(host, root);
      vault = j ? JSON.parse(j) : null;
      found = !!vault;
      leaseCheckedAt = Date.now();
      saveFloor();
      diag.fetched = hhmm();
      diag.read = vault ? `found version ${vault.seq}` : 'no list published yet for this identity';
    } catch (e) {
      diag.fetched = hhmm();
      diag.read = `failed: ${e?.message || e}`;
      // Offline, or the routing service is down: keep going as we are (this device writes).
      console.info('vault:', e?.message || e);
      syncState(L`Could not read the list of your channels (${e?.message || e}); trying again soon.`);
      failed = !takeover;
      if (failed) return;
    }
    if (leasedElsewhere(vault) && !takeover) {
      syncState('');
      return standDown();
    }
    const was = writer;
    writer = true;
    if (takeover) claimedAt = Date.now();
    if (!was || takeover) {
      await scanOwned(); // Rust released them: reopen from the store
      for (const o of owned) o.away = false;
    }
    // Listed at once, restored side by side (each can take up to RESTORE_MS).
    const todo = (vault?.channels || []).filter((e) => takeover || !owned.some((o) => o.i === e.index));
    for (const e of todo) if (!owned.some((o) => o.i === e.index)) owned.push({ i: e.index, n: ch.channel_name(e.index), t: e.title, onion: '', restoring: true });
    owned.sort((a, b) => a.i - b.i);
    renderOwned();
    if (todo.length) syncState(Ln(todo.length, 'Restoring {0} channel from your other device or mirrors…', 'Restoring {0} channels from your other device or mirrors…'));
    await Promise.all(todo.map((e) => restore(e, takeover)));
    // No list published yet (an older version, or the other device was never online since):
    // this identity's first channels may still be online at their own addresses.
    if (found === false && !owned.length) await probeOwned();
    syncState(found === false && !owned.length ? L('No channels found for this identity. If you created one on another device, open Ephem there (with Tor) once: it then publishes the list, and this device finds it.') : '');
    await publishVault();
    for (const o of owned) if (!o.onion) serveOwned(o);
    renderOwned();
    if (ownerOnScreen() && owned.some((o) => o.i === current.own)) showOwner(current.own);
    backfillOwned();
    boardsHook?.();
  } catch (e) {
    ctx.error(e?.message || e);
  } finally {
    syncing = false;
    clearTimeout(renewTimer);
    // Right after a takeover, look again soon: the other device may have renewed at the same
    // moment with the same sequence number, and the routing service keeps only one of them.
    // A list that could not be read is looked for again as a whole: channels of another device may
    // be on it, and `renew` restores nothing.
    retryMs = failed ? Math.min(retryMs ? retryMs * 2 : RETRY_MS, RENEW_MS) : 0;
    renewTimer = failed ? setTimeout(syncVault, retryMs) : setTimeout(renew, takeover ? Math.min(RENEW_MS, 15_000) : RENEW_MS);
  }
}

/** Another device holds the lease: stop hosting and posting here; list its channels. */
function standDown() {
  const lost = writer && owned.some((o) => o.onion);
  writer = false;
  ch.release();
  for (const o of owned) Object.assign(o, { onion: '', away: true });
  for (const e of vault.channels) {
    if (!owned.some((o) => o.i === e.index)) owned.push({ i: e.index, n: ch.channel_name(e.index), t: e.title, onion: '', away: true });
  }
  owned.sort((a, b) => a.i - b.i);
  if (lost) ctx.error(L`Your other device took over your channels (until at least ${timeOf(vault.until)}). This tab stopped hosting them; take over again from My channels.`);
  renderOwned();
  if (ownerOnScreen()) showOwner(current.own);
  boardsHook?.();
}

/** Channel `e` of the vault on this device: the newest version from its onion or mirrors,
 *  else (none answers) continued without its older posts. `fresh`: re-read even if stored. */
async function restore(e, fresh) {
  const have = owned.find((o) => o.i === e.index && !o.restoring);
  if (have && !fresh) return;
  const n = ch.channel_name(e.index);
  const onions = [ch.channel_onion(e.index), ...e.mirrors].join(',');
  const local = have ? JSON.parse(ch.view(e.index) || '{"sequence":0}').sequence : 0;
  // Never below the version the vault recorded: a stale mirror must not roll the owner back (M-2).
  const floor = Math.max(local, e.record_seq || 0);
  try {
    const r = await Promise.race([ch.read(n, onions, floor), new Promise((_, no) => setTimeout(() => no(new Error('no host answered')), RESTORE_MS))]);
    if (!have || r.sequence > local) {
      ch.open(e.index, r.car(), r.record());
      await store('channels', n, ch.car(e.index), ch.record(e.index));
    }
  } catch (err) {
    if (have) return; // what the store has is what we write on
    console.info(`vault: channel ${e.index}: ${err?.message || err}; continuing without its older posts`);
    ch.resume(e.index);
    await store('channels', n, ch.car(e.index), ch.record(e.index));
  }
  const o = owned.find((x) => x.i === e.index);
  if (o) delete o.restoring;
  else owned.push({ i: e.index, n, t: e.title, onion: '' });
  owned.sort((a, b) => a.i - b.i);
  renderOwned();
}

/** Without a vault: the first channels of this identity read from their own onions (another
 *  device may be serving them). Found ones are kept here like restored ones. */
const PROBE = 4;
async function probeOwned() {
  syncState(L('No list of your channels yet: asking your first channel addresses directly…'));
  await Promise.all(Array.from({ length: PROBE }, async (_, i) => {
    const n = ch.channel_name(i);
    try {
      const r = await Promise.race([ch.read(n, ch.channel_onion(i), 0), new Promise((_, no) => setTimeout(() => no(new Error('no answer')), RESTORE_MS))]);
      // Created here meanwhile: this tab answered itself, with a version that may be older.
      if (owned.some((o) => o.i === i)) return;
      ch.open(i, r.car(), r.record());
      await store('channels', n, ch.car(i), ch.record(i));
      owned.push({ i, n, t: JSON.parse(ch.view(i)).title, onion: '' });
    } catch { /* no channel at this index, or its host is offline */ }
  }));
  owned.sort((a, b) => a.i - b.i);
  renderOwned();
}

/** Older posts missing here: joined from the channel's onion or mirrors when one has them. */
async function backfillOwned() {
  for (const o of owned) {
    const v = JSON.parse(ch.view(o.i) || '{}');
    if (!v.missing) continue;
    try {
      const onions = [...new Set([...(vault?.channels.find((e) => e.index === o.i)?.mirrors || []), ...v.mirrors])];
      if (!onions.length) continue;
      const r = await ch.read(o.n, onions.join(','), 0);
      ch.backfill(o.i, r.car());
      await store('channels', o.n, ch.car(o.i), ch.record(o.i));
      if (current?.own === o.i) renderOwn(o);
    } catch (e) {
      console.info(`vault: back-fill of channel ${o.i}: ${e?.message || e}`);
    }
  }
}

async function publishVault() {
  if (!writer || !signedIn()) return;
  try {
    await ch.vault_publish(...routing(), deviceId(), Math.floor(Date.now() / 1000) + LEASE_S);
    vault = JSON.parse(ch.vault());
    saveFloor();
    diag.published = `${hhmm()}: version ${vault.seq}, ${vault.channels.length} channel(s)`;
  } catch (e) {
    console.info('vault: not published:', e?.message || e);
    diag.published = `${hhmm()}: failed: ${e?.message || e}`;
  }
  renderDiag();
}

/** After a change: publish the vault once the burst of changes is over, after a random delay
 *  (5–30 s): a fixed delay after a post that readers see would let the routing service tie the
 *  vault to the channel (security audit M-5). */
function publishSoon() {
  clearTimeout(publishTimer);
  const lab = globalThis.ephemTorLab?.publishDelayMs;
  publishTimer = setTimeout(publishVault, lab ?? 5_000 + Math.random() * 25_000);
}

/** Every third of a lease: a writer checks nobody took over, then renews; a device that stood
 *  down takes over by itself when the other device's lease ran out. */
async function renew() {
  // While a fresh takeover may still be contested, look every 15 s.
  renewTimer = setTimeout(renew, Date.now() - claimedAt < LEASE_S * 1000 ? Math.min(RENEW_MS, 15_000) : RENEW_MS);
  if (!ch || !signedIn() || syncing) return;
  try {
    const j = await ch.vault_fetch(...routing());
    vault = j ? JSON.parse(j) : vault;
    leaseCheckedAt = Date.now();
    saveFloor();
    boardsHook?.();
  } catch (e) {
    return console.info('vault:', e?.message || e);
  }
  if (leasedElsewhere(vault)) {
    // A device that took over within the last lease keeps its claim (a renewal of the other
    // device raced it); any other writer steps down.
    if (writer && Date.now() - claimedAt < LEASE_S * 1000) await publishVault();
    else if (writer) standDown();
  } else if (!writer) {
    syncVault();
  } else {
    await publishVault();
    backfillOwned();
  }
  if (writer) for (const o of owned) mend(o).catch((e) => console.info('channel:', e?.message || e));
}

function showAway(o) {
  ctx.showPane('v-own-away');
  $('a-title').textContent = o.t || L`Channel ${o.i}`;
  $('b-takeover').hidden = !!o.restoring;
  $('a-state').textContent = o.restoring
    ? L('Restoring this channel on this device: reading it from your other device or its mirrors through Tor (up to a minute and a half). If none of them is online, it continues here without its older posts, which join later.')
    : vault ? L`Your other device writes this channel (its lease runs until at least ${timeOf(vault.until)}; it renews it while it runs).` : L('Your other device writes this channel.');
  renderOwned();
}

// ---- lists: what the followed channels and boards recommend (§27.1) ---------------------------

/** Opens a link from a post, the found list, the suggestions or a website. */
export function openFound(l) {
  if (l.board) return boardsLink?.(linkTo(l));
  if (!knowOwner(l.n, l.q)) return;
  ctx.setTab('follow');
  showReader(l.n, l.o);
}

/** Links in the posts of followed channels and the “see also” of followed boards, without those
 *  already followed or owned: most recommended first, then newest. */
function found() {
  const known = new Set([...follows, ...owned].map((x) => x.n));
  const all = new Map();
  const add = (l, by, ts) => {
    if (known.has(l.n)) return;
    const e = all.get(l.n) || { ...l, by: new Set(), ts: 0 };
    // The newest link and its text, and its author named first: nobody's words under another's name.
    if (ts > e.ts) Object.assign(e, { o: l.o, q: l.q, what: l.what, ts, by: new Set([by, ...e.by]) });
    e.by.add(by);
    all.set(l.n, e);
  };
  for (const f of follows) {
    const by = f.t || `…${f.n.slice(-6)}`;
    if (!isChannel(f)) {
      for (const s of f.see || []) add({ board: true, n: s.split('@')[0], o: [s.split('@')[1]], what: '' }, by, 1);
      continue;
    }
    const r = readings.get(f.n);
    if (r) for (const p of JSON.parse(r.json).posts) if (!p.deleted) for (const l of linksIn(p.body)) add(l, by, p.ts);
  }
  return [...all.values()].sort((a, b) => b.by.size - a.by.size || b.ts - a.ts).slice(0, 100);
}

/** The owner's channels as links, for their website (sites.js). */
export const ownedChannels = () => owned;
export const ownLinks = () => owned.filter((o) => o.onion && !o.away).map((o) => {
  const v = JSON.parse(ch.view(o.i));
  return { ...linksIn(linkFor(o, v))[0], t: o.t || L`Channel ${o.i}`, a: v.about };
});

const HIDE_KEY = 'ephem-suggested-hidden';

/** Suggestions (suggested.js), on the first page, for somebody who follows nothing yet. */
export function renderSuggested() {
  let hide = follows.length > 0;
  try { hide ||= localStorage.getItem(HIDE_KEY) === '1'; } catch { /* storage blocked: shown */ }
  const list = hide ? [] : (globalThis.ephemTorLab?.suggested || SUGGESTED).flatMap((s) => linksIn(s.link).map((l) => ({ ...l, what: s.what })));
  $('suggested-card').hidden = !list.length;
  $('suggested').replaceChildren(...list.map((l) => {
    const li = document.createElement('li');
    li.innerHTML = '<span class="grow"><b></b><span class="sub"></span></span>';
    li.querySelector('b').textContent = `${l.board ? '▦ ' : ''}${l.what}`;
    li.querySelector('.sub').textContent = l.board ? L('board') : L('channel');
    rowButton(li, () => openFound(l));
    return li;
  }));
}

let asked = null;                    // the search on screen: { words, all: what is announced }

/** What the followed channels recommend; with a search, what of it matches, then the rest. */
function renderFound() {
  const news = new Map(asked?.all.map((x) => [x.n, x]));
  const hit = (l) => !asked || find.matches(asked.words, l.what, news.get(l.n)?.about || '', news.get(l.n)?.what || '');
  const list = found().filter(hit);
  $('found-none').hidden = !!asked || !!list.length;
  $('found-title').hidden = !!asked && !list.length;
  $('found').replaceChildren(...list.map((l) => foundRow(l, L`${l.board ? L('board') : L('channel')} · recommended by ${[...l.by].slice(0, 3).join(', ')}${l.by.size > 3 ? L` and ${l.by.size - 3} more` : ''}`)));
  const known = new Set([...follows, ...owned, ...list].map((x) => x.n));
  const rest = asked ? asked.all.filter((x) => !known.has(x.n) && hit(x)).slice(0, 100) : [];
  $('find-rest').hidden = !rest.length;
  $('b-find-rest').textContent = Ln(rest.length, 'Show {0} that nobody you follow recommends', 'Show {0} that nobody you follow recommends');
  $('find-more').replaceChildren(...rest.map((l) => foundRow(l, `${l.board ? L('board') : L('channel')} · ${l.about || `…${l.n.slice(-6)}`}`)));
  return list.length + rest.length;
}

function foundRow(l, sub) {
  const li = document.createElement('li');
  li.innerHTML = '<span class="dot"></span><span class="grow"><b></b><span class="sub"></span></span>';
  const title = l.what || `${l.board ? L('Board') : L('Channel')} …${l.n.slice(-6)}`;
  avatar(li, title);
  li.querySelector('b').textContent = `${l.board ? '▦ ' : ''}${title}`;
  li.querySelector('.sub').textContent = sub;
  rowButton(li, () => openFound(l));
  return li;
}

/** Searches what is recommended and what is announced (find.js). */
async function search() {
  const words = $('i-find').value.trim(), say = (t) => { $('find-state').textContent = t; };
  if (!words) return clearSearch();
  clearSearch();
  say(L('Asking the relays through Tor…'));
  $('b-find').disabled = true;
  try {
    if (!await ready()) return say('');
    await torIsUp();
    const { all, relays } = await find.fetchAll();
    asked = { words, all };
    const n = renderFound();
    say(n ? '' : L`Nothing found. Relays that answered: ${relays}, announcements: ${all.length}.`);
  } catch (e) {
    say(e?.message || String(e));
  } finally {
    $('b-find').disabled = false;
  }
}

function clearSearch() {
  asked = null;
  $('find-state').textContent = '';
  $('find-more').hidden = true;
  $('b-find-rest').hidden = false;
  renderFound();
}

/** What the owner can recommend without pasting a link: what they follow, and their other channels. */
function fillPick(o) {
  const at = $('rec-pick').value;
  const options = [
    ...follows.filter((f) => f.o?.length).map((f) => ({ board: !isChannel(f), n: f.n, o: f.o, q: f.q, t: f.t })),
    ...owned.filter((x) => x.i !== o.i && x.onion).map((x) => ({ board: false, n: x.n, o: [x.onion], q: JSON.parse(ch.view(x.i) || '{}').q, t: x.t })),
  ];
  $('rec-pick').replaceChildren(new Option(L('Paste a link below'), ''), ...options.map((l) => new Option(`${l.board ? '▦ ' : ''}${l.t || `…${l.n.slice(-6)}`}`, linkTo(l))));
  $('rec-pick').value = at;
  if ($('rec-pick').selectedIndex < 0) $('rec-pick').value = '';
}

function renderPosts(ol, view, owner) {
  ol.replaceChildren();
  const bySeq = new Map(view.posts.map((p) => [p.seq, p]));
  for (const p of [...view.posts].reverse()) {
    const li = document.createElement('li');
    li.dataset.seq = p.seq;
    const meta = document.createElement('div');
    meta.className = 'meta note';
    meta.textContent = `#${p.seq} · ${new Date(p.ts * 1000).toLocaleString()}`;
    li.append(meta);
    if (p.reply && bySeq.has(p.reply)) {
      const q = document.createElement('div');
      q.className = 'quote note';
      q.textContent = `↪ #${p.reply}: ${bySeq.get(p.reply).deleted ? L('(deleted)') : bySeq.get(p.reply).body.slice(0, 120)}`;
      li.append(q);
    }
    const body = document.createElement('div');
    body.className = 'body';
    if (p.deleted) body.textContent = L('(deleted by the owner)');
    else textWithLinks(body, p.body, openFound);
    if (p.deleted) li.classList.add('deleted');
    li.append(body);
    if (owner && !p.deleted) {
      const del = document.createElement('button');
      del.className = 'ghost';
      del.textContent = L('Delete');
      del.onclick = () => {
        if (!confirm(L('Delete this post? Followers may still have older copies.'))) return;
        change(owner, () => ch.delete(owner.i, p.seq));
      };
      li.append(del);
    }
    ol.append(li);
  }
  if (!view.posts.length) {
    const li = document.createElement('li');
    li.className = 'note';
    li.textContent = L('No posts yet.');
    ol.append(li);
  }
}

// ---- controls ---------------------------------------------------------------------------------
function wire() {
  const own = () => owned.find((o) => o.i === current?.own);
  $('c-online').checked = onlineOn();
  $('c-online').onchange = () => {
    const on = $('c-online').checked;
    try { on ? localStorage.setItem(ONLINE_KEY, '1') : localStorage.removeItem(ONLINE_KEY); } catch { /* private mode */ }
    // Old states would announce owners that never went away: start from unknown.
    for (const f of follows) f.up = f.miss = f.pt = undefined;
    renderFollows();
    if (on) probeAll();
  };
  $('b-follow-new').onclick = async () => { ctx.setTab('follow'); if (await ready()) { current = null; ctx.showPane('v-follow-new'); renderFollows(); refreshAll(); } };
  $('b-suggested-hide').onclick = () => {
    try { localStorage.setItem(HIDE_KEY, '1'); } catch { /* storage blocked: until a reload */ }
    $('suggested-card').hidden = true;
  };
  $('b-channel-open').onclick = () => openLink($('t-channel').value.trim());
  $('b-channel-scan').onclick = () => ctx.scan((t) => openLink(t));
  $('b-r-copy').onclick = () => {
    const r = readings.get(current?.read);
    const o = follows.find((f) => f.n === current?.read)?.o || current?.o || [];
    const v = r && JSON.parse(r.json);
    $('r-link').value = linkTo({ n: current.read, o: [...new Set([...o, ...(v?.mirrors || [])])], q: v?.q });
    $('r-link').hidden = false;
    ctx.copyField($('r-link'), $('b-r-copy'));
  };
  $('b-dl-car').onclick = () => { const r = readings.get(current?.read); if (r) ctx.download(r.car(), 'channel.car'); };
  $('b-dl-record').onclick = () => { const r = readings.get(current?.read); if (r) ctx.download(r.record(), 'record.bin'); };
  $('b-gateway').onclick = () => { $('gateway-warn').hidden = !$('gateway-warn').hidden; };
  $('b-own-new').onclick = async () => { ctx.setTab('own'); if (await ready()) newChannel(); };
  $('b-signin').onclick = signIn;
  $('b-ch-separate').onclick = () => { $('signin').dataset.separate = '1'; renderIdentityNote(); };
  $('b-create').onclick = create;
  $('i-import').onchange = importBackup;
  $('b-copy').onclick = () => ctx.copyField($('o-link'), $('b-copy'));
  $('b-export').onclick = () => { const o = own(); if (o) { ctx.download(ch.car(o.i), 'channel.car'); ctx.download(ch.record(o.i), 'record.bin'); } };
  $('b-takeover').onclick = () => syncVault(true);
  $('o-tips').onchange = () => { const o = own(); if (o) change(o, () => ch.set_tips(o.i, $('o-tips').checked)); };
  $('b-mirrors').onclick = async () => {
    const o = own();
    if (!o) return;
    await change(o, () => ch.set_mirrors(o.i, $('i-mirrors').value));
    where.renew(o.n);
  };
  $('o-find').onchange = () => { const o = own(); if (o) find.set(o.n, $('o-find').checked); };
  $('f-find').onsubmit = (e) => { e.preventDefault(); search(); };
  $('i-find').oninput = () => { if (!$('i-find').value.trim()) clearSearch(); };
  $('b-find-rest').onclick = () => { $('find-more').hidden = false; $('b-find-rest').hidden = true; };
  $('o-where').onchange = () => { const o = own(); if (o) where.set(o.n, $('o-where').checked); };
  $('b-publish').onclick = async () => {
    const o = own();
    if (!o) return;
    $('publish-state').textContent = L('publishing through Tor…');
    try {
      await torUp;
      await ch.publish_ipfs(o.i, ...routing());
      $('publish-state').textContent = L`published (version ${JSON.parse(ch.view(o.i)).sequence})`;
    } catch (e) {
      $('publish-state').textContent = L`failed: ${e?.message || e}`;
    }
  };
  $('f-post').onsubmit = (e) => {
    e.preventDefault();
    const o = own();
    const text = $('t-post').value.trim();
    if (!o || !text) return;
    change(o, () => { ch.post(o.i, text, 0); $('t-post').value = ''; });
  };
  $('rec-pick').onchange = () => {
    const at = $('rec-pick').selectedOptions[0];
    $('rec-link').value = at.value;
    $('rec-what').value = at.value ? at.textContent.replace(/^▦ /, '') : '';
  };
  $('f-rec').onsubmit = (e) => {
    e.preventDefault();
    const o = own();
    const l = linksIn($('rec-link').value)[0];
    if (!o) return;
    if (!l) return ctx.error(L('Paste the link of a channel (#c=…) or board (#B=…).'));
    const what = $('rec-what').value.trim();
    change(o, () => {
      ch.post(o.i, `${what ? `${what}\n` : ''}${linkTo(l)}`, 0);
      for (const id of ['rec-pick', 'rec-link', 'rec-what']) $(id).value = '';
    });
  };
}
