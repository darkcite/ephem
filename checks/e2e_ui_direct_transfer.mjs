// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright 2026 Anton (darkcite)
// Direct mode, identity transfer (§7.6) between two profiles: refusals on both sides, "They
// differ", wrong passphrase, "Keep it", and "Remove it from this device", also while the old
// device has another chat open.
//
// Usage: node checks/e2e_ui_direct_transfer.mjs   (build first with ./build.sh)
import { check, connect, finish, openCode, openSettings, PASS, toChats, toSettings } from './e2e_lib.mjs';
import { chatUp, clean, errText, holds, row, saveIdentity, setup, step, textIs } from './e2e_ui_direct_lib.mjs';

const T = await setup();
const me = (p) => p.textContent('#me');
const code = async (p, kind) => {
  await p.waitForFunction((k) => document.querySelector('#v-code .link')?.value.includes(`#${k}=`), kind, { timeout: 20_000 });
  return p.inputValue('#v-code .link');
};
const slotCount = (p) => p.locator('#slots li').count();
/** New device `n` asks, old device `o` answers, both compare: until the safety code is shown. */
async function begin(o, n) {
  await openSettings(o);
  await openSettings(n);
  await toSettings(n);
  await n.click('#b-id-receive');
  const inv = await code(n, 'i');
  await openCode(o);
  await o.fill('#t-code', inv);
  await o.click('#b-apply');
  const ans = await code(o, 'a');
  await n.fill('#t-answer', ans);
  await n.click('#b-answer');
  await Promise.all([o, n].map((p) => p.waitForSelector('#v-transfer:not([hidden])', { timeout: 30_000 })));
}
const send = async (o, n) => {
  await o.click('#b-xfer-ok');
  await n.click('#b-xfer-ok');
  await Promise.all([n.waitForSelector('#xfer-unlock:not([hidden])'), o.waitForSelector('#xfer-sent:not([hidden])')]);
};
try {
  const [o, n, c] = await Promise.all([T.open('old'), T.open('new'), T.open('carol')]);
  await saveIdentity(o, 'Main', 'Alice');
  const handle = await me(o);

  await step('refusals', async () => {
    await openSettings(n);
    await toSettings(n);
    n.say(false);
    await n.click('#b-id-receive');
    row('b-id-receive', 'question refused', 'nothing happens', await n.isVisible('#v-settings') && await n.locator('#chats li').count() === 0, '', n.asked.at(-1));
    await n.click('#b-id-receive');
    const inv = await code(n, 'i');
    row('b-id-receive', 'confirmed', 'a transfer code with instructions', (await n.textContent('#code-title')) === 'Receive an identity' && /old device/.test(await n.textContent('#code-help')));
    await openCode(c);
    await c.fill('#t-code', inv);
    await c.click('#b-apply');
    row('b-apply', 'the transfer code at a temporary identity', 'refused with a reason', /Sign in with the identity you want to move/.test(await textIs(c, '#error', /Sign in/)), await errText(c));
    o.say(false);
    await openCode(o);
    await o.fill('#t-code', inv);
    await o.click('#b-apply');
    row('b-apply', 'the transfer code at the old device, question refused', 'no answer is made', /asks for your identity “Main”/.test(o.asked.at(-1)) && await o.locator('#chats li').count() === 0, o.asked.at(-1));
    await n.click('#b-cancel').catch(() => {});
    if (await n.locator('#chats li').count()) { await toChats(n); await n.locator('#chats li').first().click(); await n.click('#b-cancel'); }
  });

  await step('they differ', async () => {
    await begin(o, n);
    const [so, sn] = [await o.textContent('#xfer-digits'), await n.textContent('#xfer-digits')];
    row('xfer sas', 'both connected', 'the same code on both', so === sn && /^\d{3} \d{3}$/.test(so), so, sn);
    await o.click('#b-xfer-ok');
    row('b-xfer-ok', 'the old device alone', 'it waits; nothing is sent yet', /Waiting for the new device/.test(await o.textContent('#xfer-state')) && await n.isHidden('#xfer-unlock'), await o.textContent('#xfer-state'));
    await n.click('#b-xfer-bad');
    await Promise.all([o, n].map((p) => p.waitForSelector('#v-note:not([hidden])')));
    row('b-xfer-bad', 'the new device: they differ', 'it ends on both; no identity arrives', (await me(n)) !== handle && (await me(o)) === handle && /intercepted/.test(await n.textContent('#note-text')), await o.textContent('#note-text'), await n.textContent('#note-text'));
    await o.click('#b-again');
    await n.click('#b-again');
  });

  await step('keep', async () => {
    await begin(o, n);
    await send(o, n);
    row('b-xfer-ok', 'both', 'the old device: “Identity sent”; the new one asks for the passphrase and names the identity', await o.isVisible('#b-xfer-keep') && await n.isVisible('#i-xfer-pass'), await o.textContent('#xfer-sent h2'), await n.textContent('#xfer-unlock h2'));
    await n.fill('#i-xfer-pass', 'not the passphrase');
    await n.click('#b-xfer-unlock');
    row('i-xfer-pass b-xfer-unlock', 'wrong passphrase', 'refused; can be tried again', /Wrong passphrase/.test(await textIs(n, '#error', /Wrong/)) && await n.isVisible('#xfer-unlock'), '', await errText(n));
    await n.uncheck('#c-xfer-remember');
    await n.fill('#i-xfer-pass', PASS);
    n.say(false); // no backup now
    await n.click('#b-xfer-unlock');
    await holds(n, (h) => document.querySelector('#me').textContent === h, handle, 15_000);
    row('b-xfer-unlock', 'right passphrase, Remember off', 'the same identity; not in the device list; offers a backup', (await me(n)) === handle && /Main/.test(await n.textContent('#id-desc')) && await slotCount(n) === 0 && /backup/i.test(n.asked.at(-1)), '', n.asked.at(-1));
    await o.click('#b-xfer-keep');
    row('b-xfer-keep', 'click', 'the old device keeps it', await o.isVisible('#v-start') && (await me(o)) === handle && await slotCount(o) === 1);
    await toSettings(n);
    await n.click('#b-id-temp');
  });

  await step('remove', async () => {
    await begin(o, n);
    await send(o, n);
    await n.fill('#i-xfer-pass', PASS);
    const [dl] = await Promise.all([n.waitForEvent('download'), n.click('#b-xfer-unlock')]);
    await holds(n, (h) => document.querySelector('#me').textContent === h, handle, 15_000);
    row('c-xfer-remember b-xfer-unlock', 'Remember on, backup accepted', 'signed in, in the device list, a key file', (await me(n)) === handle && await holds(n, () => document.querySelectorAll('#slots li').length === 1) && dl.suggestedFilename() === 'ephem-Main.p2pkey', '', dl.suggestedFilename());
    o.say(false);
    await o.click('#b-xfer-remove');
    row('b-xfer-remove', 'question refused', 'nothing changes', (await me(o)) === handle && await o.isVisible('#b-xfer-remove'), o.asked.at(-1));
    await o.click('#b-xfer-remove');
    await holds(o, (h) => document.querySelector('#me').textContent !== h, handle);
    await toSettings(o);
    row('b-xfer-remove', 'confirmed', 'the old device has a new temporary identity and no copy in its list', (await me(o)) !== handle && /Temporary/.test(await o.textContent('#id-desc')) && await holds(o, () => document.querySelectorAll('#slots li').length === 0), await o.textContent('#id-desc'));
  });

  await step('remove with another chat open', async () => {
    // The roles change: `n` holds the identity now, `o` receives it back.
    await connect(n, c);
    await chatUp(n, c);
    await begin(n, o);
    await send(n, o);
    await o.fill('#i-xfer-pass', PASS);
    o.say(false);
    await o.click('#b-xfer-unlock');
    row('b-xfer-unlock', 'the way back', 'the first device has the identity again', await holds(o, (h) => document.querySelector('#me').textContent === h, handle, 15_000));
    await n.click('#b-xfer-remove');
    const why = await textIs(n, '#error', /[Cc]lose/); // the next page hides it
    await toSettings(n);
    row('UID-22 b-xfer-remove', 'while another chat is open', 'the identity is removed, or a message says that chats must be closed first', (await me(n)) !== handle || /[Cc]lose/.test(why) || n.asked.some((x) => /close/i.test(x)), `still “${await n.textContent('#id-desc')}”, error “${why}”, ${await slotCount(n)} remembered`);
  });
  clean();
} catch (e) {
  check('transfer flow', false, e.message.split('\n')[0]);
} finally {
  await T.close();
}
finish();
