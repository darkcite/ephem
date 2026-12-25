// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright 2026 Anton (darkcite)
//! Ephem browser adapter (docs/P2P-CHAT.md §6.1): the only crate that touches the browser.
//!
//! Rust owns all state; JS renders the DOM and forwards user input. Events go to JS through one
//! imported function, `ephemEvent(kind, num, ptr, len)`, where `ptr/len` points into wasm linear
//! memory (no copy on our side; JS decodes text with `TextDecoder` over a memory view, §11.6).
//! Extra fixed-layout fields of an event are written to the `meta` block (see [`meta`]); every
//! event of a link carries that link's member index at [`meta::MEMBER`].
//!
//! State: up to [`MAX_CHATS`] **chats** (Appendix F.3.2). A chat is a set of **links** (one
//! pairwise session + RTCPeerConnection or Tor stream each): exactly one for a 1:1 chat, up to 15
//! in a room (§14), plus the room itself ([`room::Room`]). One chat is *loaded* in [`Inner`]
//! (`links`, `room`, `inbox`) and the others are parked; every entry point loads the chat it acts
//! on first ([`Inner::focus`], or [`Inner::find`] by link id), which swaps a few words. So the
//! chat code below works on "the chat" and never mixes two. Events carry the chat's id at
//! [`meta::CHAT`]; the page selects a chat (`App::select`) right before each call for it.
//!
//! **Re-entrancy rule for JS:** an `ephemEvent` handler must not call back into `App`
//! synchronously (it may update the DOM; anything else goes through `queueMicrotask`).

mod mail;
mod qr;
mod room;
mod rtc;
#[cfg(feature = "tor")]
mod tor;

#[cfg(feature = "tor")]
mod device;
#[cfg(feature = "tor")]
mod tunnel;
#[cfg(not(feature = "tor"))]
mod continued;

/// The direct build: a stream of the page's Tor part (§13.5).
#[cfg(not(feature = "tor"))]
pub(crate) use continued::TorWire;
/// A chat link's Tor stream (Tor build, §28): frames with a u16 length prefix.
#[cfg(feature = "tor")]
pub(crate) use tor::TorWire;

use core::cell::RefCell;
use ephem_core::messages::RESTART_SHIFT;
use ephem_core::room::{NO_INDEX, OWNER_IDX, RoomRole};
use ephem_core::{Event, MsgRef, Privacy, Session, Settings, State};
use ephem_crypto::contacts::{Contact, self, ContactError, Contacts, OwnCard};
use ephem_crypto::{Identity, PeerId, keyfile};
use ephem_proto::ErrorCode;
use ephem_proto::audio;
use ephem_proto::b64url;
use ephem_proto::buf::Buf;
use ephem_proto::card::{Card, MAX_CARD_LEN};
use ephem_proto::code::{Code, Kind, MAX_CODE_LEN, flags};
use ephem_proto::file::{FileKind, FileMeta, MAX_META};
use ephem_proto::frame::{MAX_FRAME, MAX_TEXT, rtype};
use ephem_proto::image;
use std::rc::Rc;
use wasm_bindgen::prelude::*;
use zeroize::Zeroizing;

pub use qr::{qr_svg_path, scan_rgba};

#[wasm_bindgen]
extern "C" {
    #[wasm_bindgen(js_name = ephemEvent)]
    fn js_event(kind: u32, num: f64, ptr: u32, len: u32);
}

/// Event kinds for `ephemEvent` (mirrored in `app/app.js`).
pub mod ev {
    /// num = code kind (1 invite, 2 answer, 3 resume invite, 4 resume answer); text = base64url.
    pub const CODE: u32 = 1;
    /// num = SAS digits; bytes = 4 emoji indices ‖ 11-byte peer handle; meta[0] = resumed.
    pub const CONNECTED: u32 = 2;
    /// num = 1 if the SAS check is optional (both codes scanned); text = nickname.
    pub const HELLO: u32 = 3;
    /// num = chat_seq; text = UTF-8; meta: ttl_s u32 @0, has_reply u8 @4, reply_sender u8 @5, reply_seq f64 @8.
    pub const CHAT: u32 = 4;
    /// num = cumulative delivered chat_seq (on the link of meta[MEMBER]).
    pub const DELIVERED: u32 = 5;
    pub const DEGRADED: u32 = 6;
    pub const ALIVE: u32 = 7;
    /// num = 1 hidden / 0 visible.
    pub const PEER_HIDDEN: u32 = 8;
    /// A link ended. num = error code; text = `E_...` name.
    pub const CLOSED: u32 = 9;
    /// Non-fatal failure of a user action. num = error code; text = `E_...` name.
    pub const ERROR: u32 = 10;
    /// Progress. num: 1 = gathering, 2 = connecting, 3 = channel open.
    pub const PROGRESS: u32 = 11;
    /// Diagnostics of the selected path (getStats); text = human readable. num bit0 = relay seen.
    pub const PATH: u32 = 12;
    /// A member set the self-destruct timer. num = seconds (0 = off).
    pub const SETTING: u32 = 13;
    /// A member edited its message. num = seq; text = new text.
    pub const EDITED: u32 = 14;
    /// Deleted for everyone. num = seq; meta[5] = sender.
    pub const DELETED: u32 = 15;
    /// Self-destruct fired. num = seq; meta[5] = sender.
    pub const EXPIRED: u32 = 16;
    /// Cumulative read chat_seq.
    pub const READ: u32 = 17;
    /// num = 1 typing / 0 stopped.
    pub const TYPING: u32 = 18;
    /// Path lost; the link waits for a reconnect code (or T2 in a room).
    pub const SUSPENDED: u32 = 19;
    /// Reaction. num = target seq; meta[5] = target sender; text = emoji (empty = removed).
    pub const REACTION: u32 = 20;
    /// Identity transfer (§7.6): the new device confirmed the SAS.
    pub const PEER_READY: u32 = 21;
    /// Identity transfer: our key file was sent.
    pub const IDENTITY_SENT: u32 = 22;
    /// Identity transfer: bytes = the received (still encrypted) key file.
    pub const IDENTITY_RECEIVED: u32 = 23;
    /// Room state changed (members, roles, links). num = state version (0 = not joined yet).
    pub const ROOM: u32 = 24;
    /// The room is gone for us. num = error code (`E_ROOM_DISPOSED`, `E_NOT_PERMITTED` = removed).
    pub const ROOM_CLOSED: u32 = 25;
    /// Tor build (§28): num = 1 starting (text = bootstrap status), 2 ready (text = our
    /// `.onion`), 3 failed (text = reason).
    pub const TOR: u32 = 26;
    /// Contact cards (§7.5): num = 1 the chat that just connected came through our card (ask
    /// the user: accept = save the contact, decline = leave); 2 our card changed, 3 the first
    /// connection through somebody's card used up its secret, 4 a contact of a direct chat told
    /// us its Tor address (2 to 4: save the key file).
    pub const CARD: u32 = 27;
    /// Tor build: the dialer tries to reach the peer's onion again (§28.5). num = attempt
    /// (1, 2, …); text = why the previous attempt failed (empty on the first).
    pub const REDIAL: u32 = 28;
    /// The peer (meta[MEMBER]) reloaded its tab: a new session under the same key. Its earlier
    /// messages are from now on known by seq + num; its new ones count from 1 again.
    pub const RESTARTED: u32 = 29;
    /// Room: num = 0 the member (meta[MEMBER]) has too many messages waiting, so from now on
    /// it misses ours; num = n > 0 it receives again, after missing n of them.
    pub const MISSED: u32 = 30;
    /// Direct mode: no path to the peer was found after both codes were exchanged. The chat waits:
    /// it can go on through Tor (`App::continue_tor`). num = error code; text = `E_...` name.
    /// num = 0: not yet found, for whoever answered; the search goes on.
    pub const NO_PATH: u32 = 31;
    /// Direct mode, a chat that went on through Tor: a frame for stream num of its `Tunnel`;
    /// empty = close that stream.
    pub const TUNNEL: u32 = 32;
    /// A member announced a file (§11.8). num = chat_seq; text = its name; meta as for CHAT, and
    /// size u32 @20, width u16 @24, height u16 @26, kind u8 @28 (0 file, 1 photo).
    pub const FILE: u32 = 33;
    /// A member asks for a piece of our file num: meta: length u32 @20, offset u32 @24. Answer
    /// with `App::file_data` or `App::file_gone`.
    pub const FILE_GET: u32 = 34;
    /// The next piece of a member's file num; meta: offset u32 @24. `bytes` is a view of the frame
    /// it came in: valid during the call only.
    pub const FILE_DATA: u32 = 35;
    /// A member's file num that we were loading is not available any more.
    pub const FILE_GONE: u32 = 36;
    /// The peer told where its devices can be woken (§30); bytes as its page wrote them, empty:
    /// nowhere any more. Not checked for being a contact.
    pub const WAKE: u32 = 37;
    /// About a call (§32); bytes = what the peer's page wrote.
    pub const CALL: u32 = 38;
    /// About letters for someone who is away (§34); bytes = what the peer's page wrote. Not checked
    /// for being a contact.
    pub const MAIL: u32 = 39;
    /// About calls without a code (§35), like MAIL.
    pub const RING: u32 = 40;
    /// An introduction (§37); bytes = what the peer's page wrote. From anybody we chat with.
    pub const INTRO: u32 = 41;
}

/// Byte offsets inside the meta block.
pub mod meta {
    pub const TTL: usize = 0;
    pub const HAS_REPLY: usize = 4;
    /// Reply target sender (CHAT), or the message sender (DELETED, EXPIRED, REACTION).
    pub const SENDER: usize = 5;
    pub const REPLY_SEQ: usize = 8;
    pub const RESUMED: usize = 0;
    /// Member index of the peer of the link that produced the event (0xFF: not admitted yet).
    pub const MEMBER: usize = 16;
    /// Id of the chat the event belongs to (Appendix F.3.2).
    pub const CHAT: usize = 17;
    /// Size of a file, or length of a piece.
    pub const SIZE: usize = 20;
    pub const OFFSET: usize = 24;
    pub const WIDTH: usize = 24;
    pub const HEIGHT: usize = 26;
    pub const KIND: usize = 28;
    pub const LEN: usize = 32;
}

#[inline(always)]
fn emit(kind: u32, num: f64, bytes: &[u8]) {
    js_event(kind, num, bytes.as_ptr() as u32, bytes.len() as u32);
}

#[inline]
fn emit_err(kind: u32, e: ErrorCode) {
    emit(kind, e.code() as f64, e.name().as_bytes());
}

/// CODE for the UI: `code` (of link `i`) as base64url in the scratch buffer; num = its kind.
pub(crate) fn emit_code(inner: &Shared, i: usize, code: &[u8]) -> Result<(), ErrorCode> {
    let mut g = inner.borrow_mut();
    let len = b64url::encode(code, &mut g.scratch[..]).map_err(|_| ErrorCode::InvalidInvite)?;
    g.meta[meta::MEMBER] = g.links[i].member;
    let ptr = g.scratch.as_ptr() as u32;
    drop(g);
    // Emitted after the borrow ends; the scratch buffer is stable (boxed at start).
    js_event(ev::CODE, code[1] as f64, ptr, len as u32);
    Ok(())
}

#[inline(always)]
fn now_ms() -> u64 {
    js_sys::Date::now() as u64
}

/// User preferences applied to the next chat.
#[derive(Copy, Clone)]
struct Prefs {
    privacy: Privacy,
    drop_ipv6: bool,
    settings: Settings,
}

/// A saved identity's file key (kept so it can be re-saved without asking again, §7.3), its
/// contacts (§7.5) and the key-file sections this version does not know (kept verbatim).
struct Saved {
    key: Zeroizing<[u8; 32]>,
    salt: [u8; 16],
    kdf: keyfile::Kdf,
    label: Vec<u8>,
    contacts: Contacts,
    others: Zeroizing<Vec<u8>>,
}

impl Saved {
    /// The other sections of a key file that leaves this device: without the keys of letters and
    /// calls (§34, §35), which two devices must not both use, and which a lost file must not give away.
    fn portable(&self) -> Zeroizing<Vec<u8>> {
        let mut o = self.others.clone();
        contacts::set_section(&mut o, contacts::TLV_MAIL, &[]);
        contacts::set_section(&mut o, contacts::TLV_RING, &[]);
        o
    }
}

/// The member index of a link whose peer the owner has not admitted yet.
pub(crate) const PENDING: u8 = NO_INDEX;

/// File content is not added to a link with more than this waiting to be sent. Below the Tor
/// stream's limit, past which the path counts as lost.
const FILE_QUEUE: usize = 512 * 1024;

