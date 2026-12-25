// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright 2026 Anton (darkcite)
// Keys that two contacts swap inside a chat, to find each other at public relays later: for
// messages left there (mail.js, docs/P2P-CHAT.md §34) and for calls without a code (ring.js, §35).
//
// Each side gives the other a random key: the start of a chain (crates/mail). The one who got it
// writes with it, the one who gave it reads. A new one is given in every chat, and again once the
// last one was used. The keys live in this device's copy of the key file, `{ v, on, dev, rx, tx }`:
// rx: contact → [chain] we read, tx: contact → { device: chain } we write with. They never leave
// the device otherwise. A chain is { k: its next key, n: that one's number, at: when it was given },
// and when we read it also { u: a name for it, d: the device that writes, end: replaced since }.
import { L } from './i18n.js';
import * as slots from './slots.js';

const MAX_SECTION = 12 * 1024;       // of the key file's 64 KiB: some 30 contacts
const SPARE = 1024;                  // of it, kept free for new keys of contacts who have some already
const MAX_DEVICES = 4;               // of one contact
const MAX_REPLACED = 8;              // chains of one contact that may still bring something…
const MAX_UNUSED = 2;                // …and that nobody said they got…
const UNUSED_MS = 10 * 60_000;       // …for this long
const DAY_MS = 24 * 3600_000;
const WRITE_MS = 45 * DAY_MS;        // a chain is written with for this long after the chat
const enc = new TextEncoder();
const $ = (id) => document.getElementById(id);

export const plain = (o) => (o && typeof o === 'object' && !Array.isArray(o) ? o : {});
const none = (o) => ({ v: 2, rx: {}, tx: {}, ...o });

/** JSON a contact sent, or null. */
export function noteOf(bytes) {
  try { return plain(JSON.parse(new TextDecoder().decode(bytes))); } catch { return null; }
}

function parse(text) {
  try {
    const s = plain(JSON.parse(text));
    // Keys to write with from before `v` 2 may be a stranger's who imitated a contact's handle.
    return none({ on: s.on, dev: s.dev, rx: plain(s.rx), tx: s.v === 2 ? plain(s.tx) : {} });
  } catch {
    return none();
  }
}

export class Chains {
  /** `tlv`: section of the key file. `record`: record type of the notes. `field`: where a chat
   *  keeps what was said in it. `box`, `line`: the setting and the line below it. `keepMs`: how
   *  long after it was written something may still arrive. `may(c)`: whether keys are swapped in
   *  chat `c`. `reset()`: the identity or the setting changed.
   *  `moved()`, if given: the keys changed. */
  constructor(o) {
    Object.assign(this, o);
    this.h = null;                   // what app.js lends us (init)
    this.who = '';                   // lock name of the signed-in identity
    this.state = none();             // another object after every `reset`
    this.dirty = false;              // `state` is not on the disk yet
    this.saves = 0;
  }

  init(host) {
    this.h = host;
    $(this.box).onchange = () => this.turn($(this.box).checked);
  }

  on() { return !!this.who && !!this.state.on; }
  say(t) { $(this.line).textContent = t; }
  rowOf(c) { return this.h.contactRows().find((r) => r.hex === c.peerHex); }
  usable(x) { return Date.now() - x.at <= WRITE_MS; }

  /** Whether everything is on the disk now: no key is used, and none given away, before that.
   *  `guest`: a chain just added for a contact who had none, if there is room. */
  async save(guest) {
    if (guest) this.trim(MAX_SECTION - SPARE, guest);
    this.trim(MAX_SECTION);
    this.moved?.();
    this.dirty = true;
    const n = ++this.saves;
    let ok = false;
    try {
      ok = this.h.app.set_section(this.tlv, JSON.stringify(this.state)) === 0 && await this.h.persist(false);
    } catch (e) {
      console.warn('keys not saved:', e?.message || e);
    }
    if (ok && n === this.saves) this.dirty = false;
    return ok;
  }

