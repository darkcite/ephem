// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright 2026 Anton (darkcite)
// Private messages to a channel's owner (docs/P2P-CHAT.md §40). The writer stays anonymous: no
// identity, circuits of their own. The owner sees the messages under the channel and can answer
// while the writer's page is open. Both keep them in the memory of their tab only.
import { L, Ln } from './i18n.js';

const ASK_MS = [10_000, 25_000];     // a writer's page asks for answers after a random time in between:
                                     // two conversations asked for in one rhythm would belong together
const LOOK_MS = 2000;                // how often the owner's page looks at its desk
const OPEN_S = 60;                   // a writer that asked in the last minute still has the page open
const QUIET = 3;                     // lost questions in a row before the page says so
const $ = (id) => document.getElementById(id);

let h = null;                        // what app.js lends us (init)
let at = '';                         // the channel on the reader's screen
let own = null;                      // the channel on the owner's screen
const talks = new Map();             // writer: channel name → { n, onions, talk, msgs, state, over, busy, lost, unsure, timer }
const desks = new Map();             // owner: channel index → { changes, texts }

/** host: { engine() → ChannelApp, TipTalk (the lab's), solve(params, progress), owned() → [{ i, t, onion }], openOwn(i),
 *  setTab, paneOnScreen, error(text), notify(text), notice(key, title, sub, open) }. */
export function init(host) {
  h = host;
  $('b-tip').onclick = () => {
    if (!talks.has(at)) talks.set(at, { n: at, onions: $('b-tip').dataset.onions, talk: null, msgs: [], state: '', over: false, busy: false, lost: 0, unsure: null, timer: 0 });
    $('b-tip').hidden = true;
    drawTalk();
    $('t-tip').focus();
  };
  $('f-tip').onsubmit = (e) => {
    e.preventDefault();
    const t = talks.get(at), text = $('t-tip').value.trim();
    if (t && text && !t.busy && !t.over) send(t, text);
  };
  $('b-tip-end').onclick = () => {
    const t = talks.get(at);
    if (t?.msgs.length && !confirm(L('End this conversation? It is deleted here, and answers no longer reach you.'))) return;
    talks.delete(at);
    $('t-tip').value = '';
    $('tip').hidden = true;
    $('b-tip').hidden = false;
  };
  if (globalThis.ephemTorLab) globalThis.ephemTipTalk = h.TipTalk; // lab: an answer that gets lost
  setInterval(look, LOOK_MS);
}

// ---- the writer ---------------------------------------------------------------------------------

/** The reader shows channel `n`; `on`: its owner takes private messages. */
export function reader(n, onions, on) {
  if (at !== n) $('t-tip').value = '';
  at = n;
  $('b-tip').dataset.onions = onions.join(',');
  $('b-tip').hidden = !on || talks.has(n);
  drawTalk();
}

const REASONS = {
  E_TIP_NONE: L('The owner takes no private messages at this address. Only their own page can take them, no mirror.'),
  E_TIP_POW: L('The owner’s page did not accept it: it may have started again. Send it once more.'),
  E_TIP_ENOUGH: L('This conversation is full.'),
  E_TIP_OVER: L('The conversation is over: the owner deleted it, or their page started again.'),
  E_TIP_BUSY: L('The owner has too many open conversations. Try again later.'),
  E_TIP_FORGED: L('What answered is not signed by the owner of this channel, so nothing was sent.'),
  E_TIP_LONG: L('The message is too long: 4096 bytes at most.'),
};
const codeOf = (e) => /E_TIP_\w+/.exec(String(e?.message || e))?.[0] || '';
const reasonOf = (e) => REASONS[codeOf(e)] || String(e?.message || e);

function say(t, text) {
  t.state = text;
  if (t.n === at) $('tip-state').textContent = text;
}

/** One exchange with the owner's page: sends `text`, or only asks (empty). Returns whether the
 *  message whose answer got lost before had arrived after all. */
async function exchange(t, text) {
  if (text) t.unsure = { text, had: t.talk.arrived };
  for (const x of await t.talk.send(text)) t.msgs.push({ mine: false, text: x });
  t.lost = 0;
  const u = t.unsure;
  t.unsure = null;
  if (!u || (!text && t.talk.arrived <= u.had)) return false;
  t.msgs.push({ mine: true, text: u.text });
  if (t.n === at && $('t-tip').value.trim() === u.text) $('t-tip').value = '';
  return true;
}

async function send(t, text) {
  t.busy = true;
  drawTalk();
  try {
    if (!t.talk) {
      say(t, L('Asking the owner’s page, through Tor…'));
      const talk = await h.engine().tip_begin(t.n, t.onions);
      const t0 = performance.now();
      const tell = () => say(t, L`Your device solves a puzzle first, to keep floods out: ${Math.round((performance.now() - t0) / 1000)} s…`);
      tell();
      const s = await h.solve(talk.params(), tell);
      talk.solved(s.n, s.solution);
      t.talk = talk;
    }
    say(t, L('Sending…'));
    const old = t.unsure?.text;
    if (!(old && await exchange(t, '') && old === text)) await exchange(t, text);
    say(t, L('Delivered. Keep this page open: answers arrive here, and nowhere else.'));
  } catch (e) {
    failed(t, e);
    if (!t.over) say(t, L`Not sent: ${reasonOf(e)}`);
  }
  t.busy = false;
  drawTalk();
  askLater(t);
}