/// One pairwise link: a session and its RTCPeerConnection.
pub(crate) struct Link {
    /// Unique for every path; late callbacks of an older RTCPeerConnection are ignored.
    pub(crate) id: u32,
    /// The peer's member index (1:1: its PeerIdx; room: its room index, or [`PENDING`]).
    pub(crate) member: u8,
    pub(crate) sess: Box<Session>,
    pub(crate) rtc: Option<rtc::Rtc>,
    /// The link's Tor stream instead of an RTCPeerConnection (Tor mode, or §13.5).
    pub(crate) tor: Option<TorWire>,
    /// Codes of this link go to the peer sealed through the room owner (§14.4), not to the UI.
    pub(crate) via_owner: bool,
    /// Last automatic T2 attempt (ms).
    pub(crate) t2_at: u64,
    /// Room owner: the state version this member has been sent.
    pub(crate) synced: u32,
    /// Our room messages this member's full ring did not take since it last took one (C-11).
    pub(crate) missed: u32,
    pub(crate) peer: PeerInfo,
}

impl Link {
    /// Bytes waiting for the network.
    fn queued(&self) -> usize {
        self.rtc.as_ref().map_or(0, rtc::Rtc::queued) + self.tor.as_ref().map_or(0, TorWire::queued)
    }
}

/// What the peer of a link told us: its nickname (HELLO) and the link's SAS digits. For a chat
/// somebody else started (a contact or card dial) also what the page knows of it.
#[derive(Default)]
pub(crate) struct PeerInfo {
    pub(crate) nick: Vec<u8>,
    pub(crate) sas: u32,
    /// Dialled us, but its first HELLO is not in yet: the page has not heard of this chat, and
    /// never does if the dialer gives up.
    pub(crate) unseen: bool,
    /// When it dialled us (ms).
    #[cfg_attr(not(feature = "tor"), allow(dead_code))]
    pub(crate) dialled_at: u64,
    /// Came through our contact card and the user has not accepted it.
    pub(crate) card: bool,
}

/// Contact and card dials (§28.4). A dialer that knows our onion can start chats in this tab, so
/// each limit below also holds against somebody with a leaked card (C-5).
///
/// Chats waiting for the user to accept a card dial, or dialled with the card and not confirmed.
pub const MAX_CARD_REQUESTS: usize = 2;
/// Chats a card dial leaves free for the user.
pub const CARD_LEAVES_FREE: usize = 4;
/// No card dials for this long after the user declined one.
pub const CARD_QUIET_MS: u64 = 60_000;
/// A chat whose dialer never confirmed the handshake is dropped after this long, and counts until
/// then, whatever the dialer does: it limits how often a dialer can look at a safety code and
/// leave (C-1, `Session::tor_accept`).
pub const UNCONFIRMED_MS: u64 = 60_000;
/// Unconfirmed dials at a time from one contact.
pub const MAX_UNCONFIRMED: usize = 2;

/// Most chats (1:1 or rooms) a tab holds at once (decision D6).
pub const MAX_CHATS: usize = 16;

/// A chat that is not loaded (see [`Inner::focus`]): its links, room and room inbox.
pub(crate) struct Chat {
    id: u8,
    links: Vec<Link>,
    room: Option<room::Room>,
    inbox: Vec<(u32, u8, Vec<u8>)>,
}

impl Chat {
    fn shell() -> Self {
        Chat { id: 0, links: Vec::with_capacity(ephem_core::room::MAX_MEMBERS), room: None, inbox: Vec::new() }
    }
}

/// Everything the tab owns. Buffers are allocated once at start and reused.
pub(crate) struct Inner {
    id: Identity,
    saved: Option<Saved>,
    /// The contact removed last, for `undo_remove_contact`. It belongs to this identity.
    removed: Option<Contact>,
    prefs: Prefs,
    /// The loaded chat: its id, links and room.
    chat: u8,
    pub(crate) links: Vec<Link>,
    pub(crate) room: Option<room::Room>,
    /// Room records from link events (link id, record type, body), handled after the core call.
    pub(crate) inbox: Vec<(u32, u8, Vec<u8>)>,
    /// The other chats (never empty ones), and unused chat shells (allocated at start).
    parked: Vec<Chat>,
    spare: Vec<Chat>,
    next_chat: u8,
    next_id: u32,
    /// No card dials before this time (ms), see [`CARD_QUIET_MS`].
    card_quiet_until: u64,
    rx: Box<[u8; MAX_FRAME]>,
    text: Box<[u8; MAX_TEXT]>,
    /// Encoded codes and small event payloads.
    scratch: Box<[u8; 1024]>,
    meta: Box<[u8; meta::LEN]>,
    /// RGBA camera frame for the QR scanner; sized on first use (setup path).
    scan: Vec<u8>,
    /// STUN servers of direct mode (§9.3): the default list, or the user's own.
    pub(crate) stun: Vec<String>,
    /// The relay server the user entered (§9.6).
    pub(crate) relay: Option<rtc::Relay>,
    /// Tor build: arti and our onion service (§28).
    #[cfg(feature = "tor")]
    tor: tor::TorState,
}

pub(crate) type Shared = Rc<RefCell<Inner>>;

/// Runs a session action on link `$i` with its sink, splitting the borrows of `Inner` so the
/// text buffer can be read while the session is mutated.
macro_rules! on_link {
    ($g:expr, $i:expr, |$s:ident, $k:ident, $text:ident| $body:expr) => {{
        let $crate::Inner { links, meta, inbox, text: $text, .. } = &mut *$g;
        let $crate::Link { sess: $s, rtc, tor, id, member, peer, .. } = &mut links[$i];
        let mut out = $crate::Out { rtc: rtc.as_ref(), tor: tor.as_ref(), meta: &mut **meta, inbox, peer, link: *id, member: *member };
        let mut $k = |e: ephem_core::Event<'_>| $crate::on_event(&mut out, e);
        let _ = &$text;
        $body
    }};
}
pub(crate) use on_link;

impl Inner {
    /// Link path `id` in whichever chat holds it; that chat is loaded first.
    #[inline]
    pub(crate) fn find(&mut self, id: u32) -> Option<usize> {
        if let Some(i) = self.links.iter().position(|l| l.id == id) {
            return Some(i);
        }
        let c = self.parked.iter().find(|c| c.links.iter().any(|l| l.id == id))?.id;
        self.focus(c);
        self.links.iter().position(|l| l.id == id)
    }

    /// Whether the loaded chat holds nothing (never started, or closed).
    fn empty(&self) -> bool {
        self.links.is_empty() && self.room.is_none()
    }

    /// Loads chat `id` (parking the loaded one; an empty one goes back to the spares). False if
    /// there is no such chat. Stamps `id` into the event meta.
    pub(crate) fn focus(&mut self, id: u8) -> bool {
        if self.chat != id {
            let Some(p) = self.parked.iter().position(|c| c.id == id) else { return false };
            let mut c = self.parked.swap_remove(p);
            core::mem::swap(&mut self.links, &mut c.links);
            core::mem::swap(&mut self.room, &mut c.room);
            core::mem::swap(&mut self.inbox, &mut c.inbox);
            core::mem::swap(&mut self.chat, &mut c.id);
            if c.links.is_empty() && c.room.is_none() {
                c.inbox.clear();
                self.spare.push(c);
            } else {
                self.parked.push(c);
            }
        }
        self.meta[meta::CHAT] = id;
        true
    }

    /// Loads a new, empty chat for a new conversation (an empty loaded chat is reused under a
    /// new id, so the page never mixes it up with one that ended).
    pub(crate) fn fresh(&mut self) -> Result<u8, ErrorCode> {
        if !self.empty() {
            let mut c = self.spare.pop().ok_or(ErrorCode::TooManyChats)?;
            core::mem::swap(&mut self.links, &mut c.links);
            core::mem::swap(&mut self.room, &mut c.room);
            core::mem::swap(&mut self.inbox, &mut c.inbox);
            c.id = self.chat;
            self.parked.push(c);
        }
        self.inbox.clear();
        // A new id, unused by any parked chat (at most MAX_CHATS - 1 of them).
        loop {
            self.next_chat = if self.next_chat >= 254 { 0 } else { self.next_chat + 1 };
            let n = self.next_chat;
            if !self.parked.iter().any(|c| c.id == n) {
                break;
            }
        }
        self.chat = self.next_chat;
        self.meta[meta::CHAT] = self.chat;
        Ok(self.chat)
    }

    /// The first link, in any chat, for which `f` holds; its chat is loaded first.
    fn load_where(&mut self, f: impl Fn(&Link) -> bool) -> Option<usize> {
        if let Some(i) = self.links.iter().position(&f) {
            return Some(i);
        }
        let c = self.parked.iter().find(|c| c.links.iter().any(&f))?.id;
        self.focus(c);
        self.links.iter().position(f)
    }

    /// Ids of every chat (the loaded one first), without allocating.
    pub(crate) fn chat_ids(&self) -> ([u8; MAX_CHATS], usize) {
        let mut ids = [0u8; MAX_CHATS];
        ids[0] = self.chat;
        let mut n = 1;
        for c in &self.parked {
            ids[n] = c.id;
            n += 1;
        }
        (ids, n)
    }

    /// Whether any chat has a live link or a room, even one nobody joined yet (UID-26: the owner's
    /// key signs its state). Sign-in and sign-out wait for none. Dials the page knows nothing of
    /// do not count: the user could not close them.
    fn busy(&self) -> bool {
        let live = |l: &Link| l.sess.state() != State::Closed && !l.peer.unseen;
        self.room.is_some() || self.links.iter().any(live) || self.parked.iter().any(|c| c.room.is_some() || c.links.iter().any(live))
    }

    #[inline]
    pub(crate) fn by_member(&self, member: u8) -> Option<usize> {
        self.links.iter().position(|l| l.member == member)
    }

    fn next_id(&mut self) -> u32 {
        self.next_id = self.next_id.wrapping_add(1);
        self.next_id
    }

    pub(crate) fn add_link(&mut self, member: u8, sess: Session, via_owner: bool) -> u32 {
        let id = self.next_id();
        self.links.push(Link { id, member, sess: Box::new(sess), rtc: None, tor: None, via_owner, t2_at: 0, synced: 0, missed: 0, peer: PeerInfo::default() });
        id
    }

    /// A new RTCPeerConnection for link `i` (T3/T2 resume): the old one is closed, the id changes.
    pub(crate) fn new_path(&mut self, i: usize) -> u32 {
        if let Some(r) = self.links[i].rtc.take() {
            r.close();
        }
        if let Some(t) = self.links[i].tor.take() {
            t.close();
        }
        let id = self.next_id();
        self.links[i].id = id;
        id
    }

    /// Every link of every chat.
    #[cfg(any(feature = "tor", test))]
    pub(crate) fn all_links(&self) -> impl Iterator<Item = &Link> {
        self.links.iter().chain(self.parked.iter().flat_map(|c| c.links.iter()))
    }

    /// Whether a dial with our card's secret may start a chat now (C-5).
    #[cfg(any(feature = "tor", test))]
    pub(crate) fn takes_card_dials(&self, now: u64) -> bool {
        let free = self.spare.len() + usize::from(self.empty());
        now >= self.card_quiet_until && free > CARD_LEAVES_FREE && self.all_links().filter(|l| l.peer.card).count() < MAX_CARD_REQUESTS
    }

    /// The contacts that may not dial now: [`MAX_UNCONFIRMED`] of their dials are unconfirmed.
    #[cfg(any(feature = "tor", test))]
    pub(crate) fn unconfirmed_dialers(&self) -> Vec<PeerId> {
        let waiting = |p: &PeerId| self.all_links().filter(|l| l.peer.unseen && l.sess.remote() == *p).count();
        self.all_links().filter(|l| l.peer.unseen).map(|l| l.sess.remote()).filter(|p| waiting(p) >= MAX_UNCONFIRMED).collect()
    }

    /// The loaded chat was dialled and never confirmed (the page does not know it): drops it
    /// after [`UNCONFIRMED_MS`].
    #[cfg(feature = "tor")]
    fn reap_unconfirmed(&mut self, now: u64) {
        if self.links.first().is_some_and(|l| l.peer.unseen && now.saturating_sub(l.peer.dialled_at) >= UNCONFIRMED_MS) {
            self.reset();
        }
    }

    /// Ends link `i` (GOODBYE if connected) and removes it. A room keeps the link's
    /// self-destruct timers: the messages stay on screen (C-2).
    pub(crate) fn close_link(&mut self, i: usize) {
        let now = now_ms();
        on_link!(self, i, |s, k, _t| s.close(now, &mut k));
        self.remove_link(i);
    }

