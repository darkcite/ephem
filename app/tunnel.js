// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright 2026 Anton (darkcite)
// "Continue through Tor" (docs/P2P-CHAT.md §13.5): a direct chat without a path goes on over Tor.
// Its session stays in the direct build (`App`); the streams live in the page's Tor part
// (`Tunnel`, the module channels.js loads). This file passes frames between the two WebAssembly
// memories. They are encrypted by the session: nothing here can read them.
import * as channels from './channels.js';

// Callback kinds (crates/wasm/src/tunnel.rs).
const OPEN = 1, FRAME = 2, LOST = 3, DIAL = 4;

const tunnels = new Map();     // chat id → { tunnel, closed }
let next = 1;                  // every tunnel numbers its streams in a range of its own

/** Chat `chat` goes on through Tor. `role` = `App.continue_tor()` (we host or dial ‖ the meeting
 *  point's seed; wiped here). `dialling(attempt, why)`: the dialer tries (again). */
export async function open(app, chat, role, dialling) {
  close(chat);
  const t = { tunnel: null, closed: false };
  tunnels.set(chat, t);
  try {
    const { ch, mod } = await channels.torEngine(true);
    if (t.closed) return;
    // The chat id may be another chat's by the time a late call comes in.
    const on = (kind, sid, data) => {
      if (t.closed) return;
      if (kind === FRAME) app.tunnel_frame(chat, sid, data);
      else if (kind === OPEN) app.tunnel_open(chat, sid);
      else if (kind === LOST) app.tunnel_lost(chat, sid);
      else if (kind === DIAL) dialling(sid, data);
    };
    t.tunnel = new mod.Tunnel(ch, role.subarray(1), role[0] === 1, next++ << 16, on);
  } finally {
    role.fill(0);
  }
}

/** A frame from the session for stream `sid` (a view of its memory: copied by the call). */
export function send(chat, sid, frame) {
  tunnels.get(chat)?.tunnel?.send(sid, frame);
}

/** Dials now instead of waiting: one chat, or all of them (the network came back). */
export function hurry(chat) {
  for (const [id, t] of tunnels) if (chat === undefined || id === chat) t.tunnel?.hurry();
}

/** The chat is over. What was sent last still gets out. */
export function close(chat) {
  const t = tunnels.get(chat);
  if (!t) return;
  tunnels.delete(chat);
  t.closed = true;
  t.tunnel?.close();
}
