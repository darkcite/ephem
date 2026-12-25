// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright 2026 Anton (darkcite)
// Introducing two people we chat with to each other (docs/P2P-CHAT.md §37).
//
// Everything travels inside the two chats we have with them. Each is asked first; only when both
// said yes does one make an ordinary invite, which we pass on to the other (and in direct mode the
// answer back). What comes out is an ordinary chat between the two, without us. We could have
// passed on codes of our own instead: they learn who introduced them, and to compare safety codes.
//
//   { k: 'ask', id, n, p }   us → both: who the other is (the name we use, the key)
//   { k: 'yes' | 'no', id }  each → us
//   { k: 'off', id }         us → the one still waiting: it will not happen
//   { k: 'make', id }        us → the first: make the invite
//   { k: 'code', id, c }     the first → us → the second, and in direct mode the answer back
//   { k: 'up', id }          the first → us: the two are connected
import { L } from './i18n.js';

const INTRO = 0x19;                  // record type (crates/proto/src/frame.rs `rtype`)
const WAIT_MS = 15 * 60_000;         // for both to answer, and for the codes
const enc = new TextEncoder(), dec = new TextDecoder();
const text = (v, max) => (typeof v === 'string' && v.length <= max ? v : '');

let h = null;                        // what app.js lends us (init)
const ours = new Map();              // id → { id, two: [chat, chat], names, yes: Set, timer }: introductions we make
const theirs = new Map();            // id → { id, via: chat, name, key, said, chat, timer }: people we are introduced to
let making = null;                   // the one of `theirs` whose chat is being made right now

export function init(host) { h = host; }

const say = (c, o) => h.send(c, INTRO, enc.encode(JSON.stringify(o)));
const alive = (c) => h.chats().has(c.id) && !c.over;

/** Whether chat `c` can take part: 1:1, connected here, and a version that knows introductions. */
const able = (c) => !c.room && !c.over && !c.remote && c.open && !c.lost && h.can(c);

/** The chats that the person in `c` could be introduced to. */
export const others = (c) => (able(c) ? [...h.chats().values()].filter((x) => x !== c && x.peerHex !== c.peerHex && able(x)) : []);

// ---- introducing --------------------------------------------------------------------------------

export function propose(a, b) {
  if (!able(a) || !able(b)) return h.error(L('One of the two is not connected right now.'));
  if ([...ours.values()].some((g) => g.two.includes(a) && g.two.includes(b))) return h.error(L('They have been asked already.'));
  const g = { id: h.b64u(crypto.getRandomValues(new Uint8Array(16))), two: [a, b], names: [h.nameOf(a), h.nameOf(b)], yes: new Set() };
  g.timer = setTimeout(() => stop(g), WAIT_MS);
  ours.set(g.id, g);
  g.two.forEach((c, i) => {
    say(c, { k: 'ask', id: g.id, n: g.names[1 - i], p: g.two[1 - i].peerHex });
    h.sysLine(c, L`You offered to introduce them to ${g.names[1 - i]}. Each of them is asked first.`);
  });
}

/** It will not happen: whoever still waits is told. `by`: the chat that knows already. */
function stop(g, by = null) {
  clearTimeout(g.timer);
  ours.delete(g.id);
  for (const c of g.two) if (c !== by && alive(c)) {
    say(c, { k: 'off', id: g.id });
    h.sysLine(c, L`The introduction to ${g.names[g.two[0] === c ? 1 : 0]} did not happen.`);
  }
}

function reported(g, c, o) {
  const i = g.two.indexOf(c);
  const other = g.two[1 - i];
  if (o.k === 'no') {
    h.sysLine(c, L`They do not want to be introduced to ${g.names[1 - i]}.`);
    return stop(g, c);
  }
  if (o.k === 'yes') {
    g.yes.add(c);
    if (g.yes.size === 2 && !g.made) {
      g.made = true;
      say(g.two[0], { k: 'make', id: g.id });
    }
    return;
  }
  if (g.yes.size < 2) return;
  // Each passes on one code: the invite goes one way, the answer the other.
  if (o.k === 'code' && text(o.c, 3000) && !(g.passed ||= new Set()).has(c)) {
    g.passed.add(c);
    say(other, { k: 'code', id: g.id, c: o.c });
  } else if (o.k === 'up') {
    clearTimeout(g.timer);
    ours.delete(g.id);
    g.two.forEach((x, j) => { if (alive(x)) h.sysLine(x, L`They are connected with ${g.names[1 - j]} now.`); });
  }
}