    /// Removes link `i`, whose session is closed.
    pub(crate) fn remove_link(&mut self, i: usize) {
        let l = self.links.remove(i);
        if let Some(r) = self.room.as_mut() {
            r.adopt_timers(&l.sess);
        }
        if let Some(r) = l.rtc {
            r.close();
        }
        if let Some(t) = l.tor {
            t.close();
        }
    }

    /// Ends the loaded chat: every link and the room.
    fn reset(&mut self) {
        while !self.links.is_empty() {
            self.close_link(self.links.len() - 1);
        }
        self.room = None;
        self.inbox.clear();
    }

    /// The link of a 1:1 chat (or of the room owner, for a member).
    pub(crate) fn primary(&self) -> Option<usize> {
        match &self.room {
            Some(r) if !r.owner => self.by_member(OWNER_IDX),
            Some(_) => None,
            None => (!self.links.is_empty()).then_some(0),
        }
    }

    #[inline(always)]
    pub(crate) fn identity(&self) -> &Identity {
        &self.id
    }

    #[inline(always)]
    pub(crate) fn settings(&self) -> Settings {
        self.prefs.settings
    }

    #[inline(always)]
    pub(crate) fn privacy(&self) -> (Privacy, bool) {
        (self.prefs.privacy, self.prefs.drop_ipv6)
    }
}

/// Where a link's core events go: the DataChannel, JS, and the room inbox.
pub(crate) struct Out<'a> {
    pub(crate) rtc: Option<&'a rtc::Rtc>,
    pub(crate) tor: Option<&'a TorWire>,
    pub(crate) meta: &'a mut [u8; meta::LEN],
    pub(crate) inbox: &'a mut Vec<(u32, u8, Vec<u8>)>,
    pub(crate) peer: &'a mut PeerInfo,
    pub(crate) link: u32,
    pub(crate) member: u8,
}

/// What CHAT and FILE tell besides their text.
fn message_meta(m: &mut [u8; meta::LEN], ttl_s: u32, reply: Option<MsgRef>) {
    m[meta::TTL..meta::TTL + 4].copy_from_slice(&ttl_s.to_le_bytes());
    m[meta::HAS_REPLY] = reply.is_some() as u8;
    let r = reply.unwrap_or(MsgRef::NONE);
    m[meta::SENDER] = r.sender;
    m[meta::REPLY_SEQ..meta::REPLY_SEQ + 8].copy_from_slice(&(r.seq as f64).to_le_bytes());
}

pub(crate) fn on_event(o: &mut Out<'_>, e: Event<'_>) {
    o.meta[meta::MEMBER] = o.member;
    // A dial that ended before it was confirmed is not worth a line in the page.
    if o.peer.unseen && matches!(e, Event::Suspended | Event::Closed(_)) {
        return;
    }
    let mut set_u32 = |at: usize, v: u32| o.meta[at..at + 4].copy_from_slice(&v.to_le_bytes());
    match e {
        Event::Send(frame) => {
            if let Some(t) = o.tor {
                t.send(frame);
            } else if let Some(r) = o.rtc {
                r.send(frame);
            }
        }
        Event::Connected { sas, peer, resumed } => {
            // The whole key as well: a handle is short enough to be made to match.
            let mut b = [0u8; 47];
            b[..4].copy_from_slice(&sas.emoji);
            b[4..36].copy_from_slice(&peer.0);
            b[36..].copy_from_slice(&peer.handle());
            o.meta[meta::RESUMED] = resumed as u8;
            // The code of the first connection stands (C-6): a later path never changes it.
            if !resumed {
                o.peer.sas = sas.digits;
            }
            emit(ev::CONNECTED, sas.digits as f64, &b);
            // Through our card: the UI asks its user before the chat starts (§28.4 case 3).
            if core::mem::take(&mut o.peer.unseen) && o.peer.card {
                emit(ev::CARD, 1.0, &[]);
            }
        }
        Event::PeerRestarted => emit(ev::RESTARTED, RESTART_SHIFT as f64, &[]),
        Event::Hello { nick, sas_optional, .. } => {
            o.peer.nick.clear();
            o.peer.nick.extend_from_slice(nick);
            // A room owner admits the peer once its HELLO (signing key) is in (§14.2).
            o.inbox.push((o.link, room::HELLO, Vec::new()));
            emit(ev::HELLO, sas_optional as u8 as f64, nick);
        }
        Event::Chat { msg, text, ttl_s, reply } => {
            message_meta(o.meta, ttl_s, reply);
            emit(ev::CHAT, msg.seq as f64, text);
        }
        Event::File { msg, meta: f, ttl_s, reply } => {
            set_u32(meta::SIZE, f.size);
            set_u32(meta::WIDTH, u32::from(f.width) | u32::from(f.height) << 16);
            o.meta[meta::KIND] = f.kind as u8;
            message_meta(o.meta, ttl_s, reply);
            emit(ev::FILE, msg.seq as f64, f.name.as_bytes());
        }
        Event::FileGet { seq, off, len } => {
            set_u32(meta::SIZE, len);
            set_u32(meta::OFFSET, off);
            emit(ev::FILE_GET, seq as f64, &[]);
        }
        Event::FileData { seq, off, bytes } => {
            set_u32(meta::OFFSET, off);
            emit(ev::FILE_DATA, seq as f64, bytes);
        }
        Event::FileGone { seq } => emit(ev::FILE_GONE, seq as f64, &[]),
        Event::Setting { ttl_s, .. } => emit(ev::SETTING, ttl_s as f64, &[]),
        Event::Edited { msg, text } => emit(ev::EDITED, msg.seq as f64, text),
        Event::Deleted(m) => {
            o.meta[meta::SENDER] = m.sender;
            emit(ev::DELETED, m.seq as f64, &[]);
        }
        Event::Expired(m) => {
            o.meta[meta::SENDER] = m.sender;
            emit(ev::EXPIRED, m.seq as f64, &[]);
        }
        Event::Reaction { msg, emoji, .. } => {
            o.meta[meta::SENDER] = msg.sender;
            emit(ev::REACTION, msg.seq as f64, emoji);
        }
        Event::Room { rtype, body } => o.inbox.push((o.link, rtype, body.to_vec())),
        Event::SignalOffer(ice) | Event::SignalAnswer(ice) => {
            if let Some(r) = o.rtc {
                r.on_signal(matches!(e, Event::SignalOffer(_)), ice);
            }
        }
        Event::PeerReady => emit(ev::PEER_READY, 0.0, &[]),
        Event::IdentitySent => emit(ev::IDENTITY_SENT, 0.0, &[]),
        Event::IdentityReceived(blob) => emit(ev::IDENTITY_RECEIVED, 0.0, blob),
        Event::Delivered { seq } => emit(ev::DELIVERED, seq as f64, &[]),
        Event::Read { seq } => emit(ev::READ, seq as f64, &[]),
        Event::PeerTyping(t) => emit(ev::TYPING, t as u8 as f64, &[]),
        Event::Degraded => emit(ev::DEGRADED, 0.0, &[]),
        Event::Alive => emit(ev::ALIVE, 0.0, &[]),
        Event::PeerHidden(h) => emit(ev::PEER_HIDDEN, h as u8 as f64, &[]),
        Event::Suspended => emit(ev::SUSPENDED, 0.0, &[]),
        Event::NoPath(e) => emit_err(ev::NO_PATH, e),
        Event::SlowPath => emit(ev::NO_PATH, 0.0, &[]),
        // Handled once the borrow ends (`swap_onions`).
        Event::Device(_) => {}
        Event::Note(kind, b) => emit(
            match kind {
                rtype::MAIL => ev::MAIL,
                rtype::RING => ev::RING,
                rtype::INTRO => ev::INTRO,
                _ => ev::WAKE,
            },
            0.0,
            b,
        ),
        // Never over Tor: a call shows both addresses.
        Event::Call(b) => {
            if o.rtc.is_some() {
                emit(ev::CALL, 0.0, b);
            }
        }
        Event::Onion => o.inbox.push((o.link, rtype::ONION, Vec::new())),
        Event::Closed(e) => emit_err(ev::CLOSED, e),
    }
}

/// Tells link session `s`, before a frame of a path that has not had its HELLO, by which
/// post-quantum key its peer is known here (§31): as a member of the room, or as a contact.
#[inline]
pub(crate) fn expect_pin(s: &mut Session, room: Option<&room::Room>, saved: Option<&Saved>) {
    if s.greeted() {
        return;
    }
    let peer = s.remote();
    let pin = room.and_then(|r| r.pin_of(&peer)).or_else(|| saved?.contacts.get(&peer)?.pq);
    if let Some(pin) = pin {
        s.expect(pin);
    }
}

/// 1:1 chat with a saved contact (§7.5): its HELLO is in, so its post-quantum key is remembered
/// (§31) and it is told our onion key; or it told us its own, which goes to the contact. True if
/// the contacts changed.
pub(crate) fn swap_onions(g: &mut Inner, id: u32, rt: u8) -> bool {
    let Some(i) = g.find(id) else { return false };
    let peer = g.links[i].sess.remote();
    let Some(c) = g.saved.as_ref().and_then(|s| s.contacts.get(&peer)).copied() else { return false };
    if rt == room::HELLO {
        tell_onion(g, i);
        let pq = g.links[i].sess.peer_pq();
        return pq.is_some_and(|pq| g.saved.as_mut().is_some_and(|s| s.contacts.set_pin(&peer, pq)));
    }
    let Some(o) = g.links[i].sess.contact_onion() else { return false };
    let news = c.flags & contacts::cflags::HAS_ONION == 0 || c.onion_pk != o;
    news && g.saved.as_mut().is_some_and(|s| s.contacts.set_onion(&peer, o).is_ok())
}

/// Tells the peer of direct chat link `i` our onion key.
fn tell_onion(g: &mut Inner, i: usize) {
    let (now, onion) = (now_ms(), g.id.onion_pk());
    // Not connected any more: the next HELLO brings it.
    let _ = on_link!(g, i, |s, k, _t| s.send_onion(now, &onion, &mut k));
}

fn hex(b: &[u8]) -> String {
    const H: &[u8; 16] = b"0123456789abcdef";
    b.iter().flat_map(|x| [H[(x >> 4) as usize] as char, H[(x & 15) as usize] as char]).collect()
}

fn peer_from_hex(s: &str) -> Option<PeerId> {
    if s.len() != 64 {
        return None;
    }
    let mut out = [0u8; 32];
    for (i, o) in out.iter_mut().enumerate() {
        *o = u8::from_str_radix(s.get(2 * i..2 * i + 2)?, 16).ok()?;
    }
    Some(PeerId(out))
}

#[inline]
fn contact_err(e: ContactError) -> ErrorCode {
    match e {
        ContactError::Full | ContactError::BadNick | ContactError::Exists => ErrorCode::NotPermitted,
        ContactError::NotFound => ErrorCode::NotAContact,
    }
}

/// The key-file sections the page may read and write (`App::section`).
fn settings_section(t: u8) -> bool {
    matches!(t, contacts::TLV_TOR_BRIDGES | contacts::TLV_FOLLOWS | contacts::TLV_BOARDS | contacts::TLV_WAKE | contacts::TLV_MAIL | contacts::TLV_RING)
}

#[inline]
fn status(r: Result<(), ErrorCode>) -> u32 {
    match r {
        Ok(()) => 0,
        Err(e) => {
            emit_err(ev::ERROR, e);
            e.code() as u32
        }
    }
}

