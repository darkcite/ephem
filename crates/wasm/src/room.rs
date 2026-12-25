// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright 2026 Anton (darkcite)
//! Room layer of the adapter (§14): the owner-signed state, admissions, introductions and T2.
//!
//! Every member keeps one pairwise link per other member (full mesh, ≤ 15 links). The owner
//! admits whoever answers one of its GROUP invites, assigns the member index and role, and signs
//! the room state; members verify it with the owner's signing key from the owner link's HELLO.
//! Members introduce themselves to each other through the owner: the invite / answer codes of
//! a member-to-member link are sealed to the other member's static key (§14.4) and relayed on the
//! owner links as ROOM_SIGNAL, so the owner learns neither the candidates nor the keys of the
//! new link. Of every pair of members, the one with the greater `PeerId` offers (introductions
//! and T2 resumes alike), so both never offer at once.
//!
//! Tor mode (§28.7): the same model over Tor streams. The codes are TOR_INVITEs: the offering
//! member hosts (its onion is in the sealed invite) and the other one dials it; nothing is
//! answered, and a lost member link is redialled by its dialler instead of T2.
//!
//! Setup path only (joins, removals, reconnects): allocations here are acceptable. Sending a
//! message costs one indirect call per link ([`fan_out`], [`each`]), not a per-frame cost.

use crate::{Inner, PENDING, Shared, emit, emit_err, ev, ids, now_ms, on_link, rtc};
#[cfg(feature = "tor")]
use crate::tor;
use ephem_core::messages::Timer;
use ephem_core::room::{OWNER_IDX, RoomRole, RoomState, seal_context, signal_decode, signal_encode};
use ephem_core::{Event, MsgRef, Privacy, RoomLink, Session, Settings, State};
use ephem_crypto::{Identity, seal};
#[cfg(feature = "tor")]
use ephem_crypto::PeerId;
use ephem_proto::ErrorCode;
use ephem_proto::code::{Code, Kind, flags};
use ephem_proto::frame::rtype;

/// Inbox marker (not a record type): the peer's HELLO arrived on this link.
pub(crate) const HELLO: u8 = 0;
/// Validity of an introduction invite: it may wait for the user's "connect" confirmation.
const INTRO_TTL_S: u32 = 300;
/// Validity of a T2 resume invite (relayed at once); when it lapses the link is retried.
const T2_TTL_S: u32 = 60;
/// Between automatic T2 attempts of one link, and after an introduction found no direct path.
const RETRY_MS: u64 = 15_000;
/// Invites (introduction or T2) taken from one member (P-2; each costs a key exchange and a new
/// connection): one per this time on average, up to [`INTRO_BURST`] at once. An honest member
/// sends a T2 invite as soon as a link is lost, even right after its introduction, and an invite
/// we ignored would leave it waiting for [`T2_TTL_S`].
const INTRO_EVERY_MS: u64 = 5_000;
const INTRO_BURST: u64 = 3;
/// Self-destruct timers kept from links that ended (ours and the peer's at their caps, twice).
const ORPHANS_CAP: usize = 1024;

pub(crate) type Sink<'a> = dyn FnMut(Event<'_>) + 'a;

pub(crate) struct Room {
    /// The owner's authoritative state, or the last one a member verified (`None`: not joined).
    state: Option<RoomState>,
    /// Our member index ([`PENDING`] until the first state).
    pub(crate) me: u8,
    pub(crate) owner: bool,
    pub(crate) role: RoomRole,
    /// Our last room message sequence number, the same on every link (§14.3).
    seq: u64,
    /// Owner: the room's self-destruct timer.
    ttl: u32,
    /// Member: the user agreed to connect directly to the other members (§29.2).
    confirmed: bool,
    /// Invites of members that arrived before the confirmation: (member, code).
    deferred: Vec<(u8, Vec<u8>)>,
    /// What we remember of the other members, by index (an index can be any number below 255,
    /// C-7, so this is a list; at most one entry per member of the state).
    notes: Vec<Note>,
    /// Self-destruct timers of links that ended: their messages stay on screen (C-2).
    orphans: Vec<Timer>,
}

/// A member's introductions.
#[derive(Copy, Clone, Default)]
struct Note {
    idx: u8,
    /// No introduction before this time (ms) after one failed.
    retry_at: u64,
    /// The last introduction found no direct path.
    no_path: bool,
    /// When the invites taken from this member are used up at the allowed rate (P-2).
    intro_until: u64,
}

impl Room {
    pub(crate) fn owned(room_id: [u8; 16], id: &Identity) -> Self {
        Self { state: Some(RoomState::new(room_id, id)), me: OWNER_IDX, owner: true, role: RoomRole::Owner, confirmed: true, ..Self::blank() }
    }

