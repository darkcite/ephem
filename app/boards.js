// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright 2026 Anton (darkcite)
// Ephem boards (docs/BOARDS.md): the page side. Rust (BoardApp, part of the Tor build) hosts,
// signs, serves and verifies; this file keeps the lists, renders, forwards input and runs the
// Workers: the proof of work (1–4 pow-worker.js on ephem_pow.wasm, compiled here once from its
// SHA-384-pinned bytes) and the hosted boards' block store (store-worker.js, OPFS).
//
// Boards live in the existing tabs, marked ▦ (R5): followed boards in Following (entries with
// `k: 'board'` in the channels' follow list), owned boards in My channels, hosted from this tab
// (R6). Links: `tor.html#B=<name>&o=<onion>[&m=<mirror>,…]`; the onions are only where to read
// first: posts go to the onion the board key signed (`host`, BF-1).
//
// Kept (BF-4, BF-5): the boards mirrored and published to IPFS in the key file (section 0x07; RAM
// for a temporary identity), mirror onion keys derived from the identity, the last catalogs of up
// to 8 boards in this tab's sessionStorage (32 KiB each). Nothing of boards in localStorage.
import { L, Ln } from './i18n.js';
import { linkTo } from './links.js';
import * as channels from './channels.js';
import * as where from './where.js';
import * as find from './find.js';
import { avatar, rowButton, metaOf, workerUrl } from './ui.js';

const $ = (id) => document.getElementById(id);
const MAX_BOARDS = 4;
const UNDO_MS = 5_000;               // the host's undo window (crates/board host::UNDO_MS)
const REFRESH_MS = 30_000;           // an open board on screen (G.11.1)
const READ_ONIONS = 9;               // addresses a read tries (Rust keeps 1 + 8 mirrors)
// The most work a reply box solves (BF-2): the adaptive ×64 of the default base efforts
// (crates/board pipeline::Efforts::DEFAULT). A board asking more is refused, not obeyed.
const MAX_EFFORT = { reply: 700 * 64, thread: 5600 * 64 };
const TLV_BOARDS = 0x07;             // key-file section: { m: [{ n, o }], i: [name], h, w: [name] }
const VIEW_BYTES = 32 * 1024;        // one cached catalog (sessionStorage)
const VIEW_BOARDS = 8;
let ctx = null;
let boards = null;                   // BoardApp
let starting = null;                 // Promise of boards (direct mode: loads the Tor part)
let powModule = null;                // Promise<WebAssembly.Module>
let store = null;                    // the store Worker
let storeSeq = 0;
const storeWaiting = new Map();      // request id → resolve
const names = new Map();             // hosted index → board name (the store's folder)
let owned = [];                      // [{ i, name, title, onion }]
let current = null;                  // on screen: { read, onions, thread } | { own, thread }
const views = new Map();             // board name → last verified view (shown at once, B-UX-3)
let box = null;                      // the reply box's pre-solve: { key, promise, stop }
let newOpen = false;                 // the catalog's "New thread" box is open
let refreshTimer = 0;
let ownTimer = 0;
let ownHover = false;                // the pointer is over the owner view: no re-render under it
/** The board settings `p` with every list there (what they hold: rememberMirror, find.js, where.js). */
const lists = (p) => Object.fromEntries(['m', 'i', 'h', 'w', 'f'].map((k) => [k, Array.isArray(p[k]) ? p[k] : []]));
let ramPrefs = lists({}); // a temporary identity's mirrors and opt-ins (IPFS, addresses)
const ramSeeds = new Map();          // board name → mirror seed (temporary identity, this tab)
const tripWarned = new Set();        // boards where the trip warning was accepted (this tab)

export function init(c) {
  ctx = c;
  wire();
  channels.setBoardsHook(() => {
    renderFollows();
    scanOwned();
    resumeOnce();
  }, () => {
    // The Following tab opened and only boards are followed: the one on screen last, or the first.
    if (current?.read) return showBoard(current.read, current.onions, current.thread), true;
    const f = follows()[0];
    return f ? (showBoard(f.n, f.o), true) : false;
  }, openLink);
  if (ctx.TOR && ctx.ch) adopt(new ctx.mod.BoardApp(ctx.ch));
  resumeOnce();
  setInterval(publishIpfs, 60_000);
  where.init({
    ready: channels.torIsUpNow,
    names: () => prefs().w,
    save: (w) => savePrefs({ ...prefs(), w }),
    mirrored: () => [...channels.mirroredChannels(), ...prefs().m.map((m) => m.n)],
    stored: channels.whereKept,
    store: channels.keepWhere,
  });
  find.init({
    ch: channels.engineNow,
    ready: channels.torIsUpNow,
    list: () => prefs().f,
    save: (f) => savePrefs({ ...prefs(), f }),
    mine: () => [...channels.ownLinks(), ...ownLinks()].map((l) => ({ ...l, link: linkTo(l) })),
  });
  // Earlier versions kept board data in localStorage (catalogs, mirror keys, lists): gone.
  try {
    for (const k of Object.keys(localStorage)) if (k.startsWith('ephem-board-')) localStorage.removeItem(k);
  } catch { /* storage blocked */ }
}

function adopt(b) {
  boards = b;
  boards.set_listener((index, why) => {
    if (why === 'mirror') return persistMirror(index); // `index` is the mirrored board's name
    if (why === 'fenced') return standDown(index, L('Another of your devices published this board: it hosts it now, and this tab stopped.'));
    persist(index);
    if (current?.own === index && !$('v-board-own').hidden) renderOwn();
  });
  if (globalThis.ephemTorLab) globalThis.ephemBoards = { app: boards, host, reopen, post, resend, read, solve, stored, canHost };
  return boards;
}

/** The BoardApp, loading the Tor part first in direct mode. */
function app() {
  if (boards) return Promise.resolve(boards);
  starting ||= channels.torEngine().then(({ ch, mod }) => adopt(new mod.BoardApp(ch)));
  return starting;
}

/** The BoardApp once its Tor client is up (reading, posting and mirroring need it). */
async function net() {
  const b = await app();
  await channels.torIsUp();
  return b;
}

/** An identity that can own boards, trips and mirror addresses (maybe a separate one). */
const signedIn = () => !!channels.ownerLabel();
/** A saved chat identity: its key file keeps mirrors and settings across visits. */
const kept = () => !!ctx.app.identity_label();
// Every board name starts `k51qzi5uqu5d`: its end tells boards apart (BF-7).
const short = (n) => `…${n.slice(-8)}`;
const named = (title, n) => (title ? `${title} · ${short(n)}` : short(n));

/** "See also" entries from what the owner pasted: board links (their own onion, not their
 *  mirrors) and `name@onion`, in order, each once. */
function seeAlso(text) {
  const out = [];
  const re = /#B=(k51[a-z0-9]+)&o=([a-z2-7]{56}\.onion)|(k51[a-z0-9]+)@([a-z2-7]{56}\.onion)/g;
  for (const m of text.matchAll(re)) {
    const e = `${m[1] || m[3]}@${m[2] || m[4]}`;
    if (!out.includes(e)) out.push(e);
  }
  return out;
}

// ---- links ----------------------------------------------------------------------------------

const linkFor = (n, onion, mirrors, q) => linkTo({ board: true, n, o: [onion, ...mirrors], q });

/** The boards hosted here as links, for their owner's website (sites.js). */
export const ownLinks = () => owned.filter((o) => o.onion && !o.away).map((o) => {
  const v = JSON.parse(boards.owner_view(o.i, []));
  return { board: true, n: v.name, o: [o.onion, ...v.mirrors], q: v.q, t: v.title, a: v.about };
});

/** A board link (`#B=<name>&o=<onion>[&m=<mirror>,…][&q=<key>]`): the reader, in the Following tab. */
export async function openLink(text) {
  const p = new URLSearchParams(text.slice(text.indexOf('#') + 1));
  const name = p.get('B');
  if (!name) return ctx.error(L('This is not a board link.'));
  const onions = [p.get('o'), ...(p.get('m') || '').split(',')].filter(Boolean);
  if (!channels.knowOwner(name, p.get('q'))) return;
  ctx.setTab('follow');
  showBoard(name, onions);
}

// ---- the block store ------------------------------------------------------------------------

async function storeCall(msg, transfer = []) {
  store ||= workerUrl('store-worker.js', 'ephem-store-worker').then((url) => {
    const w = new Worker(url);
    w.onmessage = (e) => {
      const r = storeWaiting.get(e.data.id);
      storeWaiting.delete(e.data.id);
      r?.(e.data);
    };
    return w;
  });
  const w = await store;
  const id = ++storeSeq;
  return new Promise((resolve, reject) => {
    storeWaiting.set(id, (d) => (d.error ? reject(new Error(d.error)) : resolve(d)));
    w.postMessage({ id, ...msg }, transfer);
  });
}