// ---- being introduced ---------------------------------------------------------------------------

/** What the page of the person in `c` said. */
export function heard(c, bytes) {
  let o;
  try { o = JSON.parse(dec.decode(bytes)); } catch { return; }
  if (!o || !text(o.id, 32)) return;
  const g = ours.get(o.id);
  if (g?.two.includes(c)) return reported(g, c, o);
  const t = theirs.get(o.id);
  if (o.k === 'ask') return t ? undefined : asked(c, o);
  if (!t || t.via !== c) return;
  if (o.k === 'off') {
    if (!t.chat) end(t, L`The introduction to ${t.name} did not happen.`);
    return;
  }
  if (!t.said) return;
  if (o.k === 'make' && !t.chat) {
    begin(t, h.invite);
  } else if (o.k === 'code') coded(t, text(o.c, 3000));
}

function asked(c, o) {
  const name = h.cleanName(text(o.n, 200)), key = /^[0-9a-f]{64}$/.test(o.p) ? o.p : '';
  // One question at a time in a chat.
  if (c.room || !name || !key || [...theirs.values()].some((t) => t.via === c && !t.said)) return;
  const t = { id: o.id, via: c, name, key, said: false, chat: null };
  t.timer = setTimeout(() => end(t), WAIT_MS);
  theirs.set(t.id, t);
  draw(c);
  h.notify(L('Someone wants to introduce you to somebody'));
}

/** The question in chat `c`, if there is one. */
export function draw(c) {
  const t = [...theirs.values()].find((x) => x.via === c && !x.said);
  c.$('intro-ask').hidden = !t;
  if (!t) return;
  c.$('intro-text').textContent = L`${h.nameOf(c)} would like to introduce you to “${t.name}”. If you both agree, a chat with them opens.`;
  c.$('b-intro-yes').onclick = () => {
    t.said = true;
    draw(c);
    if (say(c, { k: 'yes', id: t.id })) return end(t, L('The other person cannot be reached right now.'));
    h.sysLine(c, L`You agreed to meet ${t.name}. The chat opens once they agree, too.`);
  };
  c.$('b-intro-no').onclick = () => {
    say(c, { k: 'no', id: t.id });
    end(t);
  };
}

function end(t, why = '') {
  clearTimeout(t.timer);
  theirs.delete(t.id);
  if (!alive(t.via)) return;
  draw(t.via);
  if (why) h.sysLine(t.via, why);
}

/** `make` starts the new chat for `t`. Over Tor its code comes before `make` returns. */
function begin(t, make) {
  making = t;
  const chat = make();
  making = null;
  if (!chat) return end(t, L`The introduction to ${t.name} did not happen.`);
  t.chat = chat;
  chat.intro = t;
  h.wait(chat, t.name, L`Connecting to ${t.name}…`, L`${h.nameOf(t.via)} introduces you. This usually takes a few seconds.`);
}

function coded(t, code) {
  const kind = code && h.kindOf(code);
  if (!t.chat && (kind === 1 || kind === 5)) return begin(t, () => h.answer(code));
  if (t.chat && kind === 2 && !t.answered) {
    t.answered = true;
    h.apply(code);
  }
}

/** The core made code `num` for chat `c`: true if it goes through the introducer, not on screen. */
export function code(c, num, value) {
  const t = c.intro || making;
  if (!t || t.coded || ![1, 2, 5].includes(num)) return false;
  t.coded = true;
  h.later(() => {
    if (alive(t.via) && !say(t.via, { k: 'code', id: t.id, c: value })) return;
    h.close(c);
    end(t, L`The introduction to ${t.name} did not happen.`);
  });
  return true;
}

/** The path of `c` is up (`peer`: whose it is), or the chat is over. */
export function done(c, peer = '') {
  const t = c.intro;
  if (t) {
    c.intro = null;
    end(t);
    if (!peer) return;
    if (peer !== t.key) {
      h.close(c);
      return h.error(L`That was not ${t.name}: the connection was closed.`);
    }
    if (c.myIdx === 0) say(t.via, { k: 'up', id: t.id });
    h.sysLine(c, L`${h.nameOf(t.via)} introduced you. Compare the safety codes: only that shows that nobody, ${h.nameOf(t.via)} included, sits between you.`);
  }
  if (peer) return;
  // Chat `c` is over: with it, everything that went through it.
  for (const g of [...ours.values()]) if (g.two.includes(c)) stop(g, c);
  for (const x of [...theirs.values()]) if (x.via === c && !x.chat) end(x);
}
