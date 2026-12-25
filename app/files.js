// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright 2026 Anton (darkcite)
// Photos, voice messages and files in chats and rooms (docs/P2P-CHAT.md §11.8). A file is announced by a message;
// its content stays with the sender until a receiver asks for it, piece by piece (Rust keeps the
// order and the windows, over reconnects too). This module holds the contents in this tab, encodes
// photos anew (which removes camera and location data), and shows and saves what arrives.

import { L } from './i18n.js';
import { EXT, clock, drop as dropRecording, player } from './voice.js';

const MB = 1024 * 1024;
const MAX = 100 * MB;          // crates/proto/src/file.rs MAX_FILE
const MAX_TOR = 10 * MB;
const MAX_NAME = 160;          // bytes, crates/proto/src/file.rs
const CHUNK = 16_000;          // crates/proto/src/file.rs FILE_CHUNK
const READ = 16 * CHUNK;       // read from the file at a time
const LOADS = 2;               // at a time from one person, crates/core/src/session.rs MAX_FETCHES
const MAX_TRAY = 10;
const SIDE = 2560, SIDE_TOR = 1600; // longest side of a photo we send, pixels
const AUTO_MAX = 10 * MB;      // larger photos wait for a tap
const HEAD = 64 * 1024;        // what a photo or a voice message is, is read from its first bytes
const PHOTO = [null, 'image/jpeg', 'image/png']; // crates/proto/src/image.rs
const AUDIO = [null, 'audio/webm', 'audio/mp4', 'audio/ogg']; // crates/proto/src/audio.rs
const LINGER_MS = 600_000;     // crates/core/src/messages.rs HOLD_MS
const BACKPRESSURE = -0x42;

let h;                         // what app.js provides (see `init`)

/** `host`: { select(c) → the Rust App with chat `c` loaded, or null if it is over; enc (a
 *  TextEncoder); photoInfo(bytes); audioInfo(bytes); overTor(c); autoShow(); atBottom(c); toBottom(); error(text);
 *  announce(c, file) → its message, or null (the user was told why); save(blob, name) }. */
export function init(host) {
  h = host;
}

const sizeText = (n) => (n < 1000 ? `${n} B` : n < 1e6 ? L`${Math.round(n / 1000)} KB` : L`${(n / 1e6).toFixed(n < 1e7 ? 1 : 0)} MB`);

/** A name that says what it shows (crates/proto/src/text.rs `line_ok`), no path, short enough. */
export function cleanName(name) {
  const s = name.replace(/[\p{Cc}\p{Cf}\u034F\u115F\u1160\u17B4\u17B5\u2065\u3164\uFFA0/\\]/gu, '_').trim() || 'file';
  if (h.enc.encode(s).length <= MAX_NAME) return s;
  const dot = s.lastIndexOf('.');
  const ext = dot > 0 && s.length - dot <= 12 ? s.slice(dot) : '';
  const chars = [...s.slice(0, s.length - ext.length)];
  while (h.enc.encode(chars.join('') + ext).length > MAX_NAME) chars.pop();
  return chars.join('') + ext;
}

// ---- choosing and sending --------------------------------------------------------------------

/** The photo as a new picture of our own (no metadata), or null if the browser cannot read it. */
async function encode(file, side) {
  let bmp;
  try {
    bmp = await createImageBitmap(file, { imageOrientation: 'from-image' });
  } catch {
    return null;
  }
  const k = Math.min(1, side / Math.max(bmp.width, bmp.height));
  const cv = document.createElement('canvas');
  cv.width = Math.max(1, Math.round(bmp.width * k));
  cv.height = Math.max(1, Math.round(bmp.height * k));
  const g = cv.getContext('2d', { willReadFrequently: true });
  g.imageSmoothingQuality = 'high';
  g.drawImage(bmp, 0, 0, cv.width, cv.height);
  bmp.close();
  // Only a picture with see-through parts needs PNG.
  let clear = false;
  if (file.type !== 'image/jpeg') {
    const px = new Uint32Array(g.getImageData(0, 0, cv.width, cv.height).data.buffer);
    for (let i = 0; i < px.length && !clear; i++) clear = px[i] >>> 24 !== 255;
  }
  const type = clear ? 'image/png' : 'image/jpeg';
  const blob = await new Promise((r) => cv.toBlob(r, type, 0.86));
  const dims = { w: cv.width, h: cv.height };
  cv.width = cv.height = 0; // frees the pixels now
  return blob && blob.type === type ? { blob, ...dims, name: clear ? 'photo.png' : 'photo.jpg' } : null;
}