/** After a publish: the new blocks and record go to the store, unreachable blocks leave it. */
async function persist(index) {
  const name = names.get(index);
  if (!name) return;
  const d = boards.delta(index);
  // Transferred, not copied: the bytes were made for the store alone.
  const transfer = d.added.map(([, b]) => b.buffer).concat(d.record.length ? [d.record.buffer] : []);
  try {
    await storeCall({ op: 'apply', name, record: d.record, added: d.added, removed: d.removed }, transfer);
  } catch (e) {
    ctx.error?.(L`The board could not be stored: ${e.message}`);
  }
}

/** A mirror's new version to this tab's store (`bmirrors/`): after a reload it serves this copy
 *  at once, owner online or not. A temporary identity keeps nothing on disk. */
async function persistMirror(name) {
  let d;
  try { d = boards.mirror_delta(name); } catch { return; }
  if (!kept()) return;
  const transfer = d.added.map(([, b]) => b.buffer).concat(d.record.length ? [d.record.buffer] : []);
  try {
    await storeCall({ op: 'apply', kind: 'bmirrors', name, record: d.record, added: d.added, removed: d.removed }, transfer);
  } catch (e) {
    console.info('board mirror store:', e?.message || e);
  }
}

/** Blocks and record the store holds for board `name`. */
export async function stored(name) {
  const r = await storeCall({ op: 'load', name });
  return { record: r.record?.length || 0, blocks: r.blocks.length };
}

// ---- owner ----------------------------------------------------------------------------------

/** Creates board `index` (unless the store already holds it: then reopens it) and serves it. */
export async function host(index, title, about, rules) {
  const b = await app();
  const name = b.name(index);
  const had = await storeCall({ op: 'load', name });
  if (had.record) b.open(index, had.record, had.blocks);
  else b.create(index, title, about, rules);
  names.set(index, name);
  await persist(index);
  return { name, onion: b.serve(index) };
}

/** Reopens board `index` from the store (after a reload) and serves it. */
export async function reopen(index) {
  const b = await app();
  const name = b.name(index);
  const had = await storeCall({ op: 'load', name });
  if (!had.record) throw new Error('this board is not stored here');
  b.open(index, had.record, had.blocks);
  names.set(index, name);
  await persist(index);
  return { name, onion: b.serve(index) };
}

let scanning = false;
/** The signed-in identity's boards in this browser's store (indices 0–3). */
async function scanOwned() {
  if (scanning || !ctx || (!boards && !ctx.TOR)) return renderOwned();
  scanning = true;
  try {
    const b = await app();
    const found = [];
    if (signedIn()) {
      const vault = channels.vaultApi.last();
      for (let i = 0; i < MAX_BOARDS; i++) {
        const name = b.name(i);
        const open = b.open_boards().includes(i);
        const entry = vault?.boards?.find((e) => e.index === i);
        if (open || entry || (await storeCall({ op: 'load', name })).record) {
          const prev = owned.find((o) => o.i === i && o.name === name);
          const o = prev || { i, name, title: entry?.title || '', onion: '' };
          o.entry = entry;
          o.away = !open && leasedElsewhere(entry);
          if (!open) o.onion = '';
          found.push(o);
        }
      }
    }
    // One created while this read the store is not in `found`.
    owned = found.concat(owned.filter((o) => b.open_boards().includes(o.i) && !found.some((f) => f.i === o.i))).sort((x, y) => x.i - y.i);
  } catch {
    owned = [];
  } finally {
    scanning = false;
  }
  renderOwned();
  autoTakeOver();
}

// ---- several devices (G.13): one host per board, explicit takeovers ----------------------

/** Desktop Chrome and Firefox host boards; phones, Safari and the installed app do not (their
 *  background tabs are suspended, B-M5). */
export function canHost() {
  const ua = navigator.userAgent;
  const mobile = /Mobi|Android|iPhone|iPad|iPod/i.test(ua) || navigator.userAgentData?.mobile === true;
  const safari = /Safari\//.test(ua) && !/Chrome|Chromium|Firefox|Edg\//.test(ua);
  const pwa = matchMedia('(display-mode: standalone)').matches;
  return !mobile && !safari && !pwa;
}

const renewMs = () => (channels.vaultApi.leaseS() * 1000) / 3;
const leasedElsewhere = (e) => !!e && e.device !== channels.vaultApi.device() && e.until * 1000 > Date.now();
const claimedAt = new Map();         // index → when this device took the board over (ms)
let renewTimer = 0;

/** A host-capable device takes a board over by itself only once the other device's lease has
 *  been expired for two renewal periods (the routing service caches answers, A-m7); otherwise
 *  it offers "Host this board here". */
function autoTakeOver() {
  if (!canHost()) return;
  for (const o of owned) {
    const e = o.entry;
    if (o.away || o.onion || !e || e.device === channels.vaultApi.device() || boards.open_boards().includes(o.i)) continue;
    if (e.until * 1000 + 2 * renewMs() <= Date.now() && !o.taking) takeOver(o.i);
  }
}

/** The page's lower bound for numbers (G.13.6): the other device could not post past its lease. */
function numberFloor(e) {
  if (!e) return 1;
  return e.next_no + 120 * Math.max(0, Math.ceil((e.until - e.updated) / 60));
}

const ownOnScreen = (i) => current?.own === i && ctx.paneOnScreen('v-board-own', 'v-board-away');

async function takeOver(i) {
  const o = owned.find((x) => x.i === i);
  if (!o || o.taking) return;
  if (!canHost()) return ctx.error(L('Hosting a board needs desktop Chrome or Firefox: phones, Safari and the installed app stop background tabs.'));
  o.taking = true;
  $('ba-state').textContent = L('Reading the board from your other device or its mirrors through Tor (up to a few minutes)…');
  $('b-ba-host').disabled = true;
  try {
    const b = await net();
    // Nothing older than the vault names, its root preferred (BW-2).
    await b.take_over(i, (o.entry?.mirrors || []).join(','), numberFloor(o.entry), o.entry?.seq || 0, o.entry?.root || '');
    o.name = b.name(i);
    names.set(i, o.name);
    await persist(i);
    o.onion = b.serve(i);
    o.away = false;
    claimedAt.set(i, Date.now());
    await channels.vaultApi.publishBoards(b).catch((e) => console.info('vault:', e?.message || e));
    scheduleRenew();
    renderOwned();
    if (ownOnScreen(i)) showOwn(i);
  } catch (e) {
    $('ba-state').textContent = L`The board could not be read from your other device or its mirrors (${e?.message || e}). You can continue it here without its posts: numbers continue, its threads come back if a mirror still has them.`;
    $('b-ba-continue').hidden = false;
  } finally {
    o.taking = false;
    $('b-ba-host').disabled = !canHost();
  }
}

async function continueHere(i) {
  const o = owned.find((x) => x.i === i);
  const e = o?.entry;
  try {
    const b = await net();
    b.continue_board(i, e?.title || o?.title || L('Board'), numberFloor(e), e?.seq || 0, (e?.mirrors || []).join(','));
    names.set(i, b.name(i));
    await persist(i);
    o.onion = b.serve(i);
    o.away = false;
    claimedAt.set(i, Date.now());
    await channels.vaultApi.publishBoards(b).catch(() => {});
    scheduleRenew();
    renderOwned();
    if (ownOnScreen(i)) showOwn(i);
  } catch (err) {
    ctx.error(L`The board could not continue here: ${err?.message || err}`);
  }
}

/** Another device hosts board `i` now: stop here, say why. */
function standDown(i, why) {
  boards.close(i);
  const o = owned.find((x) => x.i === i);
  if (o) Object.assign(o, { onion: '', away: true, why });
  renderOwned();
  if (ownOnScreen(i)) showAway(o);
}

function showAway(o) {
  ctx.showPane('v-board-away');
  $('ba-title').textContent = `▦ ${named(o.title, o.name)}`;
  const e = o.entry;
  $('ba-state').textContent = o.why || (e && e.until * 1000 > Date.now()
    ? L`Your other device hosts this board (its lease runs until at least ${new Date(e.until * 1000).toLocaleTimeString()}; it renews it while it runs).`
    : L('No device hosts this board right now.'));
  $('b-ba-host').disabled = !canHost();
  $('ba-host-note').hidden = canHost();
  $('b-ba-continue').hidden = true;
}

/** Every third of a lease: a host checks nobody took its boards over, then renews its leases. */
function scheduleRenew() {
  clearTimeout(renewTimer);
  renewTimer = setTimeout(renew, renewMs());
}

