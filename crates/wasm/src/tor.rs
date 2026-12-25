// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright 2026 Anton (darkcite)
//! Tor mode of the adapter (§28): chat links over Tor streams to onion services.
//!
//! The tab hosts one onion service whose key is derived from the identity seed; its invites
//! are TOR_INVITEs (§28.4). Every incoming stream is offered to the waiting chats until one
//! accepts its first handshake message ([`ephem_core::Session::tor_accept`]); nothing else is
//! read from a stream before that. A dialer connects to the inviter's onion and redials after
//! a loss (§28.5: no recovery ladder).
//!
//! On the stream every core frame is prefixed with its length, `u16` little-endian (§28.5).
//! Copies (§11.6): arti delivers plaintext in its own buffers → one copy into the link's
//! reassembly buffer (frames span reads) → one into the preallocated RX slot, where the frame
//! is decrypted in place. Sending, one copy into the write buffer (arti writes
//! asynchronously). Per-stream setup allocates; the per-frame path reuses those buffers.

use crate::{Inner, Link, Out, Shared, emit, ev, now_ms, on_event, room};
use ephem_core::room::OWNER_IDX;
use ephem_core::{Role, Session, State};
use ephem_crypto::{Identity, PeerId};
use ephem_crypto::contacts::cflags;
use ephem_proto::ErrorCode;
use ephem_proto::code::{Code, TOR_CODE_LEN, flags};
use ephem_proto::frame::{Header, MAX_FRAME};
use ephem_tor::web::{Circuits, DataReader, DataStream, DataWriter, Place, Snowflake, Tor, TorSlot, onion_address, sleep_ms};
use futures::channel::mpsc;
use futures::{AsyncReadExt, AsyncWriteExt, StreamExt};
use std::cell::{Cell, RefCell};
use std::rc::Rc;

/// The virtual port of Ephem onion services (fixed, §28.4).
pub(crate) const PORT: u16 = 1;
/// Onion service nickname (arti-local, never on the network).
const NICK: &str = "ephem";
/// Redial backoff (§12: 1, 2, 4, 8, 16 s).
pub(crate) const REDIAL_FIRST_MS: u32 = 1_000;
pub(crate) const REDIAL_MAX_MS: u32 = 16_000;
/// A contact may be away for hours while messages wait for it (§13.6): after this many attempts
/// the pauses grow up to [`REDIAL_LONG_MS`].
pub(crate) const REDIAL_PATIENT: u32 = 8;
pub(crate) const REDIAL_LONG_MS: u32 = 120_000;
/// A look whether a contact is reachable ends after this long (`Tor::dial` tries twice in it).
const PROBE_MS: u32 = 45_000;
/// A connected Tor link that hears nothing for this long is treated as lost (the peer PINGs
/// every 15 s when idle). arti may report a stream dead only minutes after a network change
/// (its channel and the Snowflake session wait out long timers); the dialler then redials.
const SILENT_MS: u64 = 45_000;
/// One dial attempt (descriptor, introduction, rendezvous) before it counts as failed.
/// `Tor::dial` hedges it after 20 s; a good rendezvous can take a minute (B-P11).
pub(crate) const DIAL_TIMEOUT_MS: u32 = 60_000;
/// Pause after a failed start of Tor, before the next try.
const RETRY_START_MS: u32 = 5_000;
/// Unsent bytes a link may hold. A peer that keeps asking (PING) and never reads would grow the
/// buffer without end: past this the path counts as lost.
const TX_CAP: usize = 1024 * 1024;
/// Reassembly buffer of a stream: one frame plus a read's worth.
pub(crate) const RX_CAP: usize = 2 + MAX_FRAME + 4096;

/// A link's Tor stream, write side: frames go to a buffer the writer task drains.
pub(crate) struct TorWire {
    tx: Rc<RefCell<Vec<u8>>>,
    kick: mpsc::UnboundedSender<()>,
    /// The buffer overflowed: `tick` drops the path.
    full: Cell<bool>,
}