  /** Drops what is over, and what does not fit in `max`: a contact must never go on using a key
   *  that is gone here, so no working chain makes room for the new one `guest`. */
  trim(max, guest) {
    const t = Date.now(), { rx, tx } = this.state;
    for (const [hex, all] of Object.entries(rx)) {
      const list = all.filter((e) => t - (e.end || t) < this.keepMs && t - e.at < WRITE_MS + this.keepMs);
      const drop = new Set([...list.filter((e) => e.end).slice(0, -MAX_REPLACED), ...list.filter((e) => !e.end && !e.d).slice(0, -MAX_UNUSED)]);
      rx[hex] = list.filter((e) => !drop.has(e));
      if (!rx[hex].length) delete rx[hex];
    }
    for (const [hex, devs] of Object.entries(tx)) {
      for (const [d, x] of Object.entries(devs)) if (!this.usable(x)) delete devs[d];
      if (!Object.keys(devs).length) delete tx[hex];
    }
    while (JSON.stringify(this.state).length > max) {
      const rank = (e) => (e.end || (!e.d && e !== guest && t - e.at > UNUSED_MS) ? [0, e.at] : e === guest ? [1, 0] : e.d ? [4, e.at] : [2, -e.at]);
      const all = [
        ...Object.entries(rx).flatMap(([hex, l]) => l.map((e) => [...rank(e), e, () => { l.splice(l.indexOf(e), 1); if (!l.length) delete rx[hex]; }])),
        // One less to write with is honest: the button says so.
        ...Object.entries(tx).flatMap(([hex, devs]) => Object.entries(devs).map(([d, x]) => [x === guest ? 1 : 3, -x.at, x, () => { delete devs[d]; if (!Object.keys(devs).length) delete tx[hex]; }])),
      ];
      const [, , gone, drop] = all.sort((a, b) => a[0] - b[0] || a[1] - b[1])[0];
      drop();
      if (gone === guest) return;
    }
  }

  /** Whether `e` is still among the chains of contact `hex` that we read. */
  held(hex, e) { return !!this.state.rx[hex]?.includes(e); }

  /** The identity of the tab may have changed. */
  onIdentity() {
    const { app } = this.h, id = app.identity_label() ? app.lock_name() : '';
    if (id !== this.who) {
      this.who = id;
      this.state = parse(id ? app.section(this.tlv) : '');
      const known = new Set(this.h.contactRows().map((r) => r.hex));
      for (const all of [this.state.rx, this.state.tx]) for (const hex of Object.keys(all)) if (!known.has(hex)) delete all[hex];
      this.dirty = false;
      this.say('');
      this.reset();
    }
    $(this.box).checked = this.on();
  }

  async turn(want) {
    const id = this.who;
    if (want && !(id && await slots.get(id))) {
      $(this.box).checked = false;
      return this.say(L('Sign in with a saved identity that this device remembers first: the keys for this stay on this device.'));
    }
    if (id !== this.who) return;
    this.state = none({ on: want, dev: this.state.dev || this.uid(6) });
    for (const c of this.h.chats().values()) {
      // A key they gave us while this was off is still good, but never one that was in use before.
      const said = c[this.field];
      c[this.field] = said?.theirs && !said.kept ? { theirs: said.theirs } : null;
    }
    this.reset();
    await this.save();
    this.h.changed();
    $(this.box).checked = this.on();
    this.say(want ? L('On. It works with each contact after your next chat with them, if they have it on too.') : '');
    for (const c of this.h.chats().values()) if (c.open && !c.over && !c.lost) this.tell(c);
  }

  /** The device no longer remembers identity `id`: the keys have nowhere to be kept. */
  forgotten(id) {
    if (id === this.who && this.state.on) this.turn(false);
  }

  uid(n) { return this.h.b64u(crypto.getRandomValues(new Uint8Array(n))); }
  note(c, o) { this.h.A(c).send_note(this.record, enc.encode(JSON.stringify(o))); }

  /** Whether contact keys are swapped in chat `c` at all. */
  swaps(c) {
    return !!this.who && this.state.on !== undefined && !c.room && !c.remote && !c.over && !c.calling && !c.transferring && this.may(c);
  }

  /** The connection of `c` is up: its peer, if a contact, learns how to write to this device. */
  tell(c) {
    (c[this.field] ||= {}).fresh = false;
    return this.give(c);
  }

  /** The chain `c`'s peer had was used: another one from now on, so that what we look for next is
   *  never far from the last thing that came. */
  renew(c) {
    const said = c[this.field];
    if (!this.on() || !said || said.fresh) return;
    said.fresh = true;
    said.mine = null;
    this.give(c);
  }