async function renew() {
  scheduleRenew();
  if (!boards || !signedIn() || !boards.open_boards().length) return;
  let vault;
  try { vault = await channels.vaultApi.fetch(); } catch (e) { return console.info('vault:', e?.message || e); }
  for (const i of boards.open_boards()) {
    const e = vault?.boards?.find((x) => x.index === i);
    // A takeover within the last lease keeps its claim (a renewal of the other device raced it).
    if (leasedElsewhere(e) && Date.now() - (claimedAt.get(i) || 0) > channels.vaultApi.leaseS() * 1000) {
      standDown(i, L('Your other device hosts this board now: this tab stopped hosting it.'));
    }
  }
  if (boards.open_boards().length) await channels.vaultApi.publishBoards(boards).catch((e) => console.info('vault:', e?.message || e));
}

function renderOwned() {
  const ul = $('board-owns');
  ul.replaceChildren();
  for (const o of owned) {
    const li = row(named(o.title, o.name), o.onion ? L('online') : o.away ? L('hosted on your other device') : L('stored here: tap to host'), current?.own === o.i);
    li.className += o.onion ? ' ok' : '';
    rowButton(li, () => { ctx.setTab('own'); showOwn(o.i); });
    ul.append(li);
  }
}

function row(title, sub, active) {
  const li = document.createElement('li');
  li.className = `board${active ? ' active' : ''}`;
  li.innerHTML = '<span class="dot"></span><span class="grow"><b></b><span class="sub"></span></span>';
  li.querySelector('b').textContent = `▦ ${title}`;
  avatar(li, title);
  li.querySelector('.sub').textContent = sub;
  return li;
}

function showNew() {
  ctx.setTab('own');
  ctx.showPane('v-board-new');
  if (!canHost()) {
    $('bn-identity').textContent = L('Hosting a board needs desktop Chrome or Firefox: phones, Safari and the installed app stop background tabs. You can read and post on boards here.');
    $('b-board-create').disabled = true;
    return;
  }
  $('bn-identity').textContent = signedIn()
    ? L`Owned by your identity “${channels.ownerLabel()}”: the board's keys are derived from it.`
    : ctx.TOR ? L('Boards need a saved identity: save or sign in to one in Settings → Your identity first.')
      : L('Boards need a saved identity. In direct mode the Tor part of Ephem needs its passphrase once: tap “New channel”, sign in there, then come back.');
  $('b-board-create').disabled = !signedIn();
}

async function create() {
  if (!$('bn-understood').checked) return ctx.error(L('Please read the warnings and tick “I understand”.'));
  const title = $('bn-title').value.trim();
  if (!title) return ctx.error(L('A board needs a title.'));
  await scanOwned();
  const used = new Set(owned.map((o) => o.i));
  const i = [...Array(MAX_BOARDS).keys()].find((x) => !used.has(x));
  if (i === undefined) return ctx.error(L('An identity can own at most 4 boards.'));
  try {
    const r = await host(i, title, $('bn-about').value, $('bn-rules').value);
    owned.push({ i, name: r.name, title, onion: r.onion });
    renderOwned();
    showOwn(i);
  } catch (e) {
    ctx.error(L`The board could not be created: ${String(e?.message || e).replace(/^E_TEXT: /, '')}`);
  }
}

async function showOwn(i, thread = 0) {
  current = { own: i, thread };
  ctx.showPane('v-board-own');
  renderOwned();
  const o = owned.find((x) => x.i === i);
  if (o?.away || (o && !(await app()).open_boards().includes(i) && leasedElsewhere(o.entry))) return showAway(o);
  if (o && !o.onion && !canHost()) return showAway(Object.assign(o, { why: L('Hosting a board needs desktop Chrome or Firefox: phones, Safari and the installed app stop background tabs.') }));
  try {
    const b = await app();
    if (!b.open_boards().includes(i)) {
      $('bo-state').textContent = L('Opening the board from this browser\'s store…');
      const r = await reopen(i);
      if (o) o.onion = r.onion;
    } else if (o && !o.onion) o.onion = JSON.parse(b.status(i)).onion;
  } catch (e) {
    $('bo-state').textContent = L`The board could not be opened: ${e?.message || e}`;
    return;
  }
  renderOwned();
  renderOwn();
  claimedAt.set(i, claimedAt.get(i) || Date.now());
  channels.vaultApi.publishBoards(boards).catch((e) => console.info('vault:', e?.message || e));
  scheduleRenew();
  // The onion's reachability and the counters change without a publish.
  clearInterval(ownTimer);
  // Never under the pointer (BF-9: a button must not move between aiming and clicking).
  ownTimer = setInterval(() => {
    if (current?.own === i && !$('v-board-own').hidden && !ownHover && !document.activeElement?.closest?.('#v-board-own')) renderOwn();
  }, 3_000);
}

/** The owner view of the board on screen (local: what this tab serves). */
function renderOwn() {
  const i = current?.own;
  if (i === undefined || !boards) return;
  const st = JSON.parse(boards.status(i) || '{}');
  let v;
  try { v = JSON.parse(boards.owner_view(i, current.thread ? [current.thread] : [])); } catch { return; }
  const o = owned.find((x) => x.i === i);
  if (o) o.title = v.title;
  $('bo-title').textContent = `▦ ${named(v.title, v.name)}`;
  const reach = boards.reach(i);
  const online = { reachable: L('Online through Tor'), degraded: L('Online through Tor (degraded)'), publishing: L('Publishing its onion…'), unreachable: L('Tor is still setting up its onion') }[reach] || L('Offline');
  $('bo-state').textContent = L`${online} · ${Ln(st.threads, '{0} thread', '{0} threads')} · next No. ${st.next_no} · last published ${new Date(st.seq).toLocaleTimeString()}`
    + (st.closed_notice ? L(' · the board closed itself under a flood (switches below)') : '');
  $('bo-link').value = linkFor(v.name, st.onion, v.mirrors, v.q);
  $('bo-plain').textContent = `http://${st.onion}/`;
  const sw = JSON.parse(boards.switches(i));
  for (const k of Object.keys(sw)) $(`bs-${k}`).checked = sw[k];
  if (document.activeElement !== $('bo-eff-reply')) $('bo-eff-reply').value = st.base_reply;
  if (document.activeElement !== $('bo-eff-thread')) $('bo-eff-thread').value = st.base_thread;
  if (document.activeElement !== $('bo-mirrors')) $('bo-mirrors').value = v.mirrors.join(', ');
  if (document.activeElement !== $('bo-see')) $('bo-see').value = v.see_also.join(', ');
  $('bo-ipfs').checked = ipfsOn(v.name);
  $('bo-where').checked = where.on(v.name);
  $('bo-find').checked = find.on(v.name);
  const bans = JSON.parse(boards.bans(i));
  $('bo-bans-box').hidden = !bans.length;
  $('bo-bans').replaceChildren(...bans.map((b) => {
    const li = document.createElement('li');
    li.append(b.trip, modButtons([[L('Unban'), () => act(() => boards.unban(i, b.k))]]));
    return li;
  }));
  // Held posts (pre-moderation).
  const held = JSON.parse(boards.held(i));
  $('bo-held-card').hidden = !held.length;
  $('bo-held').replaceChildren(...held.map((h) => {
    const li = postItem({ no: 0, ts: h.at, sub: h.sub, body: h.body, trip: h.trip, cap: 0, sage: false, del: 0 }, h.t ? L`reply to No. ${h.t}` : L('new thread'));
    li.append(modButtons([[L('Approve'), () => act(() => boards.approve(i, h.i))], [L('Reject'), () => act(() => boards.reject(i, h.i))]]));
    return li;
  }));
  // Reported posts (readers' reports, sealed to the owner).
  const reports = JSON.parse(boards.reports(i));
  $('bo-reports-card').hidden = !reports.length;
  $('bo-reports').replaceChildren(...reports.map((r) => {
    const li = postItem({ no: r.no, ts: r.at, sub: r.sub, body: r.body, trip: r.trip, cap: 0, sage: false, del: 0 }, `${Ln(r.count, '{0} report', '{0} reports')}${r.why ? `: “${r.why}”` : ''}`);
    li.append(modButtons([
      [L('Delete'), () => del(i, r.no)],
      [L('Open thread'), () => { current.thread = r.t || r.no; renderOwn(); }],
      [L('Dismiss'), () => act(() => boards.dismiss_report(i, r.no))],
    ]));
    return li;
  }));
  // Helpers and blocked words.
  const helpers = JSON.parse(boards.helpers(i));
  $('bo-helpers').replaceChildren(...helpers.map((h) => {
    const li = document.createElement('li');
    li.append(`${h.name ? `${h.name} · ` : ''}${h.trip}`, modButtons([[L('Remove helper'), () => act(() => boards.remove_helper(i, h.k))]]));
    return li;
  }));
  if (document.activeElement !== $('bo-filters')) $('bo-filters').value = boards.filters(i);
  $('bo-filters-hold').checked = boards.filters_hold(i);
  renderCatalog($('bo-catalog'), v, (no) => { current.thread = no; renderOwn(); });
  const t = v.threads.find((x) => x.no === current.thread);
  $('bo-thread').replaceChildren();
  $('bo-post-title').textContent = t ? L`Reply to No. ${t.no} as ## Owner` : L('New thread as owner (## Owner)');
  $('bo-sub').hidden = !!t;
  $('b-bo-post').textContent = t ? L('Post reply') : L('Post thread');
  $('b-bo-new').hidden = !t;
  if (t) {
    const ol = document.createElement('ol');
    ol.className = 'log posts';
    const items = threadItems(t.posts);
    t.posts.forEach((p, k) => { if (!p.del) items[k].append(modButtons(ownerActions(i, p, t.no))); });
    ol.append(...items);
    $('bo-thread').append(ol);
  }
  $('bo-modlog').replaceChildren(...v.modlog.slice(-50).reverse().map((m) => {
    const li = document.createElement('li');
    li.textContent = L`${new Date(m.ts * 1000).toLocaleString()} · ${m.act} No. ${m.no}${m.why ? ` (${m.why})` : ''}`;
    return li;
  }));
}