impl TorWire {
    pub(crate) fn send(&self, frame: &[u8]) {
        debug_assert!(frame.len() <= MAX_FRAME);
        {
            let mut b = self.tx.borrow_mut();
            if b.len() + frame.len() > TX_CAP {
                self.full.set(true);
                return;
            }
            b.extend_from_slice(&(frame.len() as u16).to_le_bytes());
            b.extend_from_slice(frame);
        }
        let _ = self.kick.unbounded_send(());
    }

    /// Bytes handed over and not sent yet.
    pub(crate) fn queued(&self) -> usize {
        self.tx.borrow().len()
    }

    /// Like [`Self::send`], from another module's memory: the one copy goes straight into the
    /// write buffer. False if the buffer is full.
    pub(crate) fn send_js(&self, frame: &js_sys::Uint8Array) -> bool {
        let n = frame.length() as usize;
        {
            let mut b = self.tx.borrow_mut();
            if n > MAX_FRAME || b.len() + n > TX_CAP {
                return false;
            }
            b.extend_from_slice(&(n as u16).to_le_bytes());
            let at = b.len();
            b.resize(at + n, 0);
            frame.copy_to(&mut b[at..]);
        }
        self.kick.unbounded_send(()).is_ok()
    }

    /// Stops the writer (the stream closes when both halves are dropped).
    pub(crate) fn close(&self) {
        self.kick.close_channel();
    }
}

/// Tor state of the tab.
#[derive(Default)]
pub(crate) struct TorState {
    /// Shared with the page's channels (`App::bind_channels`).
    pub(crate) slot: TorSlot,
    /// Our `.onion` address (empty until hosted).
    pub(crate) onion: String,
    /// Services hosted so far (each gets its own nickname).
    hosted: u32,
    /// The circuits of this identity's dials; new ones with every identity.
    circuits: Circuits,
    /// Another device of this person answers at the identity's address (§7.7): it is not hosted here.
    away: bool,
    /// Meanwhile invites from here lead to an onion service of this tab: its random seed, and
    /// whether it is up.
    own: Cell<Option<[u8; 32]>>,
    own_up: Cell<bool>,
}

impl TorState {
    pub(crate) fn get(&self) -> Option<Rc<Tor>> {
        self.slot.borrow().clone()
    }
}

/// ev::TOR for the UI: 1 starting (text = status), 2 ready (text = our .onion), 3 failed.
fn progress(n: f64, text: &str) {
    emit(ev::TOR, n, text.as_bytes());
}

/// Starts arti (Snowflake, bootstrap), hosts our onion service and accepts its streams.
pub(crate) fn start(inner: &Shared, sf: Snowflake, network_toml: &str, cache: &[u8]) -> Result<(), ErrorCode> {
    if inner.borrow().tor.get().is_some() {
        return Err(ErrorCode::NotPermitted);
    }
    let tor = match Tor::new(sf, network_toml, cache) {
        Ok(t) => Rc::new(t),
        Err(e) => {
            progress(3.0, &e);
            return Err(ErrorCode::TorUnavailable);
        }
    };
    *inner.borrow().tor.slot.borrow_mut() = Some(tor.clone());
    progress(1.0, "starting");
    let inner = inner.clone();
    wasm_bindgen_futures::spawn_local(async move {
        // No proxy for a while (all volunteers busy, the network just changed) is said, and tried
        // again until it works: the page would otherwise stay without Tor until a reload.
        while let Err(e) = tor.bootstrap().await {
            progress(3.0, &e);
            sleep_ms(RETRY_START_MS).await;
        }
        if host(&inner, &tor).is_err() {
            return;
        }
        host_own(&inner.borrow(), &tor);
        loop {
            let s = tor.accept().await;
            wasm_bindgen_futures::spawn_local(incoming(inner.clone(), s));
        }
    });
    Ok(())
}

/// A new 1:1 chat and its TOR_INVITE (emitted as CODE 5). Streams for it arrive at our onion.
pub(crate) fn invite(inner: &Shared, ttl_s: u32) -> Result<(), ErrorCode> {
    let now_s = (now_ms() / 1000) as u32;
    let (inv, room) = crate::ids();
    let id = {
        let mut g = inner.borrow_mut();
        if g.tor.get().is_none() {
            return Err(ErrorCode::TorUnavailable);
        }
        g.fresh()?;
        let mut s = Session::tor_host(g.identity(), inv, room, now_s + ttl_s.clamp(60, 1800), g.settings());
        lead_here(&g, &mut s);
        g.add_link(1, s, false)
    };
    offer(inner, id);
    Ok(())
}