    /// A member's side before the first state. Over Tor nobody sees anyone's IP address, so
    /// there is nothing to confirm before meeting the other members (§29.2).
    pub(crate) fn joining(observer: bool) -> Self {
        Self { role: if observer { RoomRole::Observer } else { RoomRole::Member }, confirmed: cfg!(feature = "tor"), ..Self::blank() }
    }

    /// The post-quantum key the signed state names for `peer` (§31).
    pub(crate) fn pin_of(&self, peer: &ephem_crypto::PeerId) -> Option<[u8; 32]> {
        self.state.as_ref()?.by_peer(peer)?.pq
    }

    /// The key the signed state names for member `idx`.
    #[cfg(feature = "tor")]
    pub(crate) fn member_key(&self, idx: u8) -> Option<PeerId> {
        self.state.as_ref()?.member(idx).map(|m| m.peer)
    }

    fn blank() -> Self {
        Self {
            state: None,
            me: PENDING,
            owner: false,
            role: RoomRole::Member,
            seq: 0,
            ttl: 0,
            confirmed: false,
            deferred: Vec::new(),
            notes: Vec::new(),
            orphans: Vec::new(),
        }
    }

    fn note(&self, idx: u8) -> Note {
        self.notes.iter().find(|n| n.idx == idx).copied().unwrap_or(Note { idx, ..Note::default() })
    }

    fn note_mut(&mut self, idx: u8) -> &mut Note {
        let i = self.notes.iter().position(|n| n.idx == idx).unwrap_or_else(|| {
            self.notes.push(Note { idx, ..Note::default() });
            self.notes.len() - 1
        });
        &mut self.notes[i]
    }

    /// Whether to take an invite of member `from` now (P-2), and records that we did.
    fn take_intro(&mut self, from: u8, now: u64) -> bool {
        let n = self.note_mut(from);
        let until = n.intro_until.max(now) + INTRO_EVERY_MS;
        let ok = until <= now + INTRO_BURST * INTRO_EVERY_MS;
        if ok {
            n.intro_until = until;
        }
        ok
    }

    /// Link `s` ends: its timers go on here. Ours that never started are dropped: no copy of the
    /// message reached that member, and the other links have their own timer for it.
    pub(crate) fn adopt_timers(&mut self, s: &Session) {
        let (own, peer) = s.timers();
        self.orphans.extend(own.iter().filter(|t| t.deadline_ms != 0).chain(peer));
        // Over the cap the oldest go at once: better early than never.
        let n = self.orphans.len().saturating_sub(ORPHANS_CAP);
        self.orphans[..n].iter_mut().for_each(|t| t.deadline_ms = 1);
    }

    /// Message `m` was on screen (its link may have ended since it came).
    pub(crate) fn start_timer(&mut self, m: MsgRef, now: u64) {
        self.orphans.iter_mut().filter(|t| t.msg == m).for_each(|t| t.start(now));
    }

    /// The content of file `m` was on screen, or will never come (its link may have ended).
    pub(crate) fn release_timer(&mut self, m: MsgRef, now: u64) {
        self.orphans.iter_mut().filter(|t| t.msg == m && t.held).for_each(|t| t.release(now));
    }

    #[inline]
    fn version(&self) -> u32 {
        self.state.as_ref().map_or(0, |s| s.version)
    }
}

/// The offering session of a new room link: a direct invite, or in the Tor build a TOR_INVITE
/// to our onion (§28.7).
fn host_session(g: &Inner, inv: [u8; 16], room_id: [u8; 16], expires: u32, privacy: Privacy, drop_ipv6: bool) -> Session {
    #[cfg(feature = "tor")]
    let _ = (privacy, drop_ipv6);
    #[cfg(feature = "tor")]
    {
        let mut s = Session::tor_host(g.identity(), inv, room_id, expires, room_settings(g));
        crate::tor::lead_here(g, &mut s);
        s
    }
    #[cfg(not(feature = "tor"))]
    Session::offerer(g.identity(), inv, room_id, expires, privacy, drop_ipv6, room_settings(g))
}

/// The joining session from another member's code (the kind of this build).
fn join_session(g: &Inner, code: &[u8], privacy: Privacy, drop_ipv6: bool) -> Result<Session, ErrorCode> {
    #[cfg(feature = "tor")]
    let _ = (privacy, drop_ipv6);
    #[cfg(feature = "tor")]
    return Session::tor_dialer(g.identity(), code, now_s(), room_settings(g), false);
    #[cfg(not(feature = "tor"))]
    Session::answerer(g.identity(), code, now_s(), privacy, drop_ipv6, room_settings(g), false)
}