/** Bulk and lasting actions ask first, naming what they touch (BF-9). */
const sure = (q) => confirm(q);

function ownerActions(i, p, thread) {
  const a = [[L('Delete'), () => del(i, p.no)]];
  if (p.trip) {
    a.push([L('Ban trip'), () => sure(L`Ban the trip ${p.trip}? It can post again only after “Unban” under Settings.`) && act(() => boards.ban(i, p.no, ''))]);
    a.push([L('Approve trip'), () => act(() => boards.approve_trip_of(i, p.no, true))]);
    a.push([L('Make helper'), () => {
      const name = prompt(L`Let the trip ${p.trip} delete posts, lock threads and ban trips on this board? What they do is in the public moderation log. Your name for them (only you see it):`, '');
      if (name !== null) act(() => boards.add_helper(i, p.no, name.trim()));
    }]);
    a.push([L('Delete all of this trip'), () => sure(L`Delete every post of the trip ${p.trip}, archived ones included? (5 s to undo)`) && delMany(() => boards.delete_by_key_of(i, p.no))]);
  }
  if (p.no === thread) {
    const row = JSON.parse(boards.owner_view(i, [])).catalog.find((c) => c.no === thread);
    a.push([row?.lk ? L('Unlock') : L('Lock'), () => act(() => boards.set_locked(i, thread, !row?.lk))]);
    a.push([row?.st ? L('Unstick') : L('Sticky'), () => act(() => boards.set_sticky(i, thread, !row?.st))]);
    a.push([L('Prune'), () => sure(L`Move thread No. ${thread} to the archive now?`) && act(() => boards.prune(i, thread))]);
  }
  return a;
}

/** A mass delete: queued with the undo window, as single deletes. */
function delMany(f) {
  let n = 0;
  act(() => { n = f(); });
  $('bo-undo-text').textContent = Ln(n, 'Deleting {0} post…', 'Deleting {0} posts…');
  $('bo-undo').hidden = false;
  $('b-bo-undo').onclick = () => {
    boards.undo(current.own, 0);
    $('bo-undo').hidden = true;
  };
  clearTimeout(undoTimer);
  undoTimer = setTimeout(() => { $('bo-undo').hidden = true; renderOwn(); }, UNDO_MS + 1_500);
}

/** An owner's action; its error is shown. Whether it was done. */
function act(f) {
  let ok = true;
  try {
    f();
  } catch (e) {
    ok = false;
    ctx.error(String(e?.message || e));
  }
  setTimeout(renderOwn, 1_500);
  return ok;
}

let undoTimer = 0;
function del(i, no) {
  act(() => boards.delete(i, no));
  $('bo-undo-text').textContent = L`Deleting No. ${no}…`;
  $('bo-undo').hidden = false;
  $('b-bo-undo').onclick = () => {
    boards.undo(i, no);
    $('bo-undo').hidden = true;
  };
  clearTimeout(undoTimer);
  undoTimer = setTimeout(() => { $('bo-undo').hidden = true; renderOwn(); }, UNDO_MS + 1_500);
}

function setSwitches() {
  const i = current?.own;
  if (i === undefined) return;
  const v = (k) => $(`bs-${k}`).checked;
  boards.set_switches(i, v('paused'), v('threads_closed'), v('trips_only'), v('approved_only'), v('premod'), v('panic_trips'));
}

// ---- reader ---------------------------------------------------------------------------------

const follows = () => channels.followList().filter((f) => f.k === 'board');

function renderFollows() {
  const ul = $('board-follows');
  if (!ul) return;
  ul.replaceChildren();
  for (const f of follows()) {
    const li = row(named(f.t, f.n), f.err ? L('unreachable right now') : f.stale ? L('host offline (stale)') : `${f.up === false ? L('host offline · ') : ''}${f.last || ''}`, current?.read === f.n);
    rowButton(li, () => { ctx.setTab('follow'); showBoard(f.n, f.o); });
    ul.append(li);
  }
}

async function showBoard(name, onions, thread = 0) {
  // A trip typed for another board does not carry over (BF-8).
  if (current?.read !== name) {
    $('bd-trip').value = '';
    $('bd-mirror-note').hidden = true;
  }
  current = { read: name, onions, thread };
  $('bd-link').hidden = true;
  ctx.showPane('v-board');
  renderFollows();
  const cached = views.get(name) || cachedView(name);
  if (cached) renderBoard(cached);
  else {
    $('bd-title').textContent = L('▦ Board');
    $('bd-source').textContent = channels.READING;
    $('bd-catalog').replaceChildren();
    $('bd-posts').replaceChildren();
  }
  setBox();
  await refresh();
  clearTimeout(refreshTimer);
  refreshTimer = setInterval(() => { if (!$('v-board').hidden && current?.read === name) refresh(); }, REFRESH_MS);
}

/** Reads the board on screen; `fresh`: on new Tor circuits from the first try, which fetches
 *  the onion's descriptor again (after the owner moved to another device, G.13). */
async function refresh(fresh = false) {
  const c = current;
  if (!c?.read) return;
  const { thread } = c;
  const f = follows().find((x) => x.n === c.read);
  const known = views.get(c.read);
  // The signed host and mirrors first, then the link's hints; a read takes 9 (BF-3).
  const onions = [...new Set([known?.host, ...(known?.mirrors || []), ...(f?.o || []), ...c.onions].filter(Boolean))].slice(0, READ_ONIONS);
  try {
    const b = await net();
    if (fresh && current === c) $('bd-source').textContent = L('Reading again on a fresh Tor connection…');
    const v = JSON.parse(await where.readAnywhere(c.read, onions, (o) => b.read(c.read, o.join(','), f?.s || 0, thread ? [thread] : [], fresh)));
    $('b-bd-fresh').hidden = true;
    views.set(c.read, v);
    cacheView(v);
    if (f) {
      f.t = v.title;
      f.s = v.sequence;
      f.q = v.q || f.q;
      // What the board signs now, nothing else: the host first (posts and the online notice).
      f.o = [v.host, ...v.mirrors];
      f.see = v.see_also; // for “Found through what you follow” (channels.js); not kept
      f.err = false;
      f.stale = v.stale;
      f.last = v.catalog[0] ? (v.catalog[0].sub || v.catalog[0].ex).slice(0, 60) : L('no threads yet');
      channels.saveFollowList();
    }
    // Another thread was opened meanwhile: its own read is on the way.
    if (current === c && c.thread === thread) renderBoard(v);
  } catch (e) {
    if (f) f.err = true;
    $('b-bd-fresh').hidden = current !== c;
    if (current === c) $('bd-source').textContent = views.has(c.read) ? L`Showing the last verified version: the board did not answer (${e?.message || e}).` : L`The board could not be read: ${e?.message || e}`;
  }
  renderFollows();
}

