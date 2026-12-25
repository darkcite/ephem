// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright 2026 Anton (darkcite)
// Introducing two people to each other (docs/P2P-CHAT.md §37), the same in both modes: `u` has a chat
// with `a` and one with `b` open, and the one with `b` on screen. `within` = ms a new chat may take.
import { check, msgWith } from './e2e_lib.mjs';

const line = (p, t, ms = 15_000) => p.waitForFunction((x) => document.querySelector('#chat-slot #log')?.textContent.includes(x), t, { timeout: ms }).then(() => true, () => false);

async function propose(u, name) {
  await u.click('#b-intro');
  await u.click(`#intro-list button:has-text("${name}")`);
}

export async function introduce({ u, a, b }, within) {
  await propose(u, 'Alice');
  for (const [p, other] of [[a, 'Bob'], [b, 'Alice']]) {
    await p.waitForSelector('#intro-ask:not([hidden])', { timeout: 15_000 });
    check(`${other === 'Bob' ? 'Alice' : 'Bob'} is asked, with the name of the other`, (await p.textContent('#intro-text')).includes(`“${other}`), await p.textContent('#intro-text'));
  }
  await propose(u, 'Alice');
  check('the same two are not asked twice', /asked already/.test(await u.textContent('#error')));

  await a.click('#b-intro-yes');
  check('Alice agreed: she is told that Bob has to agree, too', await line(a, 'once they agree'));
  await b.click('#b-intro-no');
  check('Bob declined: Alice is told, and no chat opens', await line(a, 'did not happen') && await a.locator('#chats li').count() === 1);
  check('…and whoever introduces them sees it', await line(u, 'do not want to be introduced'));

  await propose(u, 'Alice');
  await a.waitForSelector('#intro-ask:not([hidden])', { timeout: 15_000 });
  await b.click('#b-intro-no');
  check('Bob declined before Alice answered: her question goes away', await a.waitForSelector('#intro-ask', { state: 'hidden', timeout: 15_000 }).then(() => true, () => false));

  await propose(u, 'Alice');
  await a.click('#b-intro-yes');
  await a.fill('#t-msg', 'I am still writing');
  await b.click('#b-intro-yes');
  const met = await Promise.all([[a, 'Bob'], [b, 'Alice']].map(([p]) => p.waitForFunction(() => document.querySelectorAll('#chats li').length === 2, null, { timeout: within }).then(() => true, () => false)));
  check('both agreed: a new chat is in both lists', met.every(Boolean));
  check('it does not take the screen from what Alice is writing', await a.inputValue('#t-msg') === 'I am still writing');
  check('whoever introduced them is told that it worked', await line(u, 'are connected with', within));
  for (const p of [a, b]) await p.locator('#chats li:not(.active)').first().click();
  check('the new chat says who introduced them, and to compare codes', await line(a, 'introduced you. Compare') && await line(b, 'introduced you. Compare'));
  check('their safety codes match', await a.textContent('#sas-digits') === await b.textContent('#sas-digits'));
  await a.fill('#t-msg', 'nice to meet you');
  await a.press('#t-msg', 'Enter');
  check('they chat with each other', await msgWith(b, 'them', 'nice to meet you').waitFor({ timeout: 15_000 }).then(() => true, () => false));
  check('…and the introducer gets none of it', !(await u.evaluate(() => document.body.textContent)).includes('nice to meet you'));
  check('the old chats go on', await u.locator('#chats li').count() === 2);
}
