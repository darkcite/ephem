// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright 2026 Anton (darkcite)
// Direct mode, every control outside a chat: tabs, header, "Got a code?" sheet, New pane, the
// scanner, settings, About, list search, the 16-chat limit, links, update bar, keyboard; the
// channel and board tabs without a network. It starts with an inventory: every control in
// app/index.html must be claimed by one of the e2e_ui_direct_* scripts or by the Tor list below,
// so a new control without a test fails here.
//
// Usage: node checks/e2e_ui_direct_shell.mjs   (build first with ./build.sh)
import * as fs from 'node:fs';
import * as path from 'node:path';
import { check, finish, launch, openCode, ROOT, toAdd, toChats, toHome, toSettings } from './e2e_lib.mjs';
import { clean, copied, errText, film, holds, row, setup, skew, step, textIs } from './e2e_ui_direct_lib.mjs';

// ---- inventory -------------------------------------------------------------------------------
const by = (where, ids) => ids.trim().split(/\s+/).map((id) => [id, where]);
const COVER = new Map([
  ...by('shell', `b-update b-update-later b-back a:brand a:b-tor b-code t-code b-apply b-scan b-code-close b-scan-cancel
    tab-chats tab-follow tab-own tab-settings b-new i-people b-invite b-go-add b-room b-scan-card a:bigmode go:identity-card go:settings go:language go:about go:erase b-erase
    t-stun t-relay t-relay-user t-relay-pass s-lang s-ttl c-notify c-online c-hud b-disp-copy summary:perf summary:disp a:guide a:license a:source
    b-follow-new b-own-new b-board-new t-channel b-channel-open b-channel-scan b-card-save b-ch-separate b-cancel`),
  ...by('chat', `b-sas-ok b-sas-bad s-chat-ttl b-info b-leave c-addr b-restart b-composing-x t-msg b-send c-read c-typing b-again`),
  ...by('net', `s-privacy c-v6 .link .copy .share .drop-v6 t-answer b-answer b-scan-answer b-drop b-resume b-scan-resume t-resume b-resume-apply`),
  ...by('id', `b-undo b-share-card t-card i-card-name b-add-card s-card-ttl p-name b-p-go b-p-verify b-p-remove b-backup i-nick b-id-save b-id-load
    b-id-receive b-id-temp b-card-reset i-label i-pass i-pass2 c-remember b-id-do-save t-keytext i-file t-keyin i-pass-in c-remember-in b-id-do-load
    b-save-contact b-xfer-ok b-xfer-bad i-xfer-pass c-xfer-remember b-xfer-unlock b-xfer-keep b-xfer-remove`),
  ...by('files', `b-attach i-files c-original c-photos b-viewer-x`),
  ...by('voice', `b-voice b-rec-send b-rec-keep b-rec-drop`),
  ...by('call', `b-call b-call-video b-call-answer b-call-answer-video b-call-mic b-call-cam b-call-flip b-call-size b-call-end`),
  ...by('room', `b-room-invite b-room-observer t-room-answer b-room-answer b-scan-room b-room-connect b-room-decline`),
  // e2e_wake.mjs and tor-lab/e2e_tor_wake.mjs
  ...by('wake', `c-wake c-wake-name b-wake-test b-wake`),
  ...by('tor-lab/e2e_tor_mail', `c-mail`),
  ...by('intro', `b-intro b-intro-x b-intro-yes b-intro-no`),
  ...by('lock', `b-lock i-unlock submit:f-unlock b-forgot s-lock i-lock i-lock2 b-lock-set b-lock-off i-panic i-panic2 b-panic-set b-panic-off`),
  ...by('tor-lab/e2e_tor_tips', `b-tip t-tip b-tip-send b-tip-end o-tips`),
  ...by('ring', `c-ring b-ring-yes b-ring-no`),
  ...by('tor-lab/e2e_tor_find', `i-find b-find b-find-rest o-find bo-find`),
  ...by('tor-lab/e2e_tor_where', `o-where bo-where`),
  // Shown only in Tor mode, or only once a channel or board was reached through Tor.
  ...by('tor', `go:devices c-home c-other a:mode-back a:tor.html c-reach b-continue-tor b-slow-tor b-resume-tor r-br-auto r-br-custom t-bridges c-br-fallback b-br-apply b-br-share br-link b-redial b-card-accept b-card-decline
    b-follow b-unfollow b-refresh b-mirror b-unmirror b-kubo b-gateway b-gateway-go b-dl-car b-dl-record
    i-ch-file i-ch-pass b-signin i-title i-about c-understood b-create i-import bn-title bn-about bn-rules bn-understood b-board-create
    b-ba-host b-ba-continue bo-link b-bo-copy b-bo-open b-bo-undo bo-from b-bo-from summary:modlog bo-sub bo-body b-bo-post b-bo-new summary:bo-settings
    bs-paused bs-threads_closed bs-trips_only bs-approved_only bs-premod bs-panic_trips bo-eff-reply bo-eff-thread b-bo-efforts bo-mirrors b-bo-mirrors
    bo-see b-bo-see bo-filters bo-filters-hold b-bo-filters bd-help bo-ipfs b-r-copy r-link b-bd-copy bd-link summary:o-rec rec-pick rec-link rec-what b-rec summary:bd-rules-box b-bd-fresh b-bd-follow b-bd-unfollow b-bd-refresh b-bd-catalog b-bd-mirror b-bd-unmirror bd-mirror-ipfs b-bd-new
    bd-sort bd-search bd-sub bd-body bd-sage bd-trip b-bd-post b-takeover o-link b-copy b-export b-publish i-mirrors b-mirrors t-post b-post
    summary:own-diag
    b-suggested-hide b-site-new i-site-title b-site-file i-site-name b-site-check`),
]);
const inventory = (p) => p.evaluate(() => {
  const roots = [document, ...[...document.querySelectorAll('template')].map((t) => t.content)];
  const key = (e) => {
    if (e.id && e.tagName !== 'A') return e.id;
    if (e.dataset.go) return `go:${e.dataset.go}`;
    if (e.tagName === 'SUMMARY') return `summary:${e.parentElement.id || (e.nextElementSibling?.id === 'bo-modlog' ? 'modlog' : '?')}`;
    if (e.tagName === 'A') {
      const h = e.getAttribute('href');
      return `a:${e.id || (e.classList.contains('brand') ? 'brand' : e.classList.contains('bigmode') ? 'bigmode' : h === './' ? 'mode-back' : /guide/.test(h) ? 'guide' : /polyform/.test(h) ? 'license' : /github/.test(h) ? 'source' : h)}`;
    }
    for (const c of ['copy', 'share', 'drop-v6', 'link']) if (e.classList.contains(c)) return `.${c}`;
    if (e.type === 'submit') return `submit:${e.form?.id || e.closest('form')?.id}`;
    return `?${e.outerHTML.slice(0, 60)}`;
  };
  return roots.flatMap((r) => [...r.querySelectorAll('button, a[href], select, input, textarea, summary, [data-go]')])
    .filter((e) => !e.closest('#contacts-note, #slots')) // made by app.js (tested in e2e_ui_direct_id.mjs)
    .map(key);
});

