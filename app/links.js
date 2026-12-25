// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright 2026 Anton (darkcite)
// Links to channels and boards: `tor.html#c=<name>&o=<onion>[,<mirror>…]` and
// `tor.html#B=<name>&o=<onion>[&m=<mirror>,…]`. Written, found in text, and shown as buttons.
// A channel whose posts recommend channels and boards this way is a list others can follow
// (docs/P2P-CHAT.md §27.1): there is no list of ours.
import { L } from './i18n.js';

const ONION = '[a-z2-7]{56}\\.onion';
const LINK = new RegExp(`(?:https?://[^\\s#]{1,200})?#([cB])=(k51[a-z0-9]{40,70})&o=(${ONION}(?:,${ONION})*)(?:&m=(${ONION}(?:,${ONION})*))?`, 'g');

/** The link to `{ board, n: name, o: onions }`, on this site. */
export function linkTo({ board, n, o }) {
  const [first, ...rest] = o;
  const base = new URL('tor.html', location.href).href.split('#')[0];
  if (!board) return `${base}#c=${n}&o=${o.join(',')}`;
  return `${base}#B=${n}&o=${first}${rest.length ? `&m=${rest.join(',')}` : ''}`;
}

/** The links in `text`, in order: `[{ board, n, o, what, at, end }]`; `what`: the line of text
 *  before the link, how its author describes it. */
export function linksIn(text) {
  let from = 0;
  return [...text.matchAll(LINK)].map((m) => {
    const line = text.slice(from, m.index).split('\n').map((l) => l.trim()).filter(Boolean).at(-1) || '';
    from = m.index + m[0].length;
    return { board: m[1] === 'B', n: m[2], o: [...new Set([...m[3].split(','), ...(m[4]?.split(',') || [])])].slice(0, 9), what: line.slice(0, 80), at: m.index, end: from };
  });
}

/** `text` into `el`, its links as buttons that call `open(link)`. */
export function textWithLinks(el, text, open) {
  let from = 0;
  for (const l of linksIn(text)) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'chlink';
    b.textContent = `${l.board ? L('▦ Open board') : L('Open channel')} …${l.n.slice(-6)}`;
    b.onclick = () => open(l);
    el.append(text.slice(from, l.at), b);
    from = l.end;
  }
  el.append(text.slice(from));
}