impl App {
    /// A file action on the link of `member`: 0 or -error code.
    fn file_link(&self, member: u8, f: impl FnOnce(&mut Session, u64, &mut room::Sink<'_>) -> Result<(), ErrorCode>) -> f64 {
        let mut g = self.inner.borrow_mut();
        let now = now_ms();
        let r = match g.by_member(member) {
            Some(i) => on_link!(g, i, |s, k, _t| f(s, now, &mut k)),
            None => Err(ErrorCode::PeerOffline),
        };
        result_f64(r.map(|()| 0.0))
    }
}

/// What a received photo is, from its first bytes: format (1 JPEG, 2 PNG) << 28 | height << 14 |
/// width, or 0 if it must not be shown.
#[wasm_bindgen]
pub fn photo_info(head: &[u8]) -> u32 {
    image::sniff(head).map_or(0, |(f, w, h)| (f as u32) << 28 | h << 14 | w)
}

/// What a received voice message is, from its first bytes: 1 WebM, 2 MP4, 3 Ogg, or 0 if it must
/// not be played.
#[wasm_bindgen]
pub fn audio_info(head: &[u8]) -> u32 {
    audio::sniff(head).map_or(0, |c| c as u32)
}

#[inline]
fn result_f64(r: Result<f64, ErrorCode>) -> f64 {
    r.unwrap_or_else(|e| -(e.code() as f64))
}

pub(crate) fn ids() -> ([u8; 16], [u8; 16]) {
    let mut b = [0u8; 32];
    ephem_crypto::random(&mut b);
    let mut x = [0u8; 16];
    let mut y = [0u8; 16];
    x.copy_from_slice(&b[..16]);
    y.copy_from_slice(&b[16..]);
    (x, y)
}

#[wasm_bindgen]
pub struct App {
    inner: Shared,
}

/// Tor build only (tor.html, §28).
#[cfg(feature = "tor")]
#[wasm_bindgen]
impl App {
    /// Starts arti over Snowflake, then hosts our onion service (key from the identity seed).
    /// Progress arrives as TOR events. `bridges`: Snowflake bridge lines in the Tor Browser
    /// format (the defaults or the user's, Appendix F.2; see `bridges_check`); `nat`: the
    /// broker's NAT hint (empty = "unknown"); `network_toml`: empty for the real Tor network;
    /// `cache`: the directory snapshot of `tor_cache` from an earlier session, or empty.
    pub fn tor_start(&self, bridges: &str, nat: &str, network_toml: &str, cache: &[u8]) -> u32 {
        let b = ephem_tor::bridge::parse(bridges);
        if !b.usable() {
            return ErrorCode::InvalidInvite as u32;
        }
        let sf = ephem_tor::web::Snowflake {
            brokers: b.brokers,
            fingerprints: b.fingerprints,
            routes: b.routes,
            ice: b.ice,
            nat: if nat.is_empty() { "unknown".to_owned() } else { nat.to_owned() },
        };
        status(tor::start(&self.inner, sf, network_toml, cache))
    }

    /// Checks Tor bridge lines (Appendix F.2): JSON `{"usable", "bridges": [fingerprints],
    /// "brokers", "stun", "problems": [{"line", "error", "text"}]}`.
    pub fn bridges_check(&self, text: &str) -> String {
        let b = ephem_tor::bridge::parse(text);
        let fps: Vec<String> = b.fingerprints.iter().map(|f| format!("\"{f}\"")).collect();
        let probs: Vec<String> = b.problems.iter().map(|(n, p)| format!("{{\"line\":{n},\"error\":{},\"text\":\"{}\"}}", p.is_error(), p.reason())).collect();
        format!(
            "{{\"usable\":{},\"bridges\":[{}],\"brokers\":{},\"stun\":{},\"problems\":[{}]}}",
            b.usable(),
            fps.join(","),
            b.brokers.len(),
            b.ice.len(),
            probs.join(",")
        )
    }

    /// The Tor directory as a gzip snapshot for IndexedDB (public data; empty until
    /// downloaded). Copied out to JS once per save (every 30 min).
    pub fn tor_cache(&self) -> Vec<u8> {
        tor::cache(&self.inner.borrow())
    }

    /// Bootstrap status line (empty before `tor_start`).
    pub fn tor_status(&self) -> String {
        tor::status(&self.inner.borrow())
    }

    /// Whether peers can reach our onion yet: `publishing`, `reachable`, `degraded`,
    /// `unreachable`, `down`, or empty before it is hosted.
    pub fn tor_reach(&self) -> String {
        self.inner.borrow().tor.get().map_or_else(String::new, |t| t.chat_reach().to_owned())
    }

    /// Our `.onion` address (empty until the service is up).
    pub fn onion(&self) -> String {
        self.inner.borrow().tor.onion.clone()
    }

    /// Whether this tab answers at its identity's address (§7.7), or another device of this person
    /// does. `true` again: the address leads here from now on.
    pub fn tor_answer(&self, on: bool) -> u32 {
        status(tor::answer(&self.inner, on))
    }

    /// Dials a contact's onion (§28.7): the chat opens when the contact's Tor tab accepts.
    pub fn contact_connect(&self, peer_hex: &str) -> u32 {
        status(peer_from_hex(peer_hex).ok_or(ErrorCode::NotAContact).and_then(|p| tor::call(&self.inner, p)))
    }

    /// Whether contact `peer_hex` is reachable now (its Ephem is open in Tor mode). Nothing is sent.
    /// Resolves to a bool, or to undefined if it cannot be known (Tor not ready, no address).
    pub fn contact_probe(&self, peer_hex: &str) -> js_sys::Promise {
        let target = peer_from_hex(peer_hex).and_then(|p| tor::probe_target(&self.inner.borrow(), &p));
        wasm_bindgen_futures::future_to_promise(async move {
            Ok(match target {
                Some((tor, onion, circuits)) => tor::probe(tor, onion, circuits).await.into(),
                None => JsValue::UNDEFINED,
            })
        })
    }

    /// Gives the page's channels (`ChannelApp`) this tab's Tor client and identity: channel keys
    /// are derived from its seed (§D.3). Call again after every sign-in or sign-out.
    pub fn bind_channels(&self, ch: &ephem_channel_web::ChannelApp) {
        let g = self.inner.borrow();
        let label = g.saved.as_ref().map(|s| String::from_utf8_lossy(&s.label).into_owned()).unwrap_or_default();
        // Only a saved identity owns channels; a temporary one only reads.
        let id = g.saved.as_ref().map(|_| Identity::from_seed(g.id.seed()));
        ch.bind(id, &label, g.tor.slot.clone());
    }

    /// Redials at once every chat whose Tor stream was lost and that we dialled (the page came
    /// back to the foreground, the network returned, or "Reconnect now"): fresh circuits, no
    /// waiting out the backoff. The host side has nothing to do: its peer dials it.
    pub fn tor_redial_now(&self) {
        tor::redial_all(&self.inner);
    }

    /// arti logs to the console at `level` (`"info"`, `"debug"`, …; diagnostics only).
    pub fn tor_log(&self, level: &str) {
        ephem_tor::web::tor_log(level);
    }
}

#[wasm_bindgen]
impl App {
    /// Starts with a fresh temporary identity (§7.2 default).
    #[wasm_bindgen(constructor)]
    pub fn new() -> App {
        // A panic aborts the module; without this the console says only "unreachable".
        std::panic::set_hook(Box::new(|p| web_sys::console::error_1(&p.to_string().into())));
        App {
            inner: Rc::new(RefCell::new(Inner {
                id: Identity::generate(),
                saved: None,
                removed: None,
                prefs: Prefs { privacy: Privacy::Default, drop_ipv6: false, settings: Settings::default() },
                chat: 0,
                links: Vec::with_capacity(ephem_core::room::MAX_MEMBERS),
                room: None,
                inbox: Vec::new(),
                parked: Vec::with_capacity(MAX_CHATS),
                spare: (1..MAX_CHATS).map(|_| Chat::shell()).collect(),
                next_chat: 0,
                next_id: 0,
                card_quiet_until: 0,
                rx: Box::new([0; MAX_FRAME]),
                text: Box::new([0; MAX_TEXT]),
                scratch: Box::new([0; 1024]),
                meta: Box::new([0; meta::LEN]),
                scan: Vec::new(),
                stun: rtc::STUN.iter().map(|&u| u.to_owned()).collect(),
                relay: None,
                #[cfg(feature = "tor")]
                tor: tor::TorState::default(),
            })),
        }
    }

    // ---- identity (§7.2, §7.3) ----

    /// Display handle (`anon_xxxxxx`), not authentication.
    pub fn handle(&self) -> String {
        let h = self.inner.borrow().id.peer_id().handle();
        String::from_utf8_lossy(&h).into_owned()
    }

    /// Web Lock name for the current identity (§7.2: one identity per tab).
    pub fn lock_name(&self) -> String {
        let l = self.inner.borrow().id.peer_id().lock_name();
        String::from_utf8_lossy(&l).into_owned()
    }

    /// The marks of a lock code and panic passphrase (§38, §39); empty if `salt` is not 16 bytes.
    /// `pass` is wiped on return.
    pub fn pass_marks(&self, pass: &mut [u8], salt: &[u8]) -> Vec<u8> {
        let m = salt.try_into().ok().and_then(|s| keyfile::marks(pass, s).ok()).map_or_else(Vec::new, |m| m.to_vec());
        pass.fill(0);
        m
    }

    /// The label of key file `blob`, which anybody can read; empty if it is not one.
    pub fn key_label(&self, blob: &[u8]) -> String {
        keyfile::label(blob).map(|l| String::from_utf8_lossy(l).into_owned()).unwrap_or_default()
    }

    /// Whether `pass` opens key file `blob`. `pass` is wiped on return.
    pub fn key_opens(&self, blob: &[u8], pass: &mut [u8]) -> bool {
        let ok = keyfile::open(blob, pass).is_ok();
        pass.fill(0);
        ok
    }

    /// Label of the saved identity in use, or empty for a temporary identity.
    pub fn identity_label(&self) -> String {
        self.inner.borrow().saved.as_ref().map(|s| String::from_utf8_lossy(&s.label).into_owned()).unwrap_or_default()
    }

    /// Encrypts the current identity into a key file. `pass` (UTF-8) is wiped on return.
    /// Returns the file bytes, or an empty array on error (ERROR event emitted).
    pub fn save_identity(&self, label: &str, pass: &mut [u8]) -> Vec<u8> {
        let res = (|| {
            let (key, salt) = keyfile::new_key(pass)?;
            let mut g = self.inner.borrow_mut();
            // Already saved: the same identity under a new label or passphrase. Its contacts and
            // settings move along (they were dropped here, and the emptied file then replaced the
            // remembered one).
            let tlv = Zeroizing::new(g.saved.as_ref().map(|s| s.contacts.to_tlv(&s.portable())).unwrap_or_default());
            let blob = keyfile::seal(&key, &salt, keyfile::Kdf::DEFAULT, label.as_bytes(), g.id.seed(), g.prefs.settings.nick(), &tlv)?;
            let (contacts, others) = match g.saved.take() {
                Some(s) => (s.contacts, s.others),
                None => (Contacts::new(), Zeroizing::new(Vec::new())),
            };
            g.saved = Some(Saved { key, salt, kdf: keyfile::Kdf::DEFAULT, label: label.as_bytes().to_vec(), contacts, others });
            Ok(blob)
        })();
        pass.fill(0);
        res.unwrap_or_else(|e| {
            emit_err(ev::ERROR, e);
            Vec::new()
        })
    }

    /// Re-encrypts the saved identity with the key kept in memory (fresh nonce). `here`: for this
    /// device's own storage, with what must not leave it (`Saved::portable`).
    pub fn resave_identity(&self, here: bool) -> Vec<u8> {
        let g = self.inner.borrow();
        let Some(s) = g.saved.as_ref() else { return Vec::new() };
        let tlv = Zeroizing::new(if here { s.contacts.to_tlv(&s.others) } else { s.contacts.to_tlv(&s.portable()) });
        // A failed save says so (security audit F-08: an empty result made the page skip the
        // save without a word, e.g. past the 64 KiB body).
        keyfile::seal(&s.key, &s.salt, s.kdf, &s.label, g.id.seed(), g.prefs.settings.nick(), &tlv).unwrap_or_else(|_| {
            emit_err(ev::ERROR, ErrorCode::KeyfileInvalid);
            Vec::new()
        })
    }

    /// Signs in with a key file. Only while no chat is open. Returns 0 or an error code.
    pub fn load_identity(&self, blob: &[u8], pass: &mut [u8]) -> u32 {
        let res = (|| {
            if self.busy() {
                return Err(ErrorCode::NotPermitted);
            }
            let o = keyfile::open(blob, pass)?;
            let (contacts, others) = Contacts::from_tlv(&o.tlv).ok_or(ErrorCode::KeyfileInvalid)?;
            let mut g = self.inner.borrow_mut();
            g.id = Identity::from_seed(&o.seed);
            g.removed = None;
            g.prefs.settings.set_nick(&o.nick);
            g.saved = Some(Saved { key: o.key, salt: o.salt, kdf: o.kdf, label: o.label, contacts, others: Zeroizing::new(others) });
            Ok(())
        })();
        pass.fill(0);
        #[cfg(feature = "tor")]
        let res = res.and_then(|()| tor::sync_identity(&self.inner));
        status(res)
    }

