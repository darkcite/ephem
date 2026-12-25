// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright 2026 Anton (darkcite)
// Voice messages (§11.8) between two direct clients, recorded from the browser's test microphone:
// send, listen first, discard, play, seek, who gets it without a tap, self-destruct, every way the
// microphone must go off, content that pretends to be one. Then the offer a Snowflake proxy gets
// from a page that was allowed to use the microphone (§28.3): no address of the local network.
//
// Usage: node checks/e2e_ui_direct_voice.mjs   (build first with ./build.sh)
import * as os from 'node:os';
import { connect, finish, toChats, toSettings } from './e2e_lib.mjs';
import { chatUp, clean, errText, holds, msg, row, setup, step, textIs } from './e2e_ui_direct_lib.mjs';

const T = await setup({ args: ['--use-fake-device-for-media-stream', '--autoplay-policy=no-user-gesture-required'] });
// The test library films QR codes; here the browser's own microphone is used, and remembered.
const MIC = () => {
  const m = navigator.mediaDevices;
  delete m.getUserMedia;
  globalThis.__mics = [];
  m.getUserMedia = async (c) => { const s = await MediaDevices.prototype.getUserMedia.call(m, c); globalThis.__mics.push(...s.getTracks()); return s; };
  globalThis.__plays = 0;
  const play = HTMLMediaElement.prototype.play;
  HTMLMediaElement.prototype.play = function () { globalThis.__plays++; return play.call(this); };
};
const open = (who, opts = {}) => T.open(who, { permissions: ['microphone'], init: MIC, ...opts });
const last = (p, cls) => p.locator(`#log li.${cls}`).last();
const lastIs = (p, cls, re, timeout = 15_000) => holds(p, ([c, r]) => new RegExp(r).test([...document.querySelectorAll(`#log li.${c}`)].at(-1)?.textContent || ''), [cls, re.source], timeout);
const micOff = (p) => p.evaluate(() => globalThis.__mics.length > 0 && globalThis.__mics.every((t) => t.readyState === 'ended'));
const micOn = (p) => p.evaluate(() => globalThis.__mics.some((t) => t.readyState === 'live'));
const record = async (p, ms) => {
  await p.click('#b-voice');
  await p.waitForSelector('#rec:not([hidden])');
  await p.waitForTimeout(ms);
};
const count = (p, cls) => p.locator(`#log li.${cls}`).count();
const plays = (p) => p.evaluate(() => globalThis.__plays);

