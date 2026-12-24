// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright 2026 Anton (darkcite)
// Contact cards in Tor mode, three clients: making, copying, sharing and resetting a card, its
// validity, adding someone from it (pasted, by link, with another name), what is no card, the
// question on the first dial (decline, accept), a card used twice, by two people, reset, expired.
//
// Needs `checks/tor-lab/lab.sh up` and `./build.sh`. UI_ONLY=<regex> runs some steps only.
import { toAdd, toChats, toHome, toSettings } from '../e2e_lib.mjs';
import { call, chatUp, clear, contact, copied, dismissErr, errText, got, holds, invite, paste, reach, row, run, saveIdentity, say, seen, setSkew, shared, step, T, text, textIs, time, up } from './e2e_ui_tor_chat_lib.mjs';

const cardOf = async (p) => {
  await toAdd(p);
  await p.waitForFunction(() => document.querySelector('#card .link')?.value.includes('#k='));
  return p.inputValue('#card .link');
};
const addCard = async (p, link, name) => {
  await toAdd(p);
  await p.fill('#t-card', link);
  if (name != null) await p.fill('#i-card-name', name);
  await p.click('#b-add-card');
};
const ended = async (p, ms = 90_000) => {
  await p.waitForFunction(() => !document.querySelector('#v-note').hidden && !/Connecting/.test(document.querySelector('#note-title')?.textContent), null, { timeout: ms }).catch(() => {});
  return seen(p, '#v-note');
};