/** Puts files in the tray above the message field; they go out with Send. */
export async function add(c, list) {
  if (!canSend(c)) return;
  const tor = h.overTor(c);
  const max = tor ? MAX_TOR : MAX;
  for (const file of list) {
    if (!c.open || !h.select(c)) return; // the chat ended while a photo was prepared
    if (c.tray.length >= MAX_TRAY) return h.error(L`At most ${MAX_TRAY} files at a time.`);
    if (!file.size) {
      h.error(L`“${cleanName(file.name)}” is empty, or a folder.`);
      continue;
    }
    const media = /^(image|video)\//.test(file.type) || /\.(jpe?g|png|webp|hei[cf]|avif|gif|tiff?|dng|raw|mov|mp4|m4v|3gp)$/i.test(file.name);
    const it = { file, media, photo: null, url: '', busy: file.type.startsWith('image/') && file.type !== 'image/gif' && file.type !== 'image/svg+xml' };
    if (!it.busy && file.size > max) {
      h.error(tooLarge(file, tor));
      continue;
    }
    c.tray.push(it);
    redraw(c);
    if (!it.busy) continue;
    it.photo = await encode(file, tor ? SIDE_TOR : SIDE);
    it.busy = false;
    if (!c.tray.includes(it)) continue; // taken out meanwhile
    if (it.photo) it.url = URL.createObjectURL(it.photo.blob);
    else if (file.size > max) {
      c.tray.splice(c.tray.indexOf(it), 1);
      h.error(tooLarge(file, tor));
    }
    redraw(c);
  }
}

/** A finished recording `v` = { blob, type, secs }: sent at once, or into the tray. */
export function addVoice(c, v, send) {
  const file = new File([v.blob], `voice.${EXT[v.type]}`, { type: v.type });
  const it = { file, media: false, photo: null, voice: v.secs, url: URL.createObjectURL(file), busy: false };
  if (send && sendOne(c, it, false)) return;
  it.player = player(it.url, it.voice);
  c.tray.push(it);
  redraw(c);
}

/** Whether chat `c` can take a file now; the user is told if not. */
export function canSend(c) {
  if (!c.open || c.$('f-send').hidden) return false;
  if (h.select(c)?.takes_files()) return true;
  h.error(L('Your peer’s version of Ephem cannot receive files. Ask them to reload the page and tap Update.'));
  return false;
}

function dropItem(it) {
  it.player?.close();
  if (it.url) URL.revokeObjectURL(it.url);
}

const tooLarge = (file, tor) => L`“${cleanName(file.name)}” is too large (${sizeText(file.size)}). The limit is ${tor ? L('10 MB through Tor') : L('100 MB')}.`;

function clearTray(c) {
  c.tray.forEach(dropItem);
  c.tray = [];
  c.$('c-original').checked = false;
  redraw(c);
}

/** Draws the tray (what goes out with the next Send). */
export function redraw(c) {
  const box = c.$('tray');
  box.hidden = !c.tray.length;
  const list = c.$('tray-items');
  list.replaceChildren();
  const original = c.$('c-original').checked;
  for (const it of c.tray) {
    const li = document.createElement('li');
    const asPhoto = it.photo && !original;
    if (it.voice) li.append(it.player.box);
    else if (it.url) {
      const img = document.createElement('img');
      img.src = it.url;
      img.alt = '';
      li.append(img);
    }
    const t = document.createElement('span');
    t.textContent = it.voice ? L('Voice message') : it.busy ? L('Preparing the photo…') : asPhoto ? L`Photo, ${sizeText(it.photo.blob.size)}` : `${cleanName(it.file.name)}, ${sizeText(it.file.size)}`;
    li.append(t);
    if (!it.busy && !asPhoto && it.media) {
      const w = document.createElement('em');
      w.textContent = L('Sent as it is: it may contain where and when it was taken, and with what device.');
      li.append(w);
    }
    const x = document.createElement('button');
    x.type = 'button';
    x.className = 'ghost';
    x.textContent = '✕';
    x.title = L('Remove');
    x.onclick = () => {
      dropItem(it);
      c.tray.splice(c.tray.indexOf(it), 1);
      redraw(c);
    };
    li.append(x);
    list.append(li);
  }
  c.$('original-row').hidden = !c.tray.some((it) => it.photo);
}