/// Starts the offering side of link `id`: an RTCPeerConnection and its code, or over Tor the
/// link's TOR_INVITE (shown, or sealed to the member).
pub(crate) fn start_offer(inner: &Shared, id: u32, privacy: Privacy) {
    #[cfg(feature = "tor")]
    {
        let _ = privacy;
        tor::offer(inner, id);
    }
    #[cfg(not(feature = "tor"))]
    rtc::start(inner.clone(), id, privacy, rtc::Step::Offer);
}

/// Starts the answering side of link `id`: over Tor, dialling the inviter's onion.
fn start_answer(inner: &Shared, id: u32, privacy: Privacy) {
    #[cfg(feature = "tor")]
    {
        let _ = privacy;
        tor::dial(inner, id, false);
    }
    #[cfg(not(feature = "tor"))]
    rtc::start(inner.clone(), id, privacy, rtc::Step::Answer);
}

/// Room links carry no read receipts and no typing notices (§11.7).
pub(crate) fn room_settings(g: &Inner) -> Settings {
    Settings { read_receipts: false, typing: false, ..g.settings() }
}

#[inline]
fn now_s() -> u32 {
    (now_ms() / 1000) as u32
}

/// ROOM event (num = state version) so the UI re-reads the member list.
pub(crate) fn emit_state(g: &Inner) {
    emit(ev::ROOM, g.room.as_ref().map_or(0, |r| r.version()) as f64, &[]);
}

/// Aborts link `i` with `e` and removes it.
fn drop_link(g: &mut Inner, i: usize, e: ErrorCode) {
    on_link!(g, i, |s, k, _t| s.abort(e, &mut k));
    g.remove_link(i);
}

// ---- owner ----

/// Owner: a GROUP invite for one more member or observer. Earlier invites nobody answered are
/// withdrawn (the UI shows one code at a time).
pub(crate) fn invite(inner: &Shared, observer: bool, ttl_s: u32) -> Result<(u32, Privacy), ErrorCode> {
    let mut g = inner.borrow_mut();
    let room_id = match g.room.as_ref() {
        Some(Room { owner: true, state: Some(st), .. }) if !st.full() => st.room_id,
        Some(Room { owner: true, .. }) => return Err(ErrorCode::RoomFull),
        _ => return Err(ErrorCode::NotOwner),
    };
    while let Some(i) = g.links.iter().position(|l| l.member == PENDING && matches!(l.sess.state(), State::Gathering | State::AwaitingAnswer)) {
        g.close_link(i);
    }
    let (inv, _) = ids();
    let (privacy, drop_ipv6) = g.privacy();
    let mut s = host_session(&g, inv, room_id, now_s() + ttl_s.clamp(60, 1800), privacy, drop_ipv6);
    s.add_flags(flags::GROUP | if observer { flags::OBSERVER } else { 0 });
    Ok((g.add_link(PENDING, s, false), privacy))
}

/// Owner: the peer of a pending link sent HELLO (so its signing key is known): admit it with
/// the role its invite asked for, then send everyone the new state.
fn admit(g: &mut Inner, id: u32) {
    let Some(i) = g.find(id) else { return };
    if g.links[i].member != PENDING {
        // A member is back on a new path: the state may have been lost with the old one.
        g.links[i].synced = 0;
        return sync(g);
    }
    let (peer, sign_pk, pq, observer) = {
        let s = &g.links[i].sess;
        (s.remote(), s.peer_sign_pk(), s.peer_pq(), s.code_flags() & flags::OBSERVER != 0)
    };
    // One link per identity: a second tab of a member is refused.
    if g.links.iter().any(|l| l.member != PENDING && l.sess.remote() == peer && l.sess.state() != State::Closed) {
        drop_link(g, i, ErrorCode::DuplicateSession);
        return;
    }
    let role = if observer { RoomRole::Observer } else { RoomRole::Member };
    let Some(r) = g.room.as_mut() else { return };
    let Some(st) = r.state.as_mut() else { return };
    let admitted = st.admit(peer, sign_pk, pq, role);
    let (base, ttl) = (r.seq, r.ttl);
    let idx = match admitted {
        Ok(idx) => idx,
        Err(e) => {
            drop_link(g, i, e);
            return;
        }
    };
    let l = &mut g.links[i];
    l.member = idx;
    l.sess.set_room(RoomLink { me: OWNER_IDX, peer: idx, my_role: RoomRole::Owner, peer_role: role });
    l.sess.set_seq_base(base);
    sync(g);
    if ttl != 0 {
        // The newcomer learns the room's timer (a gap in our sequence on the other links).
        let r = g.room.as_mut().expect("room");
        r.seq += 1;
        let (at, now) = (r.seq, now_ms());
        let _ = on_link!(g, i, |s, k, _t| s.set_ttl(now, Some(at), ttl, &mut k));
    }
}