function failed(t, e) {
  const code = codeOf(e);
  if (code === 'E_TIP_POW') t.talk = t.unsure = null;
  if (!t.msgs.length) {
    // The owner deleted it before we heard of the first message: the next one starts anew.
    if (code === 'E_TIP_OVER') t.talk = t.unsure = null;
  } else if (code === 'E_TIP_OVER' || code === 'E_TIP_NONE') {
    t.over = true;
    say(t, REASONS.E_TIP_OVER);
  }
}

/** A conversation that is going on asks for answers in a while. */
function askLater(t) {
  clearTimeout(t.timer);
  if (talks.get(t.n) !== t || t.over || !(t.msgs.length || t.unsure)) return;
  t.timer = setTimeout(ask, ASK_MS[0] + Math.random() * (ASK_MS[1] - ASK_MS[0]), t);
}

async function ask(t) {
  if (t.busy || talks.get(t.n) !== t) return;
  const had = t.msgs.length;
  t.busy = true;
  try {
    const settled = await exchange(t, '');
    if (t.msgs.length > had + settled) h.notify(L('A channel’s owner answered you'));
    if (t.msgs.length > had) say(t, '');
  } catch (e) {
    failed(t, e);
    if (!t.over && ++t.lost >= QUIET) say(t, L('The owner’s page does not answer right now. Ephem keeps trying.'));
  }
  t.busy = false;
  drawTalk();
  askLater(t);
}

function line(li, m, mark = '') {
  li.className = m.mine ? 'me' : 'them';
  li.textContent = m.text + mark;
  return li;
}

function drawTalk() {
  const t = talks.get(at);
  $('tip').hidden = !t;
  if (!t) return;
  $('tip-log').replaceChildren(...t.msgs.map((m) => line(document.createElement('li'), m)));
  $('tip-state').textContent = t.state;
  $('b-tip-send').disabled = t.busy && !t.msgs.length;
  $('f-tip').hidden = t.over;
}

// ---- the owner ----------------------------------------------------------------------------------

/** The owner's pane shows own channel `o`. */
export function owner(o) {
  if (own !== o) $('o-talks').replaceChildren();
  own = o;
  drawDesk();
}

const theirs = (list) => list.reduce((n, t) => n + t.msgs.filter((m) => !m.mine).length, 0);

/** New private messages for any own channel? */
function look() {
  const ch = h.engine();
  if (!ch) return;
  for (const o of h.owned()) {
    const was = desks.get(o.i) || { changes: 0, texts: 0 }, changes = ch.tip_changes(o.i);
    if (changes === was.changes) continue;
    const texts = theirs(JSON.parse(ch.tips(o.i)));
    desks.set(o.i, { changes, texts });
    if (texts > was.texts) {
      h.notify(L('A private message for a channel of yours'));
      if (own !== o || !h.paneOnScreen('v-own')) h.notice(`tip:${o.i}`, o.t, L('Private message'), () => { h.setTab('own'); h.openOwn(o.i); });
    }
  }
  if (own && h.paneOnScreen('v-own')) drawDesk();
}

/** The conversations of the channel on screen. A row stays the same element while its talk lasts:
 *  an answer is being typed in it. */
function drawDesk() {
  const box = $('o-talks'), list = JSON.parse(h.engine().tips(own.i)), i = own.i;
  $('o-talks-card').hidden = !list.length;
  $('o-talks-count').textContent = Ln(list.length, '{0} conversation', '{0} conversations');
  const rows = new Map([...box.children].map((el) => [el.dataset.id, el]));
  for (const [id, el] of rows) if (!list.some((t) => t.id === id)) el.remove();
  for (const t of list) {
    const el = rows.get(t.id) || deskRow(t.id, i);
    if (!el.isConnected) box.prepend(el);
    let mine = 0;
    const said = JSON.stringify([t.msgs.length, t.have]);
    if (el.dataset.said !== said) {
      el.dataset.said = said;
      el.querySelector('.log').replaceChildren(...t.msgs.map((m) => {
        const li = line(document.createElement('li'), m, m.mine ? (++mine <= t.have ? ' ✓✓' : ' ✓') : '');
        li.title = new Date(m.at * 1000).toLocaleString();
        return li;
      }));
    }
    const here = Date.now() / 1000 - t.seen < OPEN_S;
    el.querySelector('.there').textContent = here ? L('Their page is open: they will see an answer.') : L('Their page seems to be closed: an answer will probably not reach them.');
  }
}

function deskRow(id, i) {
  const el = document.createElement('div');
  el.className = 'talk';
  el.dataset.id = id;
  el.innerHTML = '<ol class="log"></ol><p class="there note"></p><form><textarea rows="2" maxlength="4096"></textarea><div class="actions"><button class="primary"></button><button type="button" class="ghost"></button></div></form>';
  const [answer, drop] = el.querySelectorAll('button'), field = el.querySelector('textarea');
  field.setAttribute('aria-label', L('Answer'));
  answer.textContent = L('Answer');
  drop.textContent = L('Delete conversation');
  el.querySelector('form').onsubmit = (e) => {
    e.preventDefault();
    const text = field.value.trim();
    if (!text) return;
    try {
      if (!h.engine().tip_reply(i, id, text)) return h.error(REASONS.E_TIP_ENOUGH);
    } catch (x) {
      return h.error(x?.message || x);
    }
    field.value = '';
    drawDesk();
  };
  drop.onclick = () => {
    if (!confirm(L('Delete this conversation? The other person is told that it is over.'))) return;
    h.engine().tip_close(i, id);
    drawDesk();
  };
  return el;
}
