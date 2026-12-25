// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright 2026 Anton (darkcite)
// Voice and video calls (§32) between direct clients, with the browser's test microphone and
// camera: ring, answer, decline, nobody answers, both call at once, a third person calls, mute,
// camera on and off, hang up, a chat that ends in a call; what goes off when; which addresses and
// codecs a call may name; and the frame encryption of call-worker.js against altered, repeated and
// foreign frames.
//
// Usage: node checks/e2e_ui_direct_call.mjs   (build first with ./build.sh)
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as vm from 'node:vm';
import { connect, finish, problems, ROOT, toChats, toHome } from './e2e_lib.mjs';
import { chatUp, errText, holds, row, setup, step, textIs } from './e2e_ui_direct_lib.mjs';

const T = await setup({ args: ['--use-fake-device-for-media-stream', '--autoplay-policy=no-user-gesture-required'] });
// The browser's own test devices instead of the library's camera; tracks and connections are kept.
const MEDIA = () => {
  const m = navigator.mediaDevices;
  delete m.getUserMedia;
  globalThis.__tracks = [];
  globalThis.__deny = false;
  m.getUserMedia = async (c) => {
    if (globalThis.__deny) throw new DOMException('no', 'NotAllowedError');
    const s = await MediaDevices.prototype.getUserMedia.call(m, c);
    globalThis.__tracks.push(...s.getTracks());
    return s;
  };
  globalThis.__pcs = [];
  const P = globalThis.RTCPeerConnection;
  globalThis.RTCPeerConnection = class extends P { constructor(...a) { super(...a); globalThis.__pcs.push(this); } };
  // "Nobody answers" after 2 s instead of 45 when asked for.
  const later = globalThis.setTimeout;
  globalThis.setTimeout = (f, ms, ...a) => later(f, globalThis.__hurry && ms === 45_000 ? 2_000 : ms, ...a);
};
const open = (who, opts = {}) => T.open(who, { permissions: ['microphone', 'camera'], init: MEDIA, ...opts });
const allOff = (p) => holds(p, () => globalThis.__tracks.length > 0 && globalThis.__tracks.every((t) => t.readyState === 'ended'), null, 3000);
const inbound = (p, kind) => p.evaluate(async (k) => {
  const pc = globalThis.__pcs.at(-1);
  const s = [...(await pc.getStats()).values()].find((x) => x.type === 'inbound-rtp' && x.kind === k);
  return s ? { packets: s.packetsReceived, energy: s.totalAudioEnergy || 0, frames: s.framesDecoded || 0 } : { packets: 0, energy: 0, frames: 0 };
}, kind);
const until = async (fn, ok, ms = 10_000) => {
  let v;
  for (const t = Date.now(); Date.now() - t < ms; await new Promise((r) => setTimeout(r, 200))) if (ok(v = await fn())) return v;
  return v;
};
const on = (p, ms = 20_000) => textIs(p, '#call-state', /^\d+:\d\d$/, ms).then(() => p.evaluate(() => !document.querySelector('#call').hidden && /^\d+:\d\d$/.test(document.querySelector('#call-state').textContent)));
const none = (p) => holds(p, () => document.querySelector('#call').hidden, null, 8000);
const ringing = (p) => p.waitForSelector('#b-call-answer', { state: 'visible', timeout: 15_000 }).then(() => true, () => false);
const lines = (p) => p.evaluate(() => [...document.querySelectorAll('#log li.sys')].map((l) => l.textContent).join(' | '));

/** call-worker.js outside a browser: `through(options, frames)` → what comes out. */
function worker() {
  const box = { crypto, postMessage() {}, TransformStream, Uint8Array, DataView, Uint32Array, Math };
  vm.runInNewContext(fs.readFileSync(path.join(ROOT, 'app/call-worker.js'), 'utf8'), box);
  return async (options, frames) => {
    const out = [];
    const readable = new ReadableStream({ start(c) { for (const f of frames) c.enqueue({ data: f }); c.close(); } });
    await new Promise((done) => {
      box.onrtctransform({ transformer: { options, readable, writable: new WritableStream({ write: (f) => { out.push(new Uint8Array(f.data)); }, close: done }) } });
    });
    return out;
  };
}