/// Owner: sends the current signed state to every connected member that has not got it yet.
fn sync(g: &mut Inner) {
    let (signed, version) = match g.room.as_ref() {
        Some(Room { owner: true, state: Some(st), .. }) => (st.sign(g.identity()), st.version),
        _ => return,
    };
    let now = now_ms();
    let mut sent = false;
    for i in 0..g.links.len() {
        let l = &g.links[i];
        if l.member == PENDING || l.synced >= version || l.sess.state() != State::Connected {
            continue;
        }
        if on_link!(g, i, |s, k, _t| s.send_room(now, rtype::ROOM_STATE, signed.body(s.peer_pq().is_some()), &mut k)).is_ok() {
            g.links[i].synced = version;
            sent = true;
        }
    }
    if sent {
        emit_state(g);
    }
}

/// Owner: removes member `idx` (it is sent the state without itself, then GOODBYE).
pub(crate) fn remove(inner: &Shared, idx: u8) -> Result<(), ErrorCode> {
    let mut g = inner.borrow_mut();
    remove_member(&mut g, idx)?;
    emit_state(&g);
    Ok(())
}

fn remove_member(g: &mut Inner, idx: u8) -> Result<(), ErrorCode> {
    let Inner { room, id, .. } = &mut *g;
    let Some(Room { owner: true, state: Some(st), .. }) = room.as_mut() else { return Err(ErrorCode::NotOwner) };
    st.remove(idx)?;
    let signed = st.sign(id);
    if let Some(i) = g.by_member(idx) {
        let now = now_ms();
        let _ = on_link!(g, i, |s, k, _t| s.send_room(now, rtype::ROOM_STATE, signed.body(s.peer_pq().is_some()), &mut k));
        g.close_link(i);
    }
    sync(g);
    Ok(())
}

/// Owner: a ROOM_SIGNAL from the member on link `i`, forwarded unread to its addressee.
fn forward(g: &mut Inner, i: usize, body: &[u8]) {
    let Some((from, to, _)) = signal_decode(body) else { return };
    if from != g.links[i].member || from == PENDING || to == OWNER_IDX {
        return;
    }
    if let Some(j) = g.by_member(to) {
        let now = now_ms();
        let _ = on_link!(g, j, |s, k, _t| s.send_room(now, rtype::ROOM_SIGNAL, body, &mut k));
    }
}

// ---- member ----

/// Member: the user agreed to connect directly to the other members (§29.2).
pub(crate) fn confirm(inner: &Shared) {
    let deferred = {
        let mut g = inner.borrow_mut();
        let Some(r) = g.room.as_mut().filter(|r| !r.owner) else { return };
        r.confirmed = true;
        core::mem::take(&mut r.deferred)
    };
    for (from, code) in deferred {
        accept_invite(inner, from, &code);
    }
    connect_members(inner);
}

/// Member: a new state from the owner (verified against the owner link's HELLO key).
fn on_state(inner: &Shared, o: usize, body: &[u8]) {
    let mut g = inner.borrow_mut();
    let (owner_peer, owner_pk, owner_pq, room_id) = {
        let s = &g.links[o].sess;
        (s.remote(), s.peer_sign_pk(), s.peer_pq(), s.room_id())
    };
    let st = match RoomState::verify(body, &owner_peer, &owner_pk, owner_pq.as_ref()) {
        Ok(st) if st.room_id == room_id => st,
        Ok(_) => return closed(g, ErrorCode::InvalidRoom),
        Err(e) => return closed(g, e),
    };
    let Some(r) = g.room.as_ref() else { return };
    if st.version <= r.version() {
        return;
    }
    let first = r.state.is_none();
    let Some(me) = st.by_peer(&g.identity().peer_id()).copied() else {
        // Not (or no longer) in the room: removed by the owner.
        return closed(g, ErrorCode::NotPermitted);
    };
    if first {
        g.links[o].sess.set_room(RoomLink { me: me.idx, peer: OWNER_IDX, my_role: me.role, peer_role: RoomRole::Owner });
    }
    // Links to members who left (or whose index now names someone else) end.
    while let Some(i) = g.links.iter().position(|l| l.member != OWNER_IDX && st.member(l.member).is_none_or(|m| m.peer != l.sess.remote())) {
        g.close_link(i);
    }
    let r = g.room.as_mut().expect("room");
    r.me = me.idx;
    r.role = me.role;
    r.notes.retain(|n| st.member(n.idx).is_some());
    r.deferred.retain(|(f, _)| st.member(*f).is_some());
    r.state = Some(st);
    emit_state(&g);
    drop(g);
    connect_members(inner);
}