/// The TOR_INVITE of hosting link `id`: to the UI (CODE 5), or sealed to a room member through
/// the owner (§14.4). Nothing else to start: the peer dials us.
pub(crate) fn offer(inner: &Shared, id: u32) {
    // Copy of the 120-byte code out of the session (setup path): sending it borrows the tab.
    let mut code = [0u8; TOR_CODE_LEN];
    let (i, via_owner) = {
        let mut g = inner.borrow_mut();
        let Some(i) = g.find(id) else { return };
        code.copy_from_slice(g.links[i].sess.local_code());
        (i, g.links[i].via_owner)
    };
    let r = if via_owner { room::relay_code(inner, id, &code) } else { crate::emit_code(inner, i, &code) };
    if let Err(e) = r {
        crate::emit_err(ev::ERROR, e);
    }
}

/// A chat from a TOR_INVITE: dial the inviter's onion (in the background, until connected).
pub(crate) fn join(inner: &Shared, code: &[u8], now_s: u32, scanned: bool) -> Result<(), ErrorCode> {
    let lid = {
        let mut g = inner.borrow_mut();
        if g.tor.get().is_none() {
            return Err(ErrorCode::TorUnavailable);
        }
        let f = Code::decode(code)?.flags;
        let group = f & flags::GROUP != 0;
        // Room links: no read receipts, no typing (§11.7).
        let settings = if group { room::room_settings(&g) } else { g.settings() };
        let s = Session::tor_dialer(g.identity(), code, now_s, settings, scanned)?;
        g.fresh()?;
        if group {
            g.room = Some(room::Room::joining(f & flags::OBSERVER != 0));
        }
        g.add_link(if group { OWNER_IDX } else { 0 }, s, false)
    };
    dial(inner, lid, false);
    Ok(())
}

/// Dials a contact's stored onion (§28.7, "Connect"): a new chat, no code.
pub(crate) fn call(inner: &Shared, peer: PeerId) -> Result<(), ErrorCode> {
    let lid = {
        let mut g = inner.borrow_mut();
        if g.tor.get().is_none() {
            return Err(ErrorCode::TorUnavailable);
        }
        let c = g.saved.as_ref().and_then(|s| s.contacts.get(&peer)).copied().ok_or(ErrorCode::NotAContact)?;
        if c.flags & cflags::HAS_ONION == 0 {
            return Err(ErrorCode::NotPermitted);
        }
        // Added from their card and never connected: the card's secret opens the first dial.
        let secret = if c.flags & cflags::FROM_CARD != 0 { c.card_secret } else { [0; 16] };
        tracing::info!("tor: dialling a contact{}", if secret == [0; 16] { "" } else { " with their card's secret" });
        let s = Session::tor_contact_dialer(g.identity(), peer, c.onion_pk, g.settings(), secret);
        g.fresh()?;
        g.add_link(0, s, false)
    };
    dial(inner, lid, false);
    Ok(())
}

/// Whether contact `peer` is reachable now: its onion takes a stream, which is dropped at once.
/// Nothing is sent, so the contact's tab cannot tell who looked, only that somebody who knows its
/// address did.
pub(crate) async fn probe(tor: Rc<Tor>, onion: String, circuits: Circuits) -> bool {
    let dialled = tor.dial(&onion, PORT, circuits);
    let timeout = sleep_ms(PROBE_MS);
    futures::pin_mut!(dialled, timeout);
    matches!(futures::future::select(dialled, timeout).await, futures::future::Either::Left((Ok(_), _)))
}

/// What [`probe`] needs for contact `peer`, or `None` (no Tor yet, no such contact, no address).
pub(crate) fn probe_target(g: &Inner, peer: &PeerId) -> Option<(Rc<Tor>, String, Circuits)> {
    let tor = g.tor.get().filter(|t| t.ready())?;
    let c = g.saved.as_ref()?.contacts.get(peer).filter(|c| c.flags & cflags::HAS_ONION != 0)?;
    Some((tor, onion_address(&c.onion_pk), g.tor.circuits))
}

