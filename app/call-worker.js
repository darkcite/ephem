// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright 2026 Anton (darkcite)
// Encrypts every sound and picture of a call a second time (docs/P2P-CHAT.md §32.3), between the
// codec and the browser's own encryption. The key never travels outside the chat, whose encryption
// is post-quantum; a frame that does not open is dropped, never played.
//
// A frame: the codec's first bytes in clear (the browser needs them to cut and join packets; they
// are authenticated) ‖ AES-256-GCM of the rest ‖ its counter (4 bytes). Every key is for one
// direction and one kind of one call, so the counter alone makes the nonce.
const COUNTER = 4;
const TAG = 16;
const WINDOW = 1024;           // counters this far behind the newest are refused as too old

/** How many first bytes stay in clear: Opus 1; VP8 10 for a key frame, 3 for others (bit 0). */
const clearOf = (kind, d) => (kind === 'audio' ? 1 : d[0] & 1 ? 3 : 10);

function seal({ key, kind }) {
  let counter = 0;
  const iv = new Uint8Array(12);
  const at = new DataView(iv.buffer);
  return async (frame, out) => {
    const d = new Uint8Array(frame.data);
    const clear = d.length ? clearOf(kind, d) : 0;
    if (!d.length || d.length < clear || counter === 0xffffffff) return; // nothing to hear or see
    at.setUint32(8, ++counter);
    const head = d.subarray(0, clear);
    const box = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: head }, key, d.subarray(clear));
    const sealed = new Uint8Array(clear + box.byteLength + COUNTER);
    sealed.set(head);
    sealed.set(new Uint8Array(box), clear);
    sealed.set(iv.subarray(8), clear + box.byteLength);
    frame.data = sealed.buffer;
    out.enqueue(frame);
  };
}

function open({ key, kind }) {
  const iv = new Uint8Array(12);
  const at = new DataView(iv.buffer);
  const seen = new Uint32Array(WINDOW);
  let newest = 0;
  let said = false;
  return async (frame, out) => {
    const d = new Uint8Array(frame.data);
    if (!d.length) return;
    const clear = clearOf(kind, d);
    const end = d.length - COUNTER;
    if (end < clear + TAG) return;
    const n = new DataView(frame.data).getUint32(end);
    if (n + WINDOW <= newest || seen[n % WINDOW] === n) return; // too old, or played before
    at.setUint32(8, n);
    const head = d.subarray(0, clear);
    let box;
    try {
      box = await crypto.subtle.decrypt({ name: 'AES-GCM', iv, additionalData: head }, key, d.subarray(clear, end));
    } catch {
      return; // not from the person in the chat
    }
    seen[n % WINDOW] = n;
    newest = Math.max(newest, n);
    const plain = new Uint8Array(clear + box.byteLength);
    plain.set(head);
    plain.set(new Uint8Array(box), clear);
    frame.data = plain.buffer;
    out.enqueue(frame);
    if (!said) postMessage({ opened: kind });
    said = true;
  };
}

onrtctransform = ({ transformer: { readable, writable, options } }) => {
  const transform = (options.seal ? seal : open)(options);
  readable.pipeThrough(new TransformStream({ transform })).pipeTo(writable).catch(() => { /* the call is over */ });
};