let swVersion = '';
const T = await setup({ rewrite: (p, read) => (swVersion && p.endsWith('/sw.js') ? read().replace(/^const VERSION = .*;$/m, `const VERSION = '${swVersion}';`) : null) });
try {
  const p = await T.open('shell', { permissions: ['notifications'] });

  await step('inventory', async () => {
    const all = [...new Set(await inventory(p))];
    const missing = all.filter((k) => !COVER.has(k));
    const stale = [...COVER.keys()].filter((k) => !all.includes(k));
    row('inventory', `${all.length} controls in app/index.html`, 'each is claimed by a test', !missing.length && !stale.length, `missing: ${missing.join(', ') || 'none'}; stale: ${stale.join(', ') || 'none'}`);
    const src = fs.readFileSync(path.join(ROOT, 'app/app.js'), 'utf8');
    const made = [...src.matchAll(/createElement\('(button|input|select|textarea|a)'\)/g)].length;
    row('inventory', 'controls created by app.js', '9 places: whom to introduce, message menu, picker, member Remove, slot Sign in / passphrase / Forget, contact note, download link', made === 9, String(made));
  });

  // ---- tabs, header ----
  await step('tabs', async () => {
    for (const [tab, list] of [['settings', 'list-settings'], ['chats', 'list-chats']]) {
      await p.click(`#tab-${tab}`);
      const s = await p.evaluate((l) => ({ sel: document.querySelector('[role=tab][aria-selected=true]').dataset.tab, list: !document.getElementById(l).hidden, others: document.querySelectorAll('.list:not([hidden])').length, view: [...document.querySelectorAll('#pane > .view:not([hidden])')].map((v) => v.id).join() }), list);
      row(`tab-${tab}`, 'click', `${tab} list and its pane`, s.sel === tab && s.list && s.others === 1 && s.view === (tab === 'settings' ? 'v-settings' : 'v-start'), JSON.stringify(s));
    }
    await p.click('#tab-settings');
    for (const [go, sel] of [['about', '#about'], ['settings', '#settings'], ['language', '#language'], ['identity-card', '#identity-card']]) {
      await p.click(`#list-settings [data-go=${go}]`);
      await p.waitForTimeout(150);
      const seen = await p.$eval(sel, (e) => { const r = e.getBoundingClientRect(); return r.top < innerHeight && r.bottom > 60; });
      row(`go:${go}`, 'click in the settings list', 'that section scrolls into view', seen);
    }
    await toChats(p);
  });

  // ---- links ----
  await step('links', async () => {
    await p.click('#tab-settings');
    const href = (s) => p.getAttribute(s, 'href');
    row('a:b-tor', 'href', 'tor.html', (await href('#b-tor')) === 'tor.html');
    row('a:bigmode', 'href, shown in direct mode', 'tor.html', (await href('.bigmode')) === 'tor.html' && await p.isVisible('.bigmode'));
    const [g] = await Promise.all([p.context().waitForEvent('page'), p.click('#about a[href="../guide.html"]')]);
    await g.waitForLoadState();
    row('a:guide', 'click', 'the guide opens in a new tab', /guide\.html$/.test(g.url()) && /Ephem/i.test(await g.title()), `${g.url().replace(T.base, '')} “${await g.title()}”`);
    await g.close();
    row('a:license', 'href', 'the PolyForm licence', /polyformproject\.org\/licenses\/noncommercial\/1\.0\.0/.test(await href('#about a[href*=polyform]')));
    row('a:source', 'href', 'the repository', /github\.com\/darkcite\/ephem/.test(await href('#about a[href*=github]')));
    const q = await T.open('link');
    await q.click('#b-tor');
    await q.waitForURL(/tor\.html$/);
    row('a:b-tor', 'click with no chat open', 'Tor mode loads, no question', (await q.getAttribute('html', 'data-mode')) === 'tor' && !q.asked.length, q.url().replace(T.base, ''));
    await q.waitForSelector('#v-start:not([hidden])', { timeout: 30_000 });
    await q.click('#tab-settings');
    await q.click('a.mode-switch[href="./"]');
    await q.waitForURL(/app\/$/);
    row('a:mode-back', 'click in Tor mode, no chat open', 'direct mode loads', (await q.getAttribute('html', 'data-mode')) !== 'tor');
    await q.waitForSelector('#v-start:not([hidden])');
    await q.click('a.brand');
    await q.waitForURL((u) => !/app/.test(u.pathname));
    row('a:brand', 'click with no chat open', 'the landing page', true, q.url().replace(/^http:..[^/]+/, ''));
    await q.close();
  });

  // ---- "Got a code?" ----
  await step('code sheet', async () => {
    await toChats(p);
    await p.click('#b-code');
    row('b-code', 'click', 'the sheet opens, focus in its field', await p.isVisible('#code-sheet') && await p.evaluate(() => document.activeElement.id === 't-code'));
    await p.click('#b-code-close');
    row('b-code-close', 'click', 'the sheet closes', await p.isHidden('#code-sheet'));
    await p.click('#b-code');
    await p.mouse.click(5, 500);
    row('b-code', 'click beside the sheet', 'the sheet closes', await p.isHidden('#code-sheet'));
    await p.click('#b-code');
    await p.keyboard.press('Escape');
    row('b-code', 'Escape', 'the sheet closes', await p.isHidden('#code-sheet'));
    for (const [what, text, re] of [
      ['garbage', 'hello world', /not a valid Ephem code/], ['a damaged invite link', `${T.base}#i=AAAA`, /not a valid Ephem code/],
      ['another site\'s link', 'https://example.org/', /not a valid Ephem code/], ['HTML', '<img src=x onerror=alert(1)>', /not a valid Ephem code/],
      ['a damaged contact card', `${T.base}#k=AAAA`, /not a valid Ephem code/], ['a damaged answer', `${T.base}#a=AAAA`, /not a valid Ephem code/],
    ]) {
      await openCode(p);
      await p.fill('#t-code', text);
      await p.click('#b-apply');
      const e = await textIs(p, '#error', re, 3000);
      row('b-apply', what, 'refused with a reason; no chat is made', re.test(e) && await p.isVisible('#error') && await p.locator('#chats li').count() === 0, e);
      await p.click('#error');
    }
    row('error', 'click', 'the message goes away', await p.isHidden('#error'));
    await openCode(p);
    await p.fill('#t-code', '   ');
    await p.click('#b-apply');
    row('b-apply', 'empty field', 'nothing happens, the sheet stays', await p.isVisible('#code-sheet') && !(await errText(p)));
    await p.click('#b-code-close');
  });

  // ---- scanner ----
  await step('scanner', async () => {
    await openCode(p);
    await p.click('#b-scan');
    row('b-scan', 'click', 'the sheet closes, the camera view opens', await holds(p, () => /Looking for a code/.test(document.querySelector('#scan-status').textContent)) && await p.isHidden('#code-sheet') && await p.isVisible('#scanner'), await p.textContent('#scan-status'));
    await p.click('#b-scan-cancel');
    row('b-scan-cancel', 'click', 'the camera view closes, the camera stops', await p.isHidden('#scanner') && await p.evaluate(() => globalThis.__stream.getTracks().every((t) => t.readyState === 'ended')));
    await p.evaluate(() => { globalThis.__cameraOff = true; });
    await openCode(p);
    await p.click('#b-scan');
    row('b-scan', 'no camera', 'says so', /camera is not available/.test(await textIs(p, '#error', /camera/)) && await p.isHidden('#scanner'), await errText(p));
    await p.evaluate(() => { globalThis.__cameraOff = false; });
    // A QR code that is no contact card, in "Scan card".
    await toHome(p);
    await p.click('#b-invite');
    await p.waitForFunction(() => document.querySelector('#v-code .link')?.value.includes('#i='), null, { timeout: 20_000 });
    const q = await T.open('scan');
    await toAdd(q);
    await q.click('#b-scan-card');
    await film(q, p, '#v-code');
    row('b-scan-card', 'an invite instead of a card', 'refused: not a contact card', /not a contact card/.test(await textIs(q, '#error', /card/, 15_000)), await errText(q));
    await q.close();
    await p.click('#b-cancel');
    row('b-cancel', 'click on the invite', 'back to New; the chat row is gone', await p.isVisible('#v-start') && await p.locator('#chats li').count() === 0);
  });

  // ---- code lifetime ----
  await step('code lifetime', async () => {
    for (const [v, re] of [['300', /in (5:00|4:5\d)/], ['900', /in (15:00|14:5\d)/], ['1800', /in (30:00|29:5\d)/]]) {
      await toSettings(p);
      await p.selectOption('#s-ttl', v);
      await toHome(p);
      await p.click('#b-invite');
      const t = await textIs(p, '#expiry', re, 15_000);
      row('s-ttl', `${v / 60} minutes, then Create invite`, 'the countdown starts there', re.test(t), t);
      if (v === '1800') {
        await skew(p, 1_801_000);
        await p.waitForSelector('#v-note:not([hidden])');
        row('s-ttl', 'the invite expires while shown', 'the page says that the code has expired', /expired/i.test(await p.textContent('#note-text')), `${await p.textContent('#note-title')}: ${await p.textContent('#note-text')}`);
        await skew(p, 0);
        await p.click('#b-again');
        continue;
      }
      await p.click('#b-cancel');
    }
    await toSettings(p);
    await p.selectOption('#s-ttl', '300');
  });

  // ---- the language (every language: e2e_lang.mjs) ----
  await step('language', async () => {
    for (const [l, word] of [['de', 'Einstellungen'], ['en', 'Settings']]) {
      await toSettings(p);
      await Promise.all([p.waitForEvent('load'), p.selectOption('#s-lang', l)]);
      await p.waitForSelector('#v-start:not([hidden])');
      row('s-lang', l, 'the page reloads in that language', (await p.textContent('#tab-settings')) === word, await p.textContent('#tab-settings'));
    }
  });
  // ---- settings kept on the device ----
  await step('settings', async () => {
    await toSettings(p);
    await p.click('#perf summary');
    row('summary:perf', 'open', 'a readout refreshed each second', /CPU \(main\)[\s\S]*wasm \(app\)/.test(await textIs(p, '#perf-text', /wasm \(app\)/)));
    await p.check('#c-hud');
    row('c-hud', 'on', 'the overlay appears', /CPU ~\d+%/.test(await textIs(p, '#hud', /CPU/)) && await p.isVisible('#hud'), await p.textContent('#hud'));
    await p.click('#disp summary');
    row('summary:disp', 'open', 'the screen numbers', /visualViewport[\s\S]*safe area/.test(await textIs(p, '#disp-text', /safe area/)));
    await p.click('#b-disp-copy');
    row('b-disp-copy', 'click', 'the same text on the clipboard', (await copied(p)) === await p.textContent('#disp-text'));
    await p.check('#c-notify');
    row('c-notify', 'on (permission granted)', 'stays on and is remembered', await holds(p, () => localStorage.getItem('ephem-notify') === '1') && await p.isChecked('#c-notify'));
    await p.check('#c-online');
    row('c-online', 'on', 'remembered', await p.evaluate(() => localStorage.getItem('ephem-notify-online') === '1'));
    const stun = async (t) => { await p.fill('#t-stun', t); await p.dispatchEvent('#t-stun', 'change'); return p.textContent('#stun-state'); };
    for (const bad of ['turn:relay.example:3478', 'nonsense', 'stun:a,stun:b,stun:c,stun:d,stun:e', 'stun:', 'http://example.org']) {
      const t = await stun(bad);
      row('t-stun', bad, 'refused, not stored', /Not used/.test(t) && await p.evaluate(() => localStorage.getItem('ephem-stun')) === null, t);
    }
    const relay = async (url, user, pass) => {
      for (const [id, v] of [['t-relay', url], ['t-relay-user', user], ['t-relay-pass', pass]]) {
        await p.evaluate(([i, x]) => { document.getElementById(i).value = x; }, [id, v]);
        await p.dispatchEvent(`#${id}`, 'change');
      }
      return p.textContent('#relay-state');
    };
    const stored = () => p.evaluate(() => localStorage.getItem('ephem-relay'));
    row('t-relay', 'empty', 'no name and password asked for', await p.isHidden('#relay-login') && await relay('', '', '') === '');
    for (const [url, user, pass] of [['turn:relay.example:3478', '', ''], ['turn:relay.example:3478', 'me', ''], ['stun:relay.example:3478', 'me', 'pw'], ['http://relay.example', 'me', 'pw'], ['nonsense', 'me', 'pw']]) {
      const t = await relay(url, user, pass);
      row('t-relay t-relay-user t-relay-pass', `${url} ${user} ${pass}`, 'refused, not stored', /Not used yet/.test(t) && await stored() === null, t);
    }
    const t3 = await relay('turn:relay.example:3478', 'me', 'pw');
    row('t-relay t-relay-user t-relay-pass', 'a server with its login', 'used and stored', /go through this server/.test(t3) && /relay\.example/.test(await stored()) && await p.isVisible('#relay-login'), t3);
    const t2 = await stun('stun:one.example:3478, stun:two.example');
    row('t-stun', 'two servers', 'used and stored', /these 2 STUN servers/.test(t2), t2);
    await p.reload();
    await p.waitForSelector('#v-start:not([hidden])');
    await toSettings(p);
    const kept = await p.evaluate(() => ({ hud: document.querySelector('#c-hud').checked, notify: document.querySelector('#c-notify').checked, online: document.querySelector('#c-online').checked, stun: document.querySelector('#t-stun').value, state: document.querySelector('#stun-state').textContent }));
    row('c-hud c-notify c-online t-stun', 'reload', 'all four kept', kept.hud && kept.notify && kept.online && /two\.example/.test(kept.stun) && /these 2/.test(kept.state), JSON.stringify(kept));
    row('t-relay t-relay-user t-relay-pass', 'reload', 'kept', await p.inputValue('#t-relay') === 'turn:relay.example:3478' && await p.inputValue('#t-relay-pass') === 'pw' && /go through this server/.test(await p.textContent('#relay-state')));
    row('t-relay', 'damaged later', 'no longer used, and forgotten', /Not used yet/.test(await relay('turn:', 'me', 'pw')) && await stored() === null);
    row('t-relay', 'emptied', 'nothing stored', await relay('', '', '') === '' && await stored() === null && await p.isHidden('#relay-login'));
    await p.click('#perf summary');
    await p.uncheck('#c-hud');
    await p.uncheck('#c-notify');
    await p.uncheck('#c-online');
    await stun('');
    row('c-hud c-notify c-online t-stun', 'off / empty', 'the overlay goes, nothing stays stored', await p.isHidden('#hud') && await p.evaluate(() => Object.keys(localStorage).filter((k) => /ephem-(hud|notify|stun)/.test(k)).length === 0) && /default STUN/.test(await p.textContent('#stun-state')));
    const d = await T.open('denied', { init: () => { Notification.requestPermission = async () => 'denied'; } });
    await toSettings(d);
    await d.click('#c-notify');
    row('c-notify', 'on, permission denied', 'goes back to off, nothing stored', await holds(d, () => !document.querySelector('#c-notify').checked) && await d.evaluate(() => localStorage.getItem('ephem-notify')) === null);
    await d.close();
  });

  // ---- lists: search, Alt+arrows, 16 chats ----
  await step('search and limit', async () => {
    const make = async (id) => { await toHome(p); await p.click(id); };
    await make('#b-room');
    row('b-room', 'click', 'a room of one, owned by us', /1 \/ 16/.test(await textIs(p, '#room-count', /1/)) && (await p.textContent('#room-role')) === 'owner');
    for (let i = 0; i < 6; i++) await make('#b-invite');
    row('i-people', '7 rows', 'no search field yet', await p.isHidden('#i-people'));
    await make('#b-room');
    row('i-people', '8 rows', 'the search field appears', await holds(p, () => !document.querySelector('#i-people').hidden));
    const seen = () => p.$$eval('#chats li', (ls) => ls.filter((l) => !l.hidden).length);
    await p.fill('#i-people', 'ROOM');
    const r1 = await seen();
    await p.fill('#i-people', 'zzz');
    const r2 = await seen();
    await p.fill('#i-people', '');
    row('i-people', 'type “ROOM”, “zzz”, clear', '2 rows, none, all 8', r1 === 2 && r2 === 0 && await seen() === 8, `${r1} / ${r2} / ${await seen()}`);
    const active = () => p.$$eval('#chats li', (ls) => ls.findIndex((l) => l.classList.contains('active')));
    const a0 = await active();
    await p.keyboard.press('Alt+ArrowDown');
    const a1 = await active();
    await p.keyboard.press('Alt+ArrowUp');
    row('Alt+Down, Alt+Up', 'keys', 'the next chat, then back', a1 === (a0 + 1) % 8 && await active() === a0, `${a0} → ${a1} → ${await active()}`);
    for (let i = 0; i < 8; i++) await make('#b-invite');
    row('b-invite', '16 chats', 'all 16 listed', await p.locator('#chats li').count() === 16, String(await p.locator('#chats li').count()));
    await holds(p, () => [...document.querySelectorAll('#chats li')].every((l) => !/gathering/.test(l.textContent)), null, 20_000);
    const before = await p.$$eval('#chats li', (ls) => ls.map((l) => l.textContent));
    await make('#b-invite');
    row('UID-2 b-invite', 'the 17th', 'refused: “already holds 16 chats”', /already holds 16/.test(await errText(p)) && await p.isVisible('#v-start'), `error “${await errText(p)}”, view ${await p.evaluate(() => [...document.querySelectorAll('#pane > .view:not([hidden])')].map((v) => v.id).join())}`);
    p.say(true);
    await toSettings(p);
    await p.click('#b-id-receive');
    await p.waitForTimeout(300);
    const title = await p.evaluate(() => document.querySelector('#chat-slot:not([hidden]) #code-title')?.textContent || '');
    row('UID-2 b-id-receive', 'the 17th', 'refused; no other chat changes', /already holds 16/.test(await errText(p)) && await p.isVisible('#v-settings'), `error “${await errText(p)}”, on screen “${title}”`);
    row('limit', 'after both', 'the 16 chats are as before', JSON.stringify(await p.$$eval('#chats li', (ls) => ls.map((l) => l.textContent))) === JSON.stringify(before));
    // Rows for the keyboard and screen readers.
    await toChats(p);
    const k = await p.evaluate(() => ({ chat: document.querySelector('#chats li').tabIndex, go: document.querySelector('#list-settings li').tabIndex }));
    row('UID-3 rows', 'Tab key', 'chat and settings rows can be focused', k.chat >= 0 && k.go >= 0, JSON.stringify(k));
  });

  // ---- keyboard shortcuts for tabs ----
  await step('Alt+digits', async () => {
    const sel = () => p.evaluate(() => document.querySelector('[role=tab][aria-selected=true]').dataset.tab);
    const got = [];
    for (const k of ['Alt+2', 'Alt+3', 'Alt+1']) { await p.keyboard.press(k); got.push(await sel()); }
    row('Alt+1/2/3', 'keys', 'Chats, Following, My channels', got.join() === 'follow,own,chats', got.join());
  });

  // ---- channel tabs, no network ----
  await step('channel tabs', async () => {
    const q = await T.open('channels');
    const view = () => q.evaluate(() => [...document.querySelectorAll('#pane > .view:not([hidden])')].map((v) => v.id).join());
    await q.click('#tab-follow');
    const loading = await view();
    const state = await q.textContent('#ch-state');
    row('tab-follow', 'click', 'loading, then “Follow a channel or board”; the empty list explains itself', await holds(q, () => !document.querySelector('#v-follow-new').hidden, null, 30_000) && await q.isVisible('#follows-empty'), `${loading} “${state}” → ${await view()}`);
    await q.fill('#t-channel', 'not a link');
    await q.click('#b-channel-open');
    row('b-channel-open', 'garbage', 'refused with a reason', /not a channel link/.test(await errText(q)), await errText(q));
    await q.click('#b-channel-scan');
    row('b-channel-scan', 'click', 'the camera view opens', await holds(q, () => /Looking for a code/.test(document.querySelector('#scan-status').textContent)));
    await q.click('#b-scan-cancel');
    await q.fill('#t-channel', `${T.base}tor.html#c=k51qzi5uqu5dgutdk6i1ynyzgkqngpha5xpgia3a5qqp4jsh0u4csozksxel2r&o=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.onion`);
    await q.click('#b-channel-open');
    row('b-channel-open', 'a link, no network', 'the reader opens and says it is reading or waits for Tor', await holds(q, () => !document.querySelector('#v-read').hidden) && /Tor|read|connect/i.test(await q.textContent('#r-source')), await q.textContent('#r-source'));
    await q.click('#tab-own');
    await q.waitForSelector('#v-own-new:not([hidden])');
    row('tab-own', 'click, temporary identity', 'New channel asks to sign in; no Create button', await q.isVisible('#signin') && await q.isHidden('#b-create'), await q.textContent('#signin-why'));
    await q.click('#b-signin');
    row('b-signin', 'nothing chosen', 'says what is missing', /Choose a remembered identity or a key file/.test(await textIs(q, '#error', /Choose/)), await errText(q));
    await q.click('#b-own-new');
    row('b-own-new', 'click', 'the New channel page', await q.isVisible('#v-own-new'));
    await q.click('#b-board-new');
    row('b-board-new', 'click, temporary identity', 'the New board page says it needs a saved identity; Create is disabled', await q.isVisible('#v-board-new') && /need a saved identity/.test(await q.textContent('#bn-identity')) && await q.isDisabled('#b-board-create'), await q.textContent('#bn-identity'));
    await q.click('#tab-follow');
    await q.click('#b-follow-new');
    row('b-follow-new', 'click', 'the Follow page', await q.isVisible('#v-follow-new'));
    await q.click('#tab-chats');
    row('tab-chats', 'back from the channel tabs', 'New pane, status chip about chats', await q.isVisible('#v-start'), `status “${await q.textContent('#status')}”`);
    await q.click('#b-invite');
    row('b-invite', 'after the Tor part was loaded', 'direct invites still work', await holds(q, () => document.querySelector('#v-code .link')?.value.includes('#i='), null, 20_000));
    await q.close();
  });

  // ---- links with a fragment ----
  await step('fragments', async () => {
    const q = await T.open('hash', { hash: '#tab=follow' });
    row('#tab=follow', 'open', 'the Following tab', await holds(q, () => document.querySelector('#tab-follow').getAttribute('aria-selected') === 'true'));
    await q.close();
    const g = await T.open('hash2', { hash: '#i=AAAA' });
    row('#i=', 'a damaged invite link', 'refused with a reason, fragment removed', /not a valid Ephem code/.test(await textIs(g, '#error', /valid/)) && !g.url().includes('#'), await errText(g));
    await g.close();
  });

  // ---- update bar ----
  await step('update bar', async () => {
    const ctx = await T.browser.newContext();
    const q = await T.open('update', { ctx });
    await q.waitForFunction(() => !!navigator.serviceWorker.controller, null, { timeout: 20_000 }).catch(() => {});
    await q.reload();
    await q.waitForSelector('#v-start:not([hidden])');
    await q.waitForFunction(() => !!navigator.serviceWorker.controller, null, { timeout: 20_000 });
    swVersion = 'ui-next';
    await q.evaluate(() => navigator.serviceWorker.getRegistration().then((r) => r.update()));
    await q.waitForSelector('#update:not([hidden])', { timeout: 20_000 });
    row('update', 'a new build is deployed', 'the bar names it', /ui-next/.test(await textIs(q, '#update-text', /ui-next/)), await q.textContent('#update-text'));
    await q.click('#b-update-later');
    row('b-update-later', 'click', 'the bar goes; the old build keeps running', await q.isHidden('#update') && !(await q.evaluate(() => caches.keys())).every((k) => /ui-next|meta/.test(k)));
    await q.evaluate(() => { document.querySelector('#update').hidden = false; });
    await q.click('#b-room');
    q.say(false);
    await q.click('#b-update');
    row('b-update', 'with an open room, question refused', 'asks first; nothing happens', q.asked.length === 1 && /ends your open chats/.test(q.asked[0]) && await q.isVisible('#room'), q.asked[0]);
    await Promise.all([q.waitForEvent('load'), q.click('#b-update')]);
    row('b-update', 'confirmed', 'the page reloads on the new build', await holds(q, async () => (await caches.keys()).includes('ephem-ui-next')));
    await ctx.close();
  });
  clean();
} catch (e) {
  check('shell flow', false, e.message.split('\n')[0]);
} finally {
  await T.close();
}
finish();
