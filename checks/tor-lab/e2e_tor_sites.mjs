// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright 2026 Anton (darkcite)
// Suggestions at first start and names from websites (docs/P2P-CHAT.md §27.2, §27.3), in the
// offline lab. An owner makes the file for their website, a stand-in website serves it, and a
// reader who enters `ephem:example.com` finds the channel, the board and the contact card. Then the
// owners' post-quantum keys (§31): links carry them, and a link with another key is refused.
import * as fs from 'node:fs';
import { finish } from '../e2e_lib.mjs';
import { dumpLogs, labHttps } from './tor_env.mjs';
import { base, err, newPage, noErr, openByPaste, pageErrors, saveIdentity, start, step, stop, T, text, until, up } from './ui_tor_lib.mjs';

const A = 'websites (Tor)';
await start();
const asked = [];
let answer = { status: 404, body: '' };
const { server, cfg } = await labHttps((q, res) => {
  asked.push({ url: q.url, host: q.headers.host, agent: q.headers['user-agent'] });
  const a = typeof answer === 'function' ? answer(asked.length) : answer;
  res.writeHead(a.status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(a.body) });
  res.end(a.body);
});
const rows = (p, sel) => p.$$eval(`${sel} li`, (l) => l.map((x) => x.textContent));
const ask = async (p, name) => {
  await p.click('#b-code');
  await p.fill('#t-code', name);
  await p.click('#b-apply');
  await until(p, () => !document.querySelector('#v-site').hidden && !/^Asking/.test(document.querySelector('#site-state').textContent), null, T);
  return text(p, '#site-state');
};