    /// Replaces the identity with a new temporary one (sign out). Only while no chat is open.
    pub fn new_temporary_identity(&self) -> u32 {
        if self.busy() {
            return ErrorCode::NotPermitted.code() as u32;
        }
        {
            let mut g = self.inner.borrow_mut();
            g.id = Identity::generate();
            g.saved = None;
            g.removed = None;
            g.prefs.settings.set_nick(&[]);
        }
        #[cfg(feature = "tor")]
        return status(tor::sync_identity(&self.inner));
        #[cfg(not(feature = "tor"))]
        0
    }

    fn busy(&self) -> bool {
        self.inner.borrow().busy()
    }

    /// Our nickname, sent to peers in HELLO and kept in the key file (§7.3).
    pub fn nick(&self) -> String {
        String::from_utf8_lossy(self.inner.borrow().prefs.settings.nick()).into_owned()
    }

    /// Sets our nickname (≤ 32 bytes); applies from the next chat. Re-save a saved identity after.
    pub fn set_nick(&self, nick: &str) -> u32 {
        let ok = self.inner.borrow_mut().prefs.settings.set_nick(nick.trim().as_bytes());
        status(if ok { Ok(()) } else { Err(ErrorCode::NotPermitted) })
    }

    // ---- settings kept in the key file (Appendix F; saved identities only) ----

    /// Section `t` of the key file (0x05 Tor bridge lines, 0x06 followed channels) as UTF-8, or
    /// empty.
    pub fn section(&self, t: u8) -> String {
        let g = self.inner.borrow();
        match g.saved.as_ref() {
            Some(s) if settings_section(t) => contacts::section(&s.others, t).map(|v| String::from_utf8_lossy(v).into_owned()).unwrap_or_default(),
            _ => String::new(),
        }
    }

    /// Replaces section `t` (empty text removes it). Save the key file afterwards.
    pub fn set_section(&self, t: u8, text: &str) -> u32 {
        let mut g = self.inner.borrow_mut();
        let r = match g.saved.as_mut() {
            Some(s) if settings_section(t) => if contacts::set_section(&mut s.others, t, text.as_bytes()) { Ok(()) } else { Err(ErrorCode::NotPermitted) },
            _ => Err(ErrorCode::NotPermitted),
        };
        status(r)
    }

    // ---- contacts (§7.5, saved identities only) ----

    /// One line per contact: `peer_id_hex \t flags \t nickname \t handle`.
    pub fn contacts(&self) -> String {
        let g = self.inner.borrow();
        let Some(s) = g.saved.as_ref() else { return String::new() };
        let mut out = String::new();
        for c in s.contacts.list() {
            out.push_str(&format!("{}\t{}\t{}\t{}\n", hex(&c.peer_id.0), c.flags, String::from_utf8_lossy(c.nick()), String::from_utf8_lossy(&c.peer_id.handle())));
        }
        out
    }

    /// The contact fingerprint with contact `peer_hex` as `"1234 5678 9012"` (docs/CONTACTS-UX.md
    /// §3.2); empty if it is not a contact.
    pub fn contact_fingerprint(&self, peer_hex: &str) -> String {
        let g = self.inner.borrow();
        let Some(p) = peer_from_hex(peer_hex).filter(|p| g.saved.as_ref().is_some_and(|s| s.contacts.get(p).is_some())) else { return String::new() };
        let d = format!("{:012}", g.id.peer_id().fingerprint(&p));
        format!("{} {} {}", &d[..4], &d[4..8], &d[8..])
    }

    /// Marks contact `peer_hex` verified (its fingerprint was compared in person). Re-save after.
    pub fn verify_contact(&self, peer_hex: &str) -> u32 {
        let mut g = self.inner.borrow_mut();
        let r = match (peer_from_hex(peer_hex), g.saved.as_mut()) {
            (Some(p), Some(sv)) => sv.contacts.set_verified(&p).map_err(contact_err),
            _ => Err(ErrorCode::NotAContact),
        };
        drop(g);
        status(r)
    }

    /// Saves the peer of the 1:1 chat as a contact (verified if the SAS was confirmed).
    pub fn save_contact(&self, nick: &str) -> u32 {
        let mut g = self.inner.borrow_mut();
        let Inner { links, saved, room, .. } = &mut *g;
        let r = match (links.first_mut(), saved.as_mut()) {
            (Some(l), Some(sv)) if room.is_none() && l.sess.ever_connected() && !l.sess.transfer() => {
                let c = &mut sv.contacts;
                let r = c.save(l.sess.remote(), Some(l.sess.peer_sign_pk()), l.sess.sas_confirmed(), nick.trim().as_bytes(), (now_ms() / 1000) as u32);
                if let Some(pq) = l.sess.peer_pq() {
                    c.set_pin(&l.sess.remote(), pq);
                }
                // The contact's onion, from a Tor chat or told in a direct one: "Connect" without a
                // code (§28.7).
                r.and_then(|()| l.sess.contact_onion().map_or(Ok(()), |o| c.set_onion(&l.sess.remote(), o)))
                    .map(|()| l.peer.card = false) // a card request is accepted by saving the contact
                    .map_err(contact_err)
            }
            _ => Err(ErrorCode::NotPermitted),
        };
        if r.is_ok() {
            tell_onion(&mut g, 0);
        }
        drop(g);
        status(r)
    }

    pub fn rename_contact(&self, peer_hex: &str, nick: &str) -> u32 {
        let mut g = self.inner.borrow_mut();
        let r = match (peer_from_hex(peer_hex), g.saved.as_mut()) {
            (Some(p), Some(sv)) => match sv.contacts.get(&p).copied() {
                Some(c) => sv.contacts.save(p, None, false, nick.trim().as_bytes(), c.added_at).map_err(contact_err),
                None => Err(ErrorCode::NotAContact),
            },
            _ => Err(ErrorCode::NotAContact),
        };
        drop(g);
        status(r)
    }

    // ---- contact cards (§7.5, saved identities only) ----

    /// Our contact card as base64url (empty for a temporary identity). A card is created on
    /// first use, and again when `reset` or when the current one expired; `ttl_days` = 0 makes
    /// a new card that never expires. Save the key file afterwards (the secret is in it).
    pub fn my_card(&self, reset: bool, ttl_days: u32) -> String {
        let now_s = (now_ms() / 1000) as u32;
        let mut g = self.inner.borrow_mut();
        let Inner { id, saved, prefs, scratch, .. } = &mut *g;
        let Some(sv) = saved.as_mut() else { return String::new() };
        let card = match sv.contacts.card.filter(|k| !reset && k.live(now_s)) {
            Some(k) => k,
            None => {
                let mut secret = [0u8; 16];
                ephem_crypto::random(&mut secret);
                let k = OwnCard { secret, expires_at: if ttl_days == 0 { 0 } else { now_s.saturating_add(ttl_days.saturating_mul(86_400)) } };
                sv.contacts.card = Some(k);
                // The key file changed: the page saves it (after this call returns).
                emit(ev::CARD, 2.0, &[]);
                k
            }
        };
        let c = Card { peer_id: id.peer_id().0, onion_pk: id.onion_pk(), secret: card.secret, expires_at: card.expires_at, nick: prefs.settings.nick() };
        let mut bin = [0u8; MAX_CARD_LEN];
        let Ok(n) = c.encode(&mut bin) else { return String::new() };
        b64url::encode(&bin[..n], &mut scratch[..]).map_or_else(|_| String::new(), |len| String::from_utf8_lossy(&scratch[..len]).into_owned())
    }

    /// Expiry of our current card (Unix seconds; 0 = never or no card).
    pub fn card_expires(&self) -> u32 {
        self.inner.borrow().saved.as_ref().and_then(|s| s.contacts.card).map_or(0, |k| k.expires_at)
    }

    /// The suggested nickname of a card (`#k=` link or text), or `None` if it is not a card.
    pub fn card_nick(&self, text: &str) -> Option<String> {
        let (bin, n) = decode_text(text)?;
        Card::decode(&bin[..n]).ok().map(|c| String::from_utf8_lossy(c.nick).into_owned())
    }

    /// Adds the owner of a card as an unverified contact named `nick` (§7.5). Save the key file
    /// afterwards.
    pub fn add_card(&self, text: &str, nick: &str) -> u32 {
        let now_s = (now_ms() / 1000) as u32;
        let r = (|| {
            let (bin, n) = decode_text(text).ok_or(ErrorCode::InvalidInvite)?;
            let c = Card::decode(&bin[..n])?;
            if !c.live(now_s) {
                return Err(ErrorCode::ExpiredInvite);
            }
            let mut g = self.inner.borrow_mut();
            let me = g.id.peer_id();
            let sv = g.saved.as_mut().ok_or(ErrorCode::NotPermitted)?;
            if PeerId(c.peer_id) == me {
                return Err(ErrorCode::NotPermitted);
            }
            sv.contacts.add_from_card(PeerId(c.peer_id), c.onion_pk, c.secret, nick.trim().as_bytes(), now_s).map_err(contact_err)
        })();
        status(r)
    }

    pub fn remove_contact(&self, peer_hex: &str) -> u32 {
        let mut g = self.inner.borrow_mut();
        let r = match (peer_from_hex(peer_hex), g.saved.as_mut()) {
            (Some(p), Some(sv)) => sv.contacts.remove(&p).map_err(contact_err),
            _ => Err(ErrorCode::NotAContact),
        };
        let r = r.map(|c| g.removed = Some(c));
        drop(g);
        status(r)
    }

    /// Puts the contact removed last back, unchanged (name, keys, verification). Refused if the
    /// list is full or the peer is a contact again.
    pub fn undo_remove_contact(&self) -> u32 {
        let mut g = self.inner.borrow_mut();
        let Inner { saved, removed, .. } = &mut *g;
        let r = match (*removed, saved.as_mut()) {
            (Some(c), Some(sv)) => sv.contacts.insert(c).map(|()| *removed = None).map_err(contact_err),
            _ => Err(ErrorCode::NotAContact),
        };
        drop(g);
        status(r)
    }

    /// The 1:1 peer as a contact: `flags \t nickname`, or empty if not a contact.
    pub fn peer_contact(&self) -> String {
        let g = self.inner.borrow();
        let Some(i) = g.primary().filter(|_| g.room.is_none()) else { return String::new() };
        g.saved
            .as_ref()
            .and_then(|sv| sv.contacts.get(&g.links[i].sess.remote()))
            .map(|c| format!("{}\t{}", c.flags, String::from_utf8_lossy(c.nick())))
            .unwrap_or_default()
    }

    /// If the 1:1 peer calls itself by a verified contact's nickname with a different key, that
    /// contact's nickname ("This is not the Alice you verified", §7.5); otherwise empty.
    pub fn impersonates(&self, nick: &str) -> String {
        let g = self.inner.borrow();
        let Some(i) = g.primary() else { return String::new() };
        g.saved
            .as_ref()
            .and_then(|sv| sv.contacts.impersonated(nick.trim().as_bytes(), &g.links[i].sess.remote()))
            .map(|c| String::from_utf8_lossy(c.nick()).into_owned())
            .unwrap_or_default()
    }

    /// The user confirmed the SAS of the 1:1 chat or of the link to the room owner (§10.4):
    /// marks a contact verified; on an identity transfer (§7.6) it releases the key file
    /// (sender) or tells the sender (receiver).
    pub fn confirm_sas(&self) -> u32 {
        let blob = {
            let g = self.inner.borrow();
            let sending = g.primary().is_some_and(|i| g.links[i].sess.transfer()) && g.saved.is_some();
            if sending { Some(Zeroizing::new(self.resave_identity(false))) } else { None }
        };
        let mut g = self.inner.borrow_mut();
        let Some(i) = g.primary() else { return status(Err(ErrorCode::PeerOffline)) };
        let remote = g.links[i].sess.remote();
        if let Some(sv) = g.saved.as_mut() {
            let _ = sv.contacts.set_verified(&remote);
        }
        let now = now_ms();
        let r = on_link!(g, i, |s, k, _t| s.confirm_sas(now, blob.as_deref().map(|b| b.as_slice()), &mut k));
        drop(g);
        status(r)
    }

    // ---- preferences ----

    /// `privacy`: 0 LAN-only, 1 default, 2 max connectivity. Applies to the next code.
    /// Receipts and typing also change in every open 1:1 chat (UID-10); rooms have neither.
    pub fn set_prefs(&self, privacy: u8, drop_ipv6: bool, read_receipts: bool, typing: bool) {
        let mut g = self.inner.borrow_mut();
        let settings = Settings { read_receipts, typing, ..g.prefs.settings };
        let change = (settings.read_receipts, settings.typing) != (g.prefs.settings.read_receipts, g.prefs.settings.typing);
        g.prefs = Prefs { privacy: Privacy::from_u8(privacy), drop_ipv6, settings };
        if !change {
            return;
        }
        let was = g.chat;
        let (ids, n) = g.chat_ids();
        for &c in &ids[..n] {
            if !g.focus(c) || g.room.is_some() {
                continue;
            }
            for i in 0..g.links.len() {
                let now = now_ms();
                on_link!(g, i, |s, k, _t| s.set_receipts(now, read_receipts, typing, &mut k));
            }
        }
        g.focus(was);
    }