/** Sends what is in the tray. False if something is still being prepared or was refused. */
export function sendTray(c) {
  if (c.tray.some((it) => it.busy)) {
    h.error(L('A photo is still being prepared. Try again in a moment.'));
    return false;
  }
  const original = c.$('c-original').checked;
  while (c.tray.length) {
    if (!sendOne(c, c.tray[0], original)) return false;
    c.tray.shift();
  }
  clearTray(c);
  return true;
}

/** Announces `it` and keeps its content for whoever asks. False if it was refused. */
function sendOne(c, it, original) {
  const tor = h.overTor(c); // the chat may go on through Tor since it was chosen
  const p = original ? null : it.photo;
  const blob = p ? p.blob : it.file;
  if (blob.size > (tor ? MAX_TOR : MAX)) {
    h.error(tooLarge(it.file, tor));
    return false;
  }
  const f = { name: p ? p.name : cleanName(it.file.name), size: blob.size, photo: !!p, w: p?.w || 0, h: p?.h || 0, voice: it.voice || 0 };
  const reply = h.replying(c);
  if (c.remote) c.remote.upload(f, blob, reply);
  else {
    const m = h.announce(c, f, reply);
    if (!m) return false;
    kept(c, m, f, blob);
  }
  if (reply) h.stopComposing(c);
  dropItem(it);
  return true;
}

/** Message `m` announces our file `f`: its content `blob` stays here for whoever asks. */
export function kept(c, m, f, blob) {
  c.shelf.set(m.seq, { blob, size: blob.size, to: new Map() });
  m.file = { ...f, state: 'mine', url: '', got: 0 };
  if (f.photo || f.voice) m.file.url = URL.createObjectURL(blob);
  render(c, m);
}

/** A file that came whole from another device of the user (device.js). False if it was refused. */
export function sendFor(c, f, data, reply, cid) {
  // What it says about itself is checked like anybody else's.
  const info = f.photo ? h.photoInfo(data.subarray(0, HEAD)) : 0;
  const type = info ? PHOTO[info >>> 28] : f.voice ? AUDIO[h.audioInfo(data.subarray(0, HEAD))] : 'application/octet-stream';
  const clean = { name: cleanName(f.name), size: data.length, photo: !!info, w: info & 0x3fff, h: (info >>> 14) & 0x3fff, voice: type && !info && f.voice ? f.voice : 0 };
  const m = h.announce(c, clean, reply);
  if (!m) return false;
  m.cid = cid;
  kept(c, m, clean, new Blob([data], { type }));
  return true;
}

/** The content of `m`, loaded first if it is not here; null if it is not to be had. */
export function content(c, m) {
  const f = m.file;
  if (f?.state === 'mine') return c.shelf.get(m.seq)?.blob || null;
  if (f?.state === 'here') return new Blob([f.data]);
  if (!f || f.state === 'gone') return null;
  return new Promise((ok) => {
    (f.waits ||= []).push(ok);
    load(c, m, false);
  });
}

/** Tells who waits for the content of `f` (see `content`). */
function settle(f, got = f.state === 'here') {
  for (const ok of f.waits || []) ok(got ? new Blob([f.data]) : null);
  f.waits = null;
}

/** How the file of our message `m` fares, and what the other device says of it. */
export const note = (c, m) => (m.file?.note ?? mineState(c, m));
export function told(c, m, d) {
  const f = m.file;
  if (d.lost && f.state !== 'mine') lost(c, m);
  if (f.note === d.note) return;
  f.note = d.note;
  render(c, m);
}