/// A contact dials (§28.7), or someone with our live contact card (§28.4 case 3: any key, the
/// user is asked next): a new chat. Returns the new link's index (in the loaded new chat); the
/// page hears of it when the dialer's HELLO is in, CARD included (`on_event`).
///
/// The limits (C-5, C-1): at most two card requests unanswered or unconfirmed, four chats left
/// free, a pause after the user declined one, and two unconfirmed dials at a time per contact.
fn contact_host(g: &mut Inner, now: u64, frame: &[u8], wire: &TorWire) -> Option<usize> {
    let sv = g.saved.as_ref()?;
    let now_s = (now / 1000) as u32;
    let card = sv.contacts.card.filter(|k| k.live(now_s) && g.takes_card_dials(now)).map(|k| k.secret);
    let contacts = !sv.contacts.list().is_empty();
    if !contacts && card.is_none() {
        return None;
    }
    // A contact we are calling ourselves: that chat takes the call or goes on dialling (§13.6);
    // a second chat with the same person would split the conversation.
    let mut waiting = g.unconfirmed_dialers();
    waiting.extend(g.all_links().filter(|l| l.sess.calling()).map(|l| l.sess.remote()));
    g.fresh().ok()?;
    // Contacts (zero secret, known keys only), then the card (its secret, any key).
    for secret in [contacts.then_some([0u8; 16]), card].into_iter().flatten() {
        let s = Session::tor_contact_host(g.identity(), g.settings(), secret);
        g.add_link(1, s, false);
        let i = g.links.len() - 1;
        let taken = {
            let Inner { id, links, meta, inbox, saved, .. } = &mut *g;
            let known = &saved.as_ref()?.contacts;
            let Link { sess, rtc, id: lid, member, peer, .. } = &mut links[i];
            let from_card = secret != [0; 16];
            *peer = crate::PeerInfo { unseen: true, dialled_at: now, card: from_card, ..Default::default() };
            let mut out = Out { rtc: rtc.as_ref(), tor: Some(wire), meta, inbox, peer, link: *lid, member: *member };
            sess.tor_accept(id, now, frame, |k| !waiting.contains(k) && (from_card || known.get(k).is_some()), &mut |e| on_event(&mut out, e)) == Ok(true)
        };
        if taken {
            // A contact who came with our card (added again) is not asked about a second time.
            let from = g.links[i].sess.remote();
            g.links[i].peer.card &= g.saved.as_ref()?.contacts.get(&from).is_none();
            return Some(i);
        }
        g.links.pop();
    }
    None
}

/// The identity changed (sign-in, sign-out): host the new one's onion service, so invites and
/// contacts reach it (§28.7). Before the first service is up, `start` hosts the current one.
pub(crate) fn sync_identity(inner: &Shared) -> Result<(), ErrorCode> {
    let rehost = {
        let g = inner.borrow();
        let t = &g.tor;
        (!t.onion.is_empty() && t.onion != onion_address(&g.identity().onion_pk())).then(|| t.get()).flatten()
    };
    match rehost {
        Some(tor) => {
            let mut g = inner.borrow_mut();
            g.tor.away = false;
            g.tor.own.set(None);
            g.tor.own_up.set(false);
            drop(g);
            tor.unhost(Place::Own);
            host(inner, &tor)
        }
        None => Ok(()),
    }
}

/// Whether this tab answers at its identity's address. `false`: another device of this person does
/// (§7.7). `true` again, also when it did already: the address leads here from now on (the newest
/// descriptor counts). Chats that are open stay open.
pub(crate) fn answer(inner: &Shared, on: bool) -> Result<(), ErrorCode> {
    let tor = {
        let mut g = inner.borrow_mut();
        g.tor.away = !on;
        // Not up yet: `start` looks at `away` when it is.
        g.tor.get().filter(|_| !g.tor.onion.is_empty())
    };
    match tor {
        Some(t) if on => host(inner, &t),
        Some(t) => {
            t.unhost(Place::Identity);
            Ok(())
        }
        None => Ok(()),
    }
}