    /// The user's own STUN servers (§9.3, where the defaults are blocked): up to
    /// [`rtc::MAX_STUN`] `stun:host[:port]` URLs, separated by commas, spaces or new lines;
    /// empty = the default list. Used by links started from now on. Returns how many are used, or
    /// 0 if one is not a valid `stun:` URL (then nothing changes).
    pub fn set_stun(&self, list: &str) -> u32 {
        match rtc::parse_stun(list) {
            Some(v) => {
                let n = v.len() as u32;
                self.inner.borrow_mut().stun = v;
                n
            }
            None => 0,
        }
    }

    // ---- buffers shared with JS ----

    /// Where JS writes outgoing UTF-8 (`TextEncoder.encodeInto`), `MAX_TEXT` bytes.
    pub fn text_ptr(&self) -> u32 {
        self.inner.borrow().text.as_ptr() as u32
    }

    pub fn text_cap(&self) -> u32 {
        MAX_TEXT as u32
    }

    /// Event side-channel block (layout in [`meta`]).
    pub fn meta_ptr(&self) -> u32 {
        self.inner.borrow().meta.as_ptr() as u32
    }

    /// Camera frame buffer for [`scan_rgba`]: at least `len` bytes (allocated once, grown only
    /// if a larger camera frame appears).
    pub fn scan_buf(&self, len: u32) -> u32 {
        let mut g = self.inner.borrow_mut();
        if g.scan.len() < len as usize {
            g.scan.resize(len as usize, 0);
        }
        g.scan.as_ptr() as u32
    }

    /// Decodes a QR code from the RGBA frame in the scan buffer; empty string if none.
    pub fn scan(&self, width: u32, height: u32) -> String {
        let g = self.inner.borrow();
        let n = (width * height * 4) as usize;
        g.scan.get(..n).map(|px| scan_rgba(px, width as usize, height as usize)).unwrap_or_default()
    }

    // ---- rendezvous ----

    /// Alice: new 1:1 chat and invite. Emits CODE(1).
    pub fn create_invite(&self, ttl_s: u32) {
        self.invite(ttl_s, 0);
    }

    /// New device (§7.6): an invite asking another device for its identity. Emits CODE(1).
    pub fn create_transfer_invite(&self, ttl_s: u32) {
        self.invite(ttl_s, flags::TRANSFER);
    }

    /// Tor build: a TOR_INVITE to our onion service (§28.4); identity transfer is direct-only.
    #[cfg(feature = "tor")]
    fn invite(&self, ttl_s: u32, extra: u8) {
        status(if extra == 0 { tor::invite(&self.inner, ttl_s) } else { Err(ErrorCode::NotPermitted) });
    }

    #[cfg(not(feature = "tor"))]
    fn invite(&self, ttl_s: u32, extra: u8) {
        let now_s = (now_ms() / 1000) as u32;
        let (inv, room) = ids();
        let (id, privacy) = {
            let mut g = self.inner.borrow_mut();
            if let Err(e) = g.fresh() {
                drop(g);
                status(Err(e));
                return;
            }
            let p = g.prefs;
            let expires = now_s + ttl_s.clamp(60, 1800);
            let s = if extra & flags::TRANSFER != 0 {
                Session::transfer_receiver(&g.id, inv, room, expires, p.privacy, p.drop_ipv6)
            } else {
                Session::offerer(&g.id, inv, room, expires, p.privacy, p.drop_ipv6, p.settings)
            };
            (g.add_link(1, s, false), p.privacy)
        };
        rtc::start(self.inner.clone(), id, privacy, rtc::Step::Offer);
    }

    /// `kind | flags << 8 | relayed << 16` of a code without applying it (0 if it is not a valid
    /// code), so the UI can ask before answering an identity-transfer or room invite, or one that
    /// names a relay server (§9.6).
    pub fn code_info(&self, text: &str) -> u32 {
        decode_text(text).and_then(|(bin, n)| Code::decode(&bin[..n]).ok()).map_or(0, |c| c.kind as u32 | (c.flags as u32) << 8 | (c.ice.relayed() as u32) << 16)
    }

    /// Whether the 1:1 chat is an identity transfer (§7.6).
    pub fn is_transfer(&self) -> bool {
        let g = self.inner.borrow();
        g.primary().is_some_and(|i| g.links[i].sess.transfer())
    }

    /// T3: a reconnect code for the 1:1 chat or for the link to the room owner (§13). Emits CODE(3).
    pub fn create_resume(&self, ttl_s: u32) -> u32 {
        // Tor mode has no reconnect codes: the dialer redials the onion (§28.5).
        if cfg!(feature = "tor") {
            return status(Err(ErrorCode::NotPermitted));
        }
        let now_s = (now_ms() / 1000) as u32;
        let (inv, _) = ids();
        let res = {
            let mut g = self.inner.borrow_mut();
            g.primary().ok_or(ErrorCode::NotPermitted).and_then(|i| {
                g.links[i].sess.resume_invite(inv, now_s + ttl_s.clamp(60, 1800))?;
                let id = g.new_path(i);
                Ok((id, g.links[i].sess.privacy()))
            })
        };
        match res {
            Ok((id, privacy)) => {
                rtc::start(self.inner.clone(), id, privacy, rtc::Step::Offer);
                0
            }
            Err(e) => status(Err(e)),
        }
    }

    /// Whether this tab can use the code (for the tab hand-off, §8.7): an answer to one of our
    /// open invites, or a reconnect code for one of our links. Never has side effects.
    pub fn code_fits(&self, text: &str) -> bool {
        let Some((bin, n)) = decode_text(text) else { return false };
        let Ok(c) = Code::decode(&bin[..n]) else { return false };
        let fits = |l: &Link| match c.kind {
            Kind::Answer | Kind::ResumeAnswer => l.sess.state() == State::AwaitingAnswer && l.sess.invite_id() == c.invite_id,
            Kind::ResumeInvite => l.sess.ever_connected() && l.sess.state() != State::Closed && l.sess.room_id() == c.room_id && l.sess.remote().0 == c.static_pk,
            Kind::Invite | Kind::TorInvite => false,
        };
        let g = self.inner.borrow();
        g.links.iter().any(fits) || g.parked.iter().any(|ch| ch.links.iter().any(fits))
    }

    /// Applies a code: a full link, `#i=` / `#a=` / `#r=` / `#q=`, or bare base64url.
    /// `scanned` = it came from the in-app camera (SAS policy, §10.4).
    /// Returns 0 or an error code (also emitted as ERROR).
    pub fn apply_code(&self, text: &str, scanned: bool) -> u32 {
        status(self.apply_code_inner(text, scanned))
    }

    fn apply_code_inner(&self, text: &str, scanned: bool) -> Result<(), ErrorCode> {
        let (bin, n) = decode_text(text).ok_or(ErrorCode::InvalidInvite)?;
        let code = &bin[..n];
        let now_s = (now_ms() / 1000) as u32;
        let c = Code::decode(code)?;
        // Modes never mix (§28.2): the Tor build takes only Tor invites, the direct build none.
        if (c.kind == Kind::TorInvite) != cfg!(feature = "tor") {
            return Err(if cfg!(feature = "tor") { ErrorCode::NotPermitted } else { ErrorCode::TorUnavailable });
        }
        match c.kind {
            Kind::Invite => {
                let group = c.flags & flags::GROUP != 0;
                let (id, privacy) = {
                    let mut g = self.inner.borrow_mut();
                    // Only a saved identity can be moved to another device (§7.6).
                    if c.flags & flags::TRANSFER != 0 && g.saved.is_none() {
                        return Err(ErrorCode::NotPermitted);
                    }
                    let mut p = g.prefs;
                    if group {
                        // Rooms: read receipts and typing are off (§11.7).
                        p.settings.read_receipts = false;
                        p.settings.typing = false;
                    }
                    let s = Session::answerer(&g.id, code, now_s, p.privacy, p.drop_ipv6, p.settings, scanned)?;
                    g.fresh()?;
                    if group {
                        g.room = Some(room::Room::joining(c.flags & flags::OBSERVER != 0));
                    }
                    let privacy = s.privacy();
                    let member = if group { OWNER_IDX } else { 0 };
                    (g.add_link(member, s, false), privacy)
                };
                rtc::start(self.inner.clone(), id, privacy, rtc::Step::Answer);
            }
            Kind::ResumeInvite => {
                let (id, privacy) = {
                    let mut g = self.inner.borrow_mut();
                    let i = g.load_where(|l| l.sess.remote().0 == c.static_pk && l.sess.room_id() == c.room_id).ok_or(ErrorCode::InvalidRoom)?;
                    let Inner { id, links, .. } = &mut *g;
                    links[i].sess.accept_resume(id, code, now_s)?;
                    let privacy = links[i].sess.privacy();
                    (g.new_path(i), privacy)
                };
                rtc::start(self.inner.clone(), id, privacy, rtc::Step::Answer);
            }
            Kind::TorInvite =>
            {
                #[cfg(feature = "tor")]
                tor::join(&self.inner, code, now_s, scanned)?
            }
            Kind::Answer | Kind::ResumeAnswer => {
                let id = {
                    let mut g = self.inner.borrow_mut();
                    let i = g.load_where(|l| l.sess.invite_id() == c.invite_id && l.sess.state() == State::AwaitingAnswer).ok_or(ErrorCode::AnswerMismatch)?;
                    let Inner { id, links, .. } = &mut *g;
                    links[i].sess.apply_answer(id, code, now_s, scanned)?;
                    links[i].id
                };
                rtc::apply_answer(self.inner.clone(), id);
            }
        }
        Ok(())
    }

    /// Our public addresses as the peers see them (srflx candidates of our codes), one per
    /// line as `v4 1.2.3.4` / `v6 2001:db8::1` (§29.2 "what your peer sees").
    pub fn exposure(&self) -> String {
        let g = self.inner.borrow();
        let mut out = [0u8; 1024];
        let mut b = Buf::new(&mut out);
        for l in &g.links {
            let Ok(c) = Code::decode(l.sess.local_code()) else { continue };
            for cand in c.ice.candidates() {
                if cand.tag.is_srflx() {
                    let _ = b.put(if cand.tag.is_v6() { b"v6 " } else { b"v4 " });
                    let _ = cand.render_addr(&mut b);
                    let _ = b.put(b"\n");
                }
            }
        }
        String::from_utf8_lossy(b.as_slice()).into_owned()
    }

    // ---- rooms (§14) ----

    /// Creates a room owned by us, as a new chat. Invite members next.
    pub fn create_room(&self) -> u32 {
        {
            let mut g = self.inner.borrow_mut();
            if let Err(e) = g.fresh() {
                drop(g);
                return status(Err(e));
            }
            let (_, room_id) = ids();
            let r = room::Room::owned(room_id, &g.id);
            g.room = Some(r);
        }
        room::emit_state(&self.inner.borrow());
        0
    }

    /// Owner: an invite for one more member (or read-only observer). Emits CODE(1).
    pub fn room_invite(&self, observer: bool, ttl_s: u32) -> u32 {
        match room::invite(&self.inner, observer, ttl_s) {
            Ok((id, privacy)) => {
                room::start_offer(&self.inner, id, privacy);
                0
            }
            Err(e) => status(Err(e)),
        }
    }

    /// Member: the user accepted that every member will see its IP address (§29.2):
    /// start the links to the other members.
    pub fn room_connect(&self) {
        room::confirm(&self.inner);
    }

    /// Owner: removes a member (it gets a state without itself, then GOODBYE).
    pub fn room_remove(&self, member: u8) -> u32 {
        status(room::remove(&self.inner, member))
    }

    /// One line per member: `idx \t role(0 owner,1 member,2 observer) \t handle \t link \t nick`,
    /// where link is `me`, `connected`, `connecting`, `suspended` or `none`.
    pub fn room_members(&self) -> String {
        room::members(&self.inner.borrow())
    }

    /// `my_idx \t my_role \t owner(0/1) \t version \t confirmed(0/1)`, or empty outside a room.
    pub fn room_info(&self) -> String {
        room::info(&self.inner.borrow())
    }

