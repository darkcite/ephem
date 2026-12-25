// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright 2026 Anton (darkcite)
// Searching channels and boards (docs/P2P-CHAT.md §36). An owner may announce theirs at public Nostr
// relays, through Tor: title, description, link. Whoever searches fetches the announcements there
// are and looks through them here, so no relay learns what was searched for. Nobody checks what is
// announced: what the followed channels recommend comes first, the rest only on request.
import { HOSTS, ROOT } from './mail.js';
import { L } from './i18n.js';
import { linksIn } from './links.js';

const KIND = 18437, BITS = 20;       // as in crates/mail/src/notice.rs
const ASK = 500;                     // announcements asked for at each relay: the newest…
const FEW = 50;                      // a relay may give fewer at once, but hardly fewer than this
const PAGES = 4;                     // …and older ones up to this many times, as long as most were worthless
const DAY_MS = 24 * 3600_000;
const RENEW_MS = 7 * DAY_MS;         // relays are asked to keep one for 30 days
const OLD_MS = 31 * DAY_MS;
const lab = globalThis.ephemTorLab;
const LOOK_MS = lab ? 1000 : 60_000; // how often we look for one that is due
const AGAIN_MS = lab ? 0 : 10 * 60_000; // relays are asked again after this
const TRIES = 4000;                  // of the proof of work, in one go: some 10 ms
const MAX_ABOUT = 200;

let h = null;                        // from boards.js: ch(), ready(), list(), save(list), mine()
let busy = false;
const wait = new Map();              // name → no attempt before this
let known = { at: 0, all: [] };      // what the last search fetched

export function init(host) {
  h = host;
  setInterval(tick, LOOK_MS);
}

// ---- announcing: `list()` is [{ n: name, at: when it was last sent, x: a hash of what it said }],
// or { n, off: 1, no: the relays that know } until every relay was told that it is over ----

/** Whether the owner has Ephem announce `name`. */
export const on = (name) => h.list().some((e) => e.n === name && !e.off);

export async function set(name, want) {
  await h.save([...h.list().filter((e) => e.n !== name), want ? { n: name, at: 0 } : { n: name, at: Date.now(), off: 1 }]);
  wait.delete(name);
  tick();
}

const line = (s) => String(s || '').replace(/\s+/g, ' ').trim();
/** Short and not secret: only to notice a change. */
const mark = (s) => { let x = 5381; for (let i = 0; i < s.length; i++) x = (x * 33 ^ s.charCodeAt(i)) >>> 0; return x; };

async function tick() {
  if (busy || !h.ready() || !HOSTS.length) return;
  const mine = new Map(h.mine().map((l) => [l.n, l]));
  // What is to disappear goes first.
  for (const e of [...h.list()].sort((a, b) => (b.off || 0) - (a.off || 0))) {
    if (Date.now() < (wait.get(e.n) || 0)) continue;
    const l = mine.get(e.n);
    // Hosted on another device now: that one announces it.
    if (!l) continue;
    const text = [l.link, line(l.t), line(l.a).slice(0, MAX_ABOUT)].join('\n'), x = mark(text);
    if (!e.off && e.x === x && Date.now() - e.at < RENEW_MS) continue;
    busy = true;
    try {
      const events = e.off ? h.ch().notice_back(e.n, now()) : [await worked(e.n, text)], knew = e.no || [];
      const took = events?.[0] ? await tell(events, HOSTS.filter((host) => !knew.includes(host))) : [];
      const no = [...knew, ...took], over = HOSTS.every((host) => no.includes(host)) || Date.now() - e.at > OLD_MS;
      // A relay that is down when it is over is told later, but not every few minutes for weeks.
      if (e.off ? !over : !took.length) wait.set(e.n, Date.now() + (lab ? 2000 : no.length ? 6 * 3600_000 : 5 * 60_000));
      const rest = h.list().filter((y) => y.n !== e.n), was = h.list().find((y) => y.n === e.n);
      // Changed by the owner meanwhile: the next round sees to it.
      if (was && !was.off === !e.off) {
        if (!e.off && took.length) await h.save([...rest, { n: e.n, at: Date.now(), x }]);
        else if (e.off && over) await h.save(rest);
        else if (e.off && took.length) await h.save([...rest, { ...e, no }]);
      }
    } catch (err) {
      wait.set(e.n, Date.now() + 5 * 60_000);
      console.warn('find:', err?.message || err);
    } finally {
      busy = false;
    }
    return;
  }
}