/// New invites and room links of this tab: while another device answers at the identity's
/// address, they lead to a service of this tab.
pub(crate) fn lead_here(g: &Inner, s: &mut Session) {
    if !g.tor.away {
        return;
    }
    let seed = g.tor.own.get().unwrap_or_else(|| {
        let mut b = [0u8; 32];
        ephem_crypto::random(&mut b);
        b
    });
    g.tor.own.set(Some(seed));
    s.set_onion(Identity::onion_pk_of(&seed));
    if let Some(tor) = g.tor.get().filter(|_| !g.tor.onion.is_empty()) {
        host_own(g, &tor);
    }
}

/// Hosts this tab's own service, once there is an invite for it.
fn host_own(g: &Inner, tor: &Tor) {
    let Some(seed) = g.tor.own.get().filter(|_| !g.tor.own_up.get()) else { return };
    match tor.host(Place::Own, &format!("{NICK}-own{}", g.tor.hosted), &seed) {
        Ok(_) => g.tor.own_up.set(true),
        Err(e) => progress(3.0, &e),
    }
}

/// Hosts the onion service of the tab's current identity (replacing the previous one).
fn host(inner: &Shared, tor: &Tor) -> Result<(), ErrorCode> {
    let (mut secret, n, away) = {
        let mut g = inner.borrow_mut();
        g.tor.hosted += 1;
        g.tor.circuits = Circuits::fresh();
        (g.identity().onion_secret(), g.tor.hosted, g.tor.away)
    };
    if away {
        secret.fill(0);
        tor.unhost(Place::Identity);
        let onion = onion_address(&inner.borrow().identity().onion_pk());
        progress(2.0, &onion);
        inner.borrow_mut().tor.onion = onion;
        return Ok(());
    }
    // arti names every service; a replacement needs a new name.
    let hosted = tor.host(Place::Identity, &format!("{NICK}{n}"), &secret);
    secret.fill(0);
    match hosted {
        Ok(onion) => {
            progress(2.0, &onion);
            inner.borrow_mut().tor.onion = onion;
            Ok(())
        }
        Err(e) => {
            progress(3.0, &e);
            Err(ErrorCode::TorUnavailable)
        }
    }
}

/// The Tor directory for the next session's warm start (§28.3; public data), or empty.
pub(crate) fn cache(g: &Inner) -> Vec<u8> {
    g.tor.get().and_then(|t| t.cache()).unwrap_or_default()
}

/// Bootstrap status line for the UI.
pub(crate) fn status(g: &Inner) -> String {
    g.tor.get().map_or_else(String::new, |t| t.status())
}

/// The write half: a task that drains the link's buffer into the stream.
pub(crate) fn writer(mut w: DataWriter) -> TorWire {
    let tx = Rc::new(RefCell::new(Vec::with_capacity(4096)));
    let (kick, mut rx) = mpsc::unbounded::<()>();
    let buf = tx.clone();
    wasm_bindgen_futures::spawn_local(async move {
        let mut out = Vec::with_capacity(4096);
        while rx.next().await.is_some() {
            core::mem::swap(&mut out, &mut *buf.borrow_mut());
            if out.is_empty() {
                continue;
            }
            if w.write_all(&out).await.is_err() || w.flush().await.is_err() {
                return;
            }
            out.clear();
        }
        let _ = w.close().await;
    });
    TorWire { tx, kick, full: Cell::new(false) }
}

/// The read half of link path `lid`: frames into the session until the stream ends, then the
/// path is lost (and a dialer redials).
fn reader(inner: Shared, lid: u32, mut r: DataReader, mut buf: Vec<u8>) {
    wasm_bindgen_futures::spawn_local(async move {
        let mut chunk = vec![0u8; 4096];
        'stream: loop {
            // Every complete frame in the buffer.
            loop {
                if buf.len() < 2 {
                    break;
                }
                let n = u16::from_le_bytes([buf[0], buf[1]]) as usize;
                if n == 0 || n > MAX_FRAME {
                    break 'stream;
                }
                if buf.len() < 2 + n {
                    break;
                }
                if !deliver(&inner, lid, &buf[2..2 + n]) {
                    return; // the link took another path or is gone
                }
                buf.drain(..2 + n);
            }
            match r.read(&mut chunk).await {
                Ok(0) | Err(_) => break,
                Ok(m) => {
                    if buf.len() + m > RX_CAP {
                        break;
                    }
                    buf.extend_from_slice(&chunk[..m]);
                }
            }
        }
        lost(&inner, lid);
    });
}