try {
  const [a, b] = await Promise.all([open('alice'), open('bob')]);
  await connect(a, b);
  await chatUp(a, b);

  await step('record and send', async () => {
    await record(a, 2300);
    row('b-voice', 'click', 'the red bar counts, the microphone is on', /0:0[1-3]/.test(await a.textContent('#rec-time')) && await micOn(a) && await a.isDisabled('#b-voice'), await a.textContent('#rec-time'));
    await a.click('#b-rec-send');
    row('b-rec-send', 'click', 'sent; the bar and the microphone are off', await a.locator('#log li.me .voice').waitFor({ timeout: 5000 }).then(() => true, () => false) && await a.isHidden('#rec') && await micOff(a) && await a.isEnabled('#b-voice'));
    row('Voice message', 'from somebody not verified', 'its length, and a tap to load it', await lastIs(b, 'them', /Voice message, 0:0[23].*Load/) && await b.locator('#log .voice').count() === 0, '', await last(b, 'them').textContent());
    await last(b, 'them').locator('button', { hasText: 'Load' }).click();
    row('Load', 'click', 'a player, silent until it is tapped', await last(b, 'them').locator('.voice').waitFor({ timeout: 10_000 }).then(() => true, () => false) && await plays(b) === 0);
    row('voice message', 'loaded by the other', 'its sender sees "received"', await lastIs(a, 'me', /received/));
  });

  await step('play', async () => {
    const v = last(b, 'them').locator('.voice');
    await v.locator('button').click();
    row('▶', 'click', 'it plays: the time runs', await holds(b, () => parseFloat(document.querySelector('.voice input').value) > 0.4 && document.querySelector('.voice button').textContent === '⏸', null, 5000), '', await v.textContent());
    await v.locator('button').click();
    const t = await v.locator('input').inputValue();
    await b.waitForTimeout(400);
    row('⏸', 'click', 'it stops where it is', await v.locator('input').inputValue() === t && await v.locator('button').textContent() === '▶', '', t);
    await v.locator('input').fill('1.5');
    row('position', 'moved', 'it goes there', await holds(b, () => /^0:01 \//.test(document.querySelector('.voice .vtime').textContent), null, 3000), '', await v.locator('.vtime').textContent());
    await v.locator('button').click();
    row('▶', 'to the end', 'back at the start, ready to play again', await holds(b, () => document.querySelector('.voice input').value === '0' && document.querySelector('.voice button').textContent === '▶', null, 5000));
    await a.locator('#log li.me .voice button').click();
    row('▶', 'on our own message', 'it plays too', await holds(a, () => document.querySelector('.voice button').textContent === '⏸', null, 3000));
    await record(a, 700);
    row('b-voice', 'while a message plays', 'the message stops', await a.locator('#log li.me .voice button').textContent() === '▶');
    await a.click('#b-rec-drop');
  });

  await step('discard, too short, listen first', async () => {
    const n = await count(a, 'me');
    row('b-rec-drop', 'click', 'nothing is kept, the microphone is off', await count(a, 'me') === n && await a.isHidden('#tray') && await a.isHidden('#rec') && await micOff(a));
    await record(a, 0);
    await a.click('#b-rec-send');
    row('b-rec-send', 'at once', 'refused with a hint', /too short/.test(await textIs(a, '#error', /too short/)) && await count(a, 'me') === n && await micOff(a), await errText(a));
    await record(a, 1200);
    await a.click('#b-rec-keep');
    row('b-rec-keep', 'click', 'in the tray with a player, not sent', await a.locator('#tray .voice').waitFor({ timeout: 5000 }).then(() => true, () => false) && await count(a, 'me') === n && await a.isHidden('#original-row'));
    await a.locator('#tray .voice button').click();
    row('tray ▶', 'click', 'it plays', await holds(a, () => parseFloat(document.querySelector('#tray .voice input').value) > 0.2, null, 4000));
    await a.locator('#tray-items li > button').click();
    row('tray ✕', 'click', 'gone', await a.isHidden('#tray') && await count(a, 'me') === n);
  });

  await step('from somebody known', async () => {
    await b.click('#b-sas-ok');
    const heard = await plays(b);
    await record(a, 1200);
    await a.click('#b-rec-keep');
    await a.fill('#t-msg', 'Did you hear that?');
    await a.press('#t-msg', 'Enter');
    await msg(b, 'them', 'Did you hear that?').waitFor();
    row('voice + text', 'after the code was confirmed', 'loaded without a tap, not played by itself, the text after it', await holds(b, () => document.querySelectorAll('#log li.them .voice').length === 2) && await plays(b) === heard);
    await toChats(b);
    await b.locator('#log li.them .voice button').first().click();
    await b.locator('#log li.them .voice button').nth(1).click();
    row('▶', 'on a second one', 'the first stops', await holds(b, () => [...document.querySelectorAll('#log li.them .voice button')].map((x) => x.textContent).join('') === '▶⏸', null, 3000));
    await b.locator('#log li.them', { has: b.locator('.voice') }).last().click({ position: { x: 3, y: 3 } });
    const labels = await b.locator('#log li.them .acts button').allTextContents();
    row('menu', 'of a voice message', 'Save, no Edit, no Copy', labels.includes('Save') && !labels.includes('Edit') && !labels.includes('Copy'), labels.join(', '));
    const [d] = await Promise.all([b.waitForEvent('download'), b.locator('#log li.them .acts button', { hasText: 'Save' }).click()]);
    row('Save', 'click', 'a sound file', d.suggestedFilename() === 'voice.webm', '', d.suggestedFilename());
  });

  await step('self-destruct', async () => {
    await b.evaluate(() => { const p = document.querySelector('#pane'); p.scrollTop = p.scrollHeight; });
    await a.selectOption('#s-chat-ttl', '5');
    const n = await count(b, 'them');
    await record(a, 1200);
    await a.click('#b-rec-send');
    await holds(b, (k) => document.querySelectorAll('#log li.them').length === k + 1 && document.querySelectorAll('#log li.them')[k].querySelector('.voice'), n);
    await b.waitForTimeout(7000);
    row('timer', 'a voice message not heard yet', 'waits', await count(b, 'them') === n + 1);
    await last(b, 'them').locator('.voice button').click();
    row('timer', 'heard to the end', 'disappears', await holds(b, (k) => document.querySelectorAll('#log li.them').length === k, n, 12_000));
    await a.selectOption('#s-chat-ttl', '0');
  });

  await step('not a voice message', async () => {
    const fake = (body) => a.evaluate((x) => {
      globalThis.__MR ||= MediaRecorder;
      globalThis.MediaRecorder = class {
        static isTypeSupported() { return true; }
        state = 'inactive';
        mimeType = 'audio/webm';
        start() { this.state = 'recording'; }
        stop() { this.state = 'inactive'; setTimeout(() => { this.ondataavailable({ data: new Blob([Uint8Array.from(atob(x), (c) => c.charCodeAt(0))]) }); this.onstop(); }); }
      };
    }, body.toString('base64'));
    await fake(Buffer.from('<!doctype html><script>top.__pwned=1</script>'));
    await record(a, 700);
    await a.click('#b-rec-send');
    row('voice', 'a web page sent as one', 'no player, only saved', await lastIs(b, 'them', /not a voice message/) && await last(b, 'them').locator('.voice').count() === 0 && !(await b.evaluate(() => globalThis.__pwned)), '', await last(b, 'them').textContent());
    await fake(Buffer.concat([Buffer.from('1a45dfa39f4286810142f7810142f2810442f381084282847765626d42878104', 'hex'), Buffer.alloc(3000, 7)]));
    await record(a, 700);
    await a.click('#b-rec-send');
    await last(b, 'them').locator('.voice button').click();
    row('▶', 'on damaged sound', 'says so and offers to save it', await lastIs(b, 'them', /not a voice message this browser can play/) && await last(b, 'them').locator('button', { hasText: 'Save' }).count() === 1);
    await a.evaluate(() => { globalThis.MediaRecorder = globalThis.__MR; });
  });

  await step('every way out turns the microphone off', async () => {
    await record(a, 900);
    await toSettings(a);
    row('another screen', 'while recording', 'the microphone goes off, the recording is kept', await holds(a, () => globalThis.__mics.every((t) => t.readyState === 'ended'), null, 2000));
    await toChats(a);
    if (await a.isHidden('#v-chat')) await a.locator('#chats li').first().click();
    row('tray', 'back in the chat', 'the recording is there', await a.locator('#tray .voice').count() === 1);
    await a.locator('#tray-items li > button').click();
    await record(a, 700);
    await a.click('#b-leave');
    await a.waitForSelector('#v-note:not([hidden])');
    row('b-leave', 'while recording', 'the microphone goes off', await holds(a, () => globalThis.__mics.every((t) => t.readyState === 'ended'), null, 2000));
    row('b-leave', 'the other side left', 'no player stays', await b.waitForSelector('#v-note:not([hidden])').then(() => true, () => false) && await b.locator('#log .voice').count() === 0);
    await a.click('#b-again');
    await b.click('#b-again');
  });

  await step('no microphone', async () => {
    const c = await open('carol', { permissions: [] });
    await connect(b, c);
    await chatUp(b, c);
    await c.click('#b-voice');
    row('b-voice', 'the browser refuses the microphone', 'says what to do', /Allow it/.test(await textIs(c, '#error', /microphone/)) && await c.isHidden('#rec') && await c.isEnabled('#b-voice'), await errText(c));
  });

  await step('no recorder', async () => {
    const [d, e] = await Promise.all([open('dora'), open('emil')]);
    await connect(d, e);
    await chatUp(d, e);
    await d.evaluate(() => { MediaRecorder.prototype.start = () => { throw new DOMException('no', 'NotSupportedError'); }; });
    await d.click('#b-voice');
    row('b-voice', 'the browser grants the microphone and refuses to record', 'says so, the microphone is off', /could not start/.test(await textIs(d, '#error', /recording/)) && await micOff(d) && await d.isHidden('#rec') && await d.isEnabled('#b-voice'), await errText(d));
  });

  await step('Snowflake offer', async () => {
    // This machine's own addresses, whatever they are, read as ones of a home network.
    const mine = Object.values(os.networkInterfaces()).flat().filter((i) => !i.internal).map((i) => i.address.split('%')[0]);
    const HOME = (ips) => {
      const d = Object.getOwnPropertyDescriptor(RTCPeerConnection.prototype, 'localDescription');
      Object.defineProperty(RTCPeerConnection.prototype, 'localDescription', { ...d, get() {
        const x = d.get.call(this);
        return x && new RTCSessionDescription({ type: x.type, sdp: ips.reduce((t, ip) => t.replaceAll(ip, ip.includes(':') ? 'fd00::23' : '192.168.1.23'), x.sdp) });
      } });
    };
    const FP = '2B280B23E1107BB62ABFC40DDCC8824814F80A72';
    const offers = async (ice) => {
      const seen = [];
      const t = await open('tor', { hash: 'tor.html', wait: false, init: `(${MIC})(); (${HOME})(${JSON.stringify(mine)}); globalThis.ephemTorLab = ${JSON.stringify({ bridges: `snowflake 192.0.2.3:80 ${FP} fingerprint=${FP} url=https://broker.example/ ice=${ice}`, nat: 'unrestricted', net: '' })}; MediaDevices.prototype.getUserMedia.call(navigator.mediaDevices, { audio: true });` });
      await t.route('https://broker.example/**', (r) => {
        const body = r.request().postData();
        if (body) seen.push(JSON.parse(JSON.parse(body.slice(body.indexOf('\n') + 1)).offer).sdp);
        return r.fulfill({ status: 200, headers: { 'access-control-allow-origin': '*' }, body: '{"error":"no snowflake proxies currently available"}' });
      });
      for (let i = 0; i < 40 && !seen.length; i++) await t.waitForTimeout(500);
      await t.close();
      return seen[0] || '';
    };
    const local = /192\.168\.|fd00:/;
    const [out, lab] = await Promise.all([offers('stun:192.0.2.1:3478'), offers('stun:127.0.0.1:9')]);
    row('offer', 'on a private network (the lab)', 'has the local address: the test sees one', local.test(lab), '', (lab.match(/a=candidate.*/) || [''])[0]);
    row('offer', 'to a proxy on the Internet', 'has no local address', out.includes('a=ice-ufrag') && !local.test(out), '', (out.match(/a=candidate.*/) || ['no candidate line'])[0]);
  });
  clean();
} finally {
  await T.close();
}
finish();
