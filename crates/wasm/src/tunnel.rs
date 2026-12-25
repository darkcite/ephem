// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright 2026 Anton (darkcite)
//! "Continue through Tor" (§13.5), the Tor part's half: the streams of one direct chat, whose
//! session lives in the direct build's module (crates/wasm/src/continued.rs). Only frames pass
//! here, all of them encrypted by that session; the page (`app/tunnel.js`) carries them.
//!
//! The link between two devices of one person (§7.7, crates/wasm/src/device.rs) uses it too.
//!
//! One side hosts the chat's own onion service (its seed is derived from both people's keys, so
//! nobody else knows the address), the other side dials it and dials again after every loss.

use crate::tor::{DIAL_TIMEOUT_MS, FIRST_FRAME_MS, PORT, REDIAL_FIRST_MS, REDIAL_LONG_MS, REDIAL_MAX_MS, REDIAL_PATIENT, RX_CAP, TorWire, writer};
use crate::now_ms;
use ephem_channel_web::ChannelApp;
use ephem_crypto::Identity;
use ephem_proto::frame::MAX_FRAME;
use ephem_tor::web::{Circuits, DataReader, DataStream, Tor, onion_address, sleep_ms};
use futures::AsyncReadExt;
use futures::channel::oneshot;
use js_sys::{Function, Uint8Array};
use std::cell::{Cell, RefCell};
use std::rc::Rc;
use wasm_bindgen::prelude::*;

/// Kinds of `on(kind, sid, data)`.
const OPEN: u32 = 1;
const FRAME: u32 = 2;
const LOST: u32 = 3;
/// `sid` = attempt, `data` = why the last one failed.
const DIAL: u32 = 4;
/// Streams of one chat at a time (its peer needs one, and one more while it redials).
const MAX_STREAMS: usize = 4;
/// How long a closed tunnel stays up, so that the last frames (GOODBYE) get out.
const LINGER_MS: u32 = 5_000;
const POLL_MS: u32 = 250;

struct Stream {
    sid: u32,
    wire: TorWire,
    /// Dropped with the stream: its reader stops.
    _gone: oneshot::Sender<()>,
}

pub(crate) struct State {
    on: Function,
    streams: RefCell<Vec<Stream>>,
    next: Cell<u32>,
    closed: Cell<bool>,
    /// "Reconnect now": no more waiting before the next dial.
    hurry: Cell<bool>,
    /// The other side may be away for hours: after some attempts the pauses grow.
    patient: Cell<bool>,
}

impl State {
    fn tell(&self, kind: u32, sid: u32, data: &JsValue) {
        // The handler is ours (app/tunnel.js); what it throws is on the console already.
        let _ = self.on.call3(&JsValue::NULL, &kind.into(), &sid.into(), data);
    }

    /// One frame of this module out on stream `sid` (the link between two devices).
    pub(crate) fn send(&self, sid: u32, frame: &[u8]) {
        if let Some(s) = self.streams.borrow().iter().find(|s| s.sid == sid) {
            s.wire.send(frame);
        }
    }

    fn drop_stream(&self, sid: u32) -> bool {
        let mut s = self.streams.borrow_mut();
        let Some(i) = s.iter().position(|x| x.sid == sid) else { return false };
        s.swap_remove(i).wire.close();
        true
    }

    /// Takes a stream: tells the page (a dialled one) and passes its frames on until it ends.
    async fn run(&self, s: DataStream, dialled: bool) {
        let (r, w) = s.split();
        let sid = self.next.get();
        self.next.set(sid + 1);
        let (gone, stop) = oneshot::channel();
        self.streams.borrow_mut().push(Stream { sid, wire: writer(w), _gone: gone });
        if dialled {
            self.tell(OPEN, sid, &JsValue::UNDEFINED);
        }
        let read = self.read(r, sid, dialled);
        futures::pin_mut!(read);
        futures::future::select(read, stop).await;
        self.drop_stream(sid);
        self.tell(LOST, sid, &JsValue::UNDEFINED);
    }

    async fn read(&self, mut r: DataReader, sid: u32, dialled: bool) {
        let mut buf = Vec::with_capacity(RX_CAP);
        let mut chunk = vec![0u8; 4096];
        let start = now_ms();
        let mut frames = 0u32;
        loop {
            while buf.len() >= 2 {
                let n = u16::from_le_bytes([buf[0], buf[1]]) as usize;
                if n == 0 || n > MAX_FRAME {
                    return;
                }
                if buf.len() < 2 + n {
                    break;
                }
                // SAFETY: the page copies the view before anything else runs in this module
                // (`App::tunnel_frame`), so this memory neither moves nor changes under it.
                let view = unsafe { Uint8Array::view(&buf[2..2 + n]) };
                self.tell(FRAME, sid, &view);
                buf.drain(..2 + n);
                frames += 1;
            }
            let next = r.read(&mut chunk);
            // An incoming stream that says nothing does not hold a place for good.
            let got = if frames == 0 && !dialled {
                let left = FIRST_FRAME_MS.saturating_sub((now_ms() - start) as u32);
                match futures::future::select(next, Box::pin(sleep_ms(left))).await {
                    futures::future::Either::Left((r, _)) => r,
                    futures::future::Either::Right(_) => return,
                }
            } else {
                next.await
            };
            match got {
                Ok(m) if m > 0 && buf.len() + m <= RX_CAP => buf.extend_from_slice(&chunk[..m]),
                _ => return,
            }
        }
    }