/// One frame to the session of path `lid`. False if that path no longer exists.
fn deliver(inner: &Shared, lid: u32, frame: &[u8]) -> bool {
    let card_used;
    {
        let mut g = inner.borrow_mut();
        let Some(i) = g.find(lid) else { return false };
        let now = now_ms();
        let Inner { links, meta, inbox, rx, room, saved, .. } = &mut *g;
        let Link { sess, rtc, tor, id, member, peer, .. } = &mut links[i];
        crate::expect_pin(sess, room.as_ref(), saved.as_ref());
        // The frame is decrypted in place in the RX slot (the one copy from the stream).
        rx[..frame.len()].copy_from_slice(frame);
        let mut out = Out { rtc: rtc.as_ref(), tor: tor.as_ref(), meta, inbox, peer, link: *id, member: *member };
        sess.on_frame(now, &mut rx[..frame.len()], &mut |e| on_event(&mut out, e));
        card_used = forget_card_secret(&mut g, i);
    }
    if card_used {
        emit(ev::CARD, 3.0, &[]);
    }
    room::drain(inner);
    true
}

/// A contact added from a card has connected (§7.5): later dials are plain contact dials, so
/// its card's secret is dropped (the card may have been reset since). True if the key file
/// changed (ev::CARD 3: the page saves it, and says that the card's owner is asked first).
fn forget_card_secret(g: &mut Inner, i: usize) -> bool {
    let Inner { links, saved, .. } = g;
    let l = &links[i];
    if !(l.sess.contact() && l.sess.role() == Role::Answerer && l.sess.ever_connected()) {
        return false;
    }
    let peer = l.sess.remote();
    match saved.as_mut() {
        Some(sv) if sv.contacts.get(&peer).is_some_and(|c| c.flags & cflags::FROM_CARD != 0) => {
            sv.contacts.card_used(&peer);
            true
        }
        _ => false,
    }
}

/// The peer's member index in a contact chat that has not connected yet: we may have become the
/// host of a chat we dialled, or its dialer again (both people called, §13.6).
fn place(l: &mut Link) {
    if l.sess.contact() && !l.sess.ever_connected() {
        l.member = (l.sess.role() == Role::Offerer) as u8;
    }
}

/// The stream of path `lid` ended: the chat is suspended; the dialer dials again.
fn lost(inner: &Shared, lid: u32) {
    let redial = {
        let mut g = inner.borrow_mut();
        let Some(i) = g.find(lid) else { return };
        let now = now_ms();
        crate::on_link!(g, i, |s, k, _t| s.path_lost(now, ErrorCode::IceFailed, &mut k));
        place(&mut g.links[i]);
        let l = &g.links[i];
        (l.sess.role() == Role::Answerer && l.sess.state() == State::Suspended).then(|| g.new_path(i))
    };
    if let Some(lid) = redial {
        // The old circuits may be the broken part: fresh ones from the first attempt.
        dial(inner, lid, true);
    }
}

/// Every chat's lost Tor link that we dialled: dial again now, on fresh circuits (a new path id
/// ends the running dial loop of the old one).
pub(crate) fn redial_all(inner: &Shared) {
    let (ids, n) = inner.borrow().chat_ids();
    for &c in &ids[..n] {
        let fresh: Vec<u32> = {
            let mut g = inner.borrow_mut();
            if !g.focus(c) {
                continue;
            }
            let lost: Vec<usize> = (0..g.links.len())
                .filter(|&i| {
                    let l = &g.links[i];
                    l.sess.tor() && l.sess.role() == Role::Answerer && l.sess.state() == State::Suspended
                })
                .collect();
            lost.into_iter().map(|i| g.new_path(i)).collect()
        };
        for lid in fresh {
            dial(inner, lid, true);
        }
    }
}

