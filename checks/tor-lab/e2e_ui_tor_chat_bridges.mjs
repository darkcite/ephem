// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright 2026 Anton (darkcite)
// The "Tor connection" settings, control by control: automatic and own bridges, lines that cannot
// be used, a broker that does not answer, the fallback checkbox, the #b= link, back to automatic,
// and what is kept over a reload. One client at a time, a second one for a chat at the end.
//
// Needs `checks/tor-lab/lab.sh up` and `./build.sh`. UI_ONLY=<regex> runs some steps only.
import { toHome, toSettings } from '../e2e_lib.mjs';
import { labBridges } from './tor_env.mjs';
import { chatUp, clear, dismissErr, errText, holds, invite, join, paste, reach, row, run, saveIdentity, seen, step, text, textIs, time, up } from './e2e_ui_tor_chat_lib.mjs';

const WAITS = () => { if (!sessionStorage.getItem('seen')) { sessionStorage.setItem('seen', '1'); localStorage.setItem('ephem-bridges', '1'); } };
const FP = '2B280B23E1107BB62ABFC40DDCC8824814F80A72';
async function use(p, lines, fallback = false) {
  await toSettings(p);
  await p.check('#r-br-custom');
  await p.fill('#t-bridges', lines);
  await p.setChecked('#c-br-fallback', fallback);
  await p.click('#b-br-apply');
  await p.waitForTimeout(300);
}