// ---- giving out ------------------------------------------------------------------------------

/** Member `from` asks for `len` bytes from `off` of our message `seq` (0 = it has everything). */
export async function wanted(c, from, seq, off, len) {
  const item = c.shelf.get(seq);
  if (!item || off + len > item.size) {
    h.select(c)?.file_gone(from, seq);
    return;
  }
  const job = item.to.get(from) || { at: 0, end: 0, running: false, done: false };
  item.to.set(from, job);
  if (len === 0) {
    job.done = off === item.size;
    return shared(c, seq);
  }
  // More of the same, or (after a reconnect) again from where it has got to.
  if (off !== job.end) job.at = off;
  job.end = off + len;
  if (job.running) return;
  job.running = true;
  try {
    while (job.at < job.end && c.shelf.get(seq) === item) {
      const at = job.at;
      const n = Math.min(READ, job.end - at);
      const data = new Uint8Array(await item.blob.slice(at, at + n).arrayBuffer());
      for (let i = 0; i < n && job.at === at + i;) {
        if (c.shelf.get(seq) !== item) return;
        const piece = data.subarray(i, i + CHUNK);
        const r = h.select(c)?.file_data(from, seq, at + i, piece);
        if (r === BACKPRESSURE) {
          await new Promise((ok) => setTimeout(ok, 50));
          continue;
        }
        if (r !== 0) return; // no path: it asks again after the reconnect
        i += piece.length;
        job.at = at + i;
      }
      shared(c, seq);
    }
  } catch {
    // The file was changed, moved or removed on this device.
    c.shelf.delete(seq);
    h.select(c)?.file_gone(from, seq);
    shared(c, seq);
  } finally {
    job.running = false;
  }
}

/** How far a file of ours is with the others, on its message. */
function shared(c, seq) {
  const m = c.msgs.get(`${c.myIdx}:${seq}`);
  if (m?.file) render(c, m);
}

/** Whether somebody is loading a file from us, or we from them. */
export function active(c) {
  for (const it of c.shelf.values()) for (const j of it.to.values()) if (!j.done) return true;
  return [...c.msgs.values()].some((m) => m.file?.state === 'loading');
}

// ---- taking ----------------------------------------------------------------------------------

/** Message `m` announces a file of somebody else. */
export function announced(c, m, f) {
  m.file = { ...f, state: 'offered', url: '', got: 0 };
  render(c, m);
  if ((f.photo || f.voice) && f.size <= AUTO_MAX && h.autoShow()) queueMicrotask(() => { if (c.msgs.get(m.li.dataset.key) === m && h.select(c)?.knows(m.sender)) load(c, m, false); });
}

/** Loads the file of `m`; `asked` = the user tapped, so a file is saved when it is complete. */
function load(c, m, asked) {
  const f = m.file;
  if (f.state !== 'offered') return;
  f.asked = asked;
  f.state = 'queued';
  render(c, m);
  next(c, m.sender);
}

function next(c, sender) {
  const of = [...c.msgs.values()].filter((m) => m.sender === sender && !m.deleted && m.file);
  let n = of.filter((m) => m.file.state === 'loading').length;
  for (const m of of) {
    if (n >= LOADS) return;
    if (m.file.state !== 'queued') continue;
    const f = m.file;
    try {
      f.data ||= new Uint8Array(f.size);
    } catch {
      f.state = 'offered';
      settle(f, false);
      render(c, m);
      h.error(L('This device does not have enough free memory for that file.'));
      continue;
    }
    if (h.select(c)?.file_fetch(sender, m.seq, f.size, f.got) !== 0) {
      f.state = 'offered';
      settle(f, false);
      render(c, m);
      continue;
    }
    f.state = 'loading';
    n++;
    render(c, m);
  }
}

/** The next piece: `bytes` is a view of WebAssembly memory (this is the one copy, §11.6). */
export function piece(c, m, off, bytes) {
  const f = m?.file;
  if (f?.state !== 'loading' || off !== f.got || off + bytes.length > f.size) return;
  f.data.set(bytes, off);
  f.got += bytes.length;
  if (f.got < f.size) return progress(c, m);
  f.state = 'here'; // kept as bytes: a browser may move a large Blob to its disk
  const voice = f.voice;
  if (f.photo) show(f);
  else if (voice) playable(f);
  settle(f);
  queueMicrotask(() => {
    if (!f.photo && !voice && f.asked) save(f);
    tellShown(c, m);
    next(c, m.sender);
  });
  render(c, m);
}