/// Every second: connected Tor links that went silent are lost (see [`SILENT_MS`]), and a contact
/// that did not come back for the messages we have for it is called (§13.6).
pub(crate) fn tick(inner: &Shared) {
    let now = now_ms();
    let call = {
        let mut g = inner.borrow_mut();
        let Inner { links, saved, .. } = &mut *g;
        let known = |p: &PeerId| saved.as_ref().is_some_and(|s| s.contacts.get(p).is_some_and(|c| c.flags & cflags::HAS_ONION != 0));
        let due = links.first_mut().is_some_and(|l| l.sess.contact() && known(&l.sess.remote()) && l.sess.call_back(now));
        due.then(|| g.new_path(0))
    };
    if let Some(lid) = call {
        dial(inner, lid, true);
    }
    let silent: Vec<u32> = {
        let g = inner.borrow();
        g.links.iter().filter(|l| l.sess.state() == State::Connected && l.tor.as_ref().is_some_and(|w| w.full.get() || l.sess.rx_idle_ms(now) > SILENT_MS)).map(|l| l.id).collect()
    };
    for lid in silent {
        // A new path id orphans the old stream's reader (it may still report late).
        let fresh = {
            let mut g = inner.borrow_mut();
            g.find(lid).map(|i| g.new_path(i))
        };
        if let Some(lid) = fresh {
            lost(inner, lid);
        }
    }
}

/// How long an incoming stream may take to deliver its first frame (security audit H-2: a
/// stream that never sends one held its buffer for good).
pub(crate) const FIRST_FRAME_MS: u32 = 30_000;

/// An incoming stream: its first frame decides which chat it belongs to.
async fn incoming(inner: Shared, s: DataStream) {
    let (mut r, w) = s.split();
    // Grows to the first frame only (a handshake is small); the link's own buffer is RX_CAP.
    let mut buf = Vec::with_capacity(2048);
    let first = async {
        let mut chunk = [0u8; 2048];
        loop {
            if buf.len() >= 2 {
                let n = u16::from_le_bytes([buf[0], buf[1]]) as usize;
                if n == 0 || n > MAX_FRAME {
                    return None;
                }
                if buf.len() >= 2 + n {
                    return Some(n);
                }
            }
            match r.read(&mut chunk).await {
                Ok(0) | Err(_) => return None,
                Ok(m) if buf.len() + m <= RX_CAP => buf.extend_from_slice(&chunk[..m]),
                Ok(_) => return None,
            }
        }
    };
    let deadline = sleep_ms(FIRST_FRAME_MS);
    futures::pin_mut!(first, deadline);
    let n = match futures::future::select(first, deadline).await {
        futures::future::Either::Left((Some(n), _)) => n,
        _ => return,
    };
    let wire = writer(w);
    // Another version of the app: it is told so (dropping `wire` sends this, then closes).
    if Header::other_version(&buf[2..2 + n]) {
        wire.send(&Header::VERSION_NOTICE);
        return;
    }
    let taken = {
        let mut g = inner.borrow_mut();
        let now = now_ms();
        let mut taken = None;
        // The path id the taking link gets (new_path below), so its events already carry it.
        let next = g.next_id.wrapping_add(1);
        // Every chat's waiting Tor links, the loaded chat first.
        let (ids, count) = g.chat_ids();
        'chats: for &c in &ids[..count] {
            g.focus(c);
            for i in 0..g.links.len() {
                if !g.links[i].sess.tor() {
                    continue;
                }
                // A link to a room member takes only the key the signed state names (§14.4).
                let pinned = g.links[i].via_owner.then(|| g.room.as_ref().and_then(|r| r.member_key(g.links[i].member)));
                let Inner { id, links, meta, inbox, .. } = &mut *g;
                let Link { sess, rtc, member, peer, .. } = &mut links[i];
                // Our reply (IK message 2) goes to this new stream.
                let mut out = Out { rtc: rtc.as_ref(), tor: Some(&wire), meta, inbox, peer, link: next, member: *member };
                let allow = |k: &PeerId| pinned.is_none_or(|p| p == Some(*k));
                if sess.tor_accept(id, now, &buf[2..2 + n], allow, &mut |e| on_event(&mut out, e)) == Ok(true) {
                    taken = Some(i);
                    break 'chats;
                }
            }
        }
        match taken {
            Some(i) => {
                let lid = g.new_path(i);
                debug_assert_eq!(lid, next);
                g.links[i].tor = Some(wire);
                place(&mut g.links[i]);
                Some(lid)
            }
            None => contact_host(&mut g, now, &buf[2..2 + n], &wire).map(|i| {
                g.links[i].tor = Some(wire);
                g.links[i].id
            }),
        }
    };
    if taken.is_none() {
        let g = inner.borrow();
        tracing::warn!("tor: an incoming stream matched no chat ({} chats, signed in: {}); dropped", g.chat_ids().1, g.saved.is_some());
    }
    // A stream for none of our chats is dropped unanswered (§28.4).
    if let Some(lid) = taken {
        buf.drain(..2 + n);
        buf.reserve(RX_CAP - buf.len()); // the link's full buffer, only once it belongs to a chat
        reader(inner.clone(), lid, r, buf);
        room::drain(&inner);
    }
}