await run(async ({ base, open }) => {
  // The lab's network settings, but the bridges as a user sets them. "My own bridges" was
  // chosen in this browser before, so that Tor does not start with the real broker.
  const a = await open('A', { tor: { bridges: null }, init: WAITS });
  await step('waiting for bridges', async () => {
    const s = await textIs(a, '#tor-state', /waits for your own bridges/);
    row('#tor-state', 'own bridges chosen, none here yet', 'Tor waits, the chip says so', /waits for your own bridges/.test(s), `${await text(a, '#status')} | ${s}`);
    await toHome(a);
    await a.click('#b-invite');
    await a.waitForTimeout(500);
    const e = await errText(a);
    row('#b-invite', 'while Tor waits for bridges', 'refused; the message names the bridges setting, not a blocked broker', e !== '' && /waiting|sign in|bridges/i.test(e) && !/may be blocked/.test(e), e);
    await dismissErr(a);
    const chip = await text(a, '#status');
    row('#status', 'on the New page while Tor waits for bridges', 'the chip still says that Tor waits', /waits/.test(chip), chip);
  });

  await step('radio buttons', async () => {
    await toSettings(a);
    await a.check('#r-br-custom');
    const shown = await a.isVisible('#t-bridges');
    await a.check('#r-br-auto');
    row('#r-br-custom, #r-br-auto', 'pick one, then the other', 'the lines field shows, then goes', shown && await a.isHidden('#t-bridges'));
  });

  await step('lines that cannot be used', async () => {
    for (const [what, lines, re] of [
      ['nothing', '', /No usable snowflake bridge/],
      ['obfs4', `obfs4 198.51.100.1:443 ${FP} cert=x iat-mode=0`, /Line 1: not used: obfs4/],
      ['webtunnel', `webtunnel 192.0.2.3:1 ${FP} url=https://example.org/x`, /Line 1: not used/],
      ['no fingerprint', 'snowflake 192.0.2.3:80 url=https://example.org/', /Line 1: not used/],
      ['http broker', `snowflake 192.0.2.3:80 ${FP} url=http://example.org/`, /Line 1/],
      ['junk', 'hello world', /Line 1: not used/],
    ]) {
      await use(a, lines);
      const p = await seen(a, '#br-problems');
      row('#b-br-apply', `${what}`, 'the line and the reason; Tor does not start', re.test(p) && /waits|cannot be used/.test(await text(a, '#tor-state')), p);
    }
    row('#b-br-share', 'nothing saved', 'not offered', await a.isHidden('#b-br-share'));
  });

  await step('dead broker', async () => {
    const t = Date.now();
    await use(a, labBridges(undefined, true));
    const st = await textIs(a, '#br-state', /using your bridges/);
    row('#b-br-apply', 'a valid line whose broker does not answer', 'Tor starts with it', /using your bridges/.test(st), st);
    await a.waitForTimeout(40_000);
    const s = await text(a, '#tor-state');
    row('#tor-state', '40 s with a dead broker', 'says that the broker cannot be reached', /broker|unreachable|cannot|not reach|failed|proxy/i.test(s), `${Math.round((Date.now() - t) / 1000)} s: ${s}; chip: ${await text(a, '#status')}`);
    // An invite made now says that it cannot work yet.
    await invite(a);
    row('#b-invite', 'Tor cannot connect', 'the invite screen or the chip says that Tor is not up', /tor|start|connect/i.test(await seen(a, '#status')), `chip: ${await text(a, '#status')}`);
    await clear(a);
  });

  await step('replace the lines', async () => {
    a.say(false);
    await use(a, `obfs4 198.51.100.1:443 ${FP} cert=x iat-mode=0\n${labBridges()}`, true);
    row('#b-br-apply', 'other lines while Tor runs, No to the reload', 'asks to reload; the state says that the setting applies later', /page reloads/.test(a.asked.at(-1) || '') && await a.isVisible('#br-state'), `${a.asked.at(-1)} | ${await text(a, '#br-state')}`);
    row('#c-br-fallback', 'ticked and applied', 'it stays ticked, the lines show without the marker', await a.isChecked('#c-br-fallback') && !/# ephem/.test(await a.inputValue('#t-bridges')), (await a.inputValue('#t-bridges')).slice(0, 80));
    // Temporary identity: the lines live in this tab only.
    await saveIdentity(a, 'A', 'Alice');
    await a.reload();
    await up(a);
    row('reload', 'signed out', 'Tor waits for the bridges of the key file', /waits for your own bridges/.test(await textIs(a, '#tor-state', /waits/)), await text(a, '#tor-state'));
    await toSettings(a);
    const li = a.locator('#slots li', { hasText: 'A' });
    await li.locator('button', { hasText: 'Sign in' }).click();
    await li.locator('input[type=password]').fill('correct horse battery staple');
    const t = Date.now();
    await li.locator('button', { hasText: 'Sign in' }).click();
    await textIs(a, '#br-state', /using your bridges/, 15_000);
    row('#slots Sign in', 'the lines are in the key file', 'they are filled in with the fallback box, Tor uses them', await a.isChecked('#r-br-custom') && await a.isChecked('#c-br-fallback') && /using your bridges/.test(await text(a, '#br-state')), await text(a, '#br-state'));
    await reach(a);
    time('own bridges (dead broker first, then the lab), fallback on: to reachable', Date.now() - t);
    row('#tor-state', 'wait', 'Reachable through Tor', true, await text(a, '#tor-state'));
    row('#b-br-apply', 'obfs4 line beside good ones', 'noted, not fatal', true, await seen(a, '#br-problems'));
  });

  await step('share link', async () => {
    await toSettings(a);
    await a.click('#b-br-share');
    const link = await a.inputValue('#br-link');
    row('#b-br-share', 'click', 'a #b= link with the lines', /tor\.html#b=/.test(link) && Buffer.from(link.split('#b=')[1], 'base64url').toString() === (await a.inputValue('#t-bridges')).trim(), link.slice(0, 80));
    const hash = link.slice(link.indexOf('#'));
    const b = await open('B', { hash });
    await b.waitForFunction(() => document.querySelector('#t-bridges').value !== '');
    row('#b= link', 'opened by B', 'Settings open, filled, "check them", not applied', /check them/.test(await seen(b, '#br-state')) && await b.isChecked('#r-br-custom') && await b.evaluate(() => localStorage.getItem('ephem-bridges')) === null, '', await seen(b, '#br-state'));
    // Pasted in the code sheet, as its text promises ("or a bridge link").
    await dismissErr(b);
    await toHome(b);
    await paste(b, link);
    await b.waitForTimeout(500);
    row('#b-apply', 'a #b= link pasted in "Got a code?" (its text names bridge links)', 'opens the bridge setting', await b.isVisible('#t-bridges') && await errText(b) === '', '', await errText(b));
    await dismissErr(b);
    const b2 = await open('B2', { ctx: b.context(), hash: '#b=%%%' });
    row('#b= link', 'damaged', 'says that the link is damaged', /damaged/.test(await errText(b2)), '', await errText(b2) || `address bar: ${b2.url().split('/').pop()}`);
    await b2.close();
    await reach(b);
    await toHome(b);
    await join(a, b);
    await chatUp(a, b);
    row('chat', 'A on own bridges, B on the lab\'s', 'connected', true, await text(a, '#status'), await text(b, '#status'));
    await clear(a, b);
  });

  await step('back to automatic', async () => {
    a.say(false);
    await toSettings(a);
    await a.check('#r-br-auto');
    await a.click('#b-br-apply');
    await a.waitForTimeout(500);
    const s = await seen(a, '#br-state');
    row('#r-br-auto, #b-br-apply', 'own bridges in use, No to the reload', 'asks; "Your saved setting differs: it applies after a reload"', /page reloads/.test(a.asked.at(-1)) && /applies after a reload/.test(s) && await a.isHidden('#t-bridges') && await a.isHidden('#b-br-share'), s);
    row('#r-br-auto', 'applied', 'this browser no longer waits for bridges', await a.evaluate(() => localStorage.getItem('ephem-bridges')) === null);
    row('open chats', 'after No', 'Tor still up', await holds(a, () => /Reachable/.test(document.querySelector('#tor-state').textContent), null, 3000));
  });
});