/** Never with a type a browser would open as a page (it would be one of our own origin). */
const save = (f) => h.save(new Blob([f.data], { type: 'application/octet-stream' }), f.name);

const ODD_PHOTO = L('This is not a photo Ephem can show safely.');

/** A photo is shown only if its first bytes say JPEG or PNG of a sane size. */
function show(f) {
  const info = h.photoInfo(f.data.subarray(0, HEAD));
  if (!info) {
    f.photo = false;
    f.odd = ODD_PHOTO;
    return;
  }
  f.w = info & 0x3fff;
  f.h = (info >>> 14) & 0x3fff;
  f.url = URL.createObjectURL(new Blob([f.data], { type: PHOTO[info >>> 28] }));
}

/** A voice message is played only if its first bytes are of a container browsers record into. */
function playable(f) {
  const type = AUDIO[h.audioInfo(f.data.subarray(0, HEAD))];
  if (type) f.url = URL.createObjectURL(new Blob([f.data], { type }));
  else unplayable(f);
}

function unplayable(f) {
  f.player?.close();
  f.player = null;
  if (f.url) URL.revokeObjectURL(f.url);
  f.url = '';
  f.voice = 0;
  f.odd = L('This is not a voice message this browser can play.');
}

/** The countdown of `m` starts once its content was on screen; a voice message was heard. */
function tellShown(c, m) {
  const f = m.file;
  if (m.seen && f && !m.mine && (f.state === 'gone' || (f.state === 'here' && (!f.voice || f.heard)))) h.select(c)?.file_shown(m.sender, m.seq);
}

/** The sender does not have the file of `m` any more, or is gone. */
export function lost(c, m) {
  const f = m?.file;
  if (!f || f.state === 'mine' || f.state === 'here') return;
  f.data = null;
  f.state = 'gone';
  settle(f);
  render(c, m);
  queueMicrotask(() => {
    h.select(c)?.file_shown(m.sender, m.seq); // its countdown must not wait for the content
    next(c, m.sender);
  });
}

function cancel(c, m) {
  const f = m.file;
  const was = f.state;
  f.state = 'offered'; // what is there stays: loading again goes on from it
  if (was === 'loading') {
    h.select(c)?.file_cancel(m.sender, m.seq);
    next(c, m.sender);
  }
  render(c, m);
}

/** Message `m` was on screen. */
export function seen(c, m) {
  if (m.seen) return;
  m.seen = true;
  tellShown(c, m);
}

// ---- forgetting ------------------------------------------------------------------------------

function dropShown(f) {
  f.player?.close();
  if (!f.url) return;
  if (viewing === f.url) closeViewer();
  URL.revokeObjectURL(f.url);
}

/** Message `m` is deleted, or has expired: then somebody may still be loading our file. */
export function forget(c, m, expired) {
  const f = m.file;
  if (!f) return;
  m.file = null;
  dropShown(f);
  settle(f, false);
  if (!m.mine) {
    if (f.state === 'loading') queueMicrotask(() => { h.select(c)?.file_cancel(m.sender, m.seq); next(c, m.sender); });
    return;
  }
  const item = c.shelf.get(m.seq);
  if (expired) setTimeout(() => { if (c.shelf.get(m.seq) === item) c.shelf.delete(m.seq); }, LINGER_MS);
  else c.shelf.delete(m.seq);
}

/** The chat is over: nothing of it stays. */
export function clear(c) {
  dropRecording(c);
  for (const m of c.msgs.values()) {
    if (m.file) dropShown(m.file);
    m.file = null;
  }
  c.shelf.clear();
  clearTray(c);
}

// ---- on screen -------------------------------------------------------------------------------

/** What lists, quotes and the reply bar say instead of the content. */
export const label = (f) => (f.photo ? L('📷 Photo') : f.voice ? L`🎤 Voice message, ${clock(f.voice)}` : `📎 ${f.name}`);