/// The room ended for us (`e`): everything is closed.
fn closed(mut g: core::cell::RefMut<'_, Inner>, e: ErrorCode) {
    g.reset();
    drop(g);
    emit_err(ev::ROOM_CLOSED, e);
}

/// Member: opens the links we initiate (greater `PeerId`) to members we have no link to.
fn connect_members(inner: &Shared) {
    let mut started: Vec<(u32, Privacy)> = Vec::new();
    {
        let mut g = inner.borrow_mut();
        let Some(o) = g.by_member(OWNER_IDX).filter(|o| g.links[*o].sess.state() == State::Connected) else { return };
        let privacy = g.links[o].sess.privacy();
        let (_, drop_ipv6) = g.privacy();
        let now = now_ms();
        let Some(Room { state: Some(st), confirmed: true, me, role, seq, .. }) = g.room.as_ref() else { return };
        let (me, role, seq, room_id) = (*me, *role, *seq, st.room_id);
        let mine = g.identity().peer_id();
        let r = g.room.as_ref().expect("room");
        let targets: Vec<(u8, RoomRole)> = st
            .members
            .iter()
            .filter(|m| m.idx != OWNER_IDX && m.idx != me && m.peer < mine && now >= r.note(m.idx).retry_at)
            .map(|m| (m.idx, m.role))
            .collect();
        for (idx, peer_role) in targets {
            if g.by_member(idx).is_some() {
                continue;
            }
            let (inv, _) = ids();
            let mut s = host_session(&g, inv, room_id, now_s() + INTRO_TTL_S, privacy, drop_ipv6);
            s.set_room(RoomLink { me, peer: idx, my_role: role, peer_role });
            s.set_seq_base(seq);
            started.push((g.add_link(idx, s, true), privacy));
        }
    }
    for (id, privacy) in started {
        start_offer(inner, id, privacy);
    }
}

/// Member: sends the code of member link `id` sealed to that member, through the owner (§14.4).
pub(crate) fn relay_code(inner: &Shared, id: u32, code: &[u8]) -> Result<(), ErrorCode> {
    let mut g = inner.borrow_mut();
    let i = g.find(id).ok_or(ErrorCode::NotPermitted)?;
    let to = g.links[i].member;
    let Some(Room { state: Some(st), me, .. }) = g.room.as_ref() else { return Err(ErrorCode::InvalidRoom) };
    let peer = st.member(to).ok_or(ErrorCode::InvalidRoom)?.peer;
    let sealed = seal::seal(g.identity(), &peer, &seal_context(&st.room_id, *me, to), code);
    let body = signal_encode(*me, to, &sealed);
    let o = g.by_member(OWNER_IDX).ok_or(ErrorCode::PeerOffline)?;
    let now = now_ms();
    on_link!(g, o, |s, k, _t| s.send_room(now, rtype::ROOM_SIGNAL, &body, &mut k))
}

/// Member: a sealed code from member `from`, relayed by the owner.
fn on_signal(inner: &Shared, body: &[u8]) {
    let (from, code) = {
        let g = inner.borrow();
        let Some((from, to, boxed)) = signal_decode(body) else { return };
        let Some(Room { state: Some(st), me, .. }) = g.room.as_ref() else { return };
        let Some(m) = st.member(from).filter(|_| to == *me && from != *me && from != OWNER_IDX) else { return };
        let Some(code) = seal::open(g.identity(), &m.peer, &seal_context(&st.room_id, from, to), boxed) else { return };
        // The code must come from the key the signed state names for that member.
        match Code::decode(&code) {
            Ok(c) if c.static_pk == m.peer.0 => (from, code),
            _ => return,
        }
    };
    let Ok(c) = Code::decode(&code) else { return };
    // Modes never mix (§28.2): a Tor room carries only Tor invites, a direct room none.
    if (c.kind == Kind::TorInvite) != cfg!(feature = "tor") {
        return;
    }
    if matches!(c.kind, Kind::Invite | Kind::TorInvite | Kind::ResumeInvite) && !inner.borrow_mut().room.as_mut().is_some_and(|r| r.take_intro(from, now_ms())) {
        return;
    }
    match c.kind {
        Kind::Invite | Kind::TorInvite => {
            let mut g = inner.borrow_mut();
            let Some(r) = g.room.as_mut() else { return };
            if !r.confirmed {
                r.deferred.retain(|(f, _)| *f != from);
                r.deferred.push((from, code));
                return;
            }
            drop(g);
            accept_invite(inner, from, &code);
        }
        Kind::Answer | Kind::ResumeAnswer => {
            let id = {
                let mut g = inner.borrow_mut();
                let Some(i) = g.by_member(from).filter(|i| g.links[*i].via_owner && g.links[*i].sess.invite_id() == c.invite_id) else { return };
                let now = now_s();
                let crate::Inner { id, links, .. } = &mut *g;
                if links[i].sess.apply_answer(id, &code, now, false).is_err() {
                    return;
                }
                links[i].id
            };
            rtc::apply_answer(inner.clone(), id);
        }
        Kind::ResumeInvite => {
            let (id, privacy) = {
                let mut g = inner.borrow_mut();
                let Some(i) = g.by_member(from).filter(|i| g.links[*i].via_owner) else { return };
                let now = now_s();
                let crate::Inner { id, links, .. } = &mut *g;
                if links[i].sess.accept_resume(id, &code, now).is_err() {
                    return;
                }
                let privacy = links[i].sess.privacy();
                (g.new_path(i), privacy)
            };
            rtc::start(inner.clone(), id, privacy, rtc::Step::Answer);
        }
    }
}

