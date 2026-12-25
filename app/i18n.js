// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright 2026 Anton (darkcite)
// The app's language (docs/P2P-CHAT.md §17.7). The English text is the key: what a language file
// lacks shows in English. Modules that import this one start after the language file is loaded.
// `tools/strings.py --check` finds texts no language file has, and texts that are not wrapped.
export const LANGS = { en: 'English', de: 'Deutsch', es: 'Español', fr: 'Français', ru: 'Русский' };
const KEY = 'ephem-lang';

function pick() {
  let chosen = null;
  try { chosen = localStorage.getItem(KEY); } catch { /* no storage: the browser's language */ }
  if (Object.hasOwn(LANGS, chosen || '')) return chosen;
  return navigator.languages.map((l) => l.slice(0, 2)).find((l) => Object.hasOwn(LANGS, l)) || 'en';
}
export const lang = pick();
/** Saves the choice; the page shows it after a reload. */
export const setLang = (l) => { try { localStorage.setItem(KEY, l); } catch { /* this tab only */ } };

// Never a reason not to start: without its file the app is in English.
const dict = lang === 'en' ? {} : await import(`./lang/${lang}.js`).then((m) => m.default, () => ({}));
const plural = new Intl.PluralRules(lang);
const fill = (s, args) => s.replace(/\{(\d)\}/g, (_, i) => args[i]);

/** L('text') or L`text ${value}`: the text in the app's language. */
export function L(text, ...args) {
  const key = typeof text === 'string' ? text : text.reduce((s, part, i) => `${s}{${i - 1}}${part}`);
  return fill(dict[key] ?? key, args);
}

/** The text for a number of things: {0} is the number. Languages list their forms in the order
 *  of `Intl.PluralRules` categories: one, few, many, other (those they have). */
const ORDER = ['zero', 'one', 'two', 'few', 'many', 'other'].filter((c) => plural.resolvedOptions().pluralCategories.includes(c));
export function Ln(n, one, many, ...args) {
  const forms = dict[`${one}|${many}`];
  return fill(forms ? forms[ORDER.indexOf(plural.select(n))] : n === 1 ? one : many, [n, ...args]);
}

// The page's own text. A text with elements inside it is one key, `Tap <0>Update</0> <1/>`, so a
// language can order its words; the elements themselves move, with their ids and state.
const INLINE = new Set(['A', 'B', 'BR', 'CODE', 'EM', 'I', 'KBD', 'SMALL', 'SPAN', 'STRONG']);
const ATTRS = ['title', 'placeholder', 'aria-label'];
const WORD = /[A-Za-z]{2}/;
const squash = (s) => s.replace(/\s+/g, ' ');

/** The key of what is inside `el`; its elements go to `nodes` in the order of their numbers. */
function keyOf(el, nodes) {
  let s = '';
  for (const n of el.childNodes) {
    if (n.nodeType === Node.TEXT_NODE) s += squash(n.data);
    else if (n.nodeType === Node.ELEMENT_NODE) {
      const i = nodes.push(n) - 1;
      const inner = INLINE.has(n.tagName) ? keyOf(n, nodes) : '';
      s += WORD.test(inner) ? `<${i}>${inner}</${i}>` : `<${i}/>`;
    }
  }
  return s;
}

function rebuild(el, text, nodes) {
  const stack = [el];
  const kids = new Map([[el, []]]);
  for (const [, open, close, empty, words] of text.matchAll(/<(\d+)>|<\/(\d+)>|<(\d+)\/>|([^<]+)/g)) {
    const into = kids.get(stack.at(-1));
    if (words) into.push(words);
    else if (empty) into.push(nodes[empty]);
    else if (close) stack.pop();
    else {
      into.push(nodes[open]);
      kids.set(nodes[open], []);
      stack.push(nodes[open]);
    }
  }
  for (const [node, list] of kids) node.replaceChildren(...list);
}

export function translate(root) {
  if (lang === 'en') return;
  for (const el of root.children) {
    for (const a of ATTRS) if (el.hasAttribute(a)) el.setAttribute(a, L(squash(el.getAttribute(a)).trim()));
    const own = [...el.childNodes].some((n) => n.nodeType === Node.TEXT_NODE && WORD.test(n.data));
    if (own) {
      const nodes = [];
      const text = dict[keyOf(el, nodes).trim()];
      if (text) rebuild(el, text, nodes);
    }
    translate(el);
    if (el.content) translate(el.content); // <template>
  }
}
