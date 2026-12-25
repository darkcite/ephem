// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright 2026 Anton (darkcite)
//! The link between two devices of one person (§7.7): the *home* device waits at an onion service
//! that only the identity's seed leads to, the *away* device dials it. The streams are those of
//! [`crate::tunnel::Tunnel`]; the session on them is an ordinary contact dial (Noise with ML-KEM,
//! ratchet) between keys made for this link. What it carries is the page's (`app/device.js`).
//!
//! Copies (§11.6), as for a chat: out, one into the stream's write buffer; in, one from its
//! reassembly buffer (the page passes a view of it) into the RX slot here, where the frame is
//! decrypted in place. Nothing is allocated per frame.

use crate::tunnel::{State as Streams, Tunnel};
use crate::{App, now_ms, status};
use ephem_core::{Event, Session, State};
use ephem_crypto::contacts::Contacts;
use ephem_crypto::Identity;
use ephem_proto::ErrorCode;
use ephem_proto::frame::MAX_FRAME;
use js_sys::{Function, Uint8Array};
use std::cell::{Cell, RefCell};
use std::rc::Rc;
use wasm_bindgen::prelude::*;

/// Kinds of `on(kind, n, data)`.
const UP: u32 = 1;
const DOWN: u32 = 2;
const DATA: u32 = 3; // `n` = its kind (`DeviceLink::send`)
const CLOSED: u32 = 4;
/// A link that hears nothing for this long is lost (PINGs come every 15 s).
const SILENT_MS: u64 = 45_000;

/// One link to another device.
#[wasm_bindgen]
pub struct DeviceLink {
    id: Identity,
    sess: RefCell<Session>,
    /// The stream it runs on; 0 = none.
    sid: Cell<u32>,
    out: Rc<Streams>,
    on: Function,
    rx: RefCell<Box<[u8; MAX_FRAME]>>,
}

/// Tells the page. Bytes are views of this module's memory: they must be read before it returns.
fn tell(on: &Function, kind: u32, n: u32, bytes: &[u8]) {
    // SAFETY: nothing runs in this module while the page's handler reads the view.
    let view = unsafe { Uint8Array::view(bytes) };
    // The handler is ours (app/device.js); what it throws is on the console already.
    let _ = on.call3(&JsValue::NULL, &kind.into(), &n.into(), &view);
}

fn sink<'l>(out: &'l Streams, on: &'l Function, sid: u32) -> impl FnMut(Event<'_>) + 'l {
    move |e| match e {
        Event::Send(f) => out.send(sid, f),
        // The other side's HELLO is in: both can send now.
        Event::Hello { .. } => tell(on, UP, sid, &[]),
        Event::Suspended => tell(on, DOWN, sid, &[]),
        Event::Device([kind, bytes @ ..]) => tell(on, DATA, *kind as u32, bytes),
        Event::Closed(e) => tell(on, CLOSED, e.code() as u32, &[]),
        _ => {}
    }
}

#[wasm_bindgen]
impl DeviceLink {
    /// The dialled stream `sid` is up.
    pub fn open(&self, sid: u32) {
        let mut s = self.sess.borrow_mut();
        if s.state() == State::Connected {
            self.sid.set(0);
            s.path_lost(now_ms(), ErrorCode::IceFailed, &mut sink(&self.out, &self.on, 0));
        }
        if s.tor_dial(&self.id).is_ok() {
            self.sid.set(sid);
            s.on_open(now_ms(), &mut sink(&self.out, &self.on, sid));
        }
    }

    /// A frame of stream `sid`. False: not one of this link's (another device's, or no device of
    /// ours at all).
    pub fn frame(&self, sid: u32, frame: &Uint8Array) -> bool {
        let len = frame.length() as usize;
        let mut rx = self.rx.borrow_mut();
        if len > MAX_FRAME {
            return false;
        }
        frame.copy_to(&mut rx[..len]);
        let mut s = self.sess.borrow_mut();
        if sid == self.sid.get() {
            s.on_frame(now_ms(), &mut rx[..len], &mut sink(&self.out, &self.on, sid));
            return true;
        }
        let taken = s.tor_accept(&self.id, now_ms(), &rx[..len], |_| true, &mut sink(&self.out, &self.on, sid)) == Ok(true);
        if taken {
            self.sid.set(sid);
        }
        taken
    }

