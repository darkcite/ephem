// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright 2026 Anton (darkcite)
// Voice and video calls (docs/P2P-CHAT.md §32): in direct mode, between the two people of a chat.
// Sound and picture go over a connection of their own, directly between the two browsers, or through
// a relay server that one of the two entered (§9.6). Everything that sets it up travels inside the
// encrypted chat, with the secret both sides derive the keys of call-worker.js from. One call at a
// time in a tab. The microphone and the camera are on only while the call bar shows.

import { L } from './i18n.js';
import { workerUrl } from './ui.js';
import { clock } from './voice.js';

const RING_MS = 45_000;        // nobody answers
const CONNECT_MS = 25_000;     // answered, but no path between the two
const GATHER_MS = 3_000;       // §9.5, as for a chat
const AFTER_SRFLX_MS = 1_500;
const GATHER_RELAY_MS = 6_000; // with a relay server of the user's (§9.6)
const PATH_WAIT_MS = 6_000;    // until the chat knows its own path (getStats)
const MAX_CANDIDATES = 24;
const TOLD_KEY = 'ephem-call-told';
const $ = (id) => document.getElementById(id);

let h;                         // from app.js (see `init`)
let call = null;               // the call of this tab: see `begin`
let ringer = 0;

/** `host`: { error, sysLine(c, text), notify(text), display(c), can(c) → 0 no, 1 yes, 2 the other's
 *  version has no calls, send(c, bytes) → error text or '', iceServers() → [server], lanOnly(c), noV6(),
 *  b64u, unb64u, busy() (a recording must stop) }. */
export function init(host) {
  h = host;
  $('b-call-answer').onclick = () => answer(false);
  $('b-call-answer-video').onclick = () => answer(true);
  $('b-call-end').onclick = () => hangUp();
  $('b-call-mic').onclick = mute;
  $('b-call-cam').onclick = camera;
  $('b-call-flip').onclick = flip;
  $('b-call-size').onclick = () => { $('call').classList.toggle('big'); draw(); };
  addEventListener('pagehide', () => { if (call) tell({ k: 'end', why: 'left' }); });
}

/** Whether this tab is in a call. */
export const active = () => !!call;

/** Whether chat `c` is in a call. */
export const inCall = (c) => call?.c === c;

const supported = () => 'RTCRtpScriptTransform' in globalThis && !!navigator.mediaDevices && 'transform' in RTCRtpSender.prototype;

// ---- what the two sides say to each other, inside the chat --------------------------------------

const enc = new TextEncoder();

function say(c, m) {
  return h.send(c, enc.encode(JSON.stringify(m)));
}
const tell = (m) => say(call.c, { ...m, id: call.id });

/** A CALL record of chat `c`: whatever it holds was written by the other person's app. */
export function heard(c, bytes) {
  let m;
  try { m = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)); } catch { return; }
  if (typeof m?.id !== 'string' || !/^[\w-]{22}$/.test(m.id)) return;
  if (m.k === 'offer') return offered(c, m);
  if (!call || call.c !== c || call.id !== m.id) return;
  if (m.k === 'answer' && call.phase === 'calling') answered(m);
  else if (m.k === 'cam') { call.theirCam = m.on === true; draw(); }
  else if (m.k === 'end') over(call.phase === 'ringing' ? L('Missed call') : Object.hasOwn(ENDED, m.why) ? ENDED[m.why] : call.t0 ? '' : ENDED.left);
}

const ENDED = {
  busy: L('They are in another call.'),
  declined: L('They declined the call.'),
  cannot: L('Their browser cannot take calls.'),
  timeout: L('Nobody answered.'),
  lost: L('The call was cut off: the connection was lost.'),
  left: L('The other person ended the call.'),
};

// ---- starting, ringing, answering -----------------------------------------------------------------

function begin(c, id, secret, video, phase) {
  call = { c, id, secret, video, phase, pc: null, stream: null, worker: null, timer: 0, t0: 0, theirCam: video, mic: true, cam: false, facing: 'user', lock: null };
  $('call').classList.remove('big');
  draw();
  return call;
}

/** Said once: a call can show more of the network than a chat (§32.4). */
function told() {
  try { if (localStorage.getItem(TOLD_KEY)) return true; } catch { /* asked every time */ }
  if (!confirm(L('Calls go directly between your devices, so the other person can see your IP address. With some VPNs a call can also show your real address, even when chats do not. Continue?'))) return false;
  try { localStorage.setItem(TOLD_KEY, '1'); } catch { /* as above */ }
  return true;
}