function button(text, fn) {
  const b = document.createElement('button');
  b.type = 'button';
  b.textContent = text;
  b.onclick = (e) => { e.stopPropagation(); fn(); };
  return b;
}

function progress(c, m) {
  const f = m.file;
  const now = performance.now();
  if (now - (f.drawn || 0) < 200) return;
  f.drawn = now;
  const p = m.body.querySelector('progress');
  if (!p) return render(c, m);
  p.value = f.got;
  m.body.querySelector('.fstate').textContent = L`${sizeText(f.got)} of ${sizeText(f.size)}`;
}

function mineState(c, m) {
  const item = c.shelf.get(m.seq);
  if (!item) return L('not available any more');
  const jobs = [...item.to.values()];
  const done = jobs.filter((j) => j.done).length;
  if (c.room) return done ? L`received by ${done}` : jobs.length ? L('sending…') : '';
  if (done) return L('received');
  return jobs.length ? L`sending, ${Math.floor((jobs[0].at / item.size) * 100)} %` : m.file.photo || m.file.voice ? '' : L('waiting for them to download it: keep this tab open');
}

function render(c, m) {
  h.changed(c, m);
  const f = m.file;
  const b = m.body;
  const follow = h.atBottom(c);
  b.replaceChildren();
  b.classList.add('file');
  if (f.photo && f.url) {
    const img = document.createElement('img');
    img.src = f.url;
    img.alt = L('Photo');
    img.width = f.w;
    img.height = f.h;
    img.draggable = false;
    img.onerror = () => { if (m.file === f && !m.mine) { f.photo = false; f.odd = ODD_PHOTO; render(c, m); } };
    b.append(img);
  } else if (f.voice && f.url) {
    f.player ||= player(f.url, f.voice, () => {
      f.heard = true;
      tellShown(c, m);
    }, () => {
      if (m.file !== f || m.mine) return;
      unplayable(f);
      tellShown(c, m);
      render(c, m);
    });
    b.append(f.player.box);
  } else {
    const n = document.createElement('span');
    n.className = 'fname';
    n.textContent = label(f);
    b.append(n);
  }
  const s = document.createElement('span');
  s.className = 'fstate';
  const say = (t) => { s.textContent = t; if (t) b.append(s); };
  if (f.state === 'mine') {
    say([f.photo || f.voice ? '' : sizeText(f.size), note(c, m)].filter(Boolean).join(', '));
  } else if (f.state === 'offered') {
    say(sizeText(f.size));
    b.append(button(f.photo ? L('Show photo') : f.voice ? L('Load') : f.got ? L('Continue download') : L('Download'), () => load(c, m, true)));
  } else if (f.state === 'queued' || f.state === 'loading') {
    const p = document.createElement('progress');
    p.max = f.size;
    p.value = f.got;
    b.append(p);
    say(f.state === 'queued' ? L('waiting…') : L`${sizeText(f.got)} of ${sizeText(f.size)}`);
    b.append(button(L('Cancel'), () => cancel(c, m)));
  } else if (f.state === 'gone') {
    say(L('not available any more'));
  } else if (!f.photo && !f.voice) {
    say(f.odd ? `${sizeText(f.size)}. ${f.odd}` : sizeText(f.size));
    b.append(button(L('Save'), () => save(f)));
  }
  if (follow) h.toBottom();
}

/** The entries a file adds to its message's menu. */
export function actions(m, add) {
  const f = m.file;
  if (f.photo && f.url) {
    add(L('View'), () => view(f.url));
    if (f.state === 'here') add(L('Save'), () => save(f));
  } else if (f.voice && f.state === 'here') add(L('Save'), () => save(f));
}

let viewing = '';
function view(url) {
  viewing = url;
  const v = document.getElementById('viewer');
  v.querySelector('img').src = url;
  v.hidden = false;
  v.querySelector('button').focus();
}

export function closeViewer() {
  viewing = '';
  const v = document.getElementById('viewer');
  v.hidden = true;
  v.querySelector('img').removeAttribute('src');
}