/// Member: answers member `from`'s introduction (replacing an older link to it).
fn accept_invite(inner: &Shared, from: u8, code: &[u8]) {
    let (id, privacy) = {
        let mut g = inner.borrow_mut();
        let Some(Room { state: Some(st), me, role, seq, .. }) = g.room.as_ref() else { return };
        let Some(m) = st.member(from).copied() else { return };
        let (me, role, seq, room_id) = (*me, *role, *seq, st.room_id);
        let Some(o) = g.by_member(OWNER_IDX) else { return };
        let privacy = g.links[o].sess.privacy();
        let (_, drop_ipv6) = g.privacy();
        let mut s = match join_session(&g, code, privacy, drop_ipv6) {
            Ok(s) if s.room_id() == room_id && s.code_flags() & flags::GROUP != 0 => s,
            _ => return,
        };
        s.set_room(RoomLink { me, peer: from, my_role: role, peer_role: m.role });
        s.set_seq_base(seq);
        if let Some(i) = g.by_member(from) {
            g.close_link(i);
        }
        let privacy = s.privacy();
        (g.add_link(from, s, true), privacy)
    };
    start_answer(inner, id, privacy);
}

/// Member leaving: tells the owner first (the GOODBYEs follow when the links close).
pub(crate) fn leave(inner: &Shared) {
    let mut g = inner.borrow_mut();
    if g.room.as_ref().is_some_and(|r| !r.owner)
        && let Some(o) = g.by_member(OWNER_IDX)
    {
        let now = now_ms();
        let _ = on_link!(g, o, |s, k, _t| s.send_room(now, rtype::ROOM_LEAVE, &[], &mut k));
    }
}

// ---- both ----

/// Handles the room records and HELLOs collected during the last core calls.
pub(crate) fn drain(inner: &Shared) {
    loop {
        let (id, rt, body, i, member, owner) = {
            let mut g = inner.borrow_mut();
            if g.inbox.is_empty() {
                return;
            }
            let (id, rt, body) = g.inbox.remove(0);
            let Some(owner) = g.room.as_ref().map(|r| r.owner) else {
                if crate::swap_onions(&mut g, id, rt) {
                    drop(g);
                    crate::emit(crate::ev::CARD, 4.0, &[]);
                }
                continue;
            };
            let Some(i) = g.find(id) else { continue };
            let member = g.links[i].member;
            (id, rt, body, i, member, owner)
        };
        match (rt, owner) {
            (HELLO, true) => admit(&mut inner.borrow_mut(), id),
            (rtype::ROOM_SIGNAL, true) => forward(&mut inner.borrow_mut(), i, &body),
            (rtype::ROOM_LEAVE, true) if member != PENDING => {
                let mut g = inner.borrow_mut();
                let _ = remove_member(&mut g, member);
                emit_state(&g);
            }
            (rtype::ROOM_STATE, false) if member == OWNER_IDX => on_state(inner, i, &body),
            (rtype::ROOM_SIGNAL, false) if member == OWNER_IDX => on_signal(inner, &body),
            (HELLO, false) => emit_state(&inner.borrow()),
            _ => {}
        }
    }
}