export async function start(c, video) {
  if (call) return h.error(L('You are in a call already. End it first.'));
  if (!supported()) return h.error(L('This browser cannot encrypt calls the way Ephem needs. Update it, or use a current Chrome, Firefox or Safari.'));
  const can = h.can(c);
  if (can !== 1) return h.error(can === 2 ? L('Their Ephem is too old for calls. Ask them to reload it and tap Update.') : L('Calls need a direct connection to the other person, and it is not there right now.'));
  if (!told()) return;
  const me = begin(c, h.b64u(crypto.getRandomValues(new Uint8Array(16))), crypto.getRandomValues(new Uint8Array(32)), video, 'asking');
  if (!(await media(me, video))) return;
  try {
    await connection(me, true);
    for (const kind of ['audio', 'video']) {
      const t = me.pc.addTransceiver(kind, { direction: 'sendrecv' });
      codecs(t, kind);
      await wrap(me, t, kind);
    }
    await tracks(me);
    await me.pc.setLocalDescription(await me.pc.createOffer());
    const sdp = await gathered(me);
    if (call !== me) return;
    me.phase = 'calling';
    const no = tell({ k: 'offer', v: video, s: h.b64u(me.secret), sdp });
    me.secret.fill(0);
    if (no) return over(no);
    me.timer = setTimeout(() => { tell({ k: 'end', why: 'timeout' }); over(ENDED.timeout); }, RING_MS);
    draw();
  } catch (e) {
    failed(me, e);
  }
}

function offered(c, m) {
  const secret = typeof m.s === 'string' && /^[\w-]{43}$/.test(m.s) ? h.unb64u(m.s) : null;
  const sdp = clean(m.sdp, theirs(c));
  if (!secret || !sdp || h.can(c) !== 1) return;
  if (!supported()) {
    h.sysLine(c, L('They called you, but this browser cannot take calls. Update it, or use a current Chrome, Firefox or Safari.'));
    return void say(c, { k: 'end', id: m.id, why: 'cannot' });
  }
  if (call) {
    // Both called each other: the call with the smaller number stands, and whoever made the other
    // one wanted to talk anyway: it is answered at once.
    const mine = call.c === c && (call.phase === 'calling' || call.phase === 'asking');
    if (!mine) return void say(c, { k: 'end', id: m.id, why: 'busy' });
    if (call.id < m.id) return;
    const { stream, cam, mic } = call;
    call.stream = null;
    stop(call);
    const me = begin(c, m.id, secret, m.v === true, 'ringing');
    me.sdp = sdp;
    if (!stream) return ring(me);
    me.stream = stream;
    me.cam = cam;
    me.mic = mic;
    return void take(me);
  }
  const me = begin(c, m.id, secret, m.v === true, 'ringing');
  me.sdp = sdp;
  ring(me);
}

function ring(me) {
  me.timer = setTimeout(() => over(L('Missed call')), RING_MS + 5_000);
  h.notify(L('Someone is calling you'));
  tone();
  ringer = setInterval(tone, 3_000);
  draw();
}

function quiet() {
  clearInterval(ringer);
  ringer = 0;
}

/** Two short notes. Silent where the browser lets nothing sound before a tap. */
function tone() {
  const A = globalThis.AudioContext;
  if (!A) return;
  const a = new A();
  if (a.state !== 'running') return void a.close().catch(() => {});
  for (const [at, hz] of [[0, 660], [0.35, 550]]) {
    const o = a.createOscillator();
    const g = a.createGain();
    o.frequency.value = hz;
    g.gain.setValueAtTime(0.0001, a.currentTime + at);
    g.gain.exponentialRampToValueAtTime(0.12, a.currentTime + at + 0.03);
    g.gain.exponentialRampToValueAtTime(0.0001, a.currentTime + at + 0.3);
    o.connect(g).connect(a.destination);
    o.start(a.currentTime + at);
    o.stop(a.currentTime + at + 0.32);
  }
  setTimeout(() => a.close().catch(() => {}), 1_000);
}

async function answer(video) {
  const me = call;
  if (me?.phase !== 'ringing' || !told()) return;
  quiet();
  me.phase = 'asking';
  clearTimeout(me.timer);
  if (await media(me, video)) await take(me);
}

