// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright 2026 Anton (darkcite)
// Names from people's own websites (docs/P2P-CHAT.md §27.3): `ephem:example.com` reads
// https://example.com/.well-known/ephem.json through Tor and shows the channels, boards and contact
// card its owner put there. Whoever controls the website vouches for them; nobody else is asked.
import { torEngine, torIsUp } from './channels.js';
import { L } from './i18n.js';
import { linksIn, linkTo } from './links.js';
import { rowButton } from './ui.js';

const FETCH_TRIES = 2;     // a Tor exit may fail once
const LINKS_MAX = 50;
const NAME = /^\s*ephem:\s*(?:https?:\/\/)?([^\s/?#]{1,253})\/?\s*$/i;
const plain = (s, max) => (typeof s === 'string' ? s.replace(/\p{C}/gu, ' ').trim().slice(0, max) : '');

const $ = (id) => document.getElementById(id);
let ctx = null;            // from app.js: showPane, setTab, error, download, open(link), addContact, cardName, card, own
let asked = 0;             // the lookup on screen: an older one is dropped

export function init(c) {
  ctx = c;
  $('b-site-new').onclick = showMaker;
  $('b-site-file').onclick = download;
  $('f-site-check').onsubmit = (e) => { e.preventDefault(); check(); };
}

/** The website a text names (`ephem:example.com`), as its ASCII host name; '' if it names none.
 *  Letters of other scripts become `xn--…`: a look-alike of a known name shows as one. */
export function siteIn(text) {
  const m = NAME.exec(text);
  return m ? host(m[1]) : '';
}

function host(text) {
  let u;
  try { u = new URL(`https://${text.trim().replace(/^ephem:\s*/i, '').replace(/^https?:\/\//i, '')}`); } catch { return ''; }
  const h = u.hostname;
  // A name with a dot, no port, user or address.
  return !u.port && !u.username && /^(?=.{4,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]*[a-z0-9]$/.test(h) ? h : '';
}

/** What `name`'s website lists: `{ title, card, links }`. */
async function lookup(name) {
  const { ch } = await torEngine(true);
  await torIsUp();
  const lab = globalThis.ephemTorLab?.site;
  const root = lab ? Uint8Array.from(atob(lab.root), (c) => c.charCodeAt(0)) : new Uint8Array();
  let text;
  for (let n = 1; ; n++) {
    try {
      text = await ch.site(name, lab?.host || '', root);
      break;
    } catch (e) {
      if (n === FETCH_TRIES || /^E_SITE/.test(e?.message || e)) throw e;
    }
  }
  let j;
  try { j = JSON.parse(text); } catch { throw new Error(L('its ephem.json is not valid.')); }
  if (j?.ephem !== 1) throw new Error(L('its ephem.json is not one this version of Ephem reads.'));
  const links = [];
  for (const e of Array.isArray(j.links) ? j.links.slice(0, LINKS_MAX) : []) {
    const l = typeof e?.link === 'string' && linksIn(e.link)[0];
    if (l && !links.some((x) => x.n === l.n)) links.push({ ...l, what: plain(e.what, 80) });
  }
  const card = typeof j.contact === 'string' && ctx.cardName(j.contact) !== undefined ? j.contact : '';
  return { title: plain(j.title, 80), card, links };
}

/** The page of a website's name: asks the website and shows what it lists. */
export async function openSite(name) {
  const n = ++asked;
  ctx.setTab('follow');
  ctx.showPane('v-site');
  $('site-title').textContent = name;
  $('site-state').textContent = L`Asking ${name} through Tor (it does not learn who asks)…`;
  $('site-links').replaceChildren();
  try {
    const s = await lookup(name);
    if (n === asked) show(name, s);
  } catch (e) {
    if (n === asked) $('site-state').textContent = why(name, e);
  }
}

function why(name, e) {
  const m = `${e?.message || e}`;
  if (/^E_SITE_404/.test(m)) return L`${name} has no Ephem page: its owner has not put an ephem.json there.`;
  return L`${name} could not be read: ${m.replace(/^E_SITE\w*: /, '')}`;
}

function show(name, { title, card, links }) {
  $('site-title').textContent = title || name;
  $('site-state').textContent = card || links.length
    ? L`Listed by whoever runs ${name}. Check that this is the address you meant.`
    : L`${name} has an Ephem page, but it lists nothing.`;
  const row = (head, sub, open) => {
    const li = document.createElement('li');
    li.innerHTML = '<span class="grow"><b></b><span class="sub"></span></span>';
    li.querySelector('b').textContent = head;
    li.querySelector('.sub').textContent = sub;
    rowButton(li, open);
    return li;
  };
  const rows = links.map((l) => row(`${l.board ? '▦ ' : ''}${l.what || `…${l.n.slice(-6)}`}`, l.board ? L('board') : L('channel'), () => ctx.open(l)));
  if (card) rows.unshift(row(plain(ctx.cardName(card), 80) || name, L('contact card'), () => ctx.addContact(card)));
  $('site-links').replaceChildren(...rows);
}

// ---- the owner's side: the file for their website ---------------------------------------------

function showMaker() {
  ctx.setTab('own');
  ctx.showPane('v-own-site');
  $('site-check-state').textContent = '';
  const card = ctx.card();
  const own = ctx.own();
  const pick = (what, value, on) => {
    const label = document.createElement('label');
    label.className = 'row';
    const box = document.createElement('input');
    box.type = 'checkbox';
    box.checked = on;
    box.value = value;
    label.append(box, ` ${what}`);
    return label;
  };
  $('site-picks').replaceChildren(
    ...own.map((l) => pick(`${l.board ? '▦ ' : ''}${l.t}`, linkTo(l), true)),
    ...(card ? [pick(L('My contact card (anyone can then ask to chat with me)'), card, false)] : []),
  );
  $('site-none').hidden = !!(own.length || card);
  $('b-site-file').disabled = !(own.length || card);
}

function download() {
  const out = { ephem: 1, title: $('i-site-title').value.trim(), links: [] };
  for (const box of $('site-picks').querySelectorAll('input:checked')) {
    if (linksIn(box.value).length) out.links.push({ what: box.parentElement.textContent.replace(/^ (▦ )?/, ''), link: box.value });
    else out.contact = box.value;
  }
  ctx.download(new TextEncoder().encode(`${JSON.stringify(out, null, 2)}\n`), 'ephem.json');
}

/** Whether the owner's website serves the file, seen as a visitor sees it. */
async function check() {
  const name = host($('i-site-name').value);
  const say = $('site-check-state');
  if (!name) return void (say.textContent = L('Enter your website\'s name, like example.com.'));
  $('b-site-check').disabled = true;
  say.textContent = L`Asking ${name} through Tor (it does not learn who asks)…`;
  try {
    const s = await lookup(name);
    say.textContent = L`It works: people who enter ephem:${name} find ${s.links.length + (s.card ? 1 : 0)} of your entries.`;
  } catch (e) {
    say.textContent = why(name, e);
  } finally {
    $('b-site-check').disabled = false;
  }
}
