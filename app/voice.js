// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright 2026 Anton (darkcite)
// Voice messages (docs/P2P-CHAT.md §11.8): the recorder and the player. A finished recording is
// handed to files.js, which sends it like any file. The microphone is on only while the red bar
// shows: it goes off with every way out of the recording, also when the chat leaves the screen.

import { L } from './i18n.js';

const MAX_S = 600;             // 10 minutes: under 2 MB at our rate, under 10 MB at any browser's
const BITS = 24_000;           // speech in Opus: about 3 KB per second
// What browsers record, best first: Opus where possible, AAC in older Safari.
const TYPES = ['audio/webm;codecs=opus', 'audio/ogg;codecs=opus', 'audio/mp4'];
export const EXT = { 'audio/webm': 'webm', 'audio/mp4': 'm4a', 'audio/ogg': 'ogg' };

let h;                         // what app.js provides (see `init`)
let rec = null;                // the recording: { c, stream, mr, type, parts, t0, ms, timer, then }
let asking = false;            // the browser asks for the microphone
let playing = null;            // the one <audio> that plays

/** `host`: { error(text); onScreen(c); canSend(c) → false after telling the user why not;
 *  done(c, { blob, type, secs }, send) takes a finished recording }. */
export function init(host) {
  h = host;
}

export const clock = (s) => `${Math.floor(s / 60)}:${String(Math.floor(s) % 60).padStart(2, '0')}`;

// ---- recording -------------------------------------------------------------------------------

const WHY = {
  NotAllowedError: L('Ephem may not use the microphone. Allow it for this page in your browser’s settings, then try again.'),
  NotFoundError: L('No microphone was found.'),
  NotReadableError: L('The microphone is in use by another program.'),
};

export async function start(c) {
  if (rec || asking || !h.canSend(c)) return;
  const type = globalThis.MediaRecorder && TYPES.find((t) => MediaRecorder.isTypeSupported(t));
  if (!type || !navigator.mediaDevices) return h.error(L('This browser cannot record voice messages.'));
  asking = true;
  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
  } catch (e) {
    return h.error(WHY[e.name] || L('The microphone could not be started.'));
  } finally {
    asking = false;
  }
  if (!c.open || !h.onScreen(c)) return off(stream); // left while the browser asked
  playing?.pause();
  let mr;
  try {
    mr = new MediaRecorder(stream, { mimeType: type, audioBitsPerSecond: BITS });
    mr.start();
  } catch {
    off(stream);
    return h.error(L('This browser could not start the recording.'));
  }
  const r = rec = { c, stream, mr, type: type.split(';')[0], parts: [], t0: performance.now(), ms: 0, timer: 0, then: 'keep' };
  mr.ondataavailable = (e) => { if (e.data.size) r.parts.push(e.data); };
  mr.onstop = () => finished(r);
  // Unplugged, or taken by a phone call: what is there is kept.
  stream.getAudioTracks()[0].onended = () => stop('keep');
  c.$('rec').hidden = false;
  c.$('b-voice').disabled = true;
  tick();
  r.timer = setInterval(tick, 200);
}

function off(stream) {
  for (const t of stream.getTracks()) t.stop();
}

function tick() {
  const s = (performance.now() - rec.t0) / 1000;
  rec.c.$('rec-time').textContent = clock(s);
  if (!h.onScreen(rec.c)) stop('keep');
  else if (s >= MAX_S) {
    stop('keep');
    h.error(L('A voice message can last 10 minutes at most. The recording is above the message field.'));
  }
}

/** Whether the microphone records. */
export const active = () => !!rec;

/** Ends the recording: 'send' it, 'keep' it above the message field, or 'drop' it. */
export function stop(then) {
  const r = rec;
  if (!r) return;
  rec = null;
  r.then = then;
  r.ms = performance.now() - r.t0;
  clearInterval(r.timer);
  if (r.mr.state !== 'inactive') r.mr.stop(); // then `finished`
  else finished(r);
  off(r.stream);
  r.c.$('rec').hidden = true;
  r.c.$('b-voice').disabled = false;
}

function finished(r) {
  if (rec === r) return stop('keep'); // the browser ended it by itself; comes back here
  const parts = r.parts;
  r.parts = [];
  if (r.then === 'drop' || !r.c.open) return;
  if (r.ms < 500 || !parts.length) return h.error(L('That was too short. Tap the microphone, speak, then tap Send.'));
  h.done(r.c, { blob: new Blob(parts, { type: r.type }), type: r.type, secs: Math.max(1, Math.round(r.ms / 1000)) }, r.then === 'send');
}

/** Chat `c` is over: nothing of a recording for it stays. */
export function drop(c) {
  if (rec?.c === c) stop('drop');
}

// ---- playing ---------------------------------------------------------------------------------

/** A player for `url`, `secs` long as its sender says (the browser knows better once it loads).
 *  `heard`: it was played to the end. `bad`: this browser cannot play it. */
export function player(url, secs, heard, bad) {
  const box = document.createElement('span');
  box.className = 'voice';
  box.onclick = (e) => e.stopPropagation(); // a tap on a message opens its menu
  const b = document.createElement('button');
  b.type = 'button';
  const at = document.createElement('input');
  at.type = 'range';
  at.min = '0';
  at.step = '0.1';
  at.max = String(secs || 1);
  at.value = '0';
  at.setAttribute('aria-label', L('Position in the voice message'));
  const t = document.createElement('span');
  t.className = 'vtime';
  box.append(b, at, t);
  const audio = new Audio();
  audio.preload = 'none';
  let gone = false;
  const total = () => (Number.isFinite(audio.duration) && audio.duration > 0 ? audio.duration : secs);
  const draw = () => {
    b.textContent = audio.paused ? '▶' : '⏸';
    b.setAttribute('aria-label', audio.paused ? L('Play the voice message') : L('Pause'));
    at.max = String(total() || 1);
    at.value = String(audio.currentTime);
    t.textContent = audio.paused && !audio.currentTime ? clock(total()) : `${clock(audio.currentTime)} / ${clock(total())}`;
  };
  const load = () => { if (!audio.src) audio.src = url; };
  b.onclick = () => {
    if (!audio.paused) return audio.pause();
    load();
    if (playing !== audio) playing?.pause();
    playing = audio;
    audio.play().catch(() => {}); // `onerror` says why
  };
  at.oninput = () => {
    load();
    audio.currentTime = Number(at.value);
  };
  audio.onplay = audio.onpause = audio.ontimeupdate = audio.ondurationchange = audio.onseeked = draw;
  audio.onended = () => {
    audio.currentTime = 0;
    draw();
    heard?.();
  };
  audio.onerror = () => { if (!gone) bad?.(); };
  draw();
  return {
    box,
    /** Stops it for good and lets go of the content. */
    close() {
      gone = true;
      if (playing === audio) playing = null;
      audio.pause();
      audio.removeAttribute('src');
      audio.load();
    },
  };
}