    /// Stream `sid` ended.
    pub fn lost(&self, sid: u32) {
        if self.sid.get() == sid {
            self.sid.set(0);
            self.sess.borrow_mut().path_lost(now_ms(), ErrorCode::IceFailed, &mut sink(&self.out, &self.on, sid));
        }
    }

    /// Every second. False: the stream went silent and counts as lost (the page closes it).
    pub fn tick(&self, hidden: bool) -> bool {
        let mut s = self.sess.borrow_mut();
        s.tick(now_ms(), hidden, &mut sink(&self.out, &self.on, self.sid.get()));
        s.state() != State::Connected || s.rx_idle_ms(now_ms()) <= SILENT_MS
    }

    /// The stream this link runs on; 0 = none.
    pub fn sid(&self) -> u32 {
        self.sid.get()
    }

    /// Sends `bytes` (at most `device_chunk()`), of the page's `kind`. 0, or an error code.
    pub fn send(&self, kind: u8, bytes: &[u8]) -> u32 {
        let r = self.sess.borrow_mut().send_device(now_ms(), kind, bytes, &mut sink(&self.out, &self.on, self.sid.get()));
        // Not an ERROR event: a link that is down is waited for.
        r.map_or_else(|e| e.code() as u32, |()| 0)
    }

    pub fn close(&self) {
        self.sess.borrow_mut().close(now_ms(), &mut sink(&self.out, &self.on, self.sid.get()));
    }
}

#[wasm_bindgen]
pub fn device_chunk() -> u32 {
    ephem_core::session::MAX_DEVICE as u32
}

#[wasm_bindgen]
impl App {
    /// The seed of the onion service where this person's home device waits (for `Tunnel`; the page
    /// wipes it).
    pub fn device_seed(&self) -> Vec<u8> {
        self.inner.borrow().id.device_seeds().0.to_vec()
    }

    /// A link to another device of this person: `home` = we wait, else we dial.
    pub fn device_link(&self, home: bool, streams: &Tunnel, on: Function) -> DeviceLink {
        let (mut onion, mut seed, mut key) = self.inner.borrow().id.device_seeds();
        let mut secret = [0u8; 16];
        secret.copy_from_slice(&key[..16]);
        let at_home = Identity::from_seed(&seed);
        let (id, sess) = if home {
            let s = Session::device_host(&at_home, secret);
            (at_home, s)
        } else {
            // A new key each time: the secret says whose device it is.
            let id = Identity::generate();
            let s = Session::device_dialer(&id, at_home.peer_id(), Identity::onion_pk_of(&onion), secret);
            (id, s)
        };
        for b in [&mut onion, &mut seed, &mut key] {
            b.fill(0);
        }
        DeviceLink { id, sess: RefCell::new(sess), sid: Cell::new(0), out: streams.st.clone(), on, rx: RefCell::new(Box::new([0; MAX_FRAME])) }
    }

    /// The contacts and the contact card, for our other device.
    pub fn export_contacts(&self) -> Vec<u8> {
        self.inner.borrow().saved.as_ref().map_or_else(Vec::new, |s| s.contacts.to_tlv(&[]))
    }

    /// Takes over what the other device knows (`Contacts::merge`). True if anything changed: the
    /// page saves it.
    pub fn merge_contacts(&self, tlv: &[u8], since: u32) -> bool {
        let Some((theirs, _)) = Contacts::from_tlv(tlv) else {
            status(Err(ErrorCode::ProtocolMismatch));
            return false;
        };
        self.inner.borrow_mut().saved.as_mut().is_some_and(|s| s.contacts.merge(&theirs, since))
    }
}