function renderBoard(v) {
  const c = current;
  $('bd-title').textContent = `▦ ${named(v.title, v.name)}`;
  $('bd-about').textContent = v.about;
  $('bd-rules').textContent = v.rules;
  $('bd-rules-box').hidden = !v.rules;
  $('bd-source').textContent = v.cached
    ? L`The last verified copy, read ${new Date(v.cachedAt).toLocaleString()} (not checked again yet).`
    : v.stale
      ? L`Board not updated since ${new Date(v.updated * 1000).toLocaleString()}; the host is offline. Reading only.`
      : L`Verified through Tor: signed by the board key, updated ${new Date(v.updated * 1000).toLocaleString()}. Posts go to its own onion, ${v.host}.`;
  $('bd-source').classList.toggle('stale', !!v.stale);
  const followed = follows().some((f) => f.n === v.name);
  $('b-bd-follow').hidden = followed;
  $('b-bd-unfollow').hidden = !followed;
  $('b-bd-catalog').hidden = !c.thread;
  setMirrorButtons(v.name);
  const t = c.thread && v.threads.find((x) => x.no === c.thread);
  $('bd-catalog').hidden = !!c.thread;
  $('bd-tools').hidden = !!c.thread;
  if (!c.thread) renderCatalog($('bd-catalog'), sorted(v), (no) => { current.thread = no; setBox(); refresh(); });
  $('bd-see').hidden = !v.see_also?.length;
  $('bd-see').replaceChildren(...(v.see_also?.length ? [L('See also: '), ...v.see_also.flatMap((l) => {
    const [n, o] = l.split('@');
    const a = document.createElement('a');
    a.href = `#B=${n}&o=${o}`;
    a.textContent = short(n);
    a.onclick = (e) => { e.preventDefault(); showBoard(n, [o]); };
    return [a, ' '];
  })] : []));
  const items = t ? threadItems(t.posts) : [];
  if (t && !v.cached && !v.stale) {
    t.posts.forEach((p, k) => {
      if (p.del) return;
      items[k].querySelector('.meta').append(' ', moreButton(p, t.no, items[k]));
      if (p.no === menu) items[k].append(modButtons(readerActions(p, t.no))); // open before this refresh
    });
  }
  showHelping();
  $('bd-posts').replaceChildren(...items);
  if (c.thread && !t && !v.cached) $('bd-source').textContent += L(' This thread is no longer on the board (pruned or deleted).');
}

function renderCatalog(ol, v, open) {
  ol.dataset.empty = v.searched ? L('No thread matches.') : L('No threads yet.'); // shown by app.css
  ol.replaceChildren(...v.catalog.map((t) => {
    const li = document.createElement('li');
    li.innerHTML = '<span class="grow"><b></b><span class="sub"></span></span>';
    li.querySelector('b').textContent = L`No. ${t.no} ${t.sub}${t.st ? ' 📌' : ''}${t.lk ? ' 🔒' : ''}`;
    li.querySelector('.sub').textContent = `${Ln(t.r, '{0} reply', '{0} replies')} · ${t.ex}`;
    li.className = current?.thread === t.no ? 'active' : '';
    rowButton(li, () => open(t.no));
    return li;
  }));
}

/** `>>123` in a body: post No. 123 (the capture keeps it in `split`). */
const QUOTE = /(>>\d{1,15})/;

/** A quote link: shows the post it names, when that is in the thread on screen. */
function postRef(text) {
  const b = document.createElement('button');
  b.type = 'button';
  b.className = 'ref';
  b.textContent = text;
  b.onclick = () => b.closest('ol')?.querySelector(`li[data-no="${text.slice(2)}"]`)?.scrollIntoView({ block: 'center' });
  return b;
}

/** A thread's posts, each with links to the posts that quote it. */
function threadItems(posts) {
  const items = posts.map((p) => postItem(p));
  const by = new Map(posts.map((p, k) => [String(p.no), items[k]]));
  for (const p of posts) {
    if (p.del) continue;
    for (const no of new Set(p.body.split(QUOTE).filter((s, j) => j % 2).map((s) => s.slice(2)))) by.get(no)?.querySelector('.meta').append(' · ', postRef(`>>${p.no}`));
  }
  return items;
}

/** One post: No., time, trip, capcode, sage, then the body with greentext (text nodes only). */
function postItem(p, extra = '') {
  const li = document.createElement('li');
  if (p.del) li.className = 'deleted';
  li.dataset.no = p.no;
  const meta = document.createElement('div');
  meta.className = 'meta note';
  meta.textContent = `${p.no ? L`No. ${p.no}` : L('held')} · ${new Date(p.ts * 1000).toLocaleString()}${extra ? ` · ${extra}` : ''}`;
  if (p.trip) {
    const s = document.createElement('span');
    s.className = 'trip';
    s.textContent = ` · ${p.trip}`;
    meta.append(s);
  }
  if (p.cap === 1) {
    const s = document.createElement('span');
    s.className = 'cap';
    s.textContent = L(' · ## Owner');
    meta.append(s);
  }
  if (p.sage) meta.append(L(' · sage'));
  li.append(meta);
  if (p.sub) {
    const h = document.createElement('b');
    h.textContent = p.sub;
    li.append(h);
  }
  const body = document.createElement('div');
  body.className = 'body pre';
  if (p.del) body.textContent = p.del === 3 ? L('(deleted by its poster)') : L('(deleted)');
  else {
    p.body.split('\n').forEach((line, k) => {
      if (k) body.append('\n');
      if (line.startsWith('>') && !line.startsWith('>>')) {
        const g = document.createElement('span');
        g.className = 'gt';
        g.textContent = line;
        body.append(g);
      } else line.split(QUOTE).forEach((s, j) => body.append(j % 2 ? postRef(s) : s));
    });
  }
  li.append(body);
  return li;
}

function modButtons(list) {
  const d = document.createElement('div');
  d.className = 'mod';
  for (const [label, f] of list) {
    const b = document.createElement('button');
    b.type = 'button';
    b.textContent = label;
    b.onclick = (e) => { e.stopPropagation(); f(); };
    d.append(b);
  }
  return d;
}

// ---- about a post: report it, take it back, help moderate (G.9) --------------------------------

let menu = 0;                        // the post whose actions are open
const mine = new Map();              // `board|no` → its Draft: posts this tab made (RAM only)

/** The trip label this identity moderates the board on screen with, or ''. */
const helping = () => (signedIn() && prefs().h.find((h) => h.n === current?.read)?.l) || '';

function showHelping() {
  $('bd-help-row').hidden = !signedIn();
  const label = helping();
  $('bd-help').checked = !!label;
  $('bd-help-trip').textContent = label && boards ? L` as ${boards.trip_of(current.read, label)}` : '';
}

/** “I help moderate here”: under the trip label typed next to it, kept in the key file. */
function setHelping() {
  const n = current?.read;
  const on = $('bd-help').checked;
  const l = $('bd-trip').value.trim();
  if (on && !l) {
    $('bd-help').checked = false;
    return void ($('bd-post-state').textContent = L('Type the trip label the owner made a helper first.'));
  }
  const p = prefs();
  p.h = p.h.filter((h) => h.n !== n).concat(on ? [{ n, l }] : []).slice(-16);
  savePrefs(p);
  const v = views.get(n);
  if (v) renderBoard(v);
}

/** “⋯” of a post: shows what this reader can do about it. */
function moreButton(p, thread, li) {
  const b = document.createElement('button');
  b.type = 'button';
  b.className = 'ref more';
  b.textContent = '⋯';
  b.setAttribute('aria-label', L`Actions for No. ${p.no}`);
  b.onclick = () => {
    li.closest('ol').querySelectorAll('.mod').forEach((m) => m.remove());
    menu = menu === p.no ? 0 : p.no;
    if (menu) li.append(modButtons(readerActions(p, thread)));
  };
  return b;
}

function readerActions(p, thread) {
  const c = current;
  const label = helping();
  const typed = signedIn() ? $('bd-trip').value.trim() : '';
  const own = [typed, label].find((l) => l && p.trip && boards.trip_of(c.read, l) === p.trip);
  const draft = mine.get(`${c.read}|${p.no}`);
  const a = [];
  if (draft || own) {
    a.push([L('Delete my post'), () => confirm(L`Delete your post No. ${p.no}${p.no === thread ? L(' and its whole thread') : ''}? Copies others already have stay with them.`)
      && note(c, L('Deleting…'), L`No. ${p.no} is deleted.`, (b, onion) => (draft ? b.delete_mine(draft, p.no) : b.delete_mine_trip(c.read, onion, p.no, own)))]);
  } else a.push([L('Report'), () => report(c, p.no)]);
  if (!label || p.cap === 1) return a;
  const help = (name, code, done, ask) => a.push([name, () => {
    const why = prompt(L`${ask} The reason is public (optional):`, '');
    if (why !== null) note(c, L('Asking the board\'s host…'), done, (b, onion) => b.help(c.read, onion, p.no, label, code, why.trim()), HELP_REFUSED);
  }]);
  if (!own) help(L('Delete (helper)'), 1, L`No. ${p.no} is deleted.`, L`Delete No. ${p.no}${p.no === thread ? L(' and its whole thread') : ''}?`);
  if (p.no === thread) {
    const locked = views.get(c.read)?.catalog.find((t) => t.no === thread)?.lk;
    help(locked ? L('Unlock (helper)') : L('Lock (helper)'), locked ? 3 : 2, locked ? L('The thread is open again.') : L('The thread is locked.'), locked ? L`Unlock thread No. ${thread}?` : L`Lock thread No. ${thread}?`);
  }
  if (p.trip && !own) help(L('Ban trip (helper)'), 4, L`The trip ${p.trip} is banned.`, L`Ban the trip ${p.trip}? Only the owner can undo this.`);
  return a;
}

