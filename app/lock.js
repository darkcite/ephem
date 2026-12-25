// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright 2026 Anton (darkcite)
// The lock code and the panic passphrase (docs/P2P-CHAT.md §38, §39).
//
// The lock covers the screen; chats go on under it. It keeps out somebody who picks up the device,
// not a program on it: what is on screen stays in this tab's memory.
//
// The panic passphrase, typed where a passphrase or the lock code is asked for, erases what Ephem
// keeps here and signs in to new, empty identities under the old labels, as if it had been the
// right one. Of both secrets only an Argon2id mark is stored. The panic mark is there from the first
// remembered identity on, random until one is set, so that it tells nobody whether one is.
import { L } from './i18n.js';
import * as slots from './slots.js';
import { eraseData, eraseTab } from './wipe.js';

const KEY = 'ephem-codes';           // localStorage: { s: salt, l: lock mark or '', p: panic mark, m: minutes, f: wrong codes, w: no try before }
const QUIET = 'ephem-quiet';         // sessionStorage: what to do on the next start
const WAIT = 'wait';                 // …of another tab: stay out of the way
const OTHERS_MS = 4000;
const LOOK_MS = 5000;
const MIN_CODE = 4;
const FREE_TRIES = 3;                // then every wrong code costs time, twice as much each time
const FIRST_WAIT_MS = 5000;
const LAST_WAIT_MS = 5 * 60_000;
const enc = new TextEncoder();
const $ = (id) => document.getElementById(id);

let h = null;                        // what app.js lends us (init)
let last = Date.now();               // the last touch or key
let codes = null;

const read = () => { try { codes = JSON.parse(localStorage.getItem(KEY)); } catch { codes = null; } return codes; };
const write = () => { try { localStorage.setItem(KEY, JSON.stringify(codes)); return true; } catch { return false; } };
const random = (n) => h.b64u(crypto.getRandomValues(new Uint8Array(n)));

/** The marks of `text`: [as a lock code, as a panic passphrase]. Takes about a second. */
function marks(text) {
  const m = h.app.pass_marks(enc.encode(text), h.unb64u(codes.s));
  return [h.b64u(m.subarray(0, 32)), h.b64u(m.subarray(32))];
}

/** The stored marks are there from now on (an identity is remembered, or a code set). */
export function ensure() {
  if (read()) return;
  codes = { s: random(16), l: '', p: random(32), m: 0 };
  write();
}

// ---- the start of the page ----------------------------------------------------------------------

/** Before anything of the app runs: erases what the panic passphrase asked for. What
 *  `restore` needs then, or null. */
export async function begin() {
  let mark;
  try { mark = sessionStorage.getItem(QUIET); } catch { return null; }
  if (!mark) return null;
  if (mark === WAIT) {
    eraseTab();
    await new Promise((ok) => setTimeout(ok, OTHERS_MS));
    return null;
  }
  const lang = localStorage.getItem('ephem-lang');
  // Another tab may take a moment to let go of what it has open.
  for (let i = 0; i < 3 && (await eraseData()).length; i++);
  eraseTab();
  if (lang) localStorage.setItem('ephem-lang', lang);
  return JSON.parse(mark);
}

/** After `begin`: empty identities under the old labels; the last one is signed in, if one was. */
export async function restore({ labels, pass, signedIn, kept, minutes }) {
  for (const [i, label] of labels.entries()) {
    h.app.new_temporary_identity();
    const saved = h.app.save_identity(label, enc.encode(pass)).length > 0;
    if (saved && (kept || i < labels.length - 1)) await h.remember();
  }
  if (!signedIn) h.app.new_temporary_identity();
  if (minutes) setLock(pass, minutes);
}

// ---- the panic passphrase -----------------------------------------------------------------------

/** Whether `text` is the panic passphrase. */
export const isPanic = (text) => !!read() && marks(text)[1] === codes.p;

/** Erases, and starts again signed in as `label` ('': as nobody). `settings`: on that screen, as after
 *  a sign-in; `keep`: this device was asked to remember the identity. */
export async function panic(pass, label, settings = false, keep = false) {
  const stored = (await slots.list()).map((s) => s.label);
  const labels = stored.filter((l) => l !== label);
  if (label) labels.push(label);
  try { sessionStorage.setItem(QUIET, JSON.stringify({ labels, pass, signedIn: !!label, settings, kept: keep || !label || stored.includes(label), minutes: codes.l ? codes.m : 0 })); } catch { return; }
  h.leave('quiet');
}

/** Another tab erases: this one starts again once it is done. */
export function makeWay() {
  try {
    eraseTab();
    sessionStorage.setItem(QUIET, WAIT);
  } catch { /* nothing is stored then either */ }
}

