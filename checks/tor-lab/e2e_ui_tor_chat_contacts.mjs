// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright 2026 Anton (darkcite)
// Saved identities and contacts in Tor mode, two clients: saving, signing in and out, the same
// onion after each, "Add to contacts" on both sides and on one side only, Connect from the list
// without a code, a contact that is offline and comes back, rename, verify, remove, undo, the
// impersonation warning.
//
// Needs `checks/tor-lab/lab.sh up` and `./build.sh`. UI_ONLY=<regex> runs some steps only.
import { PASS, toChats, toHome, toSettings } from '../e2e_lib.mjs';
import { call, chatUp, clear, contact, dismissErr, errText, got, holds, invite, join, paste, reach, row, run, saveIdentity, nick, say, seen, step, T, text, textIs, time, up } from './e2e_ui_tor_chat_lib.mjs';

const onion = async (p) => (/\((\S+)….onion\)/.exec(await text(p, '#tor-state')) || [])[1] || '';
async function signInSlot(p, label, pass = PASS) {
  await toSettings(p);
  const li = p.locator('#slots li', { hasText: label });
  await li.locator('button', { hasText: 'Sign in' }).click();
  await li.locator('input[type=password]').fill(pass);
  await li.locator('button', { hasText: 'Sign in' }).click();
}
const isMe = (p, h) => holds(p, (x) => document.querySelector('#me').textContent === x, h, 15_000);

