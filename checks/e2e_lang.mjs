// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright 2026 Anton (darkcite)
// The app in each of its languages (docs/P2P-CHAT.md §17.7): picked from the browser, changed in
// Settings, kept offline and through an update; no English left on the screens; nothing wider than a phone; two people
// with different languages chat; without its language file the app is in English and works.
//
// Usage: node checks/e2e_lang.mjs   (tools/strings.py --check covers every text of every file)
import { check, connect, finish, launch, msgWith, openCode, problems, serve, toAdd, toHome, toSettings, watch } from './e2e_lib.mjs';

const LOCALE = { de: 'de-DE', es: 'es-MX', fr: 'fr-FR', ru: 'ru-RU' };
const PHONE = { viewport: { width: 360, height: 740 }, isMobile: true, hasTouch: true };
let next = false; // a later build is deployed
const srv = await serve((p, text) => (next && p === '/app/sw.js' ? text().replace(/const VERSION = '[^']+'/, "const VERSION = 'v2test'") : null));
const base = `http://127.0.0.1:${srv.address().port}/app/`;
const browser = await launch();

async function open(who, options, page = '') {
  const ctx = await browser.newContext({ serviceWorkers: 'block', ...options });
  const p = await ctx.newPage();
  p.setDefaultTimeout(15_000);
  watch(p, who);
  p.on('dialog', (d) => d.accept().catch(() => {}));
  await p.goto(base + page);
  return p;
}
const shown = (p, sel) => p.$eval(sel, (e) => e.textContent.trim());

/** Texts and attributes of the page that are the same as in the English page. */
const texts = (p) => p.evaluate(() => {
  const out = [];
  const walk = (root) => {
    for (const n of root.childNodes) {
      if (n.nodeType === Node.TEXT_NODE && n.data.trim() && !n.parentNode.closest?.('script, noscript, pre, code, #s-lang')) out.push(n.data.replace(/\s+/g, ' ').trim());
      if (n.nodeType !== Node.ELEMENT_NODE) continue;
      for (const a of ['title', 'aria-label', 'placeholder']) if (n.getAttribute(a)) out.push(n.getAttribute(a));
      walk(n.content || n);
    }
  };
  walk(document.body);
  return out;
});
/** What sticks out of the screen, or is cut off in a button. */
const wide = (p) => p.evaluate(() => {
  const out = document.documentElement.scrollWidth > innerWidth ? [`page ${document.documentElement.scrollWidth}px`] : [];
  for (const e of document.querySelectorAll('button, a, select, h2, label, p, .tabs, .bar')) {
    const b = e.getBoundingClientRect();
    if (b.width && (b.right > innerWidth + 1 || b.left < -1)) out.push(`${e.id || e.className || e.tagName}: ${Math.round(b.left)}–${Math.round(b.right)}`);
    else if (b.width && e.tagName === 'BUTTON' && e.scrollWidth > e.clientWidth + 1) out.push(`${e.id || e.textContent}: cut off`);
  }
  return out;
});

try {
  const en = await open('en', {});
  await toHome(en);
  const english = new Set((await texts(en)).filter((t) => /[a-z]{3,} [a-z]{2,}/.test(t) && !/^Build /.test(t)));
  check('English page read for comparison', english.size > 150, `${english.size} texts`);

  await Promise.all(Object.entries(LOCALE).map(async ([code, locale]) => {
    const p = await open(code, { locale, ...PHONE });
    await toHome(p);
    const [picked, html] = await p.evaluate(() => [document.querySelector('#s-lang').value, document.documentElement.lang]);
    check(`${code}: chosen from the browser's languages`, picked === code && html === code, `${picked}, ${html}`);
    // Names and examples are the same in every language; sentences are not.
    const left = (await texts(p)).filter((t) => english.has(t));
    check(`${code}: no English sentence is left on the page`, !left.length, left.slice(0, 6).join(' | '));
    const over = [];
    const look = async (where) => over.push(...(await wide(p)).map((w) => `${where} ${w}`));
    await look('home');
    await p.screenshot({ path: `out/lang-${code}-home.png` });
    await openCode(p);
    await look('code');
    await p.click('#b-code-close');
    await toAdd(p);
    await look('add');
    await toSettings(p);
    await look('settings');
    await p.screenshot({ path: `out/lang-${code}-settings.png`, fullPage: true });
    check(`${code}: fits a phone screen`, !over.length, over.slice(0, 6).join(' | '));
    // The guide in the same language: it opens, and fits a phone screen with every link leading somewhere.
    const [g] = await Promise.all([p.context().waitForEvent('page'), p.click('#about a[href*="guide"]')]);
    watch(g, `${code} guide`);
    await g.waitForLoadState();
    const guide = await g.evaluate(() => ({
      lang: document.documentElement.lang,
      out: [...(document.documentElement.scrollWidth > innerWidth ? [`${document.documentElement.scrollWidth}px wide`] : []),
        ...[...document.querySelectorAll('a[href^="#"]')].filter((a) => !document.getElementById(a.hash.slice(1))).map((a) => a.hash)],
    }));
    check(`${code}: the user guide in the same language`, g.url().endsWith(`/guide.${code}.html`) && guide.lang === code && !guide.out.length, `${g.url()} ${guide.lang} ${guide.out}`);
    await g.screenshot({ path: `out/guide-${code}.png`, fullPage: true });
    await g.close();
    await p.setViewportSize({ width: 1000, height: 700 });
    const [tabs, side] = await p.evaluate(() => ['#tab-settings', '#side'].map((s) => document.querySelector(s).getBoundingClientRect().right));
    check(`${code}: the tabs fit the side panel`, tabs <= side && !(await wide(p)).length, `${tabs} of ${side}`);
    await p.context().close();
  }));

  // Change it in Settings; it stays after a reload.
  await toSettings(en);
  await Promise.all([en.waitForEvent('load'), en.selectOption('#s-lang', 'ru')]);
  await toSettings(en);
  check('Settings → Language: Russian', /[а-я]/.test(await shown(en, '#tab-settings')), await shown(en, '#tab-settings'));
  await en.reload();
  await toSettings(en);
  check('the choice is kept', await en.inputValue('#s-lang') === 'ru');

  // A Russian and a German page chat: each shows its own language, the text arrives as written.
  const de = await open('de', { locale: 'de-DE' });
  await connect(en, de);
  await Promise.all([en, de].map((p) => p.waitForSelector('#v-chat:not([hidden])')));
  await en.fill('#t-msg', 'Hello {0} <1>x</1>, привет');
  await en.press('#t-msg', 'Enter');
  await msgWith(de, 'them', 'Hello {0} <1>x</1>, привет').waitFor();
  check('two languages chat; a message is never translated or parsed', true);
  const [r, d] = await Promise.all([en, de].map((p) => p.$eval('#log li.sys', (li) => li.textContent)));
  check('each side reads its own language in the chat', /[а-я]/.test(r) && !/[а-я]/.test(d) && !/Connected directly/.test(d), `${r} / ${d}`);
  await Promise.all([en.context().close(), de.context().close()]);

  // The language file is missing (a deploy between two versions): English, and everything works.
  const no = await browser.newContext({ locale: 'fr-FR', serviceWorkers: 'block' });
  await no.route('**/lang/fr.js', (route) => route.abort());
  const n = await no.newPage();
  await n.goto(base);
  await toHome(n);
  await n.click('#b-invite');
  await n.waitForFunction(() => document.querySelector('#v-code .link')?.value.includes('#i='));
  check('without its file the app starts in English', (await shown(n, '#tab-settings')) === 'Settings');
  await no.close();

  // Offline: the service worker keeps the languages this device has shown.
  const off = await browser.newContext({ locale: 'es-ES' });
  const o = await off.newPage();
  await o.goto(base);
  await toHome(o);
  await o.evaluate(() => navigator.serviceWorker.ready);
  await o.waitForFunction(() => navigator.serviceWorker.controller);
  const word = await shown(o, '#tab-settings');
  await o.reload(); // through the worker: it stores the file now
  await toHome(o);
  await off.setOffline(true);
  await o.reload();
  await toHome(o);
  check('offline: still in Spanish', (await shown(o, '#tab-settings')) === word && word !== 'Settings', word);
  await off.setOffline(false);
  next = true;
  await o.reload();
  await o.waitForFunction(() => !document.getElementById('update').hidden);
  await Promise.all([o.waitForEvent('load'), o.click('#b-update')]);
  await toHome(o);
  const kept = await o.evaluate(async () => {
    const c = await caches.open('ephem-v2test');
    return (await c.keys()).map((r) => r.url.split('/app/')[1]).filter((f) => f.startsWith('lang/')).join();
  });
  check('an update brings the language along, and only that one', kept === 'lang/es.js', kept);

  // The Tor page has the same texts.
  const t = await open('tor', { locale: 'ru-RU' }, 'tor.html');
  check('Tor mode too', /[а-я]/.test(await shown(t, '#tab-settings')) && await t.getAttribute('html', 'lang') === 'ru');
  check('no page errors or CSP violations', problems.length === 0, problems.join(' | '));
} catch (e) {
  check('completed', false, e.stack);
}
await browser.close();
srv.close();
finish();