async function setPanic() {
  const text = twice('i-panic', 'i-panic2', h.minPass);
  if (!text) return;
  ensure();
  const [asLock, asPanic] = marks(text);
  if (asLock === codes.l) return h.error(L('This is your lock code. Choose something else.'));
  for (const s of await slots.list()) {
    if (h.app.key_opens(s.blob, enc.encode(text))) return h.error(L`This is the passphrase of “${s.label}”. Choose something else.`);
  }
  codes.p = asPanic;
  $('panic-state').textContent = write() ? L('Set. Ephem never shows whether there is one, so remember it.') : L('This browser does not let Ephem store it.');
}

function noPanic() {
  ensure();
  codes.p = random(32);
  write();
  $('panic-state').textContent = L('There is none now.');
}

/** What was typed twice, or '' (the user was told why). */
function twice(a, b, min) {
  const text = $(a).value, same = text === $(b).value;
  $(a).value = $(b).value = '';
  if ([...text].length < min) h.error(L`At least ${min} characters, please.`);
  else if (!same) h.error(L('The two do not match.'));
  else return text;
  return '';
}

// ---- the lock -----------------------------------------------------------------------------------

export const locked = () => !$('locked').hidden;
const on = () => !!codes?.l;

function setLock(text, minutes) {
  ensure();
  const [asLock, asPanic] = marks(text);
  // After a panic the same words are both: there is nothing left to erase.
  if (asPanic === codes.p) return false;
  codes.l = asLock;
  codes.m = minutes;
  codes.f = codes.w = 0;
  write();
  show();
  return true;
}

function show() {
  $('b-lock').hidden = !on();
  $('b-lock-off').hidden = !on();
  $('s-lock').value = String(on() ? codes.m : 5);
  $('lock-state').textContent = on() ? L('On. Ephem also asks for the code when it starts.') : L('Off.');
}

export function lock() {
  if (!on() || locked()) return;
  h.locking();
  for (const el of document.body.children) if (el.id !== 'locked') el.inert = true;
  document.body.classList.add('locked');
  $('locked').hidden = false;
  $('locked-state').textContent = '';
  $('i-unlock').value = '';
  $('i-unlock').focus();
}

function unlock(e) {
  e.preventDefault();
  const text = $('i-unlock').value;
  $('i-unlock').value = '';
  read();
  const left = (codes?.w || 0) - Date.now();
  if (left > 0) return void ($('locked-state').textContent = L`Too many wrong codes. Try again in ${Math.ceil(left / 1000)} s.`);
  // Turned off in another tab, or erased.
  const [asLock, asPanic] = codes ? marks(text) : ['', null];
  if (codes && asPanic === codes.p) return void panic(text, h.app.identity_label());
  if (on() && asLock !== codes.l) {
    codes.f = (codes.f || 0) + 1;
    if (codes.f >= FREE_TRIES) codes.w = Date.now() + Math.min(FIRST_WAIT_MS * 2 ** (codes.f - FREE_TRIES), LAST_WAIT_MS);
    write();
    $('locked-state').textContent = L('That is not the code.');
    return;
  }
  if (on() && codes.f) {
    codes.f = codes.w = 0;
    write();
  }
  for (const el of document.body.children) el.inert = false;
  document.body.classList.remove('locked');
  $('locked').hidden = true;
  last = Date.now();
  h.unlocked();
}

function look() {
  if (on() && !locked() && !h.busy() && Date.now() - last > codes.m * 60_000) lock();
}

/** host: { app, b64u, unb64u, error, minPass, remember() → stores the identity in use, busy() → a call or
 *  recording that must stay in sight, locking(), unlocked(), wipe(), leave(how) → ends the chats and
 *  starts the page again }. `fresh`: the page starts after a panic, and stays open. */
export function init(host, fresh) {
  h = host;
  read();
  show();
  for (const e of ['pointerdown', 'keydown', 'wheel', 'touchmove']) addEventListener(e, () => { last = Date.now(); }, { passive: true, capture: true });
  addEventListener('storage', (e) => { if (e.key === KEY) { read(); show(); } });
  document.addEventListener('visibilitychange', look);
  setInterval(look, LOOK_MS);
  $('f-unlock').onsubmit = unlock;
  $('b-forgot').onclick = h.wipe;
  $('b-lock').onclick = lock;
  $('b-lock-set').onclick = () => {
    const text = twice('i-lock', 'i-lock2', MIN_CODE);
    if (text && !setLock(text, Number($('s-lock').value))) h.error(L('This cannot be your lock code. Choose something else.'));
  };
  $('s-lock').onchange = () => {
    if (!on()) return;
    codes.m = Number($('s-lock').value);
    write();
  };
  $('b-lock-off').onclick = () => {
    codes.l = '';
    write();
    show();
  };
  $('b-panic-set').onclick = setPanic;
  $('b-panic-off').onclick = noPanic;
  if (!fresh) lock();
}