await run(async ({ open }) => {
  const [a, b] = await Promise.all([open('A'), open('B')]);
  let keyA;
  await step('saving an identity', async () => {
    await toChats(a);
    row('#contacts-note', 'temporary identity', 'contacts need a saved identity, a button to it', /saved identity/.test(await seen(a, '#contacts-note')), await seen(a, '#contacts-note'));
    await a.locator('#contacts-note button').click();
    row('"Save your identity"', 'click', 'opens Settings at the identity card', await a.isVisible('#identity-card'));
    await a.click('#b-id-save');
    await a.fill('#i-label', 'A');
    await a.fill('#i-pass', 'short');
    await a.fill('#i-pass2', 'short');
    await a.click('#b-id-do-save');
    const e1 = await errText(a);
    await a.fill('#i-pass', PASS);
    await a.fill('#i-pass2', PASS + 'x');
    await a.click('#b-id-do-save');
    const e2 = await errText(a);
    row('#b-id-do-save', 'a short passphrase; two that differ', 'refused, each with its reason', /12 characters/.test(e1) && /differ/.test(e2), `${e1} / ${e2}`);
    await a.click('#b-id-save');
    const h = await text(a, '#me');
    keyA = await saveIdentity(a, 'A', 'Alice');
    row('#b-id-do-save', 'a good passphrase', 'a key file and its text, the handle is kept, "Saved identity"', keyA.length > 100 && await text(a, '#me') === h && /Saved identity “A”/.test(await text(a, '#id-desc')), await text(a, '#id-desc'));
    await saveIdentity(b, 'B', 'Bob');
    await Promise.all([reach(a), reach(b)]);
  });

  await step('add to contacts, both', async () => {
    await toHome(a); await toHome(b);
    await join(a, b);
    const title = await textIs(a, '#peer', /Bob/, 15_000);
    row('#i-nick', 'set on both before', 'the peer\'s own name in quotes on each side', /“Bob”/.test(title) && /“Alice”/.test(await textIs(b, '#peer', /Alice/)), title, await text(b, '#peer'));
    await a.click('#b-save-contact');
    await b.click('#b-save-contact');
    row('#b-save-contact', 'click on both', 'the header shows the contact\'s name, the button goes', await holds(a, () => document.querySelector('#b-save-contact').hidden && document.querySelector('#peer').textContent === 'Bob') && await holds(b, () => document.querySelector('#b-save-contact').hidden && document.querySelector('#peer').textContent === 'Alice'), await text(a, '#peer'), await text(b, '#peer'));
    row('#backup-stale', 'after a contact was added', '"Backup out of date" in Settings', await a.evaluate(() => !document.querySelector('#backup-stale').hidden));
    await clear(a, b);
    await toChats(a); await toChats(b);
    row('#contacts', 'the chat is closed', 'each has the other in the list with Connect', await contact(a, 'Bob').locator('button', { hasText: 'Connect' }).isVisible() && await contact(b, 'Alice').locator('button', { hasText: 'Connect' }).isVisible(), await text(a, '#contacts'), await text(b, '#contacts'));
    row('#share-strip', 'fewer than 3 contacts', '"Share your contact card" is offered', await a.isVisible('#b-share-card'));
  });

  await step('Connect without a code', async () => {
    for (let i = 0; i < 6; i++) {
      const [p, q, name] = i % 2 ? [a, b, 'Bob'] : [b, a, 'Alice'];
      await toHome(q);
      const t = Date.now();
      await call(p, name);
      if (i === 0) row('Connect', 'click', '"Connecting to Alice through Tor…" with Cancel', /Connecting to Alice/.test(await text(p, '#note-title')) && await text(p, '#b-again') === 'Cancel', '', await text(p, '#v-note'));
      await chatUp(a, b);
      time('contact dial: Connect to both chats open', Date.now() - t);
      await say(p, `called ${i}`);
      const ok = await got(q, `called ${i}`);
      if (i < 2) row(`Connect (${p.who} dials)`, 'wait', 'both chats open under the contacts\' names, messages pass', ok && await text(a, '#peer') === 'Bob' && await text(b, '#peer') === 'Alice', await text(a, '#peer'), await text(b, '#peer'));
      await clear(a, b);
    }
  });

  await step('person pane', async () => {
    await toChats(a);
    await contact(a, 'Bob').locator('b').click();
    await toChats(b);
    await contact(b, 'Alice').locator('b').click();
    const [fa, fb] = [await text(a, '#p-fp'), await text(b, '#p-fp')];
    row('contact row', 'click', 'name, "not verified", the same number on both sides', fa === fb && fa.length > 10 && /not verified/.test(await text(a, '#p-verified')), fa, fb);
    row('#p-mode', 'read', 'says that no code is needed', /No code is needed/.test(await text(a, '#p-mode')), await text(a, '#p-mode'));
    await a.fill('#p-name', 'Bobby 🐟');
    await a.press('#p-name', 'Tab');
    row('#p-name', 'a new name', 'the list shows it', await holds(a, () => /Bobby 🐟/.test(document.querySelector('#contacts').textContent)), await text(a, '#contacts'));
    await a.click('#b-p-verify');
    row('#b-p-verify', 'click', '"verified ✔", ✔ in the list, the button goes', await holds(a, () => /^verified/.test(document.querySelector('#p-verified').textContent) && /✔/.test(document.querySelector('#contacts').textContent) && document.querySelector('#b-p-verify').hidden), await text(a, '#contacts'), await text(b, '#p-verified'));
    await toHome(b);
    await a.click('#b-p-go');
    await chatUp(a, b);
    row('#b-p-go', 'Connect through Tor', 'connected; a verified contact needs no safety code on A, B still sees it', await holds(a, () => document.querySelector('#sas').hidden && document.querySelector('#verified').textContent === 'verified contact') && await b.isVisible('#sas'), `${await text(a, '#peer')}, ${await text(a, '#verified')}`, await text(b, '#verified'));
    await b.click('#b-sas-ok');
    row('#b-sas-ok', 'in a chat with a contact (B)', 'the contact becomes verified on B', await holds(b, () => /✔/.test(document.querySelector('#peer').textContent)), '', await text(b, '#peer'));
    await clear(a, b);
  });

  await step('identity: out, in, same onion', async () => {
    await toSettings(a);
    const [h, o] = [await text(a, '#me'), await onion(a)];
    // Not while a chat is open.
    await invite(a);
    await toSettings(a);
    await a.click('#b-id-temp');
    row('#b-id-temp', 'while an invite is open', 'refused: close your chats first', /Close your open chats/.test(await errText(a)), await errText(a));
    await clear(a);
    await toSettings(a);
    await a.click('#b-id-temp');
    await holds(a, (x) => document.querySelector('#me').textContent !== x, h);
    await textIs(a, '#tor-state', new RegExp(`Reachable(?!.*${o})`), 30_000);
    const o2 = await onion(a);
    row('#b-id-temp', 'click', 'another handle and another onion, no contacts', await text(a, '#me') !== h && o2 !== o && o2 !== '' && await a.locator('#contacts li').count() === 0, `${o} → ${o2}`);
    await signInSlot(a, 'A', 'wrong passphrase!');
    row('#slots Sign in', 'a wrong passphrase', '"Wrong passphrase"', /Wrong passphrase/.test(await textIs(a, '#error', /Wrong/)), await errText(a));
    await dismissErr(a);
    await signInSlot(a, 'A');
    await isMe(a, h);
    await textIs(a, '#tor-state', new RegExp(o), 30_000);
    row('#slots Sign in', 'the right passphrase', 'same handle, same onion, the contacts are back', await text(a, '#me') === h && await onion(a) === o && await a.locator('#contacts li').count() === 1, `${await onion(a)}, ${await text(a, '#contacts')}`);
    const t = Date.now();
    await a.reload();
    await up(a);
    await signInSlot(a, 'A');
    await isMe(a, h);
    await reach(a);
    time('reload and sign in: to reachable', Date.now() - t);
    row('#slots Sign in', 'after a reload', 'same handle, same onion', await text(a, '#me') === h && await onion(a) === o, await onion(a));
    await toHome(a);
    const t2 = Date.now();
    await call(b, 'Alice');
    await chatUp(a, b);
    time('contact dial after the peer\'s reload and sign-in', Date.now() - t2);
    row('Connect', 'B dials A after A reloaded and signed in', 'connected', true, await text(a, '#peer'), await text(b, '#peer'));
    await clear(a, b);
    // A second tab of the same browser with the same identity.
    const a2 = await open('A2', { ctx: a.context() });
    await signInSlot(a2, 'A');
    row('#slots Sign in', 'the same identity in a second tab', 'refused: already open in another tab', /already open/.test(await textIs(a2, '#error', /already/)), await errText(a2));
    await a2.close();
    // From the key text.
    await toSettings(b);
    await b.click('#b-id-load');
    await b.fill('#t-keyin', 'not a key');
    await b.fill('#i-pass-in', PASS);
    await b.click('#b-id-do-load');
    row('#b-id-do-load', 'a text that is no key', 'refused', /damaged|Wrong/.test(await textIs(b, '#error', /./)), '', await errText(b));
    await dismissErr(b);
    await b.click('#b-id-load');
  });

  await step('offline contact', async () => {
    const h = await text(a, '#me');
    // A signs out: her contacts' onion is not served.
    await toSettings(a);
    await a.click('#b-id-temp');
    await holds(a, (x) => document.querySelector('#me').textContent !== x, h);
    const t = Date.now();
    await call(b, 'Alice');
    await b.waitForTimeout(45_000);
    const wait = await seen(b, '#v-note');
    row('Connect', 'to a contact that is offline, after 45 s', 'B is told that the contact cannot be reached yet and that Ephem keeps trying (attempt number)', /attempt|not reachable|offline|trying/i.test(wait), '', wait);
    row('#b-again (Cancel)', 'offline contact', 'Cancel is offered', await b.isVisible('#b-again') && await text(b, '#b-again') === 'Cancel');
    await signInSlot(a, 'A');
    await isMe(a, h);
    const t2 = Date.now();
    await toHome(a);
    await chatUp(a, b);
    time('contact comes online while B dials: sign-in to connected', Date.now() - t2);
    row('Connect', 'the contact signs in while B is dialling', 'the chat opens on both sides without another click', true, `${Math.round((Date.now() - t) / 1000)} s after Connect`);
    await clear(a, b);
  });

  await step('remove and undo', async () => {
    await toChats(a);
    await contact(a, 'Bobby').locator('b').click();
    await a.click('#b-p-remove');
    row('#b-p-remove', 'click', 'gone from the list, a toast with Undo', await a.locator('#contacts li').count() === 0 && /removed/.test(await seen(a, '#toast')), await seen(a, '#toast'));
    await a.click('#b-undo');
    row('#b-undo', 'click', 'the contact is back', await a.locator('#contacts li').count() === 1 && await a.isHidden('#toast'), await text(a, '#contacts'));
    await contact(a, 'Bobby').locator('b').click();
    await a.click('#b-p-remove');
    await a.waitForTimeout(9000);
    row('#b-p-remove', 'wait 9 s', 'the toast is gone, the contact too', await a.isHidden('#toast') && await a.locator('#contacts li').count() === 0);
  });

  await step('one side only', async () => {
    // B still has Alice; Alice removed Bob (as if only B had pressed "Add to contacts").
    await toHome(a);
    await call(b, 'Alice');
    const t = Date.now();
    await b.waitForFunction(() => !/Connecting to/.test(document.querySelector('#note-title')?.textContent), null, { timeout: 120_000 }).catch(() => {});
    time('one-sided contact: Connect to the notice', Date.now() - t);
    const end = await seen(b, '#v-note');
    row('Connect', 'only B saved the contact', 'B is told why (the other side must add you too)', /add|contact|card/i.test(end) && !/direct connection/.test(end), `chats on A: ${await a.locator('#chats li').count()}, notices: ${await seen(a, '#notices')}`, end);
    row('Connect', 'only B saved the contact: what A sees', 'nothing: an unknown key cannot disturb her (B is told why)', await a.locator('#chats li').count() === 0 && await seen(a, '#notices') === '', `chats ${await a.locator('#chats li').count()}`);
    await clear(b);
    // An invite still works, and B's side recognises the contact.
    await join(a, b);
    row('invite', 'between a one-sided pair', 'connected, B shows the contact\'s name', /Alice/.test(await text(b, '#peer')) && !/“/.test(await text(b, '#peer')), await text(a, '#peer'), await text(b, '#peer'));
    await a.click('#b-save-contact');
    await holds(a, () => document.querySelector('#b-save-contact').hidden);
    await a.click('#b-sas-ok');
    await holds(a, () => /✔/.test(document.querySelector('#peer').textContent));
    await clear(a, b);
  });

  await step('impersonation', async () => {
    // B comes back as somebody else who also calls himself Bob.
    await toSettings(b);
    await b.click('#b-id-temp');
    await nick(b, 'Bob');
    await textIs(b, '#tor-state', /Reachable/, 30_000);
    await toHome(b); await toHome(a);
    await join(a, b);
    const w = await holds(a, () => !document.querySelector('#imp-warn').hidden, null, 20_000);
    row('#imp-warn', 'another key calls itself by a verified contact\'s name', 'A is warned', w && /not the “Bob” you verified/.test(await seen(a, '#imp-warn')), await seen(a, '#imp-warn'));
    await clear(a, b);
  });

  await step('save again while signed in', async () => {
    await toSettings(a);
    const n = await a.locator('#contacts li').count();
    await a.click('#b-id-save');
    await a.fill('#i-label', 'A copy');
    await a.fill('#i-pass', PASS);
    await a.fill('#i-pass2', PASS);
    await Promise.all([a.waitForEvent('download'), a.click('#b-id-do-save')]);
    await a.waitForTimeout(500);
    const m = await a.locator('#contacts li').count();
    row('#b-id-do-save', 'while signed in with contacts', 'the contacts are kept', n > 0 && m === n, `${n} → ${m} contacts`);
    await a.click('#b-backup').catch(() => {});
    // Forget.
    const s = await a.locator('#slots li').count();
    a.say(false);
    await a.locator('#slots li').first().locator('button', { hasText: 'Forget' }).click();
    await a.waitForTimeout(300);
    const s1 = await a.locator('#slots li').count();
    await a.locator('#slots li').first().locator('button', { hasText: 'Forget' }).click();
    await a.waitForTimeout(500);
    row('#slots Forget', 'No, then Yes', 'asks first; removed only on Yes', s1 === s && await a.locator('#slots li').count() === s - 1, a.asked.at(-1));
  });

  await step('sign in from the key text', async () => {
    const h = await text(a, '#me');
    await toSettings(a);
    await a.click('#b-id-temp');
    await a.click('#b-id-load');
    await a.fill('#t-keyin', keyA);
    await a.fill('#i-pass-in', PASS);
    await a.click('#b-id-do-load');
    row('#b-id-do-load', 'the key text of the first save', 'the same handle', await isMe(a, h), await text(a, '#me'));
  });
});