    pub fn in_room(&self) -> bool {
        self.inner.borrow().room.is_some()
    }

    /// Our member index (1:1: our PeerIdx), for message identities `(sender, seq)`.
    pub fn my_idx(&self) -> u8 {
        let g = self.inner.borrow();
        match (&g.room, g.links.first()) {
            (Some(r), _) => r.me,
            (None, Some(l)) => l.sess.me_idx(),
            (None, None) => 0,
        }
    }

    // ---- chat ----

    /// Sends `len` bytes previously written at `text_ptr()`. `reply_seq` = 0 for no reply,
    /// otherwise the quoted message `(reply_sender, reply_seq)`. Returns chat_seq or -error code.
    pub fn send(&self, len: u32, reply_sender: u8, reply_seq: f64) -> f64 {
        let reply = (reply_seq > 0.0).then_some(MsgRef { sender: reply_sender, seq: reply_seq as u64 });
        let len = (len as usize).min(MAX_TEXT);
        result_f64(room::fan_out(&self.inner, |s, at, now, text, mut k| s.send_chat(now, at, &text[..len], reply, &mut k)).map(|q| q as f64))
    }

    /// Announces a file of `size` bytes, a photo (`kind` 1, `dims` = width | height << 16 in
    /// pixels) or a voice message (`kind` 2, `dims` = seconds), whose name of `len` bytes is at
    /// `text_ptr()` (§11.8). Returns its chat_seq or -error code; members ask for the content with
    /// FILE_GET.
    pub fn file_send(&self, len: u32, size: u32, kind: u8, dims: u32, reply_sender: u8, reply_seq: f64) -> f64 {
        let reply = (reply_seq > 0.0).then_some(MsgRef { sender: reply_sender, seq: reply_seq as u64 });
        let mut out = [0u8; MAX_META];
        let mut b = Buf::new(&mut out);
        let encoded = {
            let g = self.inner.borrow();
            let kind = match kind {
                1 => FileKind::Photo,
                2 => FileKind::Voice,
                _ => FileKind::File,
            };
            let (width, height) = (dims as u16, (dims >> 16) as u16);
            core::str::from_utf8(&g.text[..(len as usize).min(MAX_TEXT)]).is_ok_and(|name| FileMeta { size, kind, width, height, name }.encode(&mut b).is_ok())
        };
        if !encoded {
            return -(ErrorCode::MessageTooLarge.code() as f64);
        }
        result_f64(room::fan_out(&self.inner, |s, at, now, _t, mut k| s.send_file(now, at, b.as_slice(), reply, &mut k)).map(|q| q as f64))
    }

    /// Loads file `seq` of member `sender` from byte `off` on: FILE_DATA events until it is
    /// complete, over reconnects too. Returns 0 or -error code.
    pub fn file_fetch(&self, sender: u8, seq: f64, size: u32, off: u32) -> f64 {
        self.file_link(sender, |s, now, mut k| s.fetch(now, seq as u64, size, off, &mut k))
    }

    pub fn file_cancel(&self, sender: u8, seq: f64) {
        self.file_link(sender, |s, _, _| {
            s.cancel_fetch(seq as u64);
            Ok(())
        });
    }

    /// Answers FILE_GET of `member`: at most 16,000 bytes from `off` of our file `seq`. The one
    /// copy goes straight into the frame, which is encrypted in place (§11.6).
    /// Refused with E_BACKPRESSURE while much is waiting for the network: try again a little later.
    pub fn file_data(&self, member: u8, seq: f64, off: u32, data: &js_sys::Uint8Array) -> f64 {
        {
            let g = self.inner.borrow();
            let queued = g.by_member(member).map_or(0, |i| g.links[i].queued());
            if queued > FILE_QUEUE {
                return -(ErrorCode::Backpressure.code() as f64);
            }
        }
        self.file_link(member, |s, now, mut k| s.send_file_data(now, seq as u64, off, data.length() as usize, |out| data.copy_to(out), &mut k))
    }

    /// Answers FILE_GET of `member`: our file `seq` is not there any more.
    pub fn file_gone(&self, member: u8, seq: f64) -> f64 {
        self.file_link(member, |s, now, mut k| s.send_file_gone(now, seq as u64, &mut k))
    }

    /// Whether member `member` is somebody we know: a saved contact, or its safety code was
    /// confirmed. Photos of others are not loaded unasked.
    pub fn knows(&self, member: u8) -> bool {
        let g = self.inner.borrow();
        g.by_member(member).is_some_and(|i| {
            let s = &g.links[i].sess;
            s.sas_confirmed() || g.saved.as_ref().is_some_and(|v| v.contacts.get(&s.remote()).is_some())
        })
    }

    /// 1:1 chats: whether the peer's version takes files.
    pub fn takes_files(&self) -> bool {
        let g = self.inner.borrow();
        g.room.is_some() || g.links.first().is_none_or(|l| l.sess.takes_files())
    }

    /// The content of file `seq` of member `sender` is on screen, or will never come: its
    /// self-destruct countdown starts.
    pub fn file_shown(&self, sender: u8, seq: f64) {
        self.file_link(sender, |s, now, _| {
            s.file_shown(now, seq as u64);
            Ok(())
        });
        if let Some(r) = self.inner.borrow_mut().room.as_mut() {
            r.release_timer(MsgRef { sender, seq: seq as u64 }, now_ms());
        }
    }

    /// Edits our message `seq` with `len` bytes at `text_ptr()`. Returns 0 or -error code.
    pub fn edit(&self, seq: f64, len: u32) -> f64 {
        let len = (len as usize).min(MAX_TEXT);
        result_f64(room::each(&self.inner, |s, now, text, mut k| s.edit(now, seq as u64, &text[..len], &mut k)).map(|()| 0.0))
    }

    /// Deletes a message: ours for everyone; someone else's for me only, or for everyone by the
    /// room owner (moderation). Returns 0 or -error code.
    pub fn delete(&self, sender: u8, seq: f64) -> f64 {
        let msg = MsgRef { sender, seq: seq as u64 };
        result_f64(room::each(&self.inner, |s, now, _t, mut k| s.delete(now, msg, &mut k)).map(|()| 0.0))
    }

    /// Sets the chat's self-destruct timer (1:1: either person; room: the owner).
    /// Returns the notice's chat_seq or -error code.
    pub fn set_ttl(&self, ttl_s: u32) -> f64 {
        let r = room::fan_out(&self.inner, |s, at, now, _t, mut k| s.set_ttl(now, at, ttl_s, &mut k));
        if r.is_ok() {
            room::set_ttl(&mut self.inner.borrow_mut(), ttl_s);
        }
        result_f64(r.map(|q| q as f64))
    }

    /// Reacts to `(sender, seq)` with the emoji written at `text_ptr()` (`len` = 0 removes our
    /// reaction). Returns 0 or -error code.
    pub fn react(&self, sender: u8, seq: f64, len: u32) -> f64 {
        let len = (len as usize).min(MAX_TEXT);
        let msg = MsgRef { sender, seq: seq as u64 };
        result_f64(room::each(&self.inner, |s, now, text, mut k| s.react(now, msg, &text[..len], &mut k)).map(|()| 0.0))
    }

    /// The user has seen the 1:1 peer's messages up to `seq`.
    pub fn mark_read(&self, seq: f64) {
        let mut g = self.inner.borrow_mut();
        if let Some(i) = g.primary().filter(|_| g.room.is_none()) {
            let now = now_ms();
            on_link!(g, i, |s, k, _t| s.mark_read(now, seq as u64, &mut k));
        }
    }

    /// Message `seq` of member `sender` was on screen, so its self-destruct countdown starts
    /// (§11.7, C-2). Nothing is sent. For rooms, and for messages from before the peer of a 1:1
    /// chat restarted; otherwise `mark_read` does this.
    pub fn seen(&self, sender: u8, seq: f64) {
        let mut g = self.inner.borrow_mut();
        let now = now_ms();
        if let Some(i) = g.by_member(sender) {
            g.links[i].sess.mark_shown(now, seq as u64);
        }
        if let Some(r) = g.room.as_mut() {
            r.start_timer(MsgRef { sender, seq: seq as u64 }, now);
        }
    }

    pub fn typing(&self, active: bool) {
        let mut g = self.inner.borrow_mut();
        if let Some(i) = g.primary().filter(|_| g.room.is_none()) {
            let now = now_ms();
            on_link!(g, i, |s, k, _t| s.typing(now, active, &mut k));
        }
    }

    /// A word to the page of the 1:1 peer: record INTRO (§37: an introduction) or, to a saved contact
    /// only, WAKE (§30: where our devices can be woken), MAIL (§34: letters for someone who is away)
    /// or RING (§35: calls without a code).
    pub fn send_note(&self, kind: u8, body: &[u8]) -> u32 {
        let mut g = self.inner.borrow_mut();
        let r = match g.primary().filter(|_| g.room.is_none()) {
            Some(i) if kind == rtype::INTRO || g.saved.as_ref().is_some_and(|s| s.contacts.get(&g.links[i].sess.remote()).is_some()) => {
                let now = now_ms();
                on_link!(g, i, |s, k, _t| s.send_note(now, kind, body, &mut k))
            }
            _ => Err(ErrorCode::NotAContact),
        };
        drop(g);
        status(r)
    }

    /// Whether the person in the selected chat can be introduced to somebody (§37): a connected 1:1
    /// chat, and a version that knows it.
    pub fn can_introduce(&self) -> bool {
        let g = self.inner.borrow();
        g.room.is_none() && g.primary().map(|i| &g.links[i].sess).is_some_and(|s| s.state() == State::Connected && s.takes_intros())
    }

    /// Whether the selected chat can have a call now (§32): 1 yes, 0 no (not a connected direct 1:1
    /// chat), 2 the peer's version knows none.
    pub fn can_call(&self) -> u32 {
        let g = self.inner.borrow();
        match g.primary().filter(|_| g.room.is_none()).map(|i| &g.links[i]) {
            Some(l) if l.rtc.is_some() && l.sess.state() == State::Connected => 2 - u32::from(l.sess.takes_calls()),
            _ => 0,
        }
    }

    /// Sends the page's bytes about a call to the peer of the selected chat (§32).
    pub fn send_call(&self, body: &[u8]) -> u32 {
        let mut g = self.inner.borrow_mut();
        let r = match g.primary().filter(|i| g.room.is_none() && g.links[*i].rtc.is_some()) {
            Some(i) => {
                let now = now_ms();
                on_link!(g, i, |s, k, _t| s.send_call(now, body, &mut k))
            }
            None => Err(ErrorCode::NotPermitted),
        };
        drop(g);
        status(r)
    }

    /// The user's own relay server (§9.6): `turn:`/`turns:host[:port][?transport=tcp]` with its name
    /// and password; an empty `url` = none. Used by links started from now on. False if it cannot be
    /// right (then nothing changes).
    pub fn set_relay(&self, url: &str, user: &str, pass: &str) -> bool {
        let r = rtc::Relay::new(url, user, pass);
        let ok = r.is_some() || url.is_empty();
        if ok {
            self.inner.borrow_mut().relay = r;
        }
        ok
    }

    /// The STUN servers in use, one per line.
    pub fn stun(&self) -> String {
        self.inner.borrow().stun.join("\n")
    }

    /// Who runs the push service at `host`: empty if it is none we know (§30).
    pub fn push_service(&self, host: &str) -> String {
        ephem_proto::wake::push_service(host).unwrap_or_default().to_owned()
    }

    /// In-band ICE restart (§13 T1) of every connected link: diagnostics button, or the network
    /// changed (`online`, `navigator.connection` change).
    pub fn restart_ice(&self) {
        let ids: Vec<u32> = {
            let g = self.inner.borrow();
            g.links.iter().chain(g.parked.iter().flat_map(|c| c.links.iter())).map(|l| l.id).collect()
        };
        for id in ids {
            rtc::restart(self.inner.clone(), id);
        }
    }

    /// Diagnostics (§18) of the 1:1 chat or of the link to the room owner (else the first link).
    pub fn diag(&self) -> String {
        let g = self.inner.borrow();
        let Some(i) = g.primary().or((!g.links.is_empty()).then_some(0)) else { return String::new() };
        let l = &g.links[i];
        let d = l.sess.diag(now_ms());
        let secs = d.rekey_in_ms / 1000;
        let mut out = format!(
            "app RTT {} · X25519 + ML-KEM-768 (post-quantum) · key change {}, next in {}:{:02} · pending {}",
            if d.app_rtt_ms > 0 { format!("{} ms", d.app_rtt_ms) } else { "n/a".into() },
            d.rekeys,
            secs / 60,
            secs % 60,
            d.pending
        );
        if let Some(r) = l.rtc.as_ref() {
            out.push('\n');
            out.push_str(&r.describe());
        }
        out
    }