const HELP_REFUSED = L('Refused: this trip is not a helper of this board, or the post is the owner\'s, another helper\'s, or gone.');

/** Reports post `no` to the owner: a little proof of work under a fresh key, then the reason. */
function report(c, no) {
  const why = prompt(L`Report No. ${no} to the board's owner? Only they see it, and not who sent it. What is wrong with it (optional)?`, '');
  if (why === null) return;
  note(c, L('Preparing the report…'), L`No. ${no} is reported to the owner.`, async (b, onion) => {
    const draft = await b.draft(c.read, onion, no, '', true);
    const s = await solve(draft.params());
    return b.report(draft, why.trim(), s.n, s.solution);
  }, L`Refused: No. ${no} is not on the board any more.`);
}

/** Sends something about a post to the board's host and says how it went. */
async function note(c, busy, done, send, refused) {
  const say = (text) => { if (current === c) $('bd-post-state').textContent = text; };
  menu = 0;
  say(busy);
  try {
    const onion = views.get(c.read)?.host;
    if (!onion) throw new Error('E_BOARD_UNREAD');
    await send(await net(), onion);
    if (current === c) await refresh();
    say(done);
  } catch (e) {
    say((refused && /E_BOARD_REFUSED/.test(e?.message || e) ? refused : reasonOf(e)) || L`Not done: ${e?.message || e}`);
  }
}

async function follow() {
  const c = current;
  const v = views.get(c?.read);
  if (!v) return;
  const list = channels.followList();
  // The signed host and mirrors, not the link's onions (BF-1, BF-3).
  if (!list.some((f) => f.n === v.name)) list.push({ n: v.name, o: [v.host, ...v.mirrors], s: v.sequence, t: v.title, k: 'board', q: v.q });
  await channels.saveFollowList();
  renderBoard(v);
}

async function unfollow() {
  // Whoever leaves a board does not go on serving it.
  if (current?.read && mirrored(current.read)) {
    if (!confirm(L('Unfollow this board? Your mirror of it stops too.'))) return;
    await stopMirror(current.read);
  }
  const list = channels.followList();
  const i = list.findIndex((f) => f.n === current?.read && f.k === 'board');
  if (i >= 0) list.splice(i, 1);
  await channels.saveFollowList();
  const v = views.get(current?.read);
  if (v) renderBoard(v);
}

/** The mirror's onion key: derived from the identity (the same address on every visit), or
 *  random for this tab under a temporary identity (BF-5: no key in browser storage). */
function mirrorSeed(b, n) {
  if (signedIn()) return b.mirror_seed(n);
  if (!ramSeeds.has(n)) ramSeeds.set(n, crypto.getRandomValues(new Uint8Array(32)));
  return ramSeeds.get(n);
}

const mirrored = (n) => prefs().m.some((m) => m.n === n);
function setMirrorButtons(n) {
  const on = mirrored(n);
  $('b-bd-mirror').hidden = on;
  $('b-bd-unmirror').hidden = !on;
  if (!on) $('bd-mirror-note').hidden = $('bd-mirror-ipfs-row').hidden = true;
}

/** Takes this tab's mirror of board `n` offline, for good: not started again with the identity,
 *  and its stored copy is deleted. */
async function stopMirror(n) {
  const p = prefs();
  p.m = p.m.filter((m) => m.n !== n);
  p.i = p.i.filter((x) => x !== n);
  await savePrefs(p);
  try { (await net()).unmirror(n); } catch { /* Tor is not up: nothing is served */ }
  await storeCall({ op: 'drop', kind: 'bmirrors', name: n }).catch(() => {});
  if (current?.read === n) setMirrorButtons(n);
}

async function mirror() {
  const c = current;
  if (!c?.read) return;
  const note = $('bd-mirror-note');
  note.hidden = false;
  note.textContent = L('Starting the mirror…');
  try {
    const b = await net();
    const v = views.get(c.read);
    const sources = [...new Set([v?.host, ...(v?.mirrors || []), ...c.onions].filter(Boolean))].slice(0, READ_ONIONS);
    const onion = await b.mirror(c.read, sources.join(','), mirrorSeed(b, c.read));
    await persistMirror(c.read);
    note.textContent = L`Mirroring on ${onion}. It refreshes every 10 s while this tab is open${kept() ? L(', and starts again when Ephem opens with this identity') : ''}. Send this address to the board's owner to sign it into the board.`;
    rememberMirror(c.read, sources, v?.q);
    if (current === c) setMirrorButtons(c.read);
    $('bd-mirror-ipfs-row').hidden = false;
    $('bd-mirror-ipfs').checked = ipfsOn(c.read);
  } catch (e) {
    note.textContent = L`The mirror could not start: ${e?.message || e}`;
  }
}

/** The catalog as the reader asked: sorted (bump, new, replies; sticky first) and searched. */
function sorted(v) {
  const q = $('bd-search').value.trim().toLowerCase();
  const by = { bump: (t) => t.bump, new: (t) => t.no, replies: (t) => t.r }[$('bd-sort').value] || ((t) => t.bump);
  const catalog = v.catalog
    .filter((t) => !q || `${t.sub} ${t.ex}`.toLowerCase().includes(q))
    .sort((a, b) => (b.st - a.st) || (by(b) - by(a)) || (b.no - a.no));
  return { ...v, catalog, searched: !!q };
}

// ---- kept: the last catalogs (B-UX-3, this tab), mirrors and the IPFS opt-ins (key file) -------

const VIEWS = 'ephem-board-views';

/** The last verified catalog of a board, small (BF-4): shown at once when the board opens again
 *  in this tab, labelled as a copy. At most VIEW_BOARDS boards of VIEW_BYTES each. */
function cacheView(v) {
  const small = {
    name: v.name, sequence: v.sequence, updated: v.updated, stale: v.stale, host: v.host, title: v.title, q: v.q,
    about: v.about.slice(0, 1024), rules: '', mirrors: v.mirrors, see_also: v.see_also, next_no: v.next_no,
    catalog: v.catalog.slice(0, 60), threads: [], archive: [], modlog: [], cached: true, cachedAt: Date.now(),
  };
  const text = JSON.stringify(small);
  if (text.length > VIEW_BYTES) return;
  try {
    const order = JSON.parse(sessionStorage.getItem(VIEWS) || '[]').filter((n) => n !== v.name);
    order.push(v.name);
    while (order.length > VIEW_BOARDS) sessionStorage.removeItem(`ephem-board-view:${order.shift()}`);
    sessionStorage.setItem(`ephem-board-view:${v.name}`, text);
    sessionStorage.setItem(VIEWS, JSON.stringify(order));
  } catch { /* storage blocked or full: no copy */ }
}

function cachedView(name) {
  let v = null;
  try { v = JSON.parse(sessionStorage.getItem(`ephem-board-view:${name}`) || 'null'); } catch { /* none */ }
  if (v) views.set(name, v);
  return v;
}

/** Mirrors and IPFS opt-ins: the key file's section for a saved identity, RAM otherwise. */
function prefs() {
  if (!kept()) return ramPrefs;
  let p = {};
  try { p = JSON.parse(ctx.app.section(TLV_BOARDS) || '{}'); } catch { /* unreadable: start over */ }
  return lists(p);
}

async function savePrefs(p) {
  if (!kept()) return void (ramPrefs = p);
  if (ctx.app.set_section(TLV_BOARDS, JSON.stringify(p)) === 0) await ctx.persist?.();
  else ctx.error(L('Your board settings are too large to save in the key file.'));
}

function rememberMirror(name, onions, q) {
  const p = prefs();
  p.m = p.m.filter((m) => m.n !== name).concat([{ n: name, o: onions, q }]).slice(-8);
  savePrefs(p);
}

