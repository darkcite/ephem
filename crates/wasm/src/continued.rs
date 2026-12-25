// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright 2026 Anton (darkcite)
//! "Continue through Tor" (§13.5), the direct build's half: a direct chat without a path goes on
//! over a Tor stream that the page's Tor part holds (`Tunnel`, crates/wasm/src/tunnel.rs, in its
//! own WebAssembly memory). The page (`app/tunnel.js`) passes frames between the two.
//!
//! Copies (§11.6): two modules cannot share memory, so each frame is copied once more than in Tor
//! mode. Sending: TX buffer → the Tor part's write buffer. Receiving: its reassembly buffer → the
//! preallocated RX slot here, where the frame is decrypted in place. Nothing is allocated per
//! frame on this side.

use crate::{App, emit, ev, now_ms, on_link, room, status};
use ephem_core::{Role, State};
use ephem_proto::ErrorCode;
use ephem_proto::frame::MAX_FRAME;
use js_sys::Uint8Array;
use wasm_bindgen::prelude::*;

/// A Tor link that hears nothing for this long is lost (as in Tor mode: PINGs come every 15 s).
const SILENT_MS: u64 = 45_000;

/// A link's stream in the Tor part, by its number there.
pub(crate) struct TorWire {
    sid: u32,
}

impl TorWire {
    #[inline]
    pub(crate) fn send(&self, frame: &[u8]) {
        emit(ev::TUNNEL, self.sid as f64, frame);
    }

    /// What waits in the Tor part is not known here. The windows (§11.8) keep it small.
    pub(crate) fn queued(&self) -> usize {
        0
    }

    /// An empty frame: the page closes the stream.
    pub(crate) fn close(&self) {
        emit(ev::TUNNEL, self.sid as f64, &[]);
    }
}

#[wasm_bindgen]
impl App {
    /// Whether the selected chat can go on through Tor (it has no direct path).
    pub fn can_continue_tor(&self) -> bool {
        let g = self.inner.borrow();
        g.room.is_none() && g.links.first().is_some_and(|l| l.sess.can_continue())
    }

    /// The selected chat goes on through Tor. Returns `1 (we host) or 0 (we dial) ‖ seed` for
    /// `Tunnel`, or nothing (ERROR says why). The page wipes it.
    pub fn continue_tor(&self) -> Vec<u8> {
        let mut g = self.inner.borrow_mut();
        let crate::Inner { id, links, room, .. } = &mut *g;
        let r = match links.first_mut().filter(|_| room.is_none()) {
            Some(l) => l.sess.continue_over_tor(id, now_ms()).map(|seed| {
                let host = l.sess.role() == Role::Offerer;
                if !l.sess.ever_connected() {
                    // The host is member 0, its peer member 1 (`Session::set_connected`).
                    l.member = host as u8;
                }
                let mut out = Vec::with_capacity(33);
                out.push(host as u8);
                out.extend_from_slice(&seed);
                out
            }),
            None => Err(ErrorCode::NotPermitted),
        };
        if r.is_ok() {
            g.new_path(0);
        }
        drop(g);
        r.unwrap_or_else(|e| {
            status(Err(e));
            Vec::new()
        })
    }

    /// Chat `chat` dialled and its stream `sid` is up.
    pub fn tunnel_open(&self, chat: u8, sid: u32) {
        let mut g = self.inner.borrow_mut();
        if !g.focus(chat) || g.links.is_empty() {
            return;
        }
        g.new_path(0);
        let crate::Inner { id, links, .. } = &mut *g;
        if links[0].sess.tor_dial(id).is_err() {
            TorWire { sid }.close();
            return;
        }
        links[0].tor = Some(TorWire { sid });
        let now = now_ms();
        on_link!(g, 0, |s, k, _t| s.on_open(now, &mut k));
    }

    /// A frame of stream `sid` for chat `chat`. The first one of a stream we host decides whether
    /// the chat takes it (`Session::tor_accept`).
    pub fn tunnel_frame(&self, chat: u8, sid: u32, frame: &Uint8Array) {
        let len = frame.length() as usize;
        let wire = TorWire { sid };
        {
            let mut g = self.inner.borrow_mut();
            if len > MAX_FRAME || !g.focus(chat) || g.links.is_empty() {
                wire.close();
                return;
            }
            let now = now_ms();
            // The one copy in (see the module comment): `frame` views the other module's memory.
            frame.copy_to(&mut g.rx[..len]);
            let known = g.links[0].tor.as_ref().is_some_and(|t| t.sid == sid);
            let crate::Inner { id, links, meta, inbox, rx, room, saved, .. } = &mut *g;
            let crate::Link { sess, rtc, tor, id: lid, member, peer, .. } = &mut links[0];
            crate::expect_pin(sess, room.as_ref(), saved.as_ref());
            let to = if known { tor.as_ref() } else { Some(&wire) };
            let mut out = crate::Out { rtc: rtc.as_ref(), tor: to, meta, inbox, peer, link: *lid, member: *member };
            let mut sink = |e: ephem_core::Event<'_>| crate::on_event(&mut out, e);
            if known {
                sess.on_frame(now, &mut rx[..len], &mut sink);
            } else if sess.tor_accept(id, now, &rx[..len], |_| true, &mut sink) == Ok(true) {
                g.new_path(0);
                g.links[0].tor = Some(wire);
            } else {
                wire.close();
            }
        }
        room::drain(&self.inner);
    }

    /// Stream `sid` of chat `chat` ended. The Tor part dials again by itself.
    pub fn tunnel_lost(&self, chat: u8, sid: u32) {
        let mut g = self.inner.borrow_mut();
        if !g.focus(chat) || !g.links.first().is_some_and(|l| l.tor.as_ref().is_some_and(|t| t.sid == sid)) {
            return;
        }
        g.links[0].tor = None;
        let now = now_ms();
        on_link!(g, 0, |s, k, _t| s.path_lost(now, ErrorCode::IceFailed, &mut k));
    }
}

/// Every second, the loaded chat: a stream that went silent, or whose handshake failed, is closed
/// (its dialer then dials again).
pub(crate) fn tick(inner: &crate::Shared) {
    let mut g = inner.borrow_mut();
    let now = now_ms();
    let Some(l) = g.links.first().filter(|l| l.tor.is_some()) else { return };
    if l.sess.state() == State::Connected && l.sess.rx_idle_ms(now) > SILENT_MS {
        on_link!(g, 0, |s, k, _t| s.path_lost(now, ErrorCode::IceFailed, &mut k));
    }
    if matches!(g.links[0].sess.state(), State::Suspended | State::AwaitingAnswer) {
        g.new_path(0);
    }
}
