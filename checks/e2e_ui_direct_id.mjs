// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright 2026 Anton (darkcite)
// Direct mode, identity and contacts: nickname; save (every refusal, remember on and off), sign
// in from a file, from text and from the remembered list, forget, temporary identity, backup;
// contact cards (validity, reset, expiry, own card); add, rename, verify, remove, undo; the
// contact in a chat; identity transfer between two profiles, refused and complete, including
// "Remove it from this device".
//
// Usage: node checks/e2e_ui_direct_id.mjs   (build first with ./build.sh)
import * as fs from 'node:fs';
import { check, connect, finish, openCode, PASS, toAdd, toChats, toHome, toSettings } from './e2e_lib.mjs';
import { chatUp, clean, copied, errText, film, holds, nick, row, saveIdentity, setup, shared, skew, step, textIs } from './e2e_ui_direct_lib.mjs';

const T = await setup();
const me = (p) => p.textContent('#me');
const contact = (p, t) => p.locator('#contacts li', { hasText: t });
const code = async (p, kind) => {
  await p.waitForFunction((k) => document.querySelector('#v-code .link')?.value.includes(`#${k}=`), kind, { timeout: 20_000 });
  return p.inputValue('#v-code .link');
};
/** Settings → Use a saved identity, with key text or a file. */
const signIn = async (p, { text = '', file = null, pass = PASS, remember = true }) => {
  await toSettings(p);
  if (await p.isHidden('#id-load')) await p.click('#b-id-load');
  await p.fill('#t-keyin', text);
  await p.setInputFiles('#i-file', file || []);
  await p.fill('#i-pass-in', pass);
  await p.setChecked('#c-remember-in', remember);
  await p.click('#b-id-do-load');
};
const isMe = (p, h) => holds(p, (x) => document.querySelector('#me').textContent === x, h, 15_000);
const slotsOf = (p) => p.evaluate(() => [...document.querySelectorAll('#slots li')].map((l) => l.querySelector('.grow').textContent));
const leave = async (...ps) => {
  await ps[0].click('#b-leave');
  for (const p of ps) { await p.waitForSelector('#v-note:not([hidden])'); await p.click('#b-again'); }
};
try {
  const [a, b] = await Promise.all([T.open('alice'), T.open('bob')]);
  let keyA = '';
  let handleA = '';

  // ---- nickname, saving ----
  await step('nickname', async () => {
    await nick(a, 'Ünï 🦀');
    row('i-nick', 'Unicode, 32 bytes or fewer', 'accepted', !(await errText(a)));
    await toSettings(b);
    await b.fill('#i-nick', 'Александра Константиновна');
    await b.dispatchEvent('#i-nick', 'change');
    const e = await errText(b);
    row('UID-16 i-nick', '25 Cyrillic letters (49 bytes; the field allows 32 characters)', 'accepted, or the reason names the length', !e || /long|bytes|shorter/i.test(e), '', e);
    if (e) await b.click('#error');
  });
  await step('save refusals', async () => {
    await toSettings(a);
    await a.click('#b-id-save');
    const tries = [['short pass', 'short pass', /at least 12/], [PASS, `${PASS}x`, /differ/], ['', '', /at least 12/]];
    for (const [p1, p2, re] of tries) {
      await a.fill('#i-label', 'Work');
      await a.fill('#i-pass', p1);
      await a.fill('#i-pass2', p2);
      await a.click('#b-id-do-save');
      row('i-pass i-pass2', `“${p1.slice(0, 10)}” / ${p1 === p2 ? 'same' : 'different'}`, 'refused with a reason, nothing saved', re.test(await errText(a)) && /Temporary/.test(await a.textContent('#id-desc')), await errText(a));
    }
    await a.click('#b-id-load');
    row('b-id-load', 'click', 'its form opens, the save form closes', await a.isVisible('#id-load') && await a.isHidden('#id-save'));
    await a.click('#b-id-load');
    row('b-id-load', 'click again', 'the form closes', await a.isHidden('#id-load'));
  });
  await step('save', async () => {
    const before = await me(a);
    keyA = await saveIdentity(a, 'Work', 'Alice');
    handleA = await me(a);
    const file = fs.readFileSync(await a.lastDownload.path());
    row('b-id-do-save i-label', 'label, passphrase twice', 'a key file and the same as text; same handle; the label is shown', a.lastDownload.suggestedFilename() === 'ephem-Work.p2pkey' && file.toString('base64url') === keyA && handleA === before && /“Work”/.test(await a.textContent('#id-desc')), `${a.lastDownload.suggestedFilename()}, ${file.length} bytes`);
    row('t-keytext', 'the key text', 'does not contain the nickname in clear', !file.includes('Alice') && file.includes('Work'));
    // Written to the device after the download.
    row('c-remember', 'on', 'the identity is in the device list, in use', await holds(a, () => /Work.*in use/.test(document.querySelector('#slots').textContent), null, 5000), (await slotsOf(a)).join());
    row('b-id-temp b-card-reset', 'after saving', 'both appear', await a.isVisible('#b-id-temp') && await a.isVisible('#b-card-reset'));
  });

  // ---- signing in ----
  await step('sign in', async () => {
    await a.click('#b-id-temp');
    row('b-id-temp', 'click', 'a new temporary identity; the saved one stays in the list', (await me(a)) !== handleA && /Temporary/.test(await a.textContent('#id-desc')) && await a.isHidden('#b-id-temp') && (await slotsOf(a)).length === 1, await me(a));
    row('i-nick', 'after switching to temporary', 'empty', (await a.inputValue('#i-nick')) === '');
    await signIn(a, { text: keyA, pass: 'wrong passphrase!!' });
    row('b-id-do-load i-pass-in', 'wrong passphrase', 'refused; the passphrase field is emptied', /Wrong passphrase/.test(await textIs(a, '#error', /Wrong/)) && (await a.inputValue('#i-pass-in')) === '' && (await me(a)) !== handleA, await errText(a));
    await signIn(a, { text: 'not*a*key' });
    row('t-keyin', 'garbage', 'refused', /damaged/.test(await textIs(a, '#error', /damaged/)), await errText(a));
    await signIn(a, { text: '' });
    row('b-id-do-load', 'neither file nor text', 'refused with a reason', !!(await textIs(a, '#error', /./)), await errText(a));
    await signIn(a, { file: await a.lastDownload.path() });
    row('i-file', 'the downloaded file', 'signed in: handle and nickname are back; the form closes', await isMe(a, handleA) && (await a.inputValue('#i-nick')) === 'Alice' && await holds(a, () => document.querySelector('#id-load').hidden), await a.textContent('#status'));
    await a.click('#b-id-temp');
    await signIn(a, { text: keyA });
    row('t-keyin', 'the key text', 'signed in', await isMe(a, handleA));
    await a.click('#b-id-temp');
    const li = a.locator('#slots li', { hasText: 'Work' });
    await li.locator('button', { hasText: 'Sign in' }).click();
    const asks = await li.locator('input').isVisible();
    await li.locator('input').fill('nope nope nope');
    await li.locator('input').press('Enter');
    const wrong = await textIs(a, '#error', /Wrong/);
    await a.locator('#slots li button', { hasText: 'Sign in' }).click();
    if (await a.locator('#slots li input').isHidden()) await a.locator('#slots li button', { hasText: 'Sign in' }).click();
    await a.locator('#slots li input').fill(PASS);
    await a.locator('#slots li input').press('Enter');
    row('slot Sign in', 'wrong passphrase, then the right one with Enter', 'refused, then signed in', asks && /Wrong passphrase/.test(wrong) && await isMe(a, handleA), wrong);
    const tab = await T.open('alice-tab2', { ctx: a.context() });
    await signIn(tab, { text: keyA });
    row('b-id-do-load', 'the same identity in a second tab', 'refused', /already open in another tab/.test(await textIs(tab, '#error', /already/)) && (await me(tab)) !== handleA, await errText(tab));
    await tab.close();
  });
  await step('empty label', async () => {
    const p = await T.open('no-label');
    const h = await me(p);
    await toSettings(p);
    await p.click('#b-id-save');
    await p.fill('#i-pass', PASS);
    await p.fill('#i-pass2', PASS);
    await p.click('#b-id-do-save');
    row('UID-17 i-label', 'save with an empty label', 'refused with a reason, nothing saved', /label/.test(await errText(p)) && (await me(p)) === h && !(await slotsOf(p)).length, await errText(p));
    await p.close();
  });
  await step('forget', async () => {
    const p = await T.open('forget');
    await saveIdentity(p, 'Old', 'Olga');
    p.say(false);
    await p.locator('#slots button', { hasText: 'Forget' }).click();
    row('slot Forget', 'question refused', 'nothing changes', (await slotsOf(p)).length === 1, p.asked.at(-1));
    await p.locator('#slots button', { hasText: 'Forget' }).click();
    row('slot Forget', 'confirmed', 'gone from the list; still signed in in this tab', await holds(p, () => document.querySelectorAll('#slots li').length === 0) && /“Old”/.test(await p.textContent('#id-desc')));
    await nick(p, 'Olga 2');
    await p.waitForTimeout(500);
    await toChats(p);
    await toSettings(p);
    row('UID-18 b-backup', 'an identity that is not remembered here changes (new nickname), then any tab change', '“Backup out of date” stays: nothing on this device has the change', await p.isVisible('#backup-stale'), `visible: ${await p.isVisible('#backup-stale')}`);
    await p.close();
    const q = await T.open('not-remembered');
    await saveIdentity(q, 'Once', 'Q', false);
    row('c-remember', 'off', 'not in the device list', (await slotsOf(q)).length === 0 && /“Once”/.test(await q.textContent('#id-desc')));
    const k = await q.inputValue('#t-keytext');
    await q.click('#b-id-temp');
    await signIn(q, { text: k, remember: false });
    await isMe(q, await me(q));
    row('c-remember-in', 'off', 'signed in, not in the device list', await holds(q, () => /Once/.test(document.querySelector('#id-desc').textContent)) && (await slotsOf(q)).length === 0);
    await q.close();
  });
  await step('eight slots', async () => {
    const p = await T.open('full');
    await p.evaluate(() => new Promise((res) => {
      const q = indexedDB.open('ephem', 1);
      q.onsuccess = () => { const t = q.result.transaction('slots', 'readwrite'); for (let i = 0; i < 8; i++) t.objectStore('slots').put({ id: `x${i}`, label: `Id ${i}`, handle: 'anon_000000', blob: new Uint8Array(4), savedAt: i + 1 }); t.oncomplete = () => { q.result.close(); res(); }; };
    }));
    await saveIdentity(p, 'Ninth', 'N');
    row('c-remember', 'a ninth identity on the device', 'the key file is saved; the page says that the 8 places are taken', /All 8 identity slots/.test(await textIs(p, '#error', /slots/)) && await holds(p, () => document.querySelectorAll('#slots li').length === 8), await errText(p));
    await p.close();
  });
  await step('backup', async () => {
    await nick(a, 'Alice B');
    row('b-backup', 'the nickname changes', '“Backup out of date” with a button', await holds(a, () => !document.querySelector('#backup-stale').hidden));
    const [dl] = await Promise.all([a.waitForEvent('download'), a.click('#b-backup')]);
    a.lastDownload = dl;
    const file = fs.readFileSync(await dl.path());
    row('b-backup', 'click', 'a new key file; the notice goes', file.length > 100 && file.toString('base64url') !== keyA && await holds(a, () => document.querySelector('#backup-stale').hidden), dl.suggestedFilename());
    const p = await T.open('restore');
    await signIn(p, { file: await dl.path() });
    row('b-backup', 'the new file in another profile', 'signed in with the new nickname', await isMe(p, handleA) && (await p.inputValue('#i-nick')) === 'Alice B');
    await p.close();
    await nick(a, 'Alice');
  });

  // ---- contact cards and contacts ----
  let cardB = '';
  await step('cards', async () => {
    await toChats(b);
    await b.click('#contacts-note button');
    row('Save your identity (Contacts)', 'click, temporary identity', 'Settings → Your identity', await b.isVisible('#identity-card') && await b.isVisible('#b-id-save'));
    await toAdd(b);
    await b.click('#b-card-save');
    row('b-card-save', 'click, temporary identity', 'Settings → Your identity', await b.isVisible('#v-settings') && await b.isVisible('#b-id-save'));
    await saveIdentity(b, 'B', 'Bob');
    await toChats(b);
    await b.click('#b-share-card');
    row('b-share-card', 'click', 'the Add a contact page with our card', await b.isVisible('#v-add') && await b.isVisible('#card'));
    await toAdd(b);
    cardB = await b.inputValue('#card .link');
    row('b-go-add', 'click', 'the card: QR, link, valid 30 days', /#k=/.test(cardB) && /works until/.test(await b.textContent('#card-expiry')) && (await b.locator('#card .qr svg').count()) === 1, '', await b.textContent('#card-expiry'));
    await b.click('#card .copy');
    await b.click('#card .share');
    row('UID-23 .copy', 'on the contact card', 'the link is copied, the button says so', (await copied(b)) === cardB && (await b.textContent('#card .copy')) === 'Copied', '', `clipboard: ${await copied(b)}; button “${await b.textContent('#card .copy')}”`);
    row('UID-23 .share', 'on the contact card', 'the system share sheet gets the link', (await shared(b)) === cardB, '', `shared: ${await shared(b)}`);
    await b.selectOption('#s-card-ttl', '0');
    await b.waitForTimeout(200);
    row('UID-19 s-card-ttl', '“Never expires” while a card exists', 'a new card is made, or the page says that it takes effect after a reset', /never expires|reset/i.test(await b.textContent('#card-expiry')), '', `${await b.textContent('#card-expiry')} (same link: ${(await b.inputValue('#card .link')) === cardB})`);
    await toSettings(b);
    b.say(false);
    await b.click('#b-card-reset');
    await toAdd(b);
    row('b-card-reset', 'question refused', 'the card stays', (await b.inputValue('#card .link')) === cardB, '', b.asked.at(-1));
    await b.selectOption('#s-card-ttl', '0');
    await toSettings(b);
    await b.click('#b-card-reset');
    await toAdd(b);
    const never = await b.inputValue('#card .link');
    row('b-card-reset s-card-ttl', 'confirmed, “Never expires”', 'a new card that never expires', never !== cardB && /never expires/.test(await b.textContent('#card-expiry')), '', await b.textContent('#card-expiry'));
    await b.selectOption('#s-card-ttl', '30');
    await toSettings(b);
    await b.click('#b-card-reset');
    await toAdd(b);
    cardB = await b.inputValue('#card .link');
    row('b-card-reset s-card-ttl', 'confirmed, 30 days', 'a new card for 30 days', cardB !== never && /works until/.test(await b.textContent('#card-expiry')));
  });
  await step('add', async () => {
    await toAdd(a);
    for (const [what, t, re] of [['nothing', '', /not a contact card/], ['garbage', 'abc', /not a contact card/], ['an invite', `${T.base}#i=AAAA`, /not a contact card/]]) {
      await a.fill('#t-card', t);
      await a.click('#b-add-card');
      row('b-add-card', what, 'refused with a reason', re.test(await errText(a)), await errText(a));
    }
    await a.fill('#t-card', await a.inputValue('#card .link'));
    await a.click('#b-add-card');
    row('b-add-card', 'one\'s own card', 'refused, no contact', !!(await errText(a)) && await a.locator('#contacts li').count() === 0, await errText(a));
    await skew(a, 31 * 86_400_000);
    await a.fill('#t-card', cardB);
    await a.click('#b-add-card');
    row('b-add-card', 'a card after 31 days', 'refused: expired', /expired/.test(await textIs(a, '#error', /expired/, 3000)), await errText(a));
    await skew(a, 0);
    await toAdd(a);
    await a.fill('#t-card', '');
    await a.fill('#i-card-name', '');
    await a.click('#b-scan-card');
    await film(a, b, '#card');
    const filled = await holds(a, (c) => document.querySelector('#t-card').value === c, cardB, 15_000);
    row('b-scan-card', 'A films B\'s card', 'the card and its nickname are filled in', filled && (await a.inputValue('#i-card-name')) === 'Bob', await a.inputValue('#i-card-name'));
    await a.fill('#i-card-name', '<i>Bob</i> מ');
    await a.click('#b-add-card');
    await contact(a, 'Bob').waitFor();
    row('i-card-name b-add-card', 'add under another name', 'a contact row with that name as text, not verified, with Invite', (await contact(a, 'Bob').locator('b').textContent()) === '<i>Bob</i> מ' && /Invite/.test(await contact(a, 'Bob').textContent()), await contact(a, 'Bob').textContent(), `status chip at A: “${await a.textContent('#status')}”`);
    row('UID-20 b-add-card', 'the same', 'the status chip confirms it (“contact added”)', /contact added/.test(await a.textContent('#status')), await a.textContent('#status'));
    await toAdd(a);
    await a.fill('#t-card', cardB);
    await a.click('#b-add-card');
    row('b-add-card', 'the same card again', 'still one row', await a.locator('#contacts li').count() === 1, String(await a.locator('#contacts li').count()));
    const p = await T.open('by-link', { ctx: a.context(), hash: cardB.slice(cardB.indexOf('#')) });
    row('#k= link', 'open', 'Add a contact, with the card filled in; nothing is added yet', await p.isVisible('#v-add') && (await p.inputValue('#i-card-name')) === 'Bob' && !p.url().includes('#'));
    await p.close();
  });
  await step('contact pane', async () => {
    await toChats(a);
    await contact(a, 'Bob').locator('.grow').click();
    const fp = await a.textContent('#p-fp');
    row('contact row', 'click', 'its pane: name, not verified, a 12-digit number', await a.isVisible('#v-person') && (await a.textContent('#p-verified')) === 'not verified' && /^\d{4} \d{4} \d{4}$/.test(fp), fp);
    await a.fill('#p-name', 'Robert');
    await a.press('#p-name', 'Enter');
    row('p-name', 'rename, Enter', 'the row and the pane follow', await holds(a, () => /Robert/.test(document.querySelector('#contacts').textContent)) && (await a.textContent('#p-who')) === 'Robert');
    await a.fill('#p-name', '');
    await a.press('#p-name', 'Enter');
    row('p-name', 'empty', 'the handle is shown instead', await holds(a, (h) => document.querySelector('#contacts b').textContent === h, await me(b)), await a.textContent('#contacts b'));
    await a.fill('#p-name', 'Bob');
    await a.press('#p-name', 'Enter');
    await holds(a, () => document.querySelector('#contacts b').textContent === 'Bob');
    await a.click('#b-p-remove');
    row('b-p-remove', 'click', 'the row goes, a toast offers Undo', await a.isVisible('#toast') && await a.locator('#contacts li').count() === 0, await a.textContent('#toast-text'));
    await a.click('#b-undo');
    row('b-undo', 'click', 'the contact is back, the toast goes', await contact(a, 'Bob').isVisible() && await a.isHidden('#toast'));
    await contact(a, 'Bob').locator('.act').click();
    row('contact Invite', 'click in the row', 'an invite', /#i=/.test(await code(a, 'i')), `status “${await a.textContent('#status')}”`);
    await a.click('#b-cancel');
    await contact(a, 'Bob').locator('.grow').click();
    await a.click('#b-p-go');
    row('b-p-go', 'click', 'an invite', /#i=/.test(await code(a, 'i')));
    await a.click('#b-cancel');
    await contact(a, 'Bob').locator('.grow').click();
    await a.click('#b-p-verify');
    row('b-p-verify', 'click', 'verified ✔ in the pane and the row; the button goes', await holds(a, () => /verified ✔/.test(document.querySelector('#p-verified').textContent)) && /Bob ✔/.test(await a.textContent('#contacts')) && await a.isHidden('#b-p-verify'));
  });
  await step('contact in a chat', async () => {
    await connect(a, b);
    await chatUp(a, b);
    const pa = await textIs(a, '#peer', /Bob/);
    row('peer', 'A chats with its verified contact', 'its name with ✔, no code to compare; B is asked to compare', /^Bob ✔$/.test(pa) && await a.isHidden('#sas') && await b.isVisible('#sas'), pa, await b.textContent('#peer'));
    await b.click('#b-save-contact');
    row('b-save-contact', 'B', 'saved under the name A gave itself; the button goes; not verified', await holds(b, () => document.querySelector('#b-save-contact').hidden && document.querySelector('#peer').textContent === 'Alice'), '', await b.textContent('#peer'));
    await b.click('#b-sas-ok');
    row('b-sas-ok', 'B, for a contact', 'the contact becomes verified', await holds(b, () => document.querySelector('#peer').textContent === 'Alice ✔') && (await b.textContent('#verified')) === 'verified contact', '', await b.textContent('#peer'));
    await toSettings(a);
    await a.click('#b-id-temp');
    row('b-id-temp', 'with a chat open', 'refused with a reason', /Close your open chats/.test(await errText(a)) && (await me(a)) === handleA, await errText(a));
    await signIn(a, { text: keyA });
    row('b-id-do-load', 'with a chat open', 'refused; says how many chats', /1 open/.test(await textIs(a, '#error', /open/)), await errText(a));
    await a.click('#tab-chats');
    await leave(a, b);
    row('contacts', 'after the chat', 'the row is back at B, verified', await holds(b, () => /Alice ✔/.test(document.querySelector('#contacts').textContent)));
    // Someone else under Bob's name.
    const m = await T.open('mallory');
    await nick(m, 'Bob');
    await connect(a, m);
    await chatUp(a, m);
    row('imp-warn', 'a stranger who calls itself like a verified contact', 'A is warned', /not the “Bob” you verified/.test(await textIs(a, '#imp-warn', /verified/)) && await a.isVisible('#imp-warn') && await a.isVisible('#sas'), await a.textContent('#imp-warn'));
    await leave(a, m);
    await m.close();
  });
  await step('remove for good', async () => {
    await toChats(b);
    await contact(b, 'Alice').locator('.grow').click();
    await b.click('#b-p-remove');
    await toSettings(b);
    await b.click('#b-id-temp');
    await b.waitForTimeout(8500);
    await b.locator('#slots button', { hasText: 'Sign in' }).click();
    await b.locator('#slots input').fill(PASS);
    await b.locator('#slots input').press('Enter');
    await holds(b, () => /“B”/.test(document.querySelector('#id-desc').textContent), null, 15_000);
    await toChats(b);
    row('UID-21 b-p-remove', 'remove, switch identity within the 8 s of Undo, sign in again', 'the contact stays removed', await contact(b, 'Alice').count() === 0, '', await b.textContent('#contacts'));
    if (await contact(b, 'Alice').count()) { await contact(b, 'Alice').locator('.grow').click(); await b.click('#b-p-remove'); }
    await holds(b, () => document.querySelector('#toast').hidden, null, 12_000);
    await b.reload();
    await b.waitForSelector('#v-start:not([hidden])');
    await toSettings(b);
    await b.locator('#slots button', { hasText: 'Sign in' }).click();
    await b.locator('#slots input').fill(PASS);
    await b.locator('#slots button', { hasText: 'Sign in' }).click();
    await holds(b, () => /“B”/.test(document.querySelector('#id-desc').textContent), null, 15_000);
    row('b-p-remove', 'remove, wait for the toast to go, reload, sign in', 'the contact stays removed', await contact(b, 'Alice').count() === 0 && await b.isHidden('#toast'));
  });
  clean();
} catch (e) {
  check('identity flow', false, e.message.split('\n')[0]);
} finally {
  await T.close();
}
finish();
