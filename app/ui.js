// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright 2026 Anton (darkcite)
// Small helpers shared by the page's modules.

/** A row's avatar: the name's first letter on a colour from the name (an identicon, not an
 *  identity: the safety code is what proves who someone is). */
export function avatar(li, name) {
  const a = li.querySelector('.dot');
  let h = 0;
  for (const ch of name) h = (h * 31 + ch.codePointAt(0)) >>> 0;
  a.className = 'dot avatar';
  a.textContent = [...name.replace(/^anon_/, '')][0]?.toUpperCase() || '?';
  a.style.setProperty('--hue', String(h % 360));
}

/** Makes a list row a button for everyone: tap, Enter or Space (controls inside keep theirs). */
export function rowButton(li, open) {
  li.tabIndex = 0;
  li.setAttribute('role', 'button');
  li.onclick = open;
  li.onkeydown = (e) => {
    if (e.target !== li || (e.key !== 'Enter' && e.key !== ' ')) return;
    e.preventDefault();
    open();
  };
}

/** What the page's build says under `name` (tools/stamp.py). */
export const metaOf = (name) => document.querySelector(`meta[name="${name}"]`)?.content;

/** A Worker's script, fetched with the SHA-384 this build pinned under `meta` and started from a
 *  blob: URL: it then runs under the page's CSP (BF-6). No pin, no Worker. */
const workerUrls = new Map();
export function workerUrl(file, meta) {
  if (!workerUrls.has(file)) {
    workerUrls.set(file, (async () => {
      const integrity = metaOf(meta);
      if (!integrity) throw new Error(`${file}: this build carries no integrity for it`);
      const res = await fetch(new URL(`./${file}`, import.meta.url), { integrity });
      return URL.createObjectURL(new Blob([await res.arrayBuffer()], { type: 'text/javascript' }));
    })());
  }
  return workerUrls.get(file);
}
