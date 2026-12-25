// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright 2026 Anton (darkcite)
// The lock code and the panic passphrase (docs/P2P-CHAT.md §38, §39).
//
// Usage: node checks/e2e_lock.mjs   (build first with ./build.sh)
import { check, connect, finish, launch, msgWith, PASS, problems, serve, toHome, toSettings, watch } from './e2e_lib.mjs';

const PANIC = 'nothing to see here';
const CODE = '4711';
const srv = await serve();
const base = `http://127.0.0.1:${srv.address().port}/app/`;
const browser = await launch();
const waits = (p, f, arg = null, ms = 25_000) => p.waitForFunction(f, arg, { timeout: ms }).then(() => true, () => false);

async function open(ctx, who) {
  const p = await ctx.newPage();
  p.setDefaultTimeout(20_000);
  watch(p, who);
  p.on('dialog', (d) => d.accept().catch(() => {}));
  await p.goto(base);
  await p.waitForFunction(() => document.querySelector('#me').textContent.startsWith('anon_') || document.querySelector('#me').textContent.length > 1);
  return p;
}
async function save(p, label, nick) {
  await toSettings(p);
  await p.fill('#i-nick', nick);
  await p.press('#i-nick', 'Tab');
  await p.click('#b-id-save');
  await p.fill('#i-label', label);
  await p.fill('#i-pass', PASS);
  await p.fill('#i-pass2', PASS);
  await Promise.all([p.waitForEvent('download'), p.click('#b-id-do-save')]);
  await p.waitForFunction((l) => document.querySelector('#slots').textContent.includes(l), label);
}
const set = async (p, a, b, button, x, y = x) => { await p.fill(a, x); await p.fill(b, y); await p.click(button); };
const setLock = (p, x, y) => set(p, '#i-lock', '#i-lock2', '#b-lock-set', x, y);
const setPanic = (p, x, y) => set(p, '#i-panic', '#i-panic2', '#b-panic-set', x, y);
const says = (p, sel, re) => p.waitForFunction(([s, r]) => new RegExp(r).test(document.querySelector(s).textContent), [sel, re.source]).then(() => true, () => false);
const unlock = async (p, code) => { await p.fill('#i-unlock', code); await p.press('#i-unlock', 'Enter'); };
const codes = (p) => p.evaluate(() => JSON.parse(localStorage.getItem('ephem-codes')));

const ctx = await browser.newContext(), other = await (await browser.newContext()).newPage();
watch(other, 'other');
await other.goto(base);
let p = await open(ctx, 'owner');

// ---- the lock -----------------------------------------------------------------------------------
await save(p, 'Home', 'Alice');
const before = await codes(p);
check('a panic mark is stored although none was set, so it tells nobody anything', before.p.length === 43 && before.l === '');
await toSettings(p);
await setLock(p, '12');
check('a lock code that is too short is refused', await says(p, '#error', /At least 4/));
await setLock(p, CODE, '4712');
check('…and one that is not the same twice', await says(p, '#error', /do not match/));
await setLock(p, CODE);
check('the lock is on, and its button is in the header', await says(p, '#lock-state', /^On/) && await p.isVisible('#b-lock'));

await connect(p, other);
await p.waitForSelector('#v-chat:not([hidden])');
await p.click('#b-lock');
check('the lock covers everything', await p.isVisible('#locked') && await p.isHidden('#v-chat') && await p.isHidden('header') && await p.evaluate(() => document.activeElement.id) === 'i-unlock');
await other.fill('#t-msg', 'are you there?');
await other.press('#t-msg', 'Enter');
await p.waitForFunction(() => document.querySelector('#log').textContent.includes('are you there?'));
await other.waitForTimeout(1500);
check('the chat goes on under it, and its messages are not marked as read', !/read|✓✓/.test(await msgWith(other, 'me', 'are you there?').textContent()), await msgWith(other, 'me', 'are you there?').textContent());
await p.keyboard.press('Alt+3');
check('keys do nothing under the lock', await p.evaluate(() => document.querySelector('#v-settings').hidden));
await unlock(p, '0000');
check('a wrong code does not open it', await says(p, '#locked-state', /not the code/) && await p.isVisible('#locked'));
await unlock(p, '0000');
await unlock(p, '0000');
await unlock(p, CODE);
check('after three wrong codes even the right one has to wait', await says(p, '#locked-state', /Try again in \d+ s/));
await p.waitForTimeout(5200);
await unlock(p, CODE);
check('the right code opens it, and the chat is as it was', await p.isHidden('#locked') && await p.isVisible('#v-chat'));
check('…now the message is read', await other.waitForFunction(() => /✓✓|read/.test([...document.querySelectorAll('#log li.me')].at(-1).innerHTML)).then(() => true, () => false));