    async fn pause(&self, ms: u32) {
        let until = now_ms() + ms as u64;
        while !self.closed.get() && !self.hurry.replace(false) && now_ms() < until {
            sleep_ms(POLL_MS).await;
        }
    }
}

async fn host(st: Rc<State>, tor: Rc<Tor>, seed: [u8; 32]) {
    while !tor.ready() {
        if st.closed.get() {
            return;
        }
        sleep_ms(POLL_MS).await;
    }
    let service = match tor.launch(&format!("chat{}", st.next.get()), &seed, false) {
        Ok(s) => s,
        Err(e) => return st.tell(DIAL, 0, &e.into()),
    };
    while !st.closed.get() {
        match service.try_accept() {
            Some(s) if st.streams.borrow().len() < MAX_STREAMS => {
                let st = st.clone();
                wasm_bindgen_futures::spawn_local(async move { st.run(s, false).await });
            }
            Some(_) => {}
            None => sleep_ms(POLL_MS).await,
        }
    }
    sleep_ms(LINGER_MS).await;
}

async fn dial(st: Rc<State>, tor: Rc<Tor>, seed: [u8; 32]) {
    let onion = onion_address(&Identity::onion_pk_of(&seed));
    let mut backoff = REDIAL_FIRST_MS;
    let mut attempt = 0u32;
    let mut last = String::new();
    while !st.closed.get() {
        if !tor.ready() {
            sleep_ms(POLL_MS).await;
            continue;
        }
        attempt += 1;
        st.tell(DIAL, attempt, &last.as_str().into());
        // Fresh circuits each time: the last ones may be the broken part.
        let dialled = tor.dial(&onion, PORT, Circuits::fresh());
        let timeout = sleep_ms(DIAL_TIMEOUT_MS);
        futures::pin_mut!(dialled, timeout);
        match futures::future::select(dialled, timeout).await {
            futures::future::Either::Left((Ok((s, _)), _)) if !st.closed.get() => {
                let t0 = now_ms();
                st.run(s, true).await;
                // One that lasted was a chat, not a failed try.
                if now_ms() - t0 > DIAL_TIMEOUT_MS as u64 {
                    (backoff, attempt) = (REDIAL_FIRST_MS, 0);
                }
                last.clear();
            }
            futures::future::Either::Left((Err(e), _)) => last = e,
            futures::future::Either::Left(_) => return,
            futures::future::Either::Right(_) => last = "timed out".to_owned(),
        }
        st.pause(backoff).await;
        backoff = (backoff * 2).min(if st.patient.get() && attempt > REDIAL_PATIENT { REDIAL_LONG_MS } else { REDIAL_MAX_MS });
    }
}

/// The Tor streams of one direct chat.
#[wasm_bindgen]
pub struct Tunnel {
    pub(crate) st: Rc<State>,
}

#[wasm_bindgen]
impl Tunnel {
    /// `seed`: the chat's meeting point (`App::continue_tor`); `host`: we host it, else we dial.
    /// `first_sid`: streams are numbered from here (the page keeps chats apart by it).
    /// `on(kind, sid, data)`: 1 a stream we dialled is up, 2 a frame (`data` must be read before
    /// the call returns), 3 a stream ended, 4 dialling (`sid` = attempt, `data` = last error).
    #[wasm_bindgen(constructor)]
    pub fn new(ch: &ChannelApp, seed: &[u8], host_it: bool, first_sid: u32, on: Function) -> Result<Tunnel, JsValue> {
        let seed: [u8; 32] = seed.try_into().map_err(|_| JsValue::from_str("seed"))?;
        let tor = ch.tor_client().ok_or_else(|| JsValue::from_str("Tor is not started"))?;
        let st = Rc::new(State { on, streams: RefCell::default(), next: Cell::new(first_sid), closed: Cell::new(false), hurry: Cell::new(false), patient: Cell::new(false) });
        if host_it {
            wasm_bindgen_futures::spawn_local(host(st.clone(), tor, seed));
        } else {
            wasm_bindgen_futures::spawn_local(dial(st.clone(), tor, seed));
        }
        Ok(Tunnel { st })
    }

    /// One frame out on stream `sid`; an empty one closes it. One copy, from the other module's
    /// memory into the stream's write buffer.
    pub fn send(&self, sid: u32, frame: &Uint8Array) {
        if frame.length() == 0 {
            self.st.drop_stream(sid);
            return;
        }
        let full = match self.st.streams.borrow().iter().find(|s| s.sid == sid) {
            Some(s) => !s.wire.send_js(frame),
            None => return,
        };
        if full {
            self.st.drop_stream(sid);
        }
    }

    /// A stream that ends: its reader stops and its last frames still get out.
    pub fn end(&self, sid: u32) {
        self.st.drop_stream(sid);
    }

    /// Bytes given to stream `sid` and not sent yet (0 if it is gone).
    pub fn queued(&self, sid: u32) -> u32 {
        self.st.streams.borrow().iter().find(|s| s.sid == sid).map_or(0, |s| s.wire.queued() as u32)
    }

    /// Dials less often after a while (the link to our other device, §7.7).
    pub fn be_patient(&self) {
        self.st.patient.set(true);
    }

    /// Dials again now instead of waiting.
    pub fn hurry(&self) {
        self.st.hurry.set(true);
    }

    /// The chat is over: every stream closes, then the service.
    pub fn close(&self) {
        self.st.closed.set(true);
        for s in self.st.streams.borrow_mut().drain(..) {
            s.wire.close();
        }
    }
}