/// Every second: closed links are reaped, the owner re-sends the state to members that missed
/// it, members retry introductions and resume suspended member links (T2).
pub(crate) fn tick(inner: &Shared) {
    let mut resumed: Vec<(u32, Privacy)> = Vec::new();
    {
        let mut g = inner.borrow_mut();
        let Some(owner) = g.room.as_ref().map(|r| r.owner) else { return };
        let now = now_ms();
        let mut changed = false;
        while let Some(i) = g.links.iter().position(|l| l.sess.state() == State::Closed) {
            let (member, connected) = (g.links[i].member, g.links[i].sess.ever_connected());
            g.remove_link(i);
            changed = true;
            if owner {
                if member != PENDING {
                    let _ = remove_member(&mut g, member);
                }
            } else if member == OWNER_IDX {
                return closed(g, ErrorCode::RoomDisposed);
            } else if let Some(r) = g.room.as_mut() {
                // An introduction that never connected: no direct path to that member (§14.4).
                let n = r.note_mut(member);
                n.no_path = !connected;
                n.retry_at = now + RETRY_MS;
            }
        }
        expire_orphans(&mut g, now);
        if owner {
            sync(&mut g);
        } else {
            let owner_up = g.by_member(OWNER_IDX).is_some_and(|o| g.links[o].sess.state() == State::Connected);
            let mine = g.identity().peer_id();
            for i in 0..g.links.len() {
                let l = &g.links[i];
                // Over Tor the dialler redials by itself (§28.5): no T2.
                if !owner_up || !l.via_owner || l.sess.tor() || l.sess.state() != State::Suspended || l.sess.remote() > mine || now < l.t2_at + RETRY_MS {
                    continue;
                }
                let (inv, _) = ids();
                g.links[i].t2_at = now;
                if g.links[i].sess.resume_invite(inv, now_s() + T2_TTL_S).is_ok() {
                    let privacy = g.links[i].sess.privacy();
                    resumed.push((g.new_path(i), privacy));
                }
            }
        }
        if changed {
            emit_state(&g);
        }
    }
    for (id, privacy) in resumed {
        rtc::start(inner.clone(), id, privacy, rtc::Step::Offer);
    }
    connect_members(inner);
}

/// Expires the timers of ended links, as `Session::tick` does for the live ones.
fn expire_orphans(g: &mut Inner, now: u64) {
    let Inner { room: Some(r), meta, .. } = &mut *g else { return };
    r.orphans.retain(|t| {
        let due = t.deadline_ms != 0 && t.deadline_ms <= now;
        if due {
            meta[crate::meta::SENDER] = t.msg.sender;
            emit(ev::EXPIRED, t.msg.seq as f64, &[]);
        }
        !due
    });
}