    /// Timer (JS calls it every second). `hidden` = `document.hidden`, carried in PING.
    pub fn tick(&self, hidden: bool) {
        let (ids, n) = self.inner.borrow().chat_ids();
        for &c in &ids[..n] {
            {
                let mut g = self.inner.borrow_mut();
                if !g.focus(c) {
                    continue;
                }
                let now = now_ms();
                for i in 0..g.links.len() {
                    on_link!(g, i, |s, k, _t| s.tick(now, hidden, &mut k));
                }
                #[cfg(feature = "tor")]
                g.reap_unconfirmed(now);
            }
            rtc::check_paths(&self.inner);
            rtc::knock(&self.inner);
            #[cfg(feature = "tor")]
            {
                self.redial_lapsed();
                tor::tick(&self.inner);
            }
            #[cfg(not(feature = "tor"))]
            continued::tick(&self.inner);
            room::tick(&self.inner);
        }
    }

    /// Drops network paths without leaving, as a network change would. Diagnostics ("Simulate
    /// network loss"): the 1:1 chat's path (both sides then go through T3), or in a room the
    /// member's direct links to the other members (they come back by T2 through the owner).
    pub fn drop_path(&self) {
        let mut g = self.inner.borrow_mut();
        let member = g.room.as_ref().is_some_and(|r| !r.owner);
        let now = now_ms();
        for i in 0..g.links.len() {
            if (member && g.links[i].via_owner) || (!member && Some(i) == g.primary()) {
                let _lid = g.new_path(i);
                on_link!(g, i, |s, k, _t| s.path_lost(now, ErrorCode::IceFailed, &mut k));
                // Tor: the side that dialled dials again (§28.5); the other side waits.
                #[cfg(feature = "tor")]
                if g.links[i].sess.role() == ephem_core::Role::Answerer {
                    tor::dial(&self.inner, _lid, true);
                }
            }
        }
    }

    /// Leaves the selected chat or room (a member first tells the owner; GOODBYE on every
    /// link), wipes its session keys and messages. The chat is gone afterwards.
    pub fn close(&self) {
        room::leave(&self.inner);
        let mut g = self.inner.borrow_mut();
        // A card request closed without being accepted was declined.
        if g.links.first().is_some_and(|l| l.peer.card) {
            g.card_quiet_until = now_ms() + CARD_QUIET_MS;
        }
        g.reset();
    }

    /// The user says the safety codes differ: the peer is told that reason, then the chat is left
    /// as by [`Self::close`].
    pub fn reject_sas(&self) {
        {
            let mut g = self.inner.borrow_mut();
            if !g.links.is_empty() {
                on_link!(g, 0, |s, k, _t| s.abort(ErrorCode::SasRejected, &mut k));
            }
        }
        self.close();
    }

    /// Leaves every chat (the tab closes).
    pub fn close_all(&self) {
        let (ids, n) = self.inner.borrow().chat_ids();
        for &c in &ids[..n] {
            if self.select(c) {
                self.close();
            }
        }
    }

    // ---- chats (Appendix F.3.2) ----

    /// Selects chat `id` for the calls that follow (call it right before them, in the same
    /// task: network events may load another chat in between). False if there is no such chat.
    pub fn select(&self, id: u8) -> bool {
        self.inner.borrow_mut().focus(id)
    }

    /// The id of the selected chat: after a call that starts a conversation (invite, answer,
    /// room, contact dial), the new chat's.
    pub fn chat(&self) -> u8 {
        self.inner.borrow().chat
    }

    /// How many chats the tab holds (at most [`MAX_CHATS`]).
    pub fn chat_count(&self) -> u32 {
        let g = self.inner.borrow();
        (g.parked.len() + usize::from(!g.empty())) as u32
    }

    /// 1:1 chat or link to the room owner: 0 none, 1 gathering, 2 awaiting answer,
    /// 3 connecting, 4 connected, 5 closed, 6 suspended. A room owner: 4.
    pub fn state(&self) -> u8 {
        let g = self.inner.borrow();
        let Some(i) = g.primary() else { return if g.room.is_some() { 4 } else { 0 } };
        match g.links[i].sess.state() {
            State::Gathering => 1,
            State::AwaitingAnswer => 2,
            State::Connecting => 3,
            State::Connected => 4,
            State::Closed => 5,
            State::Suspended => 6,
        }
    }

    /// The chat's self-destruct timer in seconds (0 = off).
    pub fn chat_ttl(&self) -> u32 {
        room::ttl(&self.inner.borrow())
    }

    /// Our role: 0 owner, 1 member, 2 observer (1:1: member).
    pub fn my_role(&self) -> u8 {
        self.inner.borrow().room.as_ref().map_or(RoomRole::Member, |r| r.role) as u8
    }
}

#[cfg(feature = "tor")]
impl App {
    /// Links of the loaded chat that we dialled and whose session gave up the path although the
    /// stream is still there (the handshake hung or failed, C-9, P-1): dial again on a new one.
    /// (A stream that ended is redialled by its reader.)
    fn redial_lapsed(&self) {
        let mut ids = Vec::new();
        {
            let mut g = self.inner.borrow_mut();
            for i in 0..g.links.len() {
                let l = &g.links[i];
                if l.tor.is_some() && l.sess.role() == ephem_core::Role::Answerer && l.sess.state() == State::Suspended {
                    ids.push(g.new_path(i));
                }
            }
        }
        for id in ids {
            tor::dial(&self.inner, id, true);
        }
    }
}

impl Default for App {
    fn default() -> Self {
        Self::new()
    }
}

/// Accepts `https://…/#i=CODE`, `#a=`, `#r=`, `#q=`, `i=CODE`, or `CODE`.
fn extract_payload(s: &str) -> &str {
    let s = s.trim();
    let s = s.rsplit_once('#').map_or(s, |(_, f)| f);
    for k in ["i=", "a=", "r=", "q=", "t=", "k="] {
        if let Some(rest) = s.strip_prefix(k) {
            return rest;
        }
    }
    s
}

fn decode_text(text: &str) -> Option<([u8; MAX_CODE_LEN], usize)> {
    let mut bin = [0u8; MAX_CODE_LEN];
    let n = b64url::decode(extract_payload(text).as_bytes(), &mut bin).ok()?;
    Some((bin, n))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn own_relay_server() {
        let ok = |u: &str| rtc::Relay::new(u, "me", "secret").is_some();
        assert!(ok("turn:relay.example") && ok("turn:192.0.2.1:3478?transport=udp") && ok("turns:[2001:db8::1]:443?transport=tcp"));
        assert!(!ok("stun:relay.example") && !ok("turn:") && !ok("turn:?transport=tcp") && !ok("turn:a b") && !ok("turn:a?transport=tls"));
        assert!(rtc::Relay::new("turn:relay.example", "", "secret").is_none() && rtc::Relay::new("turn:relay.example", "me", "").is_none());
    }

    #[test]
    fn own_stun_servers() {
        assert_eq!(rtc::parse_stun("").unwrap().len(), rtc::STUN.len(), "empty: the defaults");
        assert_eq!(rtc::parse_stun(" stun:a.example:3478,\nstun:[2001:db8::1]:3478 ").unwrap(), ["stun:a.example:3478", "stun:[2001:db8::1]:3478"]);
        assert!(rtc::parse_stun("turn:relay.example:3478").is_none(), "a relay has a field of its own");
        assert!(rtc::parse_stun("stun:a stun:b stun:c stun:d stun:e").is_none(), "at most 4");
        assert!(rtc::parse_stun("stun:a?transport=tcp").is_none());
        assert!(rtc::parse_stun("stun:").is_none());
    }

    /// A chat with one waiting link (a hosted Tor session: pure core, no browser).
    fn chat_with_link(g: &mut Inner) -> (u8, u32) {
        let c = g.fresh().unwrap();
        let (inv, room) = ([1; 16], [2; 16]);
        let s = Session::tor_host(g.identity(), inv, room, 2_000_000_000, g.settings());
        (c, g.add_link(1, s, false))
    }

    #[test]
    fn chats_park_load_and_recycle() {
        let app = App::new();
        let mut g = app.inner.borrow_mut();
        assert!(g.empty() && g.chat_ids().1 == 1);
        let (a, la) = chat_with_link(&mut g);
        let (b, lb) = chat_with_link(&mut g);
        assert_ne!(a, b);
        assert_eq!((g.chat, g.meta[meta::CHAT]), (b, b), "the new chat is loaded and stamped");
        // A link id loads its chat; the other one is parked, untouched.
        let i = g.find(la).unwrap();
        assert_eq!((g.chat, g.links[i].id, g.meta[meta::CHAT]), (a, la, a));
        assert_eq!(g.parked.len(), 1);
        assert!(g.focus(b) && g.links[0].id == lb);
        assert!(!g.focus(200), "no such chat");
        // Closing a chat empties it (`reset` without the browser clock); switching away returns
        // its shell to the spares.
        g.links.clear();
        assert!(g.empty());
        let spares = g.spare.len();
        assert!(g.focus(a));
        assert_eq!((g.spare.len(), g.parked.len()), (spares + 1, 0));
        assert!(!g.focus(b), "a closed chat is gone");
        assert!(g.find(lb).is_none());
    }

    /// C-5: a card dial takes a chat only while few requests wait and enough chats stay free.
    #[test]
    fn card_dials_are_limited() {
        let app = App::new();
        let mut g = app.inner.borrow_mut();
        assert!(g.takes_card_dials(1));
        for n in 1..=MAX_CARD_REQUESTS {
            chat_with_link(&mut g);
            g.links[0].peer.card = true;
            assert_eq!(g.takes_card_dials(1), n < MAX_CARD_REQUESTS);
        }
        // Accepted: the next one may ask. After a decline nobody may, for a while.
        g.links[0].peer.card = false;
        assert!(g.takes_card_dials(1));
        g.card_quiet_until = CARD_QUIET_MS;
        assert!(!g.takes_card_dials(CARD_QUIET_MS - 1) && g.takes_card_dials(CARD_QUIET_MS));
        // The last free chats are the user's.
        while MAX_CHATS - (g.parked.len() + 1) > CARD_LEAVES_FREE {
            assert!(g.takes_card_dials(CARD_QUIET_MS));
            chat_with_link(&mut g);
        }
        assert!(!g.takes_card_dials(CARD_QUIET_MS));
    }

    /// C-1: a contact's unconfirmed dials are counted across chats.
    #[test]
    fn unconfirmed_dials_are_counted() {
        let app = App::new();
        let mut g = app.inner.borrow_mut();
        for n in 1..=MAX_UNCONFIRMED {
            chat_with_link(&mut g);
            g.links[0].peer.unseen = true;
            assert_eq!(!g.unconfirmed_dialers().is_empty(), n == MAX_UNCONFIRMED);
        }
        assert!(!g.busy(), "the user cannot close chats the page does not show");
    }

    /// UID-26: an open room keeps the identity, even before anybody joined, on screen or not.
    #[test]
    fn a_room_keeps_the_identity() {
        let app = App::new();
        let mut g = app.inner.borrow_mut();
        assert!(!g.busy());
        let r = room::Room::owned([1; 16], g.identity());
        g.room = Some(r);
        assert!(g.busy());
        chat_with_link(&mut g);
        g.links.clear();
        assert!(g.room.is_none() && g.busy(), "parked");
    }

    #[test]
    fn at_most_max_chats() {
        let app = App::new();
        let mut g = app.inner.borrow_mut();
        let mut ids = Vec::new();
        for _ in 0..MAX_CHATS {
            ids.push(chat_with_link(&mut g).0);
        }
        ids.sort_unstable();
        ids.dedup();
        assert_eq!(ids.len(), MAX_CHATS, "distinct ids");
        assert_eq!(g.fresh(), Err(ErrorCode::TooManyChats));
        // An empty loaded chat is reused (under a new id) even when full.
        g.links.clear();
        let old = g.chat;
        let reused = g.fresh().unwrap();
        assert_ne!(reused, old);
        assert_eq!(g.chat_ids().1, MAX_CHATS);
    }

    #[test]
    fn payload_forms() {
        assert_eq!(super::extract_payload("https://x.io/ephem/app/#i=AbC"), "AbC");
        assert_eq!(super::extract_payload("#a=Z-_"), "Z-_");
        assert_eq!(super::extract_payload(" #r=Q \n"), "Q");
        assert_eq!(super::extract_payload("Qwe"), "Qwe");
    }
}