/** Once per saved identity (its mirror list is in its key file), when Tor is up. Only while the
 *  channels hold that identity: started in the middle of a sign-in, a mirror got a throwaway key,
 *  so another address than the one its board names (UB-5). */
let resumedFor = '';
function resumeOnce() {
  const who = channels.identityBound() ? ctx.app.lock_name() : '';
  if (!ctx.TOR || resumedFor === who) return;
  resumedFor = who;
  if (who) channels.torIsUp().then(() => resumeMirrors(() => resumedFor === who && channels.identityBound()));
}

/** Mirrors this identity kept start again once Tor is up (while `same()`: still that identity): from their stored copy at once (it
 *  verifies, and serves even while the owner is offline), else from the network. */
async function resumeMirrors(same) {
  const b = await net();
  if (!same()) return;
  for (const m of prefs().m) {
    channels.knowOwner(m.n, m.q, true);
    try {
      const had = await storeCall({ op: 'load', kind: 'bmirrors', name: m.n });
      if (!same()) return; // signed out, or in as somebody else, meanwhile
      if (had.record) {
        b.mirror_open(m.n, m.o.join(','), mirrorSeed(b, m.n), had.record, had.blocks);
        continue;
      }
    } catch (e) {
      console.info('board mirror: the stored copy is not used:', e?.message || e);
    }
    if (!same()) return;
    b.mirror(m.n, m.o.join(','), mirrorSeed(b, m.n)).then(() => persistMirror(m.n)).catch((e) => console.info('board mirror:', e?.message || e));
  }
}

const ipfsOn = (name) => !!name && prefs().i.includes(name);
function setIpfs(name, on) {
  if (!name) return;
  const p = prefs();
  p.i = p.i.filter((n) => n !== name).concat(on ? [name] : []);
  savePrefs(p);
  if (on) publishIpfs();
}

let ipfsAt = 0;
/** The opted-in boards' records (hosted or mirrored here) to the IPFS routing network, at most
 *  every 10 minutes (G.5.3), through a Tor exit. */
function publishIpfs() {
  const names = prefs().i;
  if (!boards || !names.length || Date.now() - ipfsAt < 10 * 60_000) return;
  const [host, root] = channels.vaultApi.routing();
  for (const name of names) {
    let sent;
    try { sent = boards.publish_ipfs(name, host, root); } catch { continue; } // not open here (yet)
    ipfsAt = Date.now();
    sent.catch((e) => console.info('board ipfs:', e?.message || e));
  }
}

// ---- the reply box: solves while you type (G.6.1 step 2) --------------------------------------

function setBox() {
  const t = current?.thread || 0;
  $('bd-box-title').textContent = t ? L`Reply to No. ${t}` : L('New thread');
  $('bd-sub').hidden = !!t;
  // In a thread the reply box sits under the posts; on the catalog it opens with "＋ New thread".
  $('f-bd-post').hidden = !t && !newOpen;
  $('bd-trip-row').hidden = !signedIn();
  showHelping();
  $('bd-post-state').textContent = '';
  dropBox();
  const key = draftKey();
  try { $('bd-body').value = sessionStorage.getItem(key) || ''; } catch { $('bd-body').value = ''; }
}

const draftKey = () => `ephem-board-draft:${current?.read}:${current?.thread || 0}`;

/** The reply box's solve goes: its Workers stop (BF-2). */
function dropBox() {
  box?.job.stop?.();
  box = null;
}

/** Starts the proof of work for the reply box now (on focus), so most posts wait for nothing. */
function presolve() {
  const c = current;
  if (!c?.read) return null;
  const trip = signedIn() ? $('bd-trip').value.trim() : '';
  const key = `${c.read}|${c.thread || 0}|${trip}`;
  if (box?.key === key) return box.promise;
  dropBox();
  const state = $('bd-post-state');
  const job = {};
  const mine = () => box?.job === job;
  const promise = (async () => {
    const b = await net();
    // Posts go to the onion the board key signed, never to a link's (BF-1).
    if (!views.get(c.read)?.host) await refresh();
    const onion = views.get(c.read)?.host;
    if (!onion) throw new Error('E_BOARD_UNREAD: the board has not been read yet');
    const draft = await b.draft(c.read, onion, c.thread || 0, trip, false);
    const sw = JSON.parse(draft.switches);
    if (draft.paused) throw new Error('E_BOARD_PAUSED');
    if (!c.thread && !draft.threads_open) throw new Error('E_BOARD_CLOSED');
    if (draft.effort_now > (c.thread ? MAX_EFFORT.reply : MAX_EFFORT.thread)) throw new Error(`E_BOARD_POW_TOO_HIGH: the board asks for effort ${draft.effort_now}`);
    if ((sw.trips_only || sw.approved_only) && !trip) throw new Error('E_BOARD_TRIPS');
    const t0 = performance.now();
    const about = estimate(draft.effort_now);
    const s = await solve(draft.params(), () => { if (mine()) state.textContent = L`Preparing your post${about}… ${Math.round((performance.now() - t0) / 1000)} s`; }, job);
    if (mine()) state.textContent = L`Ready (${Math.round((performance.now() - t0) / 1000)} s of work).`;
    return { draft, s, premod: sw.premod };
  })();
  box = { key, promise, job };
  promise.catch(() => { if (mine()) box = null; });
  return promise;
}

const REASONS = {
  E_BOARD_POW: L('The board asked for more work; try again.'),
  E_BOARD_POW_TOO_HIGH: L('The board asks for far more work than any board needs (a phone would solve for hours): not posted.'),
  E_BOARD_UNREAD: L('The board could not be read yet: posts go to the address it signs.'),
  E_TEXT: L('Your text contains invisible or direction-changing characters, which could disguise it: remove them (your text is kept).'),
  E_BOARD_BUSY: L('The board is busy (or a thread was started moments ago); try again in a minute.'),
  E_BOARD_REFUSED: L('Refused: the thread is locked or gone, the same text was just posted, it contains a word the owner blocks, or this key is banned.'),
  E_BOARD_OLD: L('The board\'s owner uses an older version of Ephem that cannot do this yet.'),
  E_BOARD_PAUSED: L('Posting is paused here, new threads are closed, or only trips the owner knows may post.'),
  E_BOARD_CLOSED: L('New threads are closed on this board right now; replies are open.'),
  E_BOARD_TRIPS: L('Only posts under a trip are accepted here right now: enter your trip label (you need a saved identity).'),
  E_BOARD_SILENT: L('No answer came from the board\'s host. Your text is kept: refresh the board to see whether it was published, and post it again if not.'),
  E_BOARD_OFFLINE: L('The board\'s host is offline: you can read from mirrors; your text is kept for later.'),
};
/** The sentence for a failed post, or `undefined` for an error without one. */
const reasonOf = (e) => REASONS[String(e?.message || e).match(/E_(BOARD_[A-Z_]+|TEXT)/)?.[0]];

async function submitPost(e) {
  e.preventDefault();
  const c = current;
  const state = $('bd-post-state');
  const body = $('bd-body').value;
  const sub = c.thread ? '' : $('bd-sub').value.trim();
  if (!body.trim() && !sub) return;
  const trip = signedIn() ? $('bd-trip').value.trim() : '';
  // A trip removes deniability (G.4): said once per board, before its first trip post (BF-8).
  if (trip && !tripWarned.has(c.read)) {
    if (!confirm(L('Post under a trip? Posts under a trip are signed with a key derived from your identity: anyone holding your key file can prove you wrote them. Without a trip every post has a fresh key.'))) return;
    tripWarned.add(c.read);
  }
  $('b-bd-post').disabled = true;
  try {
    (await app()).check_post(sub, body); // before any work is spent on it
    const { draft, s } = await presolve();
    const b = await app();
    box = null; // one solution, one post (its Workers are done)
    const r = JSON.parse(await b.post_draft(draft, sub, body, $('bd-sage').checked, s.n, s.solution));
    if (r.no) mine.set(`${c.read}|${r.no}`, draft);
    $('bd-body').value = '';
    $('bd-sub').value = '';
    try { sessionStorage.removeItem(draftKey()); } catch { /* nothing kept */ }
    if (!c.thread && r.no) current.thread = r.no;
    newOpen = false;
    setBox();
    state.textContent = r.no ? L`Posted as No. ${r.no}. Loading it…` : L('Held: it appears once the owner approves it.');
    $('b-bd-post').disabled = false;
    // The answer came after the publish: the post is on the board now.
    await refresh();
    const v = views.get(c.read);
    if (r.no && v?.threads.some((t) => t.posts.some((p) => p.no === r.no))) state.textContent = L`✓ No. ${r.no} is on the board.`;
  } catch (err) {
    state.textContent = reasonOf(err) || L`Not posted: ${err?.message || err}`;
    box = null;
  } finally {
    $('b-bd-post').disabled = false;
  }
}