/** Answers the offer in `me.sdp` with the microphone (and camera) already on. */
async function take(me) {
  quiet();
  me.phase = 'connecting';
  h.display(me.c);
  draw();
  try {
    await connection(me, false);
    me.secret.fill(0);
    await me.pc.setRemoteDescription({ type: 'offer', sdp: me.sdp });
    for (const t of me.pc.getTransceivers()) {
      const kind = t.receiver.track.kind;
      t.direction = 'sendrecv';
      codecs(t, kind);
      await wrap(me, t, kind);
    }
    await tracks(me);
    await me.pc.setLocalDescription(await me.pc.createAnswer());
    const sdp = await gathered(me);
    if (call !== me) return;
    const no = tell({ k: 'answer', sdp });
    if (no) return over(no);
    if (me.cam !== me.video) tell({ k: 'cam', on: me.cam });
    waitForPath(me);
  } catch (e) {
    failed(me, e);
  }
}

async function answered(m) {
  const me = call;
  const sdp = clean(m.sdp, theirs(me.c));
  if (!sdp) return failed(me, new Error('answer'));
  clearTimeout(me.timer);
  me.phase = 'connecting';
  draw();
  try {
    await me.pc.setRemoteDescription({ type: 'answer', sdp });
    if (call === me) waitForPath(me);
  } catch (e) {
    failed(me, e);
  }
}

function waitForPath(me) {
  if (me.t0) return;
  clearTimeout(me.timer);
  me.timer = setTimeout(() => { tell({ k: 'end', why: 'lost' }); over(L('No direct path for the call between your devices.')); }, CONNECT_MS);
}

// ---- the connection -------------------------------------------------------------------------------

async function connection(me, caller) {
  const iceServers = h.lanOnly(me.c) ? [] : h.iceServers();
  me.pc = new RTCPeerConnection({ iceServers, bundlePolicy: 'max-bundle' });
  me.pc.ontrack = ({ track }) => {
    if (call !== me) return;
    const el = $(track.kind === 'audio' ? 'call-sound' : 'call-them');
    el.srcObject = new MediaStream([track]);
    el.play().catch(() => { /* starts with the next tap */ });
  };
  me.pc.onconnectionstatechange = () => {
    if (call !== me) return;
    const s = me.pc.connectionState;
    if (s === 'connected' && !me.t0) {
      clearTimeout(me.timer);
      me.phase = 'on';
      me.t0 = Date.now();
      me.timer = setInterval(draw, 1_000);
      navigator.wakeLock?.request('screen').then((l) => { if (call === me) me.lock = l; else l.release(); }, () => {});
      draw();
      throughRelay(me).then((yes) => { if (yes && call === me) h.sysLine(me.c, L('This call goes through a relay server that one of you entered. It sees both IP addresses and when you talk, never what.')); }, () => {});
    } else if (s === 'failed') {
      tell({ k: 'end', why: 'lost' });
      over(me.t0 ? ENDED.lost : L('No direct path for the call between your devices.'));
    }
  };
  const url = await workerUrl('call-worker.js', 'ephem-call-worker');
  if (call !== me) throw new Error('ended meanwhile');
  me.worker = new Worker(url);
  me.worker.onmessage = ({ data }) => { if (call === me) (me.opened ||= {})[data.opened] = true; };
  // Four keys: each direction, sound and picture.
  const from = await crypto.subtle.importKey('raw', me.secret, 'HKDF', false, ['deriveKey']);
  me.key = (byCaller, kind, use) => crypto.subtle.deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt: enc.encode(me.id), info: enc.encode(`ephem-call ${byCaller ? 'caller' : 'callee'} ${kind}`) },
    from, { name: 'AES-GCM', length: 256 }, false, [use]);
  me.caller = caller;
}

/** Whether the call goes through a relay server (§9.6). */
async function throughRelay({ pc }) {
  const all = await pc.getStats();
  for (const t of all.values()) {
    const pair = t.type === 'candidate-pair' && t.nominated && t.state === 'succeeded' ? t : null;
    if (!pair) continue;
    const ours = all.get(pair.localCandidateId), theirs = all.get(pair.remoteCandidateId);
    // Its address may have been seen before it was announced: then it is called `prflx`.
    if (ours?.candidateType === 'relay' || theirs?.candidateType === 'relay' || pc.remoteDescription.sdp.includes(` ${theirs?.address} ${theirs?.port} typ relay `)) return true;
  }
  return false;
}

/** Sound and picture of transceiver `t` go through call-worker.js, both ways: set before anything
 *  can be sent or arrive. */