/// Sends one room message on every link with the same sequence number (§14.3); in a 1:1 chat on
/// the one link. Returns the sequence number. A room member alone (or with every link down)
/// still gets a number: the message is shown locally, and links that come back resend.
///
/// A member whose ring is full (too many of our messages unconfirmed) misses the message; the
/// page is told when that begins and when it ends (MISSED, C-11).
pub(crate) fn fan_out(inner: &Shared, mut f: impl FnMut(&mut Session, Option<u64>, u64, &[u8], &mut Sink<'_>) -> Result<u64, ErrorCode>) -> Result<u64, ErrorCode> {
    let mut g = inner.borrow_mut();
    let now = now_ms();
    let Some(r) = g.room.as_ref() else {
        if g.links.is_empty() {
            return Err(ErrorCode::PeerOffline);
        }
        return on_link!(g, 0, |s, k, text| f(s, None, now, &text[..], &mut k));
    };
    if r.me == PENDING || r.role == RoomRole::Observer {
        return Err(ErrorCode::NotPermitted);
    }
    let seq = r.seq + 1;
    let ttl = ttl(&g);
    let mut res = Ok(seq);
    let mut any = false;
    let mut full = 0u32; // links whose ring is full, by position (at most MAX_MEMBERS)
    for i in 0..g.links.len() {
        let l = &mut g.links[i];
        if l.member == PENDING || !l.sess.ever_connected() || l.sess.state() == State::Closed {
            continue;
        }
        l.sess.apply_ttl(ttl);
        match on_link!(g, i, |s, k, text| f(s, Some(seq), now, &text[..], &mut k)) {
            Ok(_) => {
                any = true;
                missed(&mut g, i, false);
            }
            Err(e) => {
                full |= u32::from(e == ErrorCode::Backpressure) << i;
                res = Err(e);
            }
        }
    }
    if any || res.is_ok() {
        (0..g.links.len()).filter(|i| full >> i & 1 != 0).for_each(|i| missed(&mut g, i, true));
        g.room.as_mut().expect("room").seq = seq;
        return Ok(seq);
    }
    res
}

/// Counts a room message link `i` did not take (`miss`), or ends the count: MISSED (C-11).
fn missed(g: &mut Inner, i: usize, miss: bool) {
    let l = &mut g.links[i];
    let n = l.missed;
    l.missed = if miss { n.saturating_add(1) } else { 0 };
    if miss == (n == 0) {
        g.meta[crate::meta::MEMBER] = g.links[i].member;
        emit(ev::MISSED, n as f64, &[]);
    }
}

/// Applies `f` on every link of the chat (an edit, delete or reaction reaches every member; if
/// some member's queue is full, the page is told with an ERROR event, C-11).
pub(crate) fn each(inner: &Shared, mut f: impl FnMut(&mut Session, u64, &[u8], &mut Sink<'_>) -> Result<(), ErrorCode>) -> Result<(), ErrorCode> {
    let mut g = inner.borrow_mut();
    let now = now_ms();
    if g.room.is_none() {
        if g.links.is_empty() {
            return Err(ErrorCode::PeerOffline);
        }
        return on_link!(g, 0, |s, k, text| f(s, now, &text[..], &mut k));
    }
    let mut res = Ok(());
    let mut any = false;
    for i in 0..g.links.len() {
        let s = &g.links[i].sess;
        if g.links[i].member == PENDING || !s.ever_connected() || s.state() == State::Closed {
            continue;
        }
        match on_link!(g, i, |s, k, text| f(s, now, &text[..], &mut k)) {
            Ok(()) => any = true,
            Err(e) => res = Err(e),
        }
    }
    if any && res == Err(ErrorCode::Backpressure) {
        emit_err(ev::ERROR, ErrorCode::Backpressure);
    }
    if any { Ok(()) } else { res }
}

/// Owner: records the room timer after a successful [`fan_out`] of the setting.
pub(crate) fn set_ttl(g: &mut Inner, ttl_s: u32) {
    if let Some(r) = g.room.as_mut().filter(|r| r.owner) {
        r.ttl = ttl_s;
    }
}

/// The chat's self-destruct timer: the owner's setting, as the owner link reports it to members.
pub(crate) fn ttl(g: &Inner) -> u32 {
    match g.room.as_ref() {
        Some(r) if r.owner => r.ttl,
        Some(_) => g.by_member(OWNER_IDX).map_or(0, |o| g.links[o].sess.chat_ttl()),
        None => g.links.first().map_or(0, |l| l.sess.chat_ttl()),
    }
}

/// One line per member: `idx \t role \t handle \t link \t nick \t sas`; link is `me`,
/// `connected`, `connecting`, `suspended`, `no-path` or `none`.
pub(crate) fn members(g: &Inner) -> String {
    let Some(r) = g.room.as_ref() else { return String::new() };
    let Room { state: Some(st), me, .. } = r else { return String::new() };
    let mut out = String::new();
    for m in &st.members {
        let link = g.by_member(m.idx).map(|i| &g.links[i]);
        let status = match link.map(|l| l.sess.state()) {
            _ if m.idx == *me => "me",
            Some(State::Connected) => "connected",
            Some(State::Suspended) => "suspended",
            Some(State::Closed) | None if r.note(m.idx).no_path => "no-path",
            Some(State::Closed) | None => "none",
            Some(_) => "connecting",
        };
        let nick = if m.idx == *me { g.settings().nick().to_vec() } else { link.map(|l| l.peer.nick.clone()).unwrap_or_default() };
        let sas = link.map_or(0, |l| l.peer.sas);
        out.push_str(&format!(
            "{}\t{}\t{}\t{}\t{}\t{}\n",
            m.idx,
            m.role as u8,
            String::from_utf8_lossy(&m.peer.handle()),
            status,
            String::from_utf8_lossy(&nick),
            sas
        ));
    }
    out
}

/// `my_idx \t my_role \t owner(0/1) \t version \t confirmed(0/1)`, or empty outside a room.
pub(crate) fn info(g: &Inner) -> String {
    g.room
        .as_ref()
        .map(|r| format!("{}\t{}\t{}\t{}\t{}", r.me, r.role as u8, r.owner as u8, r.version(), r.confirmed as u8))
        .unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;

    /// P-2: an invite every 5 s from one member after a short burst; the others are not held up.
    /// High indices are fine (C-7).
    #[test]
    fn introductions_are_rate_limited() {
        let mut r = Room::joining(false);
        assert_eq!((0..100).filter(|_| r.take_intro(254, 1_000)).count(), INTRO_BURST as usize);
        assert!(!r.take_intro(254, 1_000 + INTRO_EVERY_MS - 1));
        assert!(r.take_intro(3, 1_001));
        assert!(r.take_intro(254, 1_000 + INTRO_EVERY_MS) && !r.take_intro(254, 1_000 + INTRO_EVERY_MS));
        assert_eq!(r.notes.len(), 2);
    }
}