try {
  const lab = { site: cfg };
  const o = await newPage('owner', { lab });
  await up(o, `${base}/tor.html`);

  // ---- the owner: a channel, a board, the file ----
  await saveIdentity(o, 'Owner');
  await o.click('#tab-own');
  await o.click('#b-own-new');
  await o.waitForSelector('#ch-new:not([hidden])', { timeout: 30_000 });
  await o.check('#c-understood');
  await o.fill('#i-title', 'Harbour news');
  await o.click('#b-create');
  await until(o, () => /#c=k51/.test(document.querySelector('#o-link').value), null, T);
  const news = await o.inputValue('#o-link');
  await o.click('#b-board-new');
  await o.fill('#bn-title', 'Harbour talk');
  await o.check('#bn-understood');
  await o.click('#b-board-create');
  await until(o, () => /#B=k51/.test(document.querySelector('#bo-link')?.value), null, 30_000);
  const talk = await o.inputValue('#bo-link');
  await step(A, 'Copy link', 'a channel\'s and a board\'s', 'both name the owner\'s post-quantum key', async () => [/&q=[a-z2-7]{52}$/.test(news) && /&q=[a-z2-7]{52}$/.test(talk), news, talk]);

  let file;
  await step(A, 'Be found by your website\'s name', 'tap, download the file', 'channel and board ticked, the contact card not', async () => {
    await o.click('#b-site-new');
    const picks = await o.$$eval('#site-picks label', (l) => l.map((x) => `${x.querySelector('input').checked}${x.textContent}`));
    await o.fill('#i-site-title', 'The harbour');
    const [dl] = await Promise.all([o.waitForEvent('download'), o.click('#b-site-file')]);
    file = fs.readFileSync(await dl.path(), 'utf8');
    const j = JSON.parse(file);
    return [picks.length === 3 && /^true Harbour news/.test(picks[0]) && /^true ▦ Harbour talk/.test(picks[1]) && /^false/.test(picks[2]) && dl.suggestedFilename() === 'ephem.json'
      && j.ephem === 1 && !j.contact && j.links.length === 2 && j.links[0].link === news && j.links[1].what === 'Harbour talk', `${picks.join(' | ')} ${file}`];
  });
  await step(A, 'Download ephem.json', 'with the contact card', 'the card is in it', async () => {
    await o.locator('#site-picks input').last().check();
    const [dl] = await Promise.all([o.waitForEvent('download'), o.click('#b-site-file')]);
    file = fs.readFileSync(await dl.path(), 'utf8');
    return [/#k=/.test(JSON.parse(file).contact), file];
  });
  const check = async (name) => {
    await o.fill('#i-site-name', name);
    await o.click('#b-site-check');
    await until(o, () => !document.querySelector('#b-site-check').disabled, null, T);
    return text(o, '#site-check-state');
  };
  await step(A, 'Check', 'no name; before the file is there; with it', 'said in words each time', async () => {
    const said = [await check('not a name')];
    said.push(await check('example.com'));
    answer = { status: 200, body: file };
    said.push(await check('https://Example.com/'));
    return [/Enter your website/.test(said[0]) && /no Ephem page/.test(said[1]) && /It works: people who enter ephem:example\.com find 3/.test(said[2]), said.join(' | ')];
  });

  // ---- a reader who follows nothing yet ----
  const r = await newPage('reader', { lab: { ...lab, suggested: [{ what: 'News from the harbour', link: news }, { what: 'Talk about boats', link: talk }] } });
  await up(r, `${base}/tor.html?r`);
  await step(A, 'Channels and boards to start with', 'the first page', 'both suggested', async () => {
    const s = await rows(r, '#suggested');
    return [await r.isVisible('#suggested-card') && s.length === 2 && /News from the harbour/.test(s[0]) && /▦ Talk about boats/.test(s[1]), s.join(' | ')];
  });
  await step(A, 'ephem:example.com', 'in the Code sheet', 'the title, the card, the channel and the board', async () => {
    const said = await ask(r, ' ephem:Example.com ');
    const l = await rows(r, '#site-links');
    const q = asked.at(-1);
    return [/Listed by whoever runs example\.com/.test(said) && await text(r, '#site-title') === 'The harbour' && l.length === 3 && /contact card/.test(l[0]) && /Harbour news/.test(l[1]) && /▦ Harbour talk/.test(l[2])
      && q.url === '/.well-known/ephem.json' && !q.agent, `${said} ${l.join(' | ')}`, JSON.stringify(q)];
  });
  await step(A, 'a website\'s channel', 'tap', 'opens, verified; followed, its link has the owner\'s key', async () => {
    await r.locator('#site-links li', { hasText: 'Harbour news' }).click();
    await until(r, () => /Verified/.test(document.querySelector('#r-source').textContent), null, T);
    await r.click('#b-follow');
    await r.click('#b-r-copy');
    await until(r, () => document.querySelector('#r-link').value);
    return [await r.inputValue('#r-link') === news, await r.inputValue('#r-link')];
  });
  await step(A, 'Channels and boards to start with', 'once something is followed', 'gone', async () => [await r.evaluate(() => document.querySelector('#suggested-card').hidden)]);
  await step(A, 'a website\'s contact card', 'tap', 'the page to add that person', async () => {
    await ask(r, 'ephem:example.com');
    await r.locator('#site-links li', { hasText: 'contact card' }).click();
    return [await r.isVisible('#v-add') && /#k=/.test(await r.inputValue('#t-card')), (await r.inputValue('#t-card')).slice(0, 60)];
  });
  await step(A, 'Follow a channel or board', 'enter ephem:example.com there', 'the same page', async () => {
    await openByPaste(r, 'ephem:example.com');
    await until(r, () => document.querySelectorAll('#site-links li').length === 3, null, T);
    return [await r.isVisible('#v-site')];
  });
  await step(A, 'ephem:example.com', 'broken, foreign, hostile, empty files; a redirect; an error', 'said in words, nothing hostile shown', async () => {
    const said = [];
    for (const a of [
      { status: 200, body: 'not json' }, { status: 200, body: '{"ephem":2}' },
      { status: 200, body: JSON.stringify({ ephem: 1, title: '<img src=x>\u202Eevil', links: [{ what: '\u202E<b>x</b>', link: news }, { link: 'https://evil.example/' }, { link: 7 }, null], contact: 'junk' }) },
      { status: 200, body: '{"ephem":1}' }, { status: 500, body: '' },
    ]) {
      answer = a;
      said.push(`${await ask(r, 'ephem:example.com')} [${(await rows(r, '#site-links')).join()}] ${await text(r, '#site-title')}`);
    }
    const n = asked.length;
    answer = (k) => (k === n + 1 ? { status: 301, body: '' } : { status: 200, body: file });
    said.push(await ask(r, 'ephem:example.com'));
    return [/not valid/.test(said[0]) && /not one this version/.test(said[1]) && /\[ ?<b>x<\/b>channel\] <img src=x> evil/.test(said[2]) && /lists nothing/.test(said[3]) && /answered 500/.test(said[4]) && /Listed by/.test(said[5]), said.join(' ¦ ')];
  });
  await step(A, 'names', 'which texts name a website', 'only real host names; look-alikes show as xn--', async () => {
    const v = await r.evaluate(async () => {
      const { siteIn } = await import('./sites.js');
      return ['ephem:example.com', 'EPHEM: https://Sub.Example.com/', 'ephem:еxample.com', 'ephem:localhost', 'ephem:127.0.0.1', 'ephem:[::1]', 'ephem:a@b.com', 'ephem:b.com:8443', 'example.com', 'ephem:b.com/x', 'ephem:'].map(siteIn);
    });
    return [v.join() === ['example.com', 'sub.example.com', v[2], ...Array(8).fill('')].join() && v[2].startsWith('xn--'), v.join()];
  });

  // ---- a link that names another owner ----
  await step(A, 'a link with another owner\'s key', 'for a followed channel, and for a new one', 'refused; the first never opens, the second is not believed', async () => {
    const forged = (l) => l.replace(/&q=.*/, `&q=${'a'.repeat(51)}q`);
    await openByPaste(r, forged(news));
    await until(r, () => !document.querySelector('#error').hidden);
    const first = await err(r);
    await noErr(r);
    await openByPaste(r, forged(talk));
    await until(r, () => /could not be read/.test(document.querySelector('#bd-source').textContent), null, 3 * T);
    const second = await text(r, '#bd-source');
    await openByPaste(r, talk);
    await until(r, () => /Harbour talk/.test(document.querySelector('#bd-title').textContent) && /Verified/.test(document.querySelector('#bd-source').textContent), null, T);
    return [/another owner/.test(first) && !/Verified/.test(second), `${first} ¦ ${second}`];
  });

  // ---- Hide these ----
  const h = await newPage('hider', { lab: { ...lab, suggested: [{ what: 'News from the harbour', link: news }] } });
  await up(h, `${base}/tor.html?h`);
  await step(A, 'Hide these', 'tap, reload', 'stay hidden', async () => {
    await h.click('#b-suggested-hide');
    const now = await h.isHidden('#suggested-card');
    await h.reload();
    await until(h, () => document.querySelector('#me')?.textContent !== '…');
    return [now && await h.isHidden('#suggested-card')];
  });
  await pageErrors(A);
} catch (e) {
  await step(A, 'script', 'run to the end', 'no exception', async () => [false, e.message.split('\n')[0]]);
  dumpLogs();
} finally {
  server.close();
  await stop();
}
finish();