async function wrap(me, t, kind) {
  const [out, into] = await Promise.all([me.key(me.caller, kind, 'encrypt'), me.key(!me.caller, kind, 'decrypt')]);
  t.sender.transform = new RTCRtpScriptTransform(me.worker, { seal: true, key: out, kind });
  t.receiver.transform = new RTCRtpScriptTransform(me.worker, { seal: false, key: into, kind });
}

/** Opus and VP8 (with resending) only: every browser has them, and call-worker.js knows which of
 *  their bytes must stay in clear. */
const WANTED = /^(audio\/opus|video\/vp8|video\/rtx)$/i;
function codecs(t, kind) {
  t.setCodecPreferences(RTCRtpReceiver.getCapabilities(kind).codecs.filter((c) => WANTED.test(c.mimeType)));
}

async function tracks(me) {
  for (const t of me.pc.getTransceivers()) {
    const kind = t.receiver.track.kind;
    await t.sender.replaceTrack(me.stream?.getTracks().find((x) => x.kind === kind) || null);
  }
}

/** The finished description of our side, addresses included (§9.5), as the other side gets it. */
async function gathered(me) {
  const { pc } = me;
  const t0 = performance.now();
  let srflx = 0;
  const relay = pc.getConfiguration().iceServers.some((s) => s.username);
  while (pc.iceGatheringState !== 'complete') {
    const now = performance.now();
    if (!srflx && / typ srflx /.test(pc.localDescription.sdp)) srflx = now;
    const due = relay && !/ typ relay /.test(pc.localDescription.sdp);
    if (now - t0 > (due ? GATHER_RELAY_MS : GATHER_MS) || (srflx && !due && now - srflx > AFTER_SRFLX_MS)) break;
    await new Promise((r) => setTimeout(r, 50));
  }
  while (call === me && !me.c.pathText && performance.now() - t0 < PATH_WAIT_MS) await new Promise((r) => setTimeout(r, 200));
  const lan = h.lanOnly(me.c);
  return clean(pc.localDescription.sdp, { near: lan || onLan(me.c.pathText), far: true, v6: !h.noV6() });
}

/** Which of the other side's addresses our browser may try. It does so from our own address, so the
 *  settings that hide ours cut theirs too (as for a chat, §9.7). */
const theirs = (c) => ({ near: true, far: !h.lanOnly(c), v6: !h.noV6() });

// A browser that may use the microphone no longer hides the device's addresses in the local
// network. The other person gets them only if the chat itself runs inside that network.
const PRIVATE = /^(10\.|127\.|169\.254\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.|f[cd][0-9a-f]{2}:|fe[89ab][0-9a-f]:|::1$)/i;
/** What a browser says instead of an address it hides. */
const HIDDEN = /^[0-9a-f-]{36}\.local$/i;
const NUMERIC = /^((\d{1,3}\.){3}\d{1,3}|(?=.*:)[0-9a-f:.]{2,45})$/i;
export function onLan(path) {
  const peer = /peer \S+ (\S+)/.exec(path)?.[1].replace(/^\[|\](:\d+)?$/g, '') || '';
  // A name (`….local`) or `?` stands for an address the browser hides: a local one.
  return !!peer && (PRIVATE.test(peer) || /\.local|^\?/.test(peer));
}

const LINES = [
  /^a=group:BUNDLE( [\w-]{1,16}){1,2}$/, /^a=ssrc:\d{1,10} cname:[\w+/={}-]{1,64}$/, /^a=ssrc-group:FID \d{1,10} \d{1,10}$/, /^a=ice-(ufrag|pwd|options):[\w+/ -]{1,256}$/, /^a=fingerprint:sha-256 ([0-9A-F]{2}:){31}[0-9A-F]{2}$/i,
  /^a=setup:(actpass|active|passive)$/, /^a=mid:[\w-]{1,16}$/, /^a=(sendrecv|sendonly|recvonly|inactive)$/, /^a=rtcp-(mux|rsize)$/,
  /^a=extmap:\d{1,3} (urn:ietf:params:rtp-hdrext:sdes:mid|http:\/\/www\.ietf\.org\/id\/draft-holmer-rmcat-transport-wide-cc-extensions-01|http:\/\/www\.webrtc\.org\/experiments\/rtp-hdrext\/abs-send-time)$/,
];

/** A description of a call, cut down to what one needs: no codec but ours, nothing we do not
 *  know. '' if that leaves no call. What addresses stay in it: `near`, those of a local network;
 *  `far`, all others; `v6`, IPv6 ones. Ours goes through this before it is sent, the other side's
 *  when it arrives. */