await run(async ({ base, open }) => {
  const [a, b, c] = await Promise.all([open('A'), open('B'), open('C')]);
  let card;
  await step('card pane', async () => {
    await toAdd(a);
    row('#card-none', 'temporary identity', 'a card needs a saved identity, with a button', /saved identity/.test(await seen(a, '#card-none')) && await a.isHidden('#card'));
    await a.click('#b-card-save');
    row('#b-card-save', 'click', 'opens the identity card in Settings', await a.isVisible('#identity-card'));
    await saveIdentity(a, 'A', 'Alice');
    card = await cardOf(a);
    row('#card', 'signed in', 'QR code, #k= link, valid for 30 days', await a.locator('#card .qr svg').count() === 1 && /works until/.test(await text(a, '#card-expiry')), await text(a, '#card-expiry'));
    await a.click('#card .copy');
    await a.click('#card .share');
    row('#card .copy, .share', 'click', 'clipboard and share sheet get the link', await copied(a) === card && await shared(a) === card);
    row('#card', 'opened again', 'the same card', await cardOf(a) === card);
    // The validity select applies to a new card.
    await a.selectOption('#s-card-ttl', '0');
    await a.waitForTimeout(300);
    row('#s-card-ttl', '"Never expires" with a card that exists', 'the page says that it needs a reset, or the card changes', /never/i.test(await text(a, '#card-expiry')) || /reset/i.test(await seen(a, '#card')), await text(a, '#card-expiry'));
    a.say(false);
    await toSettings(a);
    await a.click('#b-card-reset');
    row('#b-card-reset', 'No', 'asks; the card stays', /Reset your contact card/.test(a.asked.at(-1)) && await cardOf(a) === card, a.asked.at(-1));
    await toSettings(a);
    await a.click('#b-card-reset');
    const fresh = await cardOf(a);
    row('#b-card-reset', 'Yes, with "Never expires"', 'another card that never expires', fresh !== card && /never expires/.test(await text(a, '#card-expiry')), await text(a, '#card-expiry'));
    await a.selectOption('#s-card-ttl', '30');
    await toSettings(a);
    await a.click('#b-card-reset');
    card = await cardOf(a);
    await toChats(a);
    await a.click('#b-share-card');
    row('#b-share-card', 'click under the contacts', 'the card pane', await a.isVisible('#v-add') && await a.isVisible('#card'));
  });

  await step('adding from a card', async () => {
    await dismissErr(b);
    await addCard(b, card);
    row('#b-add-card', 'temporary identity', 'refused: sign in first', /saved identity/.test(await errText(b)), '', await errText(b));
    await saveIdentity(b, 'B', 'Bob');
    await saveIdentity(c, 'C', 'Carol');
    await addCard(b, 'https://example.org/');
    row('#b-add-card', 'something else', '"not a contact card"', /not a contact card/.test(await errText(b)), '', await errText(b));
    await dismissErr(a);
    await addCard(a, card);
    row('#b-add-card', 'one\'s own card', 'refused with the reason', /your own/i.test(await errText(a)), await errText(a));
    await dismissErr(b);
    await toAdd(b);
    await b.fill('#t-card', card);
    row('#t-card', 'a card is pasted', 'the name is suggested', await b.inputValue('#i-card-name') === 'Alice', '', await b.inputValue('#i-card-name'));
    await b.fill('#i-card-name', 'Alice from work');
    await b.click('#b-add-card');
    await toChats(b);
    row('#b-add-card', 'with another name', 'the contact is listed under it, Connect offered', await contact(b, 'Alice from work').locator('button', { hasText: 'Connect' }).isVisible(), '', await text(b, '#contacts'));
    await addCard(b, card);
    row('#b-add-card', 'the same card again', 'still one contact', await b.locator('#contacts li').count() === 1, '', `${await text(b, '#contacts')} ${await errText(b)}`);
    // Through the code sheet and as a link.
    await toHome(c);
    await paste(c, card);
    row('#b-apply', 'a card in the code sheet', 'opens Add a contact, filled', await c.isVisible('#v-add') && await c.inputValue('#t-card') === card && await c.inputValue('#i-card-name') === 'Alice');
    await c.click('#b-add-card');
    row('contact from a card', 'in C\'s list', 'Alice, Connect', await contact(c, 'Alice').count() === 1, '', await text(c, '#contacts'));
    const c2 = await open('C2', { ctx: c.context(), hash: card.slice(card.indexOf('#')) });
    row('#k= link', 'opened in a new tab', 'Add a contact, filled; the code leaves the address bar', await holds(c2, () => !document.querySelector('#v-add').hidden && document.querySelector('#i-card-name').value === 'Alice') && !c2.url().includes('#k='));
    await setSkew(c2, 31 * 86_400_000);
    await saveIdentity(c2, 'C2', 'Late');
    await addCard(c2, card);
    row('expired card', 'added 31 days later', 'refused: the card has expired', /expired/.test(await errText(c2)), '', await errText(c2));
    await setSkew(c2, 0);
    await c2.close();
    await Promise.all([a, b, c].map(reach));
  });

  let declined = 0;
  await step('decline', async () => {
    await toHome(a);
    const t = Date.now();
    await call(b, 'Alice');
    await a.waitForSelector('#card-req:not([hidden])', { timeout: T });
    time('first dial with a card: Connect to the question on the other side', Date.now() - t);
    const q = await textIs(a, '#card-req-text', /Bob/, 15_000);
    row('#card-req', 'B connects with the card', 'A is asked, with B\'s name; no chat, no field yet', /Bob.*from your contact card/.test(q) && await a.isHidden('#log') && await a.isHidden('#f-send'), q);
    // What B may do meanwhile.
    await b.waitForSelector('#v-chat:not([hidden])', { timeout: T });
    const bsees = await seen(b, '#chat-slot');
    row('#card-req', 'on B while A decides', 'B is told that A must accept first', /accept|waiting|asked/i.test(bsees), '', bsees);
    await say(b, 'hello?');
    const tick = await b.waitForFunction(() => document.querySelector('#log li.me .tick.ok'), null, { timeout: 15_000 }).then(() => 'delivered', () => 'pending');
    row('message before the answer', 'B writes', 'A does not see its text', !(await seen(a, '#pane')).includes('hello?') && !(await seen(a, '#chats')).includes('hello?'), await seen(a, '#chats'), tick);
    await a.click('#b-card-decline');
    declined = Date.now();
    const nb = await ended(b);
    row('#b-card-decline', 'click', 'A: closed, no contact; B is told', await a.locator('#contacts li').count() === 0 && nb !== '', await seen(a, '#v-note'), nb);
    await clear(a, b);
  });

  await step('used card', async () => {
    // B's first dial used up its card secret; A declined, so B is nobody's contact now.
    await toHome(a);
    const t = Date.now();
    await call(b, 'Alice');
    const again = await a.waitForSelector('#card-req:not([hidden])', { timeout: 60_000 }).then(() => true, () => false);
    const nb = again ? await seen(b, '#chat-slot') : await ended(b);
    time('second dial after a decline: to the outcome', Date.now() - t);
    row('used card', 'B connects again after a decline', 'A is asked again, or B is told that the card was used', again || (/card|used|declin/i.test(nb) && !/direct connection/.test(nb)), `asked: ${again}`, nb);
    await clear(a, b);
    // Adding the same card again. A decline silences new card requests for a minute (CARD_QUIET_MS).
    await b.waitForTimeout(Math.max(0, 61_000 - (Date.now() - declined)));
    await addCard(b, card);
    await toHome(a);
    await call(b, 'Alice');
    const re = await a.waitForSelector('#card-req:not([hidden])', { timeout: 60_000 }).then(() => true, () => false);
    row('used card', 'B adds the same card again and connects', 'A is asked again', re, '', re ? '' : await ended(b));
    if (re) {
      await a.click('#b-card-accept');
      const n = await textIs(a, '#peer', /^Bob/, 20_000);
      row('#b-card-accept', 'click', 'the chat opens on A, B is a contact', await a.isVisible('#log') && await a.isVisible('#f-send') && /^Bob/.test(n), n);
      await say(b, 'thanks');
      const ok = await got(a, 'thanks');
      await say(a, 'welcome');
      row('accepted', 'messages', 'both ways', ok && await got(b, 'welcome'));
      await clear(a, b);
      await toHome(b);
      await call(a, 'Bob');
      await chatUp(a, b);
      row('Connect', 'A dials the accepted contact', 'connected without a question', await b.isHidden('#card-req') && await a.isHidden('#card-req'), await text(a, '#peer'), await text(b, '#peer'));
    }
    await clear(a, b);
  });

  await step('second person, then reset', async () => {
    await toHome(a);
    await call(c, 'Alice');
    const asked = await a.waitForSelector('#card-req:not([hidden])', { timeout: 90_000 }).then(() => true, () => false);
    row('one card, two people', 'C connects with the card B used', 'A is asked (each person once)', asked, await text(a, '#card-req-text'));
    // The caller gives up while A is asked.
    await c.click('#b-leave');
    const gone = await holds(a, () => document.querySelector('#card-req') === null || document.querySelector('#card-req').hidden, null, 60_000);
    row('#card-req', 'C leaves before the answer', 'the question goes away on A', gone, await seen(a, '#chat-slot'));
    await clear(a, c);
    await toSettings(a);
    await a.click('#b-card-reset');
    await addCard(c, card);
    await toHome(a);
    await call(c, 'Alice');
    const nc = await ended(c, 60_000);
    row('reset card', 'C connects with a card that was reset', 'A is not asked; C is told that the card does not work any more', await a.locator('#card-req:visible').count() === 0 && /card|reset|valid|contact/i.test(nc) && !/direct connection/.test(nc), '', nc || await seen(c, '#v-note'));
    await clear(a, c);
    // B, an accepted contact, is not affected.
    await toHome(a);
    await call(b, 'Alice');
    await chatUp(a, b);
    row('reset card', 'a contact connects', 'not affected', await a.isHidden('#card-req'));
    await clear(a, b);
  });
});
