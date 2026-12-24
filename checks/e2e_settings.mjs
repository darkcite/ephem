// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright 2026 Anton (darkcite)
// What a browser keeps between visits (docs/security/REVIEW-2026-12-24.md, WEB-1, 5, 6, 7):
//   - changing the label or passphrase of a saved identity keeps its contacts, in the key file
//     and in the copy on this device;
//   - connection settings survive a reload;
//   - a link opened in a tab that already runs Ephem is acted on;
//   - an invite of the other mode is offered to open there.
//
// Usage: node checks/e2e_settings.mjs   (build first with ./build.sh)
import { check, contactRow, finish, launch, openCode, PASS, serve, toAdd, toHome, toSettings, watch } from './e2e_lib.mjs';

const PASS2 = `${PASS} two`;
const srv = await serve();
const base = `http://127.0.0.1:${srv.address().port}/app/`;
const browser = await launch();

async function open(who, page = '') {
  const p = await (await browser.newContext({ acceptDownloads: true, serviceWorkers: 'block' })).newPage();
  p.setDefaultTimeout(15_000);
  watch(p, who);
  p.asked = [];
  p.answers = [];
  p.on('dialog', (d) => {
    p.asked.push(d.message());
    const x = p.answers.length ? p.answers.shift() : true;
    (x === false ? d.dismiss() : d.accept(typeof x === 'string' ? x : undefined)).catch(() => {});
  });
  await p.goto(base + page);
  await toSettings(p);
  return p;
}

/** Saves the identity (or saves it again) and returns the downloaded key file's path. */
async function save(p, label, pass) {
  await toSettings(p);
  await p.click('#b-id-save');
  await p.fill('#i-label', label);
  await p.fill('#i-pass', pass);
  await p.fill('#i-pass2', pass);
  const [d] = await Promise.all([p.waitForEvent('download'), p.click('#b-id-do-save')]);
  return d.path();
}

const hasContact = async (p) => (await contactRow(p, 'Alice')).first().waitFor({ timeout: 5000 }).then(() => true, () => false);

async function signIn(p, pass, file) {
  await toSettings(p);
  if (!file) {
    // The copy on this device: its row asks for the passphrase.
    await p.click('#slots li button:text("Sign in")');
    await p.fill('#slots li input[type=password]', pass);
    await p.click('#slots li button:text("Sign in")');
    await p.waitForSelector('#b-id-temp:not([hidden])');
    return;
  }
  await p.click('#b-id-load');
  await p.setInputFiles('#i-file', file);
  await p.fill('#i-pass-in', pass);
  await p.click('#b-id-do-load');
  await p.waitForSelector('#b-id-temp:not([hidden])');
}

try {
  const [a, b] = await Promise.all([open('alice'), open('bob')]);
  await a.fill('#i-nick', 'Alice');
  await a.dispatchEvent('#i-nick', 'change');
  await save(a, 'A', PASS);
  await toAdd(a);
  await a.waitForFunction(() => document.querySelector('#card .link')?.value.includes('#k='));
  const card = await a.inputValue('#card .link');

  await save(b, 'B', PASS);
  await toAdd(b);
  await b.fill('#t-card', card);
  await b.dispatchEvent('#t-card', 'input');
  await b.click('#b-add-card');
  check('a contact is added from a card', await hasContact(b));

  await toSettings(b);
  check('signed in, the save button says what it does', /Change label or passphrase/.test(await b.textContent('#b-id-save')), await b.textContent('#b-id-save'));
  const file = await save(b, 'B2', PASS2);
  check('after changing label and passphrase the contact is still there', await hasContact(b));
  await b.reload();
  await signIn(b, PASS2);
  check('…and in the copy on this device', await hasContact(b));
  const c = await open('other device');
  await signIn(c, PASS2, file);
  check('…and in the new key file', await hasContact(c));

  // Settings.
  await toSettings(c);
  await c.selectOption('#s-privacy', '2');
  for (const id of ['#c-v6', '#c-read']) await c.click(id);
  const read = () => c.evaluate(() => JSON.stringify([document.getElementById('s-privacy').value, document.getElementById('c-v6').checked, document.getElementById('c-read').checked]));
  const was = await read();
  await c.reload();
  await toSettings(c);
  check('connection settings survive a reload', (await read()) === was, `${was} → ${await read()}`);

  // A link opened in the running app.
  await c.evaluate((h) => { location.hash = h; }, card.slice(card.indexOf('#')));
  check('a contact card link opened in the running app opens "Add a contact"', await c.waitForSelector('#v-add:not([hidden])').then(() => true, () => false));

  // An invite of the other mode.
  await toHome(a);
  await a.click('#b-invite');
  await a.waitForFunction(() => [...document.querySelectorAll('.link')].some((l) => l.value.includes('#i=')));
  const invite = await a.evaluate(() => [...document.querySelectorAll('.link')].find((l) => l.value.includes('#i=')).value);
  const t = await open('tor', 'tor.html');
  await openCode(t);
  await t.fill('#t-code', invite);
  t.answers.push(false);
  await t.click('#b-apply');
  await t.waitForTimeout(300);
  check('a direct invite in Tor mode asks before leaving; "Cancel" stays', /direct mode invite/.test(t.asked.at(-1)) && /IP address/.test(t.asked.at(-1)) && t.url().includes('tor.html'), t.asked.at(-1));
  await openCode(t);
  await t.fill('#t-code', invite);
  t.answers.push(true, false);
  await t.click('#b-apply');
  await t.waitForURL((u) => !u.pathname.endsWith('tor.html')).catch(() => {});
  await t.waitForFunction(() => document.querySelector('#me')?.textContent !== '…');
  check('…"OK" opens it in direct mode, which asks before connecting', !t.url().includes('tor.html') && /IP address/.test(t.asked.at(-1)), t.asked.at(-1));
} catch (e) {
  check('flow', false, e.message.split('\n')[0]);
}
await browser.close();
srv.close();
finish();