/// Dials the peer's onion for path `lid` (first connection or redial) until connected or the
/// chat ends.
/// `fresh`: the first attempt already uses new circuits (a redial after a loss).
pub(crate) fn dial(inner: &Shared, lid: u32, fresh: bool) {
    let inner = inner.clone();
    wasm_bindgen_futures::spawn_local(async move {
        let mut backoff = REDIAL_FIRST_MS;
        let mut failed = fresh;
        let mut attempt = 0u32;
        let mut last = String::new();
        loop {
            let (tor, onion) = {
                let mut g = inner.borrow_mut();
                let Some(i) = g.find(lid) else { return };
                if g.links[i].sess.state() == State::Closed {
                    return;
                }
                let Some(tor) = g.tor.get() else { return };
                (tor, onion_address(&g.links[i].sess.peer_onion()))
            };
            if !tor.ready() {
                sleep_ms(500).await;
                continue;
            }
            attempt += 1;
            {
                // Loads the chat (its id goes with the event); the page shows the attempt.
                let mut g = inner.borrow_mut();
                if g.find(lid).is_none() {
                    return;
                }
                drop(g);
                emit(ev::REDIAL, attempt as f64, last.as_bytes());
            }
            // After a failure, a fresh descriptor and fresh circuits (see `Tor::connect`). An
            // attempt that hangs counts as failed.
            let circuits = if failed { Circuits::fresh() } else { inner.borrow().tor.circuits };
            let dialled = tor.dial(&onion, PORT, circuits);
            let timeout = sleep_ms(DIAL_TIMEOUT_MS);
            futures::pin_mut!(dialled, timeout);
            let r = match futures::future::select(dialled, timeout).await {
                futures::future::Either::Left((r, _)) => r,
                futures::future::Either::Right(_) => Err("timed out".to_owned()),
            };
            match r {
                Ok((s, _)) => {
                    let (r, w) = s.split();
                    let mut g = inner.borrow_mut();
                    let Some(i) = g.find(lid) else { return };
                    let Inner { id, links, .. } = &mut *g;
                    if links[i].sess.tor_dial(id).is_err() {
                        return;
                    }
                    links[i].tor = Some(writer(w));
                    let now = now_ms();
                    crate::on_link!(g, i, |s, k, _t| s.on_open(now, &mut k));
                    drop(g);
                    reader(inner.clone(), lid, r, Vec::with_capacity(RX_CAP));
                    return;
                }
                Err(e) => {
                    failed = true;
                    tracing::warn!("tor: dial {onion}: {e}");
                    last = e;
                    sleep_ms(backoff).await;
                    backoff = (backoff * 2).min(if attempt > REDIAL_PATIENT { REDIAL_LONG_MS } else { REDIAL_MAX_MS });
                }
            }
        }
    });
}