export function clean(sdp, { near, far, v6 }) {
  if (typeof sdp !== 'string' || sdp.length > 64_000) return '';
  const all = sdp.split(/\r?\n/);
  const kept = new Set();
  for (const l of all) {
    const m = /^a=rtpmap:(\d{1,3}) (opus\/48000\/2|VP8\/90000|rtx\/90000)$/i.exec(l);
    if (m) kept.add(m[1]);
  }
  // Resending is for VP8 alone.
  for (const l of all) {
    const m = /^a=fmtp:(\d{1,3}) apt=(\d{1,3})$/.exec(l);
    if (m && kept.has(m[1]) && !kept.has(m[2])) kept.delete(m[1]);
  }
  const out = ['v=0', 'o=- 1 1 IN IP4 127.0.0.1', 's=-', 't=0 0'];
  let media = 0;
  let candidates = 0;
  for (const l of all) {
    let m = /^m=(audio|video) \d{1,5} UDP\/TLS\/RTP\/SAVPF ([\d ]+)$/.exec(l);
    if (m) {
      const list = m[2].split(' ').filter((p) => kept.has(p));
      if (!list.length || ++media > 2) return '';
      out.push(`m=${m[1]} 9 UDP/TLS/RTP/SAVPF ${list.join(' ')}`);
    } else if (/^m=/.test(l)) return '';
    else if ((m = /^a=(rtpmap|fmtp|rtcp-fb):(\d{1,3}) [\w/=;, -]{1,200}$/.exec(l))) {
      if (kept.has(m[2])) out.push(l);
    } else if ((m = /^a=candidate:(\S{1,40}) ([12]) udp (\d{1,10}) (\S{1,60}) (\d{1,5}) typ (host|srflx|prflx|relay)\b/i.exec(l))) {
      const name = HIDDEN.test(m[4]);
      // Any other name would be looked up, and tell whoever runs it that we are here.
      if (!name && !NUMERIC.test(m[4])) continue;
      if (!name && !(PRIVATE.test(m[4]) ? near : far)) continue;
      if ((m[4].includes(':') && !v6) || ++candidates > MAX_CANDIDATES) continue;
      // Without `raddr`, the address behind the router.
      out.push(`a=candidate:${m[1]} ${m[2]} udp ${m[3]} ${m[4]} ${m[5]} typ ${m[6]}${m[6] === 'host' ? '' : ' raddr 0.0.0.0 rport 9'}`);
    } else if (/^c=/.test(l)) out.push('c=IN IP4 0.0.0.0');
    else if (LINES.some((re) => re.test(l))) out.push(l);
  }
  return media === 2 && out.some((l) => l.startsWith('a=fingerprint:')) ? `${out.join('\r\n')}\r\n` : '';
}

// ---- microphone and camera -------------------------------------------------------------------------

const AUDIO = { echoCancellation: true, noiseSuppression: true, autoGainControl: true };
const picture = (facingMode) => ({ facingMode, width: { ideal: 1280 }, height: { ideal: 720 }, frameRate: { ideal: 30, max: 30 } });

const WHY = {
  NotAllowedError: L('Ephem may not use the microphone or camera. Allow it for this page in your browser’s settings, then try again.'),
  NotFoundError: L('No microphone or camera was found.'),
  NotReadableError: L('The microphone or camera is in use by another program.'),
};
const why = (e) => WHY[e?.name] || L('The microphone or camera could not be started.');

/** Turns the microphone (and camera) on for `me`; false, and the call is over, if that fails. */
async function media(me, video) {
  h.busy();
  draw();
  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: AUDIO, video: video && picture(me.facing) });
  } catch (e) {
    if (call !== me) return false;
    if (me.sdp) tell({ k: 'end', why: 'declined' });
    over('');
    h.error(why(e));
    return false;
  }
  if (call !== me) { // ended while the browser asked
    off(stream);
    return false;
  }
  me.stream = stream;
  me.cam = video;
  draw();
  return true;
}

function off(stream) {
  for (const t of stream?.getTracks() || []) t.stop();
}

function mute() {
  if (!call?.stream) return;
  call.mic = !call.mic;
  for (const t of call.stream.getAudioTracks()) t.enabled = call.mic;
  draw();
}

const videoSender = () => call.pc?.getTransceivers().find((t) => t.receiver.track.kind === 'video')?.sender;

async function camera() {
  const me = call;
  if (me?.phase !== 'on' || me.turning) return;
  if (me.cam) {
    await videoSender()?.replaceTrack(null);
    for (const t of me.stream.getVideoTracks()) { t.stop(); me.stream.removeTrack(t); }
    me.cam = false;
  } else if (!(await film(me))) return;
  if (call !== me) return;
  tell({ k: 'cam', on: me.cam });
  draw();
}