  /** `c`'s peer lost all it knew of this chat. */
  restarted(c) {
    if (c[this.field]) c[this.field].mine = null;
  }

  async give(c) {
    const r = this.swaps(c) && this.rowOf(c);
    if (!r) return;
    const said = c[this.field], { state } = this;
    let k;
    if (state.on) {
      // Which of their devices this is, only their answer says, and two of them must never write
      // with one key: so a chain is never given in two chats.
      said.mine ||= this.start(r.hex);
      const mine = await said.mine;
      if (!mine) said.mine = null;
      if (!mine || c.over || c.lost || c[this.field] !== said || state !== this.state) return;
      ({ k } = mine);
    }
    this.note(c, { d: state.dev, k });
    this.keep(c);
  }

  /** A new chain to be read, once it is saved: { e, k: its first key }. Null if it is not, or if
   *  there is no room: what the contact has then stays good. */
  async start(hex) {
    const e = { u: this.uid(4), k: this.uid(32), n: 0, at: Date.now() }, { k } = e, list = this.state.rx[hex] ||= [];
    const known = list.some((x) => x.d && !x.end);
    list.push(e);
    return await this.save(known ? null : e) && this.held(hex, e) ? { e, k } : null;
  }

  /** The peer of `c` said how to write to its device: `o` is its note. */
  heard(c, o) {
    if (typeof o.d !== 'string' || !/^[\w-]{8}$/.test(o.d) || !this.may(c)) return;
    (c[this.field] ||= {}).theirs = { d: o.d, k: typeof o.k === 'string' && /^[\w-]{43}$/.test(o.k) ? o.k : '' };
    this.keep(c);
  }

  /** `c`'s peer may just have become a contact. */
  saved(c) {
    this.keep(c);
    this.tell(c);
  }

  async keep(c) {
    const said = c[this.field], t = said?.theirs, r = this.on() && t && this.rowOf(c);
    if (!r) return;
    const { rx, tx } = this.state, mine = (await said.mine)?.e;
    if (said !== c[this.field] || rx !== this.state.rx) return;
    let news = false, guest = null;
    if (mine && mine.d !== t.d && this.held(r.hex, mine)) {
      // That device writes with the new chain from now on.
      for (const e of rx[r.hex] || []) if (e.d === t.d && !e.end) e.end = Date.now();
      mine.d = t.d;
      for (const e of rx[r.hex].filter((e) => e.d && !e.end).slice(0, -MAX_DEVICES)) e.end = Date.now();
      news = true;
    }
    const x = tx[r.hex]?.[t.d];
    if (!t.k) {
      if (x) {
        delete tx[r.hex][t.d];
        news = true;
      }
    } else if (said.kept !== t.k) {
      said.kept = t.k;
      // After a reconnect, or if this tab was reloaded, it may be the one we have, used since.
      if (!x || !this.same(t.k, x)) {
        const devs = tx[r.hex] ||= {};
        if (!Object.keys(devs).length) guest = {};
        devs[t.d] = Object.assign(guest || {}, { k: t.k, n: 0, at: Date.now() });
        const old = Object.entries(devs).sort((a, b) => a[1].at - b[1].at);
        while (old.length > MAX_DEVICES) delete devs[old.shift()[0]];
        news = true;
      }
    }
    if (news) {
      await this.save(guest);
      this.h.changed();
    }
  }

  /** Whether chain `x` started with key `k`. */
  same(k, x) { return this.after(k, x.n) === x.k; }
  /** The key `n` places after `k`. */
  after(k, n) { return this.h.b64u(this.h.app.mail_advance(this.h.unb64u(k), n)); }

  /** Contact `hex` was removed: nothing is read from or written to them any more. Returns what
   *  brings their keys back, if they come back at once. */
  removed(hex) {
    for (const c of this.h.chats().values()) if (c.peerHex === hex) this.restarted(c);
    const { state } = this, { rx, tx } = state, r = rx[hex], x = tx[hex];
    if (!r && !x) return () => {};
    delete rx[hex];
    delete tx[hex];
    this.save();
    return () => {
      if (state !== this.state) return;
      if (r) rx[hex] = [...r, ...(rx[hex] || [])];
      if (x) tx[hex] = { ...x, ...tx[hex] };
      this.save();
    };
  }
}