try {
  await step('frame encryption', async () => {
    const through = worker();
    const key = () => crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
    const [k, other] = [await key(), await key()];
    const frame = (first, n) => { const d = new Uint8Array(n).fill(7); d[0] = first; return d.buffer; };
    const plain = [frame(0, 900), frame(1, 300), frame(1, 40)]; // a key frame, then two others
    const sealed = await through({ seal: true, key: k, kind: 'video' }, plain.map((f) => f.slice(0)));
    row('call-worker.js', 'seal', 'only the first bytes stay readable', sealed.length === 3 && sealed.every((s, i) => {
      const clear = i ? 3 : 10;
      const p = new Uint8Array(plain[i]);
      return s.length === p.length + 20 && s.subarray(0, clear).every((b, j) => b === p[j]) && s.subarray(clear, p.length).filter((b) => b === 7).length < p.length / 8;
    }));
    const bufs = () => sealed.map((s) => s.slice().buffer);
    const open1 = await through({ seal: false, key: k, kind: 'video' }, bufs());
    row('call-worker.js', 'open', 'the same frames', open1.length === 3 && open1.every((o, i) => Buffer.compare(Buffer.from(o), Buffer.from(plain[i])) === 0));
    row('call-worker.js', 'the same frames twice', 'played once', (await through({ seal: false, key: k, kind: 'video' }, [...bufs(), ...bufs()])).length === 3);
    row('call-worker.js', 'out of order', 'all open', (await through({ seal: false, key: k, kind: 'video' }, bufs().reverse())).length === 3);
    row('call-worker.js', 'another key', 'nothing comes out', (await through({ seal: false, key: other, kind: 'video' }, bufs())).length === 0);
    const altered = [0, 5, 100, 899 + 20].map((at) => { const b = sealed[0].slice(); b[at] ^= 2; return b.buffer; });
    row('call-worker.js', 'altered in the clear part, the sealed part, the counter', 'nothing comes out', (await through({ seal: false, key: k, kind: 'video' }, altered)).length === 0);
    row('call-worker.js', 'empty and tiny frames', 'dropped', (await through({ seal: false, key: k, kind: 'audio' }, [new ArrayBuffer(0), new ArrayBuffer(4), new ArrayBuffer(20)])).length === 0);
  });

  const [a, b] = await Promise.all([open('alice'), open('bob')]);
  await connect(a, b);
  await chatUp(a, b);

  await step('voice call', async () => {
    row('b-call', 'in a direct chat', 'shown', await a.isVisible('#b-call') && await a.isVisible('#b-call-video'));
    a.say(false);
    await a.click('#b-call');
    row('b-call', 'the first time, No', 'says what a call shows; nothing starts', /IP address/.test(a.asked.at(-1)) && await a.isHidden('#call') && await a.evaluate(() => globalThis.__tracks.length === 0), a.asked.at(-1));
    await a.click('#b-call');
    row('b-call', 'click', 'the other side rings', await ringing(b), await a.textContent('#call-state'), await b.textContent('#call-state'));
    row('ringing', 'before an answer', 'their microphone is off and they opened no connection', await b.evaluate(() => globalThis.__tracks.length === 0 && globalThis.__pcs.length === 1));
    await b.click('#b-call-answer');
    row('b-call-answer', 'click', 'both are in the call, the time runs', await on(a) && await on(b), await a.textContent('#call-state'), await b.textContent('#call-state'));
    const [ea, eb] = await Promise.all([a, b].map((p) => until(() => inbound(p, 'audio'), (s) => s.energy > 0)));
    row('sound', 'both ways', 'arrives and can be heard', ea.energy > 0 && eb.energy > 0, JSON.stringify(ea), JSON.stringify(eb));
    const n = a.asked.length;
    row('what a call shows', 'later', 'asked once', n === 2);
    await a.click('#b-call-mic');
    const before = (await inbound(b, 'audio')).energy;
    await b.waitForTimeout(2500);
    const during = (await inbound(b, 'audio')).energy;
    await b.waitForTimeout(1500);
    const after = (await inbound(b, 'audio')).energy;
    row('b-call-mic', 'click', 'the other hears silence; it can be undone', after - during < 1e-6 && await a.textContent('#b-call-mic') === 'Unmute' && await a.getAttribute('#b-call-mic', 'aria-pressed') === 'true', `${before} ${during} ${after}`);
    await a.click('#b-call-mic');
    row('b-call-mic', 'again', 'heard again', (await until(() => inbound(b, 'audio'), (s) => s.energy > after + 1e-6)).energy > after);
  });

  await step('camera in a voice call', async () => {
    row('camera', 'a voice call', 'no picture, no camera', await a.isHidden('#call-pictures') && await b.isHidden('#call-pictures'));
    await b.click('#b-call-cam');
    row('b-call-cam', 'click', 'the other sees the picture', await holds(a, () => { const v = document.querySelector('#call-them'); return !v.hidden && v.videoWidth > 0; }, null, 10_000) && (await until(() => inbound(a, 'video'), (s) => s.frames > 5)).frames > 5);
    await a.click('#b-call-size');
    row('b-call-size', 'click', 'the call fills the window', await a.evaluate(() => { const r = document.querySelector('#call').getBoundingClientRect(); return r.width === innerWidth && r.height === innerHeight; }));
    if (process.env.SHOTS) await a.screenshot({ path: `${process.env.SHOTS}/call-big.png` });
    await a.click('#b-call-size');
    if (process.env.SHOTS) await a.screenshot({ path: `${process.env.SHOTS}/call.png` });
    await b.click('#b-call-cam');
    row('b-call-cam', 'again', 'camera off, picture gone, the sound goes on', await holds(a, () => document.querySelector('#call-pictures').hidden) && await b.evaluate(() => globalThis.__tracks.filter((t) => t.kind === 'video').every((t) => t.readyState === 'ended')) && await on(a));
  });

  await step('hang up', async () => {
    await b.click('#b-call-end');
    row('b-call-end', 'click', 'over for both, microphones off, a line in both chats', await none(a) && await none(b) && await allOff(a) && await allOff(b) && /Call ended after \d+:\d\d/.test(await lines(a)) && /Call ended after/.test(await lines(b)), await lines(a), await lines(b));
    row('the chat', 'after a call', 'goes on', await a.evaluate(() => /connected/.test(document.querySelector('#status').textContent)));
  });

  await step('what a call says about the network', async () => {
    const sdp = await b.evaluate(() => globalThis.__pcs.at(-1).remoteDescription.sdp);
    const codecs = [...sdp.matchAll(/^a=rtpmap:\d+ (\S+)/gm)].map((m) => m[1].toLowerCase());
    row('offer', 'as it arrives', 'Opus and VP8 only, no relay, no address behind the router', codecs.length > 0 && codecs.every((c) => /^(opus\/48000\/2|vp8\/90000|rtx\/90000)$/.test(c)) && !/typ relay|raddr (?!0\.0\.0\.0)/.test(sdp), codecs.join(' '));
    const r = await a.evaluate(async (s) => {
      const ID = '01234567-0123-4567-89ab-0123456789ab';
      const { clean, onLan } = await import('./call.js');
      const cand = (at) => `a=candidate:1 1 udp 2122260223 ${at} 5000 typ host generation 0`;
      const x = s.replace(/a=candidate.*\r\n/g, '').replace(/(m=audio.*\r\n)/, `$1${['192.168.1.7', '10.0.0.2', 'fd00::1', 'fe80::1', '203.0.113.5', '2001:db8::5', `${ID}.local`, 'tracker.example.com', 'abc.local'].map(cand).join('\r\n')}\r\na=candidate:2 1 udp 1 203.0.113.9 6000 typ srflx raddr 192.168.1.7 rport 5000\r\na=candidate:3 1 udp 1 198.51.100.1 7000 typ relay raddr 1.2.3.4 rport 1\r\n`);
      const all = { near: true, far: true, v6: true };
      const at = (t) => [...t.matchAll(/^a=candidate:\S+ \d udp \d+ (\S+)/gm)].map((m) => m[1]).join(' ');
      return {
        far: at(clean(x, { near: false, far: true, v6: true })), no6: at(clean(x, { near: false, far: true, v6: false })), lan: at(clean(x, all)), lanOnly: at(clean(x, { near: true, far: false, v6: true })),
        raddr: /raddr 192/.test(clean(x, all)),
        bad: [s.replace(/m=audio/, 'm=application'), s + s, 'x', null, s.replace(/a=fingerprint.*\r\n/g, '')].map((t) => clean(t, all)),
        odd: /evil/.test(clean(`${s}a=evil:1\r\n`, all)),
        paths: [onLan('you host 10.0.0.1:5 ↔ peer host 10.0.0.2:6 (udp)'), onLan('you host 10.0.0.1:5 ↔ peer srflx 203.0.113.5:6 (udp)'), onLan('you host [fe80::1]:5 ↔ peer prflx [fe80::2]:6 (udp)'), onLan('you host ?:5 ↔ peer host ?:6'), onLan(''), onLan('you host [2001:db8::1]:5 ↔ peer srflx [2001:db8::2]:6')],
      };
    }, sdp);
    const ID = '01234567-0123-4567-89ab-0123456789ab.local';
    row('addresses', 'the chat runs over the Internet', 'no local address leaves', r.far === `203.0.113.5 2001:db8::5 ${ID} 203.0.113.9` && r.no6 === `203.0.113.5 ${ID} 203.0.113.9` && !r.raddr, r.far);
    row('addresses', '“LAN only”', 'only local ones are tried, and no name is ever looked up', r.lanOnly === `192.168.1.7 10.0.0.2 fd00::1 fe80::1 ${ID}` && !/tracker|abc/.test(r.lan), r.lanOnly);
    row('addresses', 'the chat runs in the local network', 'local ones too, never a relay', r.lan.startsWith('192.168.1.7 10.0.0.2') && !/198\.51/.test(r.lan), r.lan);
    row('a description from a hostile app', 'data channel, more media, junk, no fingerprint', 'refused, unknown lines cut', r.bad.every((x) => x === '') && !r.odd, JSON.stringify(r.bad.map((x) => x.length)));
    row('local network', 'told from the chat\'s own path', 'right', r.paths.join() === 'true,false,true,true,false,false', r.paths.join());
  });

  await step('video call', async () => {
    await a.click('#b-call-video');
    row('b-call-video', 'click', 'rings, with video', await ringing(b) && /with video/.test(await b.textContent('#call-state')), '', await b.textContent('#call-state'));
    await b.click('#b-call-answer-video');
    const seen = async (p) => (await until(() => inbound(p, 'video'), (s) => s.frames > 5, 15_000)).frames;
    row('b-call-answer-video', 'click', 'both see each other', await on(a) && await on(b) && await seen(a) > 5 && await seen(b) > 5);
    row('sender\'s own picture', 'in a video call', 'shown small, without sound', await a.evaluate(() => { const v = document.querySelector('#call-me'); return !v.hidden && v.muted && v.videoWidth > 0; }));
    await a.click('#b-leave');
    row('b-leave', 'in a call', 'the call ends for both, everything off', await none(a) && await none(b) && await allOff(a) && await allOff(b), '', await b.textContent('#note-title').catch(() => ''));
  });

  // ---- again, with a third person ----
  await Promise.all([a, b].map(toChats));
  const phone = { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true };
  const [c, d, e] = await Promise.all([open('carol', phone), open('dan'), open('erin')]);
  await connect(c, d);
  await chatUp(c, d);

  await step('decline, cancel, nobody answers', async () => {
    await c.click('#b-call');
    await ringing(d);
    await d.click('#b-call-end');
    row('Decline', 'click', 'the caller is told', await none(c) && await none(d) && /They declined the call/.test(await lines(c)) && /You declined a call/.test(await lines(d)) && await allOff(c), await lines(c), await lines(d));
    await d.click('#b-call');
    await ringing(c);
    await d.click('#b-call-end');
    row('b-call-end', 'before an answer', 'stops ringing there', await none(c) && await none(d) && await allOff(d));
    await c.evaluate(() => { globalThis.__hurry = true; });
    await c.click('#b-call');
    await ringing(d);
    row('nobody answers', '45 s (here 2)', 'over for both, a missed call on the other side', await none(c) && await none(d) && /Nobody answered/.test(await lines(c)) && /Missed call/.test(await lines(d)), await lines(c), await lines(d));
    await c.evaluate(() => { globalThis.__hurry = false; });
  });

  await step('no microphone', async () => {
    await c.evaluate(() => { globalThis.__deny = true; });
    await c.click('#b-call');
    await holds(c, () => !document.querySelector('#error').hidden);
    row('b-call', 'the browser refuses the microphone', 'said; nobody is called', /may not use the microphone/.test(await errText(c)) && await none(c) && await d.isHidden('#call'), await errText(c));
    await c.evaluate(() => { globalThis.__deny = false; });
    await d.click('#b-call');
    await ringing(c);
    await c.evaluate(() => { globalThis.__deny = true; });
    await c.click('#b-call-answer');
    row('b-call-answer', 'the browser refuses', 'said; the caller is not left waiting', await none(d) && await none(c), await lines(d));
    await c.evaluate(() => { globalThis.__deny = false; });
  });

  await step('both call at once', async () => {
    await Promise.all([c.click('#b-call'), d.click('#b-call')]);
    row('b-call', 'both at the same time', 'one call, without a tap', await on(c) && await on(d) && (await until(() => inbound(c, 'audio'), (s) => s.energy > 0)).energy > 0);
    await c.click('#b-call');
    row('b-call', 'in a call', 'one call at a time', /in a call already/.test(await errText(c)), await errText(c));
  });

  await step('on a phone', async () => {
    await d.click('#b-call-cam');
    await c.click('#b-call-cam');
    await holds(c, () => !document.querySelector('#call-them').hidden && !document.querySelector('#call-me').hidden);
    if (process.env.SHOTS) await c.screenshot({ path: `${process.env.SHOTS}/call-phone.png` });
    row('call bar', 'both cameras on, 390 px wide', 'fits, every button can be tapped', await c.evaluate(() => document.documentElement.scrollWidth <= innerWidth
      && [...document.querySelectorAll('#call button:not([hidden])')].every((b) => { const r = b.getBoundingClientRect(); return r.left >= 0 && r.right <= innerWidth && r.bottom <= innerHeight && r.height >= 24; })));
    const n = await c.evaluate(() => globalThis.__tracks.length);
    const frames = (await inbound(d, 'video')).frames;
    await c.click('#b-call-flip');
    row('b-call-flip', 'tap', 'the other camera; the first is off; the picture goes on', await holds(c, (k) => globalThis.__tracks.length > k && globalThis.__tracks[k - 1].readyState === 'ended' && globalThis.__tracks.at(-1).readyState === 'live', n) && (await until(() => inbound(d, 'video'), (s) => s.frames > frames + 10)).frames > frames + 10
      && await d.isHidden('#b-call-flip'));
    await c.click('#b-call-cam');
    await d.click('#b-call-cam');
  });

  await step('a third person calls', async () => {
    await toChats(d);
    await connect(d, e);
    await e.click('#b-call');
    row('b-call', 'to somebody in a call', 'told so; their call goes on', await none(e) && /in another call/.test(await lines(e)) && await on(d) && await on(c), await lines(e));
    await c.click('#b-call-end');
    await none(d);
  });

  await step('the camera is being turned on when the call ends', async () => {
    await c.click('#b-call');
    await ringing(d);
    await d.click('#b-call-answer');
    await on(c);
    await on(d);
    await d.evaluate(() => {
      const { replaceTrack } = RTCRtpSender.prototype;
      RTCRtpSender.prototype.replaceTrack = async function (t) { if (t) await new Promise((r) => setTimeout(r, 1000)); return replaceTrack.call(this, t); };
      globalThis.__quick = () => { RTCRtpSender.prototype.replaceTrack = replaceTrack; };
    });
    const n = await d.evaluate(() => globalThis.__tracks.length);
    await d.click('#b-call-cam');
    await holds(d, (k) => globalThis.__tracks.length > k, n);
    await c.click('#b-call-end');
    row('b-call-cam', 'the other person hangs up meanwhile', 'the camera is off too', await none(d) && await allOff(d));
    await d.evaluate(() => globalThis.__quick());
  });

  await step('the chat loses its connection in a call', async () => {
    await c.click('#b-call');
    await ringing(d);
    await d.click('#b-call-answer');
    await on(c);
    await on(d);
    await c.evaluate(() => { for (const p of globalThis.__pcs) if (p.sctp) p.close(); });
    row('call bar', 'the chat is cut off', 'the call ends, the microphone is off, the reason is said', await none(d) && await allOff(d) && /cut off/.test(await lines(d)), await lines(d));
  });

  await step('a room', async () => {
    await toHome(e);
    await e.click('#b-room');
    row('b-call', 'in a room', 'no calls there', await e.locator('#b-room-invite').waitFor().then(() => true) && await e.isHidden('#b-call') && await e.isHidden('#b-call-video'));
  });
  row('page', 'the whole run', 'no page error, no CSP violation', problems.length === 0, problems.join(' | '));
} catch (e) {
  row('script', 'run', 'to the end', false, e.message.split('\n').slice(0, 2).join(' '));
} finally {
  await T.close();
}
finish();