const now = () => Math.floor(Date.now() / 1000);

/** The announcement of `name`, with its proof of work: a few seconds, in small pieces. */
async function worked(name, text) {
  const t = now();
  const w = h.ch().notice(name, `${t}\n${text}`, t);
  if (!w) return null;
  try {
    for (;;) {
      const json = w.go(TRIES);
      if (json) return json;
      await new Promise((r) => setTimeout(r));
    }
  } finally {
    w.free();
  }
}

/** Sends `events` to `hosts`; those that took one. */
async function tell(events, hosts) {
  const said = await Promise.allSettled(hosts.map((host) => h.ch().relay(host, events.map((e) => `["EVENT",${e}]`), ROOT)));
  return hosts.filter((_, i) => said[i].status === 'fulfilled' && said[i].value.some((t) => /^\["OK","[0-9a-f]{64}",\s*true/.test(t)));
}

// ---- searching --------------------------------------------------------------------------------

const enc = new TextEncoder();
/** The id of event `e`, whatever it says itself, if enough work went into it. */
async function worth(e) {
  const id = new Uint8Array(await crypto.subtle.digest('SHA-256', enc.encode(JSON.stringify([0, e.pubkey, e.created_at, e.kind, e.tags, e.content]))));
  return ((id[0] << 24 | id[1] << 16 | id[2] << 8 | id[3]) >>> (32 - BITS)) === 0 ? id.join() : '';
}

/** The announcement in event `e`: `{ board, n, o, q, what, about, at }`, or null. */
async function read(e) {
  const said = h.ch().notice_read(String(e.pubkey), e.content)?.split('\n');
  if (!said) return null;
  const [name, at, link, what, about] = said, ms = Number(at) * 1000, l = linksIn(link)[0];
  // The link must be to the channel that signed this, and recent: a copy sent again is not news.
  if (!l || l.n !== name || !what || !(ms > Date.now() - OLD_MS && ms < Date.now() + DAY_MS)) return null;
  return { board: l.board, n: l.n, o: l.o, q: l.q, what, about, at: ms };
}

/** Collects what relay `host` has in `byName`. Anybody can fill the newest `ASK` with events that
 *  are worth nothing: then the older ones are asked for too. */
async function collect(host, seen, byName) {
  let until = 0;
  for (let page = 0; page < PAGES; page++) {
    const filter = { kinds: [KIND], limit: ASK, ...(until && { until }) };
    let said;
    try {
      said = await h.ch().relay(host, [JSON.stringify(['REQ', 'f', filter])], ROOT);
    } catch (e) {
      if (page) return;
      throw e;
    }
    let events = 0, good = 0, oldest = Infinity;
    for (const t of said) {
      let m;
      try { m = JSON.parse(t); } catch { continue; }
      const e = Array.isArray(m) && m[0] === 'EVENT' ? m[2] : null;
      if (!e || e.kind !== KIND) continue;
      events++;
      if (Number.isSafeInteger(e.created_at)) oldest = Math.min(oldest, e.created_at);
      const id = typeof e.content === 'string' && e.content ? await worth(e) : '';
      if (!id) continue;
      good++;
      if (seen.has(id)) continue;
      seen.add(id);
      const x = await read(e);
      if (x && !(byName.get(x.n)?.at >= x.at)) byName.set(x.n, x);
    }
    // All there is, or enough of it. (Without an EOSE, the relay sent more than we take.)
    const all = events < FEW && said.some((t) => t.startsWith('["EOSE"'));
    if (all || good * 2 > events || oldest === Infinity || oldest < 1) return;
    until = until && oldest >= until ? until - 1 : oldest;
  }
}

/** All announcements the relays have: `{ all, relays: how many answered }`. */
export async function fetchAll() {
  if (known.all.length && Date.now() - known.at < AGAIN_MS) return known;
  const seen = new Set(), byName = new Map();
  const said = await Promise.allSettled(HOSTS.map((host) => collect(host, seen, byName)));
  const relays = said.filter((r) => r.status === 'fulfilled').length;
  if (!relays) throw new Error(L('No relay answered. Try again in a minute.'));
  known = { at: Date.now(), relays, all: [...byName.values()].sort((a, b) => b.at - a.at) };
  return known;
}

/** Whether every word of `query` is in one of `texts`. */
export function matches(query, ...texts) {
  const all = texts.join('\n').toLowerCase();
  return query.toLowerCase().split(/\s+/).every((w) => all.includes(w));
}