await p.click('#b-lock');
await toHome(other);
await other.click('#b-invite');
await other.waitForFunction(() => document.querySelector('#v-code .link')?.value.includes('#i='));
const link = await other.inputValue('#v-code .link');
await p.evaluate((f) => { location.hash = f; }, link.slice(link.indexOf('#')));
await p.waitForTimeout(1500);
check('a link opened under the lock waits', await p.locator('#chats li').count() === 1);
await unlock(p, CODE);
check('…and opens after it', await waits(p, () => document.querySelectorAll('#chats li').length === 2));

await p.evaluate(() => { const real = Date.now.bind(Date); Date.now = () => real() + 6 * 60_000; });
check('it locks by itself when nobody touches it', await waits(p, () => !document.querySelector('#locked').hidden, null, 12_000));
await p.reload();
check('it asks for the code when Ephem starts', await waits(p, () => !document.querySelector('#locked').hidden));
await unlock(p, CODE);

// ---- the panic passphrase -----------------------------------------------------------------------
await toSettings(p);
await setPanic(p, 'short');
check('a short panic passphrase is refused', await says(p, '#error', /At least 12/));
await setPanic(p, PASS);
check('so is the passphrase of an identity here', await says(p, '#error', /passphrase of “Home”/));
await setPanic(p, PANIC);
check('a panic passphrase is set', await says(p, '#panic-state', /^Set/));
const after = await codes(p);
check('what is stored looks the same as before', after.p.length === before.p.length && Object.keys(after).sort().join() === [...Object.keys(before), 'f', 'w'].sort().join() && after.p !== before.p, JSON.stringify(Object.keys(after)));
await p.click('#b-id-save');
await p.fill('#i-pass', PANIC);
await p.fill('#i-pass2', PANIC);
await p.fill('#i-label', 'Other');
await p.click('#b-id-do-save');
check('no identity can be saved under it', await says(p, '#error', /cannot be the passphrase/));

const second = await open(ctx, 'second tab');
await second.waitForSelector('#locked:not([hidden])');
await p.reload();
await unlock(p, CODE);
await toSettings(p);
const old = await p.evaluate(() => document.querySelector('#slots').textContent);
const signIn = async (q, pw) => {
  await q.locator('#slots li', { hasText: 'Home' }).locator('button', { hasText: 'Sign in' }).click();
  await q.locator('#slots input[type=password]').first().fill(pw);
  await q.locator('#slots input[type=password]').first().press('Enter');
};
await p.evaluate(() => sessionStorage.setItem('ephem-board-draft:some:new', 'not sent yet'));
await signIn(p, PANIC);
check('typed at sign-in, it signs in to “Home”', await waits(p, () => /in use/.test(document.querySelector('#slots')?.textContent || '')));
const now = await p.evaluate(() => document.querySelector('#slots').textContent);
check('…which is another, empty identity', now.includes('Home') && now !== old, `${old} → ${now}`);
check('no error or word about it is on screen', await p.isHidden('#error') && !/eras|panic was/i.test(await p.textContent('#status')));
check('nothing of the old one is stored, and the settings are new', await p.evaluate(() => Object.keys(localStorage).sort().join()) !== '' && !(await p.evaluate(() => JSON.stringify(localStorage))).includes('Alice') && await p.evaluate(() => Object.keys(sessionStorage).length) === 0, await p.evaluate(() => Object.keys(localStorage).join()));
check('the other tab started again, too', await waits(second, () => /Home/.test(document.querySelector('#slots')?.textContent || '') || document.querySelector('#locked')?.hidden === false));
check('the lock is still there, with the panic passphrase as its code', (await codes(p)).l !== '' && await p.isVisible('#b-lock'));
await p.click('#b-lock');
await unlock(p, CODE);
check('…the old lock code no longer works', await says(p, '#locked-state', /not the code/));
await unlock(p, PANIC);
check('…the panic passphrase opens it', await p.isHidden('#locked'));

// From the lock screen.
await setPanic(p, 'another way out');
await p.click('#b-lock');
await p.reload();
await unlock(p, 'another way out');
check('typed on the lock screen, it erases as well, and opens', await waits(p, () => document.querySelector('#locked')?.hidden && /Home/.test(document.querySelector('#slots')?.textContent || '')));

// The lock was turned off in another tab, but this one still shows it.
await toSettings(p);
await setPanic(p, 'a third way out');
await p.click('#b-lock');
await p.evaluate(() => { localStorage.setItem('ephem-codes', JSON.stringify({ ...JSON.parse(localStorage.getItem('ephem-codes')), l: '' })); localStorage.setItem('ephem-planted', '1'); });
await unlock(p, 'a third way out');
check('it also erases on a lock that another tab turned off', await waits(p, () => !localStorage.getItem('ephem-planted')));
check('no page errors', problems.length === 0, problems.join(' | '));
await browser.close();
srv.close();
finish();