// ---- proof of work ----------------------------------------------------------------------------

function module() {
  powModule ||= (async () => {
    const integrity = metaOf('ephem-pow-wasm');
    if (!integrity) throw new Error('ephem_pow.wasm: this build carries no integrity for it');
    const res = await fetch(new URL('./pkg/ephem_pow.wasm', import.meta.url), { integrity });
    return WebAssembly.compile(await res.arrayBuffer());
  })();
  return powModule;
}

// This device's speed, measured by its own solves (attempts per second, all Workers): the reply
// box says how long a post takes here before it starts (G.12; no device list to calibrate on).
const RATE = 'ephem-pow-rate';
const SOLUTIONS_PER_ATTEMPT = 2.16;  // Equi-X, B-P1
function estimate(effort) {
  let rate = 0;
  try { rate = Number(localStorage.getItem(RATE)) || 0; } catch { /* not kept */ }
  if (!rate) return '';
  const s = effort / SOLUTIONS_PER_ATTEMPT / rate;
  return L` (about ${s < 90 ? `${Math.max(1, Math.round(s))} s` : L`${Math.round(s / 60)} min`} on this device; it varies a lot)`;
}

/** Solves `params` (Draft.params()) in up to 4 Workers; the first solution wins. `job.stop()`
 *  ends it early (its Workers terminate, the promise rejects). */
export async function solve(params, onProgress, job = {}) {
  const m = await module();
  const url = await workerUrl('pow-worker.js', 'ephem-pow-worker');
  // One core stays for the page and its Tor client.
  const n = Math.min(4, Math.max(1, (navigator.hardwareConcurrency || 2) - 1));
  const workers = [];
  let attempts = 0;
  try {
    const t0 = performance.now();
    const found = await new Promise((resolve, reject) => {
      job.stop = () => reject(new Error('stopped'));
      for (let i = 0; i < n; i++) {
        const w = new Worker(url);
        workers.push(w);
        w.onerror = (e) => reject(new Error(e.message || 'proof-of-work worker failed'));
        w.onmessage = (e) => {
          if (e.data.solution) resolve(e.data);
          else if (e.data.error) reject(new Error(`proof of work: ${e.data.error}`));
          else onProgress?.((attempts += 4));
        };
        const start = crypto.getRandomValues(new Uint8Array(16));
        w.postMessage({ module: m, ...params, n: start });
      }
    });
    // A rate from a few seconds of work or more; one lucky attempt says nothing.
    const secs = (performance.now() - t0) / 1000;
    if (secs > 3 && attempts > 0) {
      try { localStorage.setItem(RATE, String(attempts / secs)); } catch { /* not kept */ }
    }
    return found;
  } finally {
    job.stop = null;
    for (const w of workers) w.terminate();
  }
}

/** Opens a reply box, solves, signs and submits: resolves to `{no, seq, held, draft}` (`held`:
 *  pre-moderation, no number yet). `trip`: a label to post under the identity's trip key. */
export async function post(name, onion, thread, sub, body, sage, { trip = '', onProgress } = {}) {
  const b = await net();
  const draft = await b.draft(name, onion, thread, trip, false);
  const t0 = performance.now();
  const s = await solve(draft.params(), onProgress);
  const solveMs = performance.now() - t0;
  const r = JSON.parse(await b.post_draft(draft, sub, body, sage, s.n, s.solution));
  return { ...r, held: r.no === 0, trip: draft.trip, draft, solveMs, effort: draft.effort_now };
}

/** The same submit again (a dropped answer): the host returns the original number. */
export async function resend(draft) {
  return JSON.parse(await (await app()).resend(draft));
}

/** Reads and verifies board `name` with the given threads (numbers). */
export async function read(name, onions, threads = [], minSeq = 0) {
  return JSON.parse(await (await net()).read(name, onions, minSeq, threads.map(Number), false));
}

// ---- wiring -----------------------------------------------------------------------------------

function wire() {
  $('b-board-new').onclick = showNew;
  $('b-ba-host').onclick = () => { if (current?.own !== undefined) takeOver(current.own); };
  $('b-ba-continue').onclick = () => { if (current?.own !== undefined) continueHere(current.own); };
  $('b-board-create').onclick = create;
  $('b-bo-copy').onclick = () => ctx.copyField($('bo-link'), $('b-bo-copy'));
  $('b-bo-open').onclick = () => {
    const o = owned.find((x) => x.i === current?.own);
    if (o) { ctx.setTab('follow'); showBoard(o.name, [JSON.parse(boards.status(o.i)).onion]); }
  };
  for (const k of ['paused', 'threads_closed', 'trips_only', 'approved_only', 'premod', 'panic_trips']) $(`bs-${k}`).onchange = setSwitches;
  $('b-bo-efforts').onclick = () => act(() => boards.set_efforts(current.own, Number($('bo-eff-reply').value), Number($('bo-eff-thread').value)));
  $('b-bo-mirrors').onclick = () => {
    act(() => boards.set_mirrors(current.own, $('bo-mirrors').value));
    where.renew(boards.name(current.own));
  };
  $('b-bo-see').onclick = () => {
    const list = seeAlso($('bo-see').value);
    if ($('bo-see').value.trim() && !list.length) return ctx.error(L('Paste board links (#B=…&o=…) or name@onion entries.'));
    act(() => boards.set_see_also(current.own, list.join(',')));
  };
  $('b-bo-filters').onclick = () => act(() => boards.set_filters(current.own, $('bo-filters').value, $('bo-filters-hold').checked));
  $('bd-help').onchange = setHelping;
  $('bo-where').onchange = () => where.set(boards.name(current.own), $('bo-where').checked);
  $('bo-find').onchange = () => find.set(boards.name(current.own), $('bo-find').checked);
  $('bo-ipfs').onchange = () => setIpfs(owned.find((o) => o.i === current?.own)?.name, $('bo-ipfs').checked);
  $('bd-mirror-ipfs').onchange = () => setIpfs(current?.read, $('bd-mirror-ipfs').checked);
  $('bd-sort').onchange = () => { const v = views.get(current?.read); if (v) renderBoard(v); };
  $('bd-search').oninput = () => { const v = views.get(current?.read); if (v) renderBoard(v); };
  $('b-bo-from').onclick = () => {
    const no = Number($('bo-from').value);
    if (no > 0 && sure(L`Delete every post from No. ${no} on? (5 s to undo)`)) delMany(() => boards.delete_from(current.own, no));
  };
  $('v-board-own').onpointerenter = () => { ownHover = true; };
  $('v-board-own').onpointerleave = () => { ownHover = false; };
  $('f-bo-thread').onsubmit = (e) => {
    e.preventDefault();
    const thread = current.thread || 0;
    // A refused post keeps its text.
    if (!act(() => boards.post(current.own, thread, thread ? '' : $('bo-sub').value, $('bo-body').value, false))) return;
    $('bo-sub').value = '';
    $('bo-body').value = '';
  };
  $('b-bo-new').onclick = () => { current.thread = 0; renderOwn(); };
  $('b-bd-follow').onclick = follow;
  $('b-bd-unfollow').onclick = unfollow;
  $('b-bd-copy').onclick = () => {
    const v = views.get(current?.read);
    const [host, ...rest] = v?.host ? [v.host, ...v.mirrors] : current.onions;
    $('bd-link').value = linkFor(current.read, host, rest, v?.q);
    $('bd-link').hidden = false;
    ctx.copyField($('bd-link'), $('b-bd-copy'));
  };
  $('b-bd-refresh').onclick = () => refresh();
  $('b-bd-fresh').onclick = () => refresh(true);
  $('b-bd-new').onclick = () => {
    newOpen = true;
    setBox();
    $('bd-sub').focus();
    $('f-bd-post').scrollIntoView({ block: 'nearest' });
  };
  $('b-bd-catalog').onclick = () => { current.thread = 0; newOpen = false; setBox(); const v = views.get(current.read); if (v) renderBoard(v); };
  $('b-bd-mirror').onclick = mirror;
  $('b-bd-unmirror').onclick = () => { if (current?.read) stopMirror(current.read); };
  $('bd-body').onfocus = () => { presolve()?.catch((e) => { $('bd-post-state').textContent = reasonOf(e) || String(e?.message || e); }); };
  $('bd-body').oninput = () => { try { sessionStorage.setItem(draftKey(), $('bd-body').value); } catch { /* not kept */ } };
  $('bd-trip').onchange = dropBox;
  $('f-bd-post').onsubmit = submitPost;
}