/** The camera on, or changed to `me.facing`. */
async function film(me) {
  me.turning = true;
  try {
    for (const t of me.stream.getVideoTracks()) { t.stop(); me.stream.removeTrack(t); } // phones open one camera at a time
    const s = await navigator.mediaDevices.getUserMedia({ video: picture(me.facing) });
    if (call !== me) return off(s), false;
    const [t] = s.getVideoTracks();
    me.stream.addTrack(t); // from here on the end of the call turns it off
    await videoSender()?.replaceTrack(t);
    if (call !== me) return false;
    me.cam = true;
    return true;
  } catch (e) {
    if (call === me) {
      for (const t of me.stream.getVideoTracks()) { t.stop(); me.stream.removeTrack(t); }
      me.cam = false;
      h.error(why(e));
      tell({ k: 'cam', on: false });
      draw();
    }
    return false;
  } finally {
    me.turning = false;
  }
}

async function flip() {
  if (!call?.cam || call.turning) return;
  call.facing = call.facing === 'user' ? 'environment' : 'user';
  if (await film(call)) draw();
}

// ---- the end -----------------------------------------------------------------------------------------

function stop(me) {
  quiet();
  clearTimeout(me.timer); // or the interval of the clock: one id space
  me.pc?.close();
  me.worker?.terminate();
  me.lock?.release().catch(() => {});
  off(me.stream);
  me.stream = null;
  me.secret.fill(0);
  for (const id of ['call-sound', 'call-them', 'call-me']) $(id).srcObject = null;
}

/** The call is over; `text`: why, if that is worth a line. */
function over(text) {
  const me = call;
  if (!me) return;
  stop(me);
  call = null;
  draw();
  if (!me.c.open) return;
  h.sysLine(me.c, me.t0 ? L`Call ended after ${clock((Date.now() - me.t0) / 1000)}. ${text}`.trim() : text || L('Call ended.'));
}

function failed(me, e) {
  console.info('call:', e?.message || e);
  if (call !== me) return;
  tell({ k: 'end', why: 'cannot' });
  over(L('The call could not be started.'));
}

function hangUp() {
  if (!call) return;
  const ringing = call.phase === 'ringing';
  tell({ k: 'end', why: ringing ? 'declined' : 'left' });
  over(ringing ? L('You declined a call.') : '');
}

/** Chat `c` is over, goes on through Tor, or (`lost`) has no connection: so its call ends. */
export function drop(c, lost = false) {
  if (call?.c === c) over(lost ? ENDED.lost : '');
}

// ---- the call bar --------------------------------------------------------------------------------------

function draw() {
  const me = call;
  $('call').hidden = !me;
  if (!me) return void $('call').classList.remove('big');
  const ringing = me.phase === 'ringing';
  const on = me.phase === 'on';
  $('call-who').textContent = me.c.title;
  $('call-state').textContent = ringing ? (me.video ? L('is calling you, with video') : L('is calling you'))
    : on ? clock((Date.now() - me.t0) / 1000)
      : me.phase === 'calling' ? L('ringing…') : me.phase === 'asking' ? L('starting…') : L('connecting…');
  for (const id of ['b-call-answer', 'b-call-answer-video']) $(id).hidden = !ringing;
  $('b-call-end').textContent = ringing ? L('Decline') : L('Hang up');
  $('b-call-mic').hidden = !me.stream;
  $('b-call-mic').setAttribute('aria-pressed', String(!me.mic));
  $('b-call-mic').textContent = me.mic ? L('Mute') : L('Unmute');
  $('b-call-cam').hidden = !on;
  $('b-call-cam').textContent = me.cam ? L('Camera off') : L('Camera on');
  $('b-call-flip').hidden = !on || !me.cam || !matchMedia('(pointer: coarse)').matches;
  const theirs = on && me.theirCam;
  $('call-pictures').hidden = !theirs && !me.cam;
  $('call-them').hidden = !theirs;
  $('call-me').hidden = !me.cam;
  if (me.cam && $('call-me').srcObject !== me.stream) $('call-me').srcObject = me.stream;
  $('b-call-size').hidden = $('call-pictures').hidden;
  $('b-call-size').textContent = $('call').classList.contains('big') ? L('Smaller') : L('Larger');
  if ($('call-pictures').hidden) $('call').classList.remove('big');
}
