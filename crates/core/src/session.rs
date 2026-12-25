// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright 2026 Anton (darkcite)
//! One 1:1 chat (§12) over a sequence of network paths.
//!
//! - A **path** is one RTCPeerConnection: codes → Noise KK → transport. It is disposable (P5).
//! - The **chat** (peer key, `chat_seq` counters, pending ring, timers) survives paths: after
//!   a path is lost the chat is SUSPENDED, and a T3 resume code starts a new path that rebinds
//!   with the same static keys, continues `chat_seq` and resends what was not ACKed (§13).
//!
//! All buffers are fixed and allocated when the chat starts (setup path). The connected path
//! does not allocate; the only setup-time heap use is snow's handshake state and the pending ring.

use crate::messages::{MsgRef, Ops, Pending, TTL_CHOICES, Timer, Timers};
use crate::room::{NO_INDEX, RoomRole};
use ephem_crypto::noise::{Commitment, Ephemeral, HS_MSG1_LEN, HS_MSG2_LEN, Handshake, IK_CONTACT_PAYLOAD_LEN, IK_PAYLOAD_LEN, MAX_HS_MSG_LEN, Transport};
use ephem_crypto::pq::{self, ANSWER_LEN, Fresh, Offer};
use ephem_proto::code::COMMIT_LEN;
use ephem_crypto::sas::{SAS_COMMIT_LEN, Sas, SasNonce};
use ephem_crypto::{Identity, PeerId};
use ephem_proto::ErrorCode;
use ephem_proto::buf::{Buf, Rd};
use ephem_proto::candidate::{CandidateBin, Tag};
use ephem_proto::code::{Code, IceParams, Kind, MAX_CANDIDATES, MAX_CODE_LEN, flags};
use ephem_proto::file::{FILE_CHUNK, FileKind, FileMeta, MAX_FILE};
use ephem_proto::frame::{self, FrameType, HEADER_LEN, Header, MAX_CALL, MAX_FRAME, MAX_NOTE, MAX_TEXT, Records, TAG_LEN, rflags, rtype};
use ephem_proto::sdp::{self, MAX_SDP_LEN};
use ephem_pqsig::{PK_LEN, Pin, SIG_LEN};

/// Idle interval after which a PING is sent (§12).
pub const PING_IDLE_MS: u64 = 15_000;
/// Silence after which the link is DEGRADED (§12, E8: 120 s, not 30 s).
pub const DEGRADED_AFTER_MS: u64 = 120_000;
/// SUSPENDED grace before the chat is closed (§12).
pub const SUSPEND_GRACE_MS: u64 = 600_000;
/// Ratchet period (§10.1): 10 minutes or 2^20 frames (both directions), whichever comes first.
pub const REKEY_MS: u64 = 600_000;
pub const REKEY_FRAMES: u64 = 1 << 20;
/// A handshake that has not finished this long after its channel opened counts as a lost path
/// (C-9): the dialer dials again instead of showing "connecting" for ever. Dialling time (Tor)
/// is not included.
pub const HANDSHAKE_MS: u64 = 30_000;
/// How often a Tor dialer repeats its first handshake over a new stream before it gives up (C-8).
pub const FIRST_RETRIES: u8 = 3;
/// A direct chat that goes on through Tor waits this long for the other person (§13.5): both have
/// to choose it, and a first start of Tor can take minutes.
pub const CONTINUE_WAIT_MS: u64 = 900_000;
/// How long the search for a direct path may take once both sides have the codes. Chromium gives up
/// after 15 s.
const SEEK_MS: u64 = 45_000;
/// Then the side that answered is offered Tor, while it goes on searching.
const SEEK_SLOW_MS: u64 = 20_000;
/// A contact host with messages the peer has not got starts to call it after this long: a dialer
/// that is still there redials within a minute.
pub const CALL_BACK_MS: u64 = 60_000;
/// How often a contact dialer takes the peer's own call instead (both call at once): at most
/// [`YIELDS`] per [`YIELD_WINDOW_MS`], the limit of unconfirmed dials in `tor_accept`'s rule 3.
pub const YIELDS: u8 = 2;
pub const YIELD_WINDOW_MS: u64 = 60_000;
/// Answerer-side expiry tolerance for clock skew (§8.6).
pub const SKEW_S: u32 = 120;
/// READ is coalesced to at most one per second; TYPING refreshed every 3 s, cleared after 6 s.
pub const READ_EVERY_MS: u64 = 1_000;
pub const TYPING_EVERY_MS: u64 = 3_000;
pub const TYPING_CLEAR_MS: u64 = 6_000;
/// The most bytes [`Session::send_device`] takes at a time.
pub const MAX_DEVICE: usize = ephem_proto::file::FILE_CHUNK;
/// Noise prologue of a contact's Tor dial (§28.4), instead of the invite bytes.
pub const CONTACT_PROLOGUE: &[u8] = b"p2pchat/contact";
/// Largest plaintext that fits one frame.
pub const MAX_PLAIN: usize = MAX_FRAME - HEADER_LEN - TAG_LEN;
/// Identity transfer (§7.6): chunk size and the largest key file accepted.
pub const IDENTITY_CHUNK: usize = 12 * 1024;
pub const MAX_IDENTITY: usize = 72 * 1024;
/// Files we load at a time on one link, and how much of each we ask for ahead (§11.8). What was
/// asked for is in flight before anything written later, so through Tor it is less.
pub const MAX_FETCHES: usize = 2;
pub const FILE_WINDOW: u32 = 512 * 1024;
pub const FILE_WINDOW_TOR: u32 = 128 * 1024;
/// What a peer that cannot take files gets instead: this, around the file's name.
const NO_FILES: [&str; 2] = ["📎 ", "\n(A photo or file. Your Ephem is too old to receive it: reload it and tap Update.)"];
/// Reaction emoji: 1..=32 UTF-8 bytes (one grapheme, checked by the UI) (§11.7).
pub const MAX_REACTION: usize = 32;
/// Nickname sent in HELLO (§7.3 body, §11.2).
pub const MAX_NICK: usize = 32;
/// Largest handshake frame.
const HS_FRAME_MAX: usize = HEADER_LEN + MAX_HS_MSG_LEN;

/// HELLO capability bits (§11.4).
pub mod caps {
    pub const RESUME: u32 = 1 << 1;
    /// The sender sends read receipts (its privacy setting, reciprocal).
    pub const READ: u32 = 1 << 3;
    /// The sender sends typing notifications (reciprocal).
    pub const TYPING: u32 = 1 << 4;
    /// The sender received the peer's code with the in-app scanner (SAS policy, §10.4).
    pub const SCANNED: u32 = 1 << 8;
    /// The sender takes files (§11.8).
    pub const FILES: u32 = 1 << 9;
    /// The sender knows voice messages; another peer that takes files gets a plain file.
    pub const VOICE: u32 = 1 << 10;
    /// The sender knows calls (§32).
    pub const CALLS: u32 = 1 << 11;
    /// The sender can be introduced to somebody (§37).
    pub const INTROS: u32 = 1 << 12;
}

#[derive(Copy, Clone, Debug, PartialEq, Eq)]
pub enum Role {
    Offerer,
    Answerer,
}

#[derive(Copy, Clone, Debug, PartialEq, Eq)]
pub enum State {
    /// Waiting for the local description of the current path.
    Gathering,
    /// Offerer: code shown, waiting for the answer.
    AwaitingAnswer,
    /// Both codes known: ICE/DTLS, then the Noise handshake.
    Connecting,
    Connected,
    /// Path lost after the chat was connected; resume with a T3 code (§13).
    Suspended,
    Closed,
}

/// Candidate privacy mode (§9.4).
#[derive(Copy, Clone, Debug, PartialEq, Eq)]
pub enum Privacy {
    LanOnly,
    Default,
    MaxConnectivity,
}

impl Privacy {
    pub fn from_u8(v: u8) -> Self {
        match v {
            0 => Self::LanOnly,
            2 => Self::MaxConnectivity,
            _ => Self::Default,
        }
    }

    #[inline]
    pub fn keeps(self, c: &CandidateBin, drop_ipv6: bool) -> bool {
        if drop_ipv6 && c.tag.is_v6() {
            return false;
        }
        match self {
            Self::LanOnly => c.tag == Tag::HostMdns,
            Self::Default => !c.tag.is_raw_host(),
            Self::MaxConnectivity => true,
        }
    }

    /// Whether to hand one of the **peer's** candidates to the browser. The browser sends
    /// connectivity checks from our own sockets to every remote candidate, so a mode that hides
    /// our address must also drop the peer's candidates it would reach from that address
    /// (security audit F-02): LAN only keeps mDNS names and private or link-local raw hosts; Drop
    /// IPv6 drops every IPv6 candidate.
    #[inline]
    pub fn keeps_remote(self, c: &CandidateBin, drop_ipv6: bool) -> bool {
        if drop_ipv6 && c.tag.is_v6() {
            return false;
        }
        match self {
            Self::LanOnly => c.tag == Tag::HostMdns || c.is_private(),
            Self::Default | Self::MaxConnectivity => true,
        }
    }

    /// `ice` with only the remote candidates this mode keeps.
    fn filter_remote(self, ice: &IceParams, drop_ipv6: bool) -> IceParams {
        let mut out = IceParams { n_cand: 0, cands: [CandidateBin::ZERO; ephem_proto::code::MAX_CANDIDATES], ..*ice };
        for c in ice.candidates() {
            if self.keeps_remote(c, drop_ipv6) {
                out.push(*c);
            }
        }
        out
    }
}

/// Per-chat settings. Read receipts and typing are reciprocal (§11.7): off = neither sent nor
/// shown. `nick` is our nickname (saved identities, §7.3), sent in HELLO.
#[derive(Copy, Clone, Debug, PartialEq, Eq)]
pub struct Settings {
    pub read_receipts: bool,
    pub typing: bool,
    pub nick: [u8; MAX_NICK],
    pub nick_len: u8,
}

impl Settings {
    #[inline]
    pub fn nick(&self) -> &[u8] {
        &self.nick[..self.nick_len as usize]
    }

    /// Sets the nickname; longer than 32 bytes or not UTF-8 is refused.
    pub fn set_nick(&mut self, nick: &[u8]) -> bool {
        if nick.len() > MAX_NICK || !ephem_proto::card::valid_nick(nick) {
            return false;
        }
        self.nick = [0; MAX_NICK];
        self.nick[..nick.len()].copy_from_slice(nick);
        self.nick_len = nick.len() as u8;
        true
    }
}

impl Default for Settings {
    fn default() -> Self {
        Self { read_receipts: true, typing: true, nick: [0; MAX_NICK], nick_len: 0 }
    }
}

/// This link's place in a room (§14): member indices and roles, fixed by the owner-signed state.
#[derive(Copy, Clone, Debug, PartialEq, Eq)]
pub struct RoomLink {
    pub me: u8,
    pub peer: u8,
    pub my_role: RoomRole,
    pub peer_role: RoomRole,
}

/// Diagnostics of the current path (§18).
#[derive(Copy, Clone, Debug, Default, PartialEq, Eq)]
pub struct Diag {
    /// Last PING→PONG round trip, ms (0 = none yet).
    pub app_rtt_ms: u32,
    /// Ratchet steps done in this chat.
    pub rekeys: u32,
    /// Time until the next scheduled ratchet step, ms.
    pub rekey_in_ms: u64,
    /// Our messages not acknowledged yet.
    pub pending: u64,
}

/// Output of the core. Slices borrow either the session's TX buffer or the caller's RX frame.
#[derive(Debug, PartialEq, Eq)]
pub enum Event<'a> {
    /// Transmit this frame on the DataChannel.
    Send(&'a [u8]),
    /// Noise handshake done. `resumed` = a later path of the same chat (no new SAS check needed:
    /// the static keys are the ones already pinned). `sas` is the code of the chat's **first**
    /// handshake, also on a later path: whoever can make the path drop must not get a new code
    /// to try (C-1, C-6). A Tor host emits this only with the dialer's verified HELLO.
    Connected { sas: Sas, peer: PeerId, resumed: bool },
    /// After `Connected { resumed: true }`: the peer is the same key but a new session (its tab
    /// was reloaded, C-4). It has none of the earlier messages and numbers its own from 1 again;
    /// its earlier messages are now known by `seq + RESTART_SHIFT`.
    PeerRestarted,
    /// Peer HELLO. `sas_optional` = both codes were scanned in person (§10.4); never for an
    /// identity transfer. `sign_pk` is the peer's Ed25519 key (stored with a contact).
    Hello { nick: &'a [u8], sas_optional: bool, sign_pk: [u8; 32] },
    /// Incoming chat message (UTF-8 validated); `msg.sender` is the peer's member index.
    Chat { msg: MsgRef, text: &'a [u8], ttl_s: u32, reply: Option<MsgRef> },
    /// The peer announced a file (§11.8): load it with [`Session::fetch`].
    File { msg: MsgRef, meta: FileMeta<'a>, ttl_s: u32, reply: Option<MsgRef> },
    /// The peer wants `len` bytes from `off` of our file `seq`: answer with
    /// [`Session::send_file_data`] or [`Session::send_file_gone`]. `len` 0: it has all of it.
    FileGet { seq: u64, off: u32, len: u32 },
    /// The next piece of a file we are loading; pieces come in order, without gaps.
    FileData { seq: u64, off: u32, bytes: &'a [u8] },
    /// A file we were loading is not available any more.
    FileGone { seq: u64 },
    /// Member `by` changed the self-destruct timer (0 = off).
    Setting { ttl_s: u32, by: u8 },
    /// The peer edited its message.
    Edited { msg: MsgRef, text: &'a [u8] },
    /// A message was deleted for everyone.
    Deleted(MsgRef),
    /// Our messages up to `seq` were delivered (cumulative ACK).
    Delivered { seq: u64 },
    /// Our messages up to `seq` were read (cumulative READ).
    Read { seq: u64 },
    /// Self-destruct timer fired: remove the message everywhere.
    Expired(MsgRef),
    /// Member `by` reacted to a message (empty = reaction removed) (§11.7).
    Reaction { msg: MsgRef, emoji: &'a [u8], by: u8 },
    /// A room record (ROOM_STATE, ROOM_SIGNAL, ROOM_LEAVE) for the room layer (§14).
    Room { rtype: u8, body: &'a [u8] },
    /// In-band ICE restart from the peer (§13 T1): render with [`Session::render_signal`].
    SignalOffer(IceParams),
    SignalAnswer(IceParams),
    /// Identity transfer (§7.6): the receiving device confirmed the SAS.
    PeerReady,
    /// Identity transfer: the key file was sent completely.
    IdentitySent,
    /// Identity transfer: the complete encrypted key file (still passphrase-protected).
    IdentityReceived(&'a [u8]),
    PeerTyping(bool),
    /// No traffic for `DEGRADED_AFTER_MS` (§12).
    Degraded,
    /// Traffic resumed after `Degraded`.
    Alive,
    /// Peer reports its tab is hidden / visible (PING flag, §12).
    PeerHidden(bool),
    /// The path is gone; the chat waits for a resume code (§13 T3).
    Suspended,
    /// Direct mode: both codes were exchanged and no path to the peer was found. The chat can go
    /// on through Tor ([`Session::continue_over_tor`]) or be closed.
    NoPath(ErrorCode),
    /// Direct mode, for whoever answered the invite: no path for [`SEEK_SLOW_MS`]. Perhaps the
    /// inviter has not applied the answer yet, so the search goes on; going on through Tor is
    /// possible as after [`Event::NoPath`].
    SlowPath,
    /// The peer told us its onion key ([`Session::contact_onion`]).
    Onion,
    /// The peer told where its devices can be woken (§30).
    Note(u8, &'a [u8]),
    /// What the peer's page says about a call (§32).
    Call(&'a [u8]),
    /// Our other device sent these bytes (§7.7).
    Device(&'a [u8]),
    /// Chat closed: by the peer (GOODBYE), by an error, or by expiry.
    Closed(ErrorCode),
}

/// A file we are loading: `next` = what we have, `asked` = what the peer was asked for.
#[derive(Copy, Clone)]
struct Fetch {
    seq: u64,
    size: u32,
    next: u32,
    asked: u32,
}

pub struct Session {
    // ---- current path ----
    role: Role,
    state: State,
    resume: bool,
    privacy: Privacy,
    drop_ipv6: bool,
    invite_id: [u8; 16],
    expires_at: u32,
    code_flags: u8,
    remote_ice: IceParams,
    /// The peer named a relay server in an ICE restart (§13 T1).
    relay_signalled: bool,
    invite: [u8; MAX_CODE_LEN],
    invite_len: u16,
    answer: [u8; MAX_CODE_LEN],
    answer_len: u16,
    hs: Option<Handshake>,
    /// Responder of the next handshake (answerer, Tor host before its first connection): the
    /// ephemeral key our code committed to (F-01, §10.4).
    my_e: Option<Ephemeral>,
    /// Initiator: the responder's commitment from its code (answer, Tor invite).
    their_commit: Option<[u8; COMMIT_LEN]>,
    tr: Option<Transport>,
    tx: [u8; MAX_FRAME],
    /// HELLO arrived on this path. It is the first record of every path, exactly once.
    hello_rx: bool,
    /// The handshake of this path must be done by then (0 = none is running) (C-9).
    hs_deadline_ms: u64,
    /// Direct mode: when the search for a path began (0 = not searching; set by the first tick),
    /// and whether the user was told that it takes long.
    seek_since_ms: u64,
    seek_slow: bool,
    /// Frames of this path (both directions) when the keys were last changed (§10.1).
    rekey_base: u64,
    /// Ratchet, the path's offerer: our proposal, until the answer arrives.
    offer: Option<Offer>,
    /// Ratchet, the answerer: the new secret, already in our sending key, until the offerer's
    /// REKEY_DONE says that its own sending key has changed too.
    fresh: Option<Fresh>,
    // ---- the chat's first connection ----
    /// The chat's safety code: fixed by its first handshake, never recomputed.
    sas: Option<Sas>,
    /// Contact dialer: the nonce of the current dial, until the host confirmed it (C-1).
    nonce: Option<SasNonce>,
    /// Contact host: the dialer's commitment to its nonce, from message 1 of the current path.
    dial_commit: [u8; SAS_COMMIT_LEN],
    /// Tor host: the hash of the first handshake, until the dialer's first frame proves that it
    /// has message 2.
    first_hh: Option<[u8; 32]>,
    /// Tor, before the first connection (C-8): the frames of messages 1 and 2 as sent. A dialer
    /// that lost the stream repeats message 1 unchanged, and the host answers it with the same
    /// message 2, so the ephemeral key its invite committed to still serves one handshake.
    m1: [u8; HS_FRAME_MAX],
    m1_len: u16,
    m2: [u8; HEADER_LEN + HS_MSG2_LEN],
    first_tries: u8,
    // ---- chat ----
    local: PeerId,
    sign_pk: [u8; 32],
    /// Our post-quantum key, and the one the peer is known by: it proved it here before, or the
    /// page says so ([`Self::expect`]). Then nothing goes out before it has proved it again (§31).
    pq: ephem_pqsig::Key,
    peer_pq: Option<Pin>,
    /// The handshake hash of this path: what both sides' proofs sign.
    hh: [u8; 32],
    remote: PeerId,
    room_id: [u8; 16],
    /// PeerIdx of this side and of the peer: 0/1 by the first path's roles in a 1:1 chat, the
    /// room indices in a room (§11.3).
    me_idx: u8,
    peer_idx: u8,
    room: Option<RoomLink>,
    ever_connected: bool,
    settings: Settings,
    scanned: bool,
    peer_caps: u32,
    pending: Pending,
    /// EDIT and DELETE records the peer has not confirmed (C-3).
    ops: Ops,
    /// Names this session (one tab's life of the chat) in HELLO, so the peer notices a restart.
    session_id: [u8; 8],
    peer_session: Option<[u8; 8]>,
    chat_ttl_s: u32,
    chat_rx: u64,
    own_timers: Timers,
    peer_timers: Timers,
    /// Messages wait for the peer's first HELLO (see `transmit_slot`).
    held_back: bool,
    /// Files of the peer that we are loading.
    fetches: [Option<Fetch>; MAX_FETCHES],
    read_upto: u64,
    read_sent: u64,
    read_sent_ms: u64,
    typing_sent_ms: u64,
    typing_sent: bool,
    peer_typing_until: u64,
    last_rx_ms: u64,
    last_tx_ms: u64,
    rekey_at_ms: u64,
    suspended_at_ms: u64,
    degraded: bool,
    hidden: bool,
    /// Our own tab hidden, as the peer was last told on this connection.
    told_hidden: bool,
    /// The peer's Ed25519 key from HELLO (stored with a contact, §7.5).
    peer_sign_pk: [u8; 32],
    // ---- identity transfer (§7.6) ----
    transfer: bool,
    sas_confirmed: bool,
    peer_ready: bool,
    /// Sender: the key file to send. Receiver: the chunks received so far.
    xfer: Vec<u8>,
    xfer_total: u16,
    xfer_next: u16,
    // ---- diagnostics / renegotiation ----
    app_rtt_ms: u32,
    rekeys: u32,
    /// `o=` version of the next remote description rendered on this path (§13 T1).
    sdp_version: u32,
    // ---- Tor mode (§28.4) ----
    /// This chat runs over Tor streams (Noise IK, one-way invite), not WebRTC.
    tor: bool,
    /// Our onion service key (the host's is in the invite).
    onion_pk: [u8; 32],
    /// The peer's onion service key: from the invite (dialer) or IK message 1 (host).
    peer_onion: [u8; 32],
    /// The same from an ONION record of a direct chat (§7.5).
    contact_onion: Option<[u8; 32]>,
    /// A direct chat that went on through Tor (§13.5).
    continued: bool,
    /// A link between two devices of one person (§7.7), not a chat.
    device: bool,
    /// Direct mode: the channel of the first path opened, so the key our code committed to may
    /// have been used and must not serve a second handshake (F-01).
    opened: bool,
    /// A contact dialer that took the peer's own call and is its host until that handshake is
    /// confirmed: the `invite_id` of our dial, to go back to dialling with.
    yielded: Option<[u8; 16]>,
    yields: u8,
    yield_window_ms: u64,
}

#[inline]
fn session_id(invite_id: &[u8; 16]) -> u64 {
    // SDP `o=` session id must fit in 63 bits.
    let mut b = [0u8; 8];
    b.copy_from_slice(&invite_id[..8]);
    u64::from_le_bytes(b) >> 1
}

/// How an outgoing CHAT is queued: explicit room sequence number, record flags, timer, reply.
#[derive(Copy, Clone)]
struct OutHeader {
    at: Option<u64>,
    rf: u8,
    ttl_s: u32,
    reply: MsgRef,
}

/// Writes records into the TX buffer, pads them (§11.1) and seals in place; returns the frame's
/// length. No allocation.
fn seal_records(tr: &mut Transport, tx: &mut [u8; MAX_FRAME], pad: bool, fill: impl FnOnce(&mut Buf<'_>) -> Result<(), ()>) -> Result<usize, ErrorCode> {
    let plain = &mut tx[HEADER_LEN..HEADER_LEN + MAX_PLAIN];
    let mut b = Buf::new(plain);
    fill(&mut b).map_err(too_large)?;
    let mut n = b.len();
    if pad {
        n = frame::pad(plain, n);
    }
    tr.seal(tx, n)
}

/// Whether it is time for new transport keys (§10.1): 10 minutes, or 2^20 frames since the last
/// change. (Comparing the frame counter itself with a multiple of 2^20 missed it whenever the
/// counter was not exactly there at a tick.)
#[inline]
fn rekey_due(now_ms: u64, at_ms: u64, frames: u64, base: u64) -> bool {
    now_ms >= at_ms || frames - base >= REKEY_FRAMES
}

/// A record that does not fit the frame: only reachable through a caller bug.
#[inline]
fn too_large(_: ()) -> ErrorCode {
    ErrorCode::MessageTooLarge
}

/// What a peer signs to prove its post-quantum key (§31): this connection's handshake and who it
/// is in it, so a proof serves nowhere else and not in the other direction.
const PROOF: &[u8] = b"ephem-identity-proof-v1";

fn proof_message(hh: &[u8; 32], who: &PeerId) -> [u8; 64] {
    let mut m = [0; 64];
    m[..32].copy_from_slice(hh);
    m[32..].copy_from_slice(&who.0);
    m
}

impl Session {
    fn blank(role: Role, id: &Identity, privacy: Privacy, drop_ipv6: bool, settings: Settings) -> Self {
        let mut session_id = [0u8; 8];
        ephem_crypto::random(&mut session_id);
        Self {
            role,
            state: State::Gathering,
            resume: false,
            privacy,
            drop_ipv6,
            invite_id: [0; 16],
            expires_at: 0,
            code_flags: 0,
            remote_ice: IceParams::EMPTY,
            relay_signalled: false,
            invite: [0; MAX_CODE_LEN],
            invite_len: 0,
            answer: [0; MAX_CODE_LEN],
            answer_len: 0,
            hs: None,
            my_e: None,
            their_commit: None,
            tr: None,
            tx: [0; MAX_FRAME],
            hello_rx: false,
            hs_deadline_ms: 0,
            seek_since_ms: 0,
            seek_slow: false,
            rekey_base: 0,
            offer: None,
            fresh: None,
            sas: None,
            nonce: None,
            dial_commit: [0; SAS_COMMIT_LEN],
            first_hh: None,
            m1: [0; HS_FRAME_MAX],
            m1_len: 0,
            m2: [0; HEADER_LEN + HS_MSG2_LEN],
            first_tries: 0,
            local: id.peer_id(),
            sign_pk: id.sign_pk(),
            pq: id.pq().clone(),
            peer_pq: None,
            hh: [0; 32],
            remote: PeerId([0; 32]),
            room_id: [0; 16],
            me_idx: 0,
            peer_idx: 1,
            room: None,
            ever_connected: false,
            settings,
            scanned: false,
            peer_caps: 0,
            pending: Pending::new(),
            ops: Ops::new(),
            session_id,
            peer_session: None,
            chat_ttl_s: 0,
            chat_rx: 0,
            own_timers: Timers::new(),
            peer_timers: Timers::new(),
            held_back: false,
            fetches: [None; MAX_FETCHES],
            read_upto: 0,
            read_sent: 0,
            read_sent_ms: 0,
            typing_sent_ms: 0,
            typing_sent: false,
            peer_typing_until: 0,
            last_rx_ms: 0,
            last_tx_ms: 0,
            rekey_at_ms: 0,
            suspended_at_ms: 0,
            degraded: false,
            hidden: false,
            told_hidden: false,
            peer_sign_pk: [0; 32],
            transfer: false,
            sas_confirmed: false,
            peer_ready: false,
            xfer: Vec::new(),
            xfer_total: 0,
            xfer_next: 0,
            app_rtt_ms: 0,
            rekeys: 0,
            sdp_version: 2,
            tor: false,
            onion_pk: [0; 32],
            peer_onion: [0; 32],
            contact_onion: None,
            continued: false,
            device: false,
            opened: false,
            yielded: None,
            yields: 0,
            yield_window_ms: 0,
        }
    }

    /// Alice: a new chat and its invite. `invite_id` and `room_id` come from the CSPRNG.
    pub fn offerer(id: &Identity, invite_id: [u8; 16], room_id: [u8; 16], expires_at: u32, privacy: Privacy, drop_ipv6: bool, settings: Settings) -> Self {
        let mut s = Self::blank(Role::Offerer, id, privacy, drop_ipv6, settings);
        s.invite_id = invite_id;
        s.room_id = room_id;
        s.expires_at = expires_at;
        s.code_flags = if privacy == Privacy::LanOnly { flags::LAN_ONLY } else { 0 };
        s
    }

    /// New device (§7.6): an invite asking for an identity. This side is the receiver.
    pub fn transfer_receiver(id: &Identity, invite_id: [u8; 16], room_id: [u8; 16], expires_at: u32, privacy: Privacy, drop_ipv6: bool) -> Self {
        let mut s = Self::offerer(id, invite_id, room_id, expires_at, privacy, drop_ipv6, Settings::default());
        s.code_flags |= flags::TRANSFER;
        s.transfer = true;
        s
    }

    /// Bob: a new chat from Alice's invite. `scanned` = the invite came from the in-app scanner.
    pub fn answerer(id: &Identity, invite: &[u8], now_s: u32, privacy: Privacy, drop_ipv6: bool, settings: Settings, scanned: bool) -> Result<Self, ErrorCode> {
        let c = Code::decode(invite)?;
        if c.kind != Kind::Invite {
            return Err(ErrorCode::InvalidInvite);
        }
        Self::check_invite(id, &c, now_s)?;
        // Bob follows Alice's LAN-only request; otherwise his own mode.
        let privacy = if c.flags & flags::LAN_ONLY != 0 { Privacy::LanOnly } else { privacy };
        let mut s = Self::blank(Role::Answerer, id, privacy, drop_ipv6, settings);
        s.remote = PeerId(c.static_pk);
        s.room_id = c.room_id;
        s.scanned = scanned;
        s.transfer = c.flags & flags::TRANSFER != 0;
        s.take_invite(&c, invite);
        Ok(s)
    }

    fn check_invite(id: &Identity, c: &Code, now_s: u32) -> Result<(), ErrorCode> {
        if now_s > c.expires_at.saturating_add(SKEW_S) {
            return Err(ErrorCode::ExpiredInvite);
        }
        if c.static_pk == id.peer_id().0 {
            return Err(ErrorCode::InvalidInvite);
        }
        Ok(())
    }

    fn take_invite(&mut self, c: &Code, raw: &[u8]) {
        self.role = Role::Answerer;
        self.state = State::Gathering;
        self.invite_id = c.invite_id;
        self.expires_at = c.expires_at;
        self.code_flags = c.flags;
        self.remote_ice = self.privacy.filter_remote(&c.ice, self.drop_ipv6);
        self.invite[..raw.len()].copy_from_slice(raw);
        self.invite_len = raw.len() as u16;
        self.answer_len = 0;
    }

    // ---- queries ----

    #[inline(always)]
    pub fn state(&self) -> State {
        self.state
    }

    #[inline(always)]
    pub fn role(&self) -> Role {
        self.role
    }

    #[inline(always)]
    pub fn privacy(&self) -> Privacy {
        self.privacy
    }

    #[inline(always)]
    pub fn remote(&self) -> PeerId {
        self.remote
    }

    #[inline(always)]
    pub fn expires_at(&self) -> u32 {
        self.expires_at
    }

    #[inline(always)]
    pub fn invite_id(&self) -> [u8; 16] {
        self.invite_id
    }

    #[inline(always)]
    pub fn room_id(&self) -> [u8; 16] {
        self.room_id
    }

    /// Makes this link part of a room (§14): fixed member indices and roles; room records are
    /// accepted and roles enforced from now on. Call before the first message.
    pub fn set_room(&mut self, link: RoomLink) {
        debug_assert!(link.me < NO_INDEX && link.peer < NO_INDEX && link.me != link.peer);
        self.me_idx = link.me;
        self.peer_idx = link.peer;
        self.room = Some(link);
        self.code_flags |= flags::GROUP;
        self.encode_tor_invite();
    }

    /// Our next room message on this link continues from `seq` (a link opened mid-room, §14.3).
    pub fn set_seq_base(&mut self, seq: u64) -> bool {
        self.pending.rebase(seq)
    }

    /// Extra invite flags (e.g. `GROUP`, `OBSERVER`) before the offerer builds its code.
    pub fn add_flags(&mut self, f: u8) {
        self.code_flags |= f & flags::KNOWN;
        self.encode_tor_invite();
    }

    #[inline(always)]
    pub fn code_flags(&self) -> u8 {
        self.code_flags
    }

    #[inline(always)]
    pub fn me_idx(&self) -> u8 {
        self.me_idx
    }

    #[inline(always)]
    pub fn peer_idx(&self) -> u8 {
        self.peer_idx
    }

    #[inline(always)]
    pub fn room_link(&self) -> Option<RoomLink> {
        self.room
    }

    #[inline]
    fn peer_observer(&self) -> bool {
        self.room.is_some_and(|r| r.peer_role == RoomRole::Observer)
    }

    #[inline]
    fn me_observer(&self) -> bool {
        self.room.is_some_and(|r| r.my_role == RoomRole::Observer)
    }

    /// This chat is an identity transfer (§7.6), not a conversation.
    #[inline(always)]
    pub fn transfer(&self) -> bool {
        self.transfer
    }

    #[inline(always)]
    pub fn peer_sign_pk(&self) -> [u8; 32] {
        self.peer_sign_pk
    }

    #[inline(always)]
    /// Whether the peer takes files (until its first HELLO: yes, see `transmit_slot`).
    pub fn takes_files(&self) -> bool {
        self.peer_caps == 0 || self.peer_caps & caps::FILES != 0
    }

    pub fn sas_confirmed(&self) -> bool {
        self.sas_confirmed
    }

    pub fn diag(&self, now_ms: u64) -> Diag {
        Diag { app_rtt_ms: self.app_rtt_ms, rekeys: self.rekeys, rekey_in_ms: self.rekey_at_ms.saturating_sub(now_ms), pending: self.pending_count() }
    }

    #[inline(always)]
    pub fn ever_connected(&self) -> bool {
        self.ever_connected
    }

    #[inline(always)]
    pub fn chat_ttl(&self) -> u32 {
        self.chat_ttl_s
    }

    /// Number of our messages not yet acknowledged.
    #[inline(always)]
    pub fn pending_count(&self) -> u64 {
        self.pending.last() - self.pending.acked()
    }

    /// This side's code of the current path, for diagnostics (§29.2).
    pub fn local_code(&self) -> &[u8] {
        match self.role {
            Role::Offerer => &self.invite[..self.invite_len as usize],
            Role::Answerer => &self.answer[..self.answer_len as usize],
        }
    }

    // ---- Tor mode (§28.4) ----

    /// Tor mode, the inviter: a new chat and its one-way invite (TOR_INVITE, kind 5) to our
    /// onion service. There is no answer code: incoming streams go to [`Self::tor_accept`].
    pub fn tor_host(id: &Identity, invite_id: [u8; 16], room_id: [u8; 16], expires_at: u32, settings: Settings) -> Self {
        let mut s = Self::blank(Role::Offerer, id, Privacy::Default, false, settings);
        s.tor = true;
        s.onion_pk = id.onion_pk();
        s.invite_id = invite_id;
        s.room_id = room_id;
        s.expires_at = expires_at;
        s.state = State::AwaitingAnswer;
        s.my_e = Some(Ephemeral::random());
        s.encode_tor_invite();
        s
    }

    /// Tor mode, a contact dials (§28.7): no invite, the peer's keys come from the contact entry.
    /// The prologue is [`CONTACT_PROLOGUE`]. Message 1 carries `card_secret` where an invite
    /// carries its `invite_id`: zero for a contact that knows us (the host accepts only keys in
    /// its contacts), or the secret of the peer's contact card we were added from (§28.4 case 3:
    /// the host accepts any key with its current secret, then asks its user).
    pub fn tor_contact_dialer(id: &Identity, peer: PeerId, peer_onion: [u8; 32], settings: Settings, card_secret: [u8; 16]) -> Self {
        let mut s = Self::contact_blank(Role::Answerer, id, settings);
        s.invite_id = card_secret;
        s.remote = peer;
        s.peer_onion = peer_onion;
        // Messages can be written before the first connection (§13.6), as member 1.
        (s.me_idx, s.peer_idx) = (1, 0);
        s.state = State::Gathering;
        s
    }

    /// Tor mode, the host side of a contact dial: waits for one stream whose message 1 carries
    /// `card_secret` (zero: a contact dial, whose key `allow` of [`Self::tor_accept`] checks;
    /// else our card's secret).
    pub fn tor_contact_host(id: &Identity, settings: Settings, card_secret: [u8; 16]) -> Self {
        let mut s = Self::contact_blank(Role::Offerer, id, settings);
        s.invite_id = card_secret;
        s.state = State::AwaitingAnswer;
        s
    }

    /// A link between two devices of one person (§7.7), the side that dials: `id` is a key made for
    /// this link, `home` and `onion` belong to the other device, `secret` proves that we have the
    /// identity (all three derive from its seed). A contact dial in all but what it carries.
    pub fn device_dialer(id: &Identity, home: PeerId, onion: [u8; 32], secret: [u8; 16]) -> Self {
        let mut s = Self::tor_contact_dialer(id, home, onion, Settings::default(), secret);
        s.device = true;
        s
    }

    /// The side of a device link that waits: `id` is the home device's key.
    pub fn device_host(id: &Identity, secret: [u8; 16]) -> Self {
        let mut s = Self::tor_contact_host(id, Settings::default(), secret);
        s.device = true;
        s
    }

    /// Sends `bytes` to our other device (§7.7); `kind` tells the page there what they are.
    pub fn send_device(&mut self, now_ms: u64, kind: u8, bytes: &[u8], sink: &mut impl FnMut(Event<'_>)) -> Result<(), ErrorCode> {
        if !self.device {
            return Err(ErrorCode::NotPermitted);
        }
        if bytes.len() > MAX_DEVICE {
            return Err(ErrorCode::MessageTooLarge);
        }
        if !self.connected() {
            return Err(ErrorCode::PeerOffline);
        }
        self.send_records(now_ms, sink, |b| {
            b.u8(rtype::DEVICE)?;
            b.u8(0)?;
            b.u16(bytes.len() as u16 + 1)?;
            b.u8(kind)?;
            b.put(bytes)
        })
    }

    fn contact_blank(role: Role, id: &Identity, settings: Settings) -> Self {
        let mut s = Self::blank(role, id, Privacy::Default, false, settings);
        s.tor = true;
        s.onion_pk = id.onion_pk();
        s.expires_at = u32::MAX;
        s.invite[..CONTACT_PROLOGUE.len()].copy_from_slice(CONTACT_PROLOGUE);
        s.invite_len = CONTACT_PROLOGUE.len() as u16;
        s
    }

    /// An invite that leads to another onion service of ours than the identity's (§7.7: our other
    /// device holds that one). The peer is told the identity's once it is a contact.
    pub fn set_onion(&mut self, onion_pk: [u8; 32]) {
        self.onion_pk = onion_pk;
        self.encode_tor_invite();
    }

    /// Re-encodes the host's Tor invite after a flag change. Not once it was used (its key is
    /// gone then): the invite's bytes are the Noise prologue of every later redial.
    fn encode_tor_invite(&mut self) {
        if !self.tor || self.role != Role::Offerer || self.continued || self.contact() || self.my_e.is_none() {
            return;
        }
        let code = Code {
            kind: Kind::TorInvite,
            flags: self.code_flags,
            invite_id: self.invite_id,
            room_id: self.room_id,
            static_pk: self.local.0,
            onion_pk: self.onion_pk,
            commit: self.my_e.as_ref().map_or([0; COMMIT_LEN], Ephemeral::commit),
            expires_at: self.expires_at,
            ice: IceParams::EMPTY,
        };
        let n = code.encode(&mut self.invite).expect("a Tor invite fits");
        self.invite_len = n as u16;
    }

    /// Tor mode, the dialer: a chat from a TOR_INVITE. The adapter dials the onion, calls
    /// [`Self::tor_dial`], then [`Self::on_open`] when the stream is up.
    pub fn tor_dialer(id: &Identity, invite: &[u8], now_s: u32, settings: Settings, scanned: bool) -> Result<Self, ErrorCode> {
        let c = Code::decode(invite)?;
        // Identity transfer (§7.6) is a direct-mode feature.
        if c.kind != Kind::TorInvite || c.flags & flags::TRANSFER != 0 {
            return Err(ErrorCode::InvalidInvite);
        }
        Self::check_invite(id, &c, now_s)?;
        let mut s = Self::blank(Role::Answerer, id, Privacy::Default, false, settings);
        s.tor = true;
        s.onion_pk = id.onion_pk();
        s.remote = PeerId(c.static_pk);
        s.peer_onion = c.onion_pk;
        s.room_id = c.room_id;
        s.invite_id = c.invite_id;
        s.expires_at = c.expires_at;
        s.code_flags = c.flags;
        s.scanned = scanned;
        s.their_commit = Some(c.commit);
        s.invite[..invite.len()].copy_from_slice(invite);
        s.invite_len = invite.len() as u16;
        s.state = State::Gathering;
        Ok(s)
    }

    #[inline(always)]
    pub fn tor(&self) -> bool {
        self.tor
    }

    /// How long nothing has arrived from the peer (a connected peer PINGs at least every
    /// `PING_IDLE_MS`).
    #[inline(always)]
    pub fn rx_idle_ms(&self, now_ms: u64) -> u64 {
        now_ms.saturating_sub(self.last_rx_ms)
    }

    /// Tor mode: a contact dial (no invite, §28.7).
    #[inline(always)]
    pub fn contact(&self) -> bool {
        self.tor && &self.invite[..self.invite_len as usize] == CONTACT_PROLOGUE
    }

    /// The onion service to dial (Tor mode).
    #[inline(always)]
    pub fn peer_onion(&self) -> [u8; 32] {
        self.peer_onion
    }

    /// The onion service of the peer's identity, to keep with a contact (§7.5, §28.7): known from
    /// a Tor chat, or told in a direct one.
    #[inline]
    pub fn contact_onion(&self) -> Option<[u8; 32]> {
        self.contact_onion.or((self.tor && !self.continued).then_some(self.peer_onion))
    }

    /// Direct chat (also one that went on through Tor): tells the peer our onion key, so that it
    /// can call us through Tor without a code (§7.5). Only for a peer saved as a contact: nobody
    /// else's calls are taken. In a Tor chat the handshake has done it, unless the chat came
    /// through another onion service of ours ([`Self::set_onion`]).
    pub fn send_onion(&mut self, now_ms: u64, onion: &[u8; 32], sink: &mut impl FnMut(Event<'_>)) -> Result<(), ErrorCode> {
        let told = self.tor && !self.continued && self.onion_pk == *onion;
        if !self.connected() || told || self.transfer || self.code_flags & flags::GROUP != 0 {
            return Ok(());
        }
        self.send_records(now_ms, sink, |b| frame::write_record(b, rtype::ONION, rflags::IGNORABLE, onion))
    }

    /// A word from our page to the peer's: where our devices can be woken (WAKE, §30; empty: nowhere
    /// any more), how letters are left for us (MAIL, §34), how we are called (RING, §35), or an
    /// introduction (INTRO, §37). The adapter allows the first three to saved contacts only.
    pub fn send_note(&mut self, now_ms: u64, kind: u8, body: &[u8], sink: &mut impl FnMut(Event<'_>)) -> Result<(), ErrorCode> {
        let known = match kind {
            rtype::WAKE | rtype::MAIL | rtype::RING => true,
            rtype::INTRO => self.takes_intros(),
            _ => false,
        };
        if !known || !self.connected() || !self.hello_rx || self.transfer || self.device || self.code_flags & flags::GROUP != 0 || body.len() > MAX_NOTE {
            return Err(ErrorCode::NotPermitted);
        }
        self.send_records(now_ms, sink, |b| frame::write_record(b, kind, rflags::IGNORABLE, body))
    }

    /// Whether the peer's version knows calls.
    pub fn takes_calls(&self) -> bool {
        self.peer_caps & caps::CALLS != 0
    }

    /// Whether the peer's version knows introductions (§37).
    pub fn takes_intros(&self) -> bool {
        self.peer_caps & caps::INTROS != 0
    }

    /// Sends what our page says about a call (§32). The adapter allows it on a direct path only.
    pub fn send_call(&mut self, now_ms: u64, body: &[u8], sink: &mut impl FnMut(Event<'_>)) -> Result<(), ErrorCode> {
        if !self.connected() || !self.takes_calls() || self.transfer || self.device || self.code_flags & flags::GROUP != 0 || body.len() > MAX_CALL {
            return Err(ErrorCode::NotPermitted);
        }
        self.send_records(now_ms, sink, |b| frame::write_record(b, rtype::CALL, rflags::IGNORABLE, body))
    }

    /// Whether this chat may go on through Tor (§13.5): a direct 1:1 chat that lost its path, or
    /// never found one after both codes were exchanged.
    pub fn can_continue(&self) -> bool {
        let stuck = match self.state {
            State::Connecting | State::Suspended => self.ever_connected || !self.opened,
            State::Gathering | State::AwaitingAnswer => self.ever_connected,
            State::Connected => self.degraded,
            State::Closed => false,
        };
        stuck && !self.tor && !self.transfer && self.code_flags & flags::GROUP == 0
    }

    /// The direct chat goes on through Tor (§13.5), as if from a TOR_INVITE both already have. The
    /// meeting point, prologue and invite id come from [`Identity::continue_seeds`], so nothing
    /// new is exchanged. Returns the seed of the meeting point's onion service; the side that is
    /// [`Role::Offerer`] afterwards hosts it, the other one dials it.
    ///
    /// The codes' answerer hosts: its answer committed to the ephemeral key of its message 2
    /// (F-01), which has not been used while no channel opened, and the offerer holds that
    /// commitment. So the safety code is as hard to forge as with a TOR_INVITE. Of a chat that was
    /// connected the keys are pinned, and the same person hosts.
    pub fn continue_over_tor(&mut self, id: &Identity, now_ms: u64) -> Result<[u8; 32], ErrorCode> {
        if !self.can_continue() {
            return Err(ErrorCode::NotPermitted);
        }
        let hosts = if self.ever_connected { self.me_idx == 1 } else { self.role == Role::Answerer };
        let [seed, prologue, invite_id] = id.continue_seeds(&self.remote, &self.room_id);
        self.drop_path();
        if self.ever_connected {
            self.my_e = None;
            self.their_commit = None;
        }
        self.tor = true;
        self.continued = true;
        self.resume = false;
        self.role = if hosts { Role::Offerer } else { Role::Answerer };
        self.invite[..prologue.len()].copy_from_slice(&prologue);
        self.invite_len = prologue.len() as u16;
        self.answer_len = 0;
        self.invite_id.copy_from_slice(&invite_id[..16]);
        self.peer_onion = Identity::onion_pk_of(&seed);
        self.expires_at = ((now_ms + CONTINUE_WAIT_MS) / 1000) as u32;
        // The grace of a suspended chat, from now on and as long as CONTINUE_WAIT_MS.
        self.suspended_at_ms = now_ms + CONTINUE_WAIT_MS - SUSPEND_GRACE_MS;
        self.state = if hosts && !self.ever_connected { State::AwaitingAnswer } else { State::Suspended };
        Ok(seed)
    }

    /// We are calling a contact and are not connected (also while we answer its own call).
    pub fn calling(&self) -> bool {
        self.contact() && !matches!(self.state, State::Connected | State::Closed) && (self.role == Role::Answerer || self.yielded.is_some())
    }

    /// Messages are waiting for a contact: the chat goes on trying until they are delivered or
    /// the user closes it (§13.6).
    #[inline]
    fn waits(&self) -> bool {
        self.contact() && self.pending_count() > 0
    }

    /// The host of a contact chat whose dialer stayed away with messages waiting for it: from now
    /// on we dial (the peer's tab was closed, so nobody else will). False: nothing to do.
    pub fn call_back(&mut self, now_ms: u64) -> bool {
        let due = self.role == Role::Offerer && self.ever_connected && self.state == State::Suspended && self.waits();
        if !due || now_ms.saturating_sub(self.suspended_at_ms) < CALL_BACK_MS {
            return false;
        }
        self.role = Role::Answerer;
        self.invite_id = [0; 16];
        true
    }

    /// Whether a contact dialer takes the peer's own call now. Both may call at once: while our
    /// message 1 is on its way (Connecting), only the one with the smaller key gives way, so
    /// exactly one of the two calls goes through.
    fn may_yield(&mut self, now_ms: u64) -> bool {
        let gives_way = match self.state {
            State::Gathering | State::Suspended => true,
            State::Connecting => self.local < self.remote,
            _ => false,
        };
        if now_ms.saturating_sub(self.yield_window_ms) >= YIELD_WINDOW_MS {
            self.yield_window_ms = now_ms;
            self.yields = 0;
        }
        gives_way && self.contact() && self.yields < YIELDS
    }

    /// Tor mode, the dialer: prepares a (new) stream to the host: the first one, or a redial
    /// after the stream was lost (§28.5: no recovery ladder, the dialer simply dials again).
    pub fn tor_dial(&mut self, id: &Identity) -> Result<(), ErrorCode> {
        if !self.tor || self.role != Role::Answerer || self.state == State::Closed || self.state == State::Connected {
            return Err(ErrorCode::NotPermitted);
        }
        // The first handshake is still open (message 2 never came): the same message 1 goes out
        // again (C-8).
        if !self.ever_connected && self.m1_len != 0 && self.hs.is_some() {
            self.state = State::Connecting;
            return Ok(());
        }
        self.drop_path();
        // The invite's commitment binds the host's first connection only; a later redial (the
        // peer is pinned by then) uses a fresh host key, see `tor_accept`.
        let c = match self.their_commit {
            Some(h) if !self.ever_connected => Commitment::Theirs(h),
            _ => Commitment::None,
        };
        // A new nonce for every dial, but the one of a dial the host has not confirmed is kept:
        // our code is already computed from it, and the host waits for it (see `tor_accept`).
        if self.contact() && self.nonce.is_none() {
            self.nonce = Some(SasNonce::random());
        }
        self.m1_len = 0;
        self.hs = Some(Handshake::ik_initiator(id, &self.remote, &self.invite[..self.invite_len as usize], &c)?);
        self.state = State::Connecting;
        Ok(())
    }

    /// Tor mode, the host: the first frame of an incoming stream. `Ok(true)`: this chat took
    /// the stream (reply sent; the chat connects with the dialer's HELLO); `Ok(false)`: not this
    /// chat's (another invite, or a key other than the pinned peer's), try the next one. Every
    /// stream is authenticated here, before any application data (§28.4). `allow` decides on the
    /// dialer's key of a first connection (contacts only, for a contact host).
    ///
    /// # Why nobody gets more than one try at the safety code (C-1)
    ///
    /// Mallory sits between Bob and Alice if both hold her key instead of the other's. She wins
    /// if her two handshakes show the same code: chance 10⁻⁶ per try, so the design must not let
    /// her try cheaply. In every handshake the code is a hash of the handshake hash `hh` and, on
    /// a contact dial, the dialer's nonce `r`.
    ///
    /// *Mallory is the responder* (Bob dials her). Message 1 carries a commitment to Bob's `r`.
    /// Bob reveals `r` only after her message 2, which fixes `hh`. So she can try keys for
    /// message 2, but not see the code any of them gives: one guess per dial of Bob. If she cuts
    /// the stream and answers his redial, Bob either repeats the same message 1 (she had sent no
    /// message 2, so nothing was guessed yet) or already has his code, which no later handshake
    /// changes. In an invite she commits to her message-2 key instead, with the same result.
    ///
    /// *Mallory is the dialer* (she dials Alice). `r` is fixed by message 1, before Alice draws
    /// her key for message 2; two nonces for one commitment cost 2⁶⁴ work. But after message 2
    /// Mallory knows the code first, and she can leave instead of revealing `r`: a try that
    /// Alice's user does not see. Three rules make such tries scarce:
    /// 1. The code is fixed by the first handshake of a session. While this session waits for
    ///    `r`, a redial with another message 1 is taken only from the same key **with the same
    ///    commitment**, and the code stays that of the first handshake. Afterwards the key is
    ///    pinned and the code never changes.
    /// 2. A wrong or missing `r` closes the session; nothing is shown before `r` was checked.
    /// 3. A session that was dialled and never confirmed stays counted for a minute whatever the
    ///    dialer does, and the adapter allows two of them at a time per card and per contact
    ///    (`contact_host` in the adapter): 2 tries a minute, so about a year of Alice being
    ///    reachable, and of Bob waiting with his code on screen, for one match. A revealed `r` puts a request in front
    ///    of Alice's user, where at most two wait for an answer.
    ///
    /// *Mallory dials both, or is dialled by both*: the two cases above on both sides, and
    /// neither lets her choose after seeing the other code. An invite serves one handshake, so
    /// there each try costs a new pair of codes.
    pub fn tor_accept(&mut self, id: &Identity, now_ms: u64, frame: &[u8], allow: impl Fn(&PeerId) -> bool, sink: &mut impl FnMut(Event<'_>)) -> Result<bool, ErrorCode> {
        if !self.tor || self.state == State::Closed {
            return Ok(false);
        }
        // We dial this contact ourselves, and it called us: its call may be the one that counts.
        let yields = self.role == Role::Answerer;
        if yields && !self.may_yield(now_ms) {
            return Ok(false);
        }
        // Before the first connection: nobody dialled yet, or a dialer is known (`first_hh`) that
        // has not proved it got message 2.
        let first = !yields && !self.ever_connected && self.first_hh.is_none();
        if first && (self.state != State::AwaitingAnswer || (now_ms / 1000) as u32 > self.expires_at) {
            return Ok(false);
        }
        let h = Header::read(frame)?;
        if h.ftype != FrameType::Handshake {
            return Ok(false);
        }
        // The dialer lost message 2 and repeats message 1 (C-8): the same answer. The transport
        // keys have sealed and opened nothing yet, so they still fit.
        if !yields && !self.ever_connected && self.m1_len != 0 && *frame == self.m1[..self.m1_len as usize] {
            self.state = State::Connecting;
            self.hs_deadline_ms = now_ms + HANDSHAKE_MS;
            self.last_rx_ms = now_ms;
            self.last_tx_ms = now_ms;
            sink(Event::Send(&self.m2));
            return Ok(true);
        }
        // The key the invite committed to serves the first message 1 only. Any other handshake
        // gets a fresh key (reusing the committed one would let a dialer that saw it try its own
        // keys offline, F-01).
        let c = match &self.my_e {
            Some(e) if first => Commitment::Mine(e.clone()),
            _ => Commitment::None,
        };
        let mut hs = Handshake::ik_responder(id, &self.invite[..self.invite_len as usize], &c)?;
        let mut payload = [0u8; IK_CONTACT_PAYLOAD_LEN];
        let contact = self.contact();
        match hs.read_payload(&frame[HEADER_LEN..], &mut payload) {
            // A contact dial without a commitment (an older version) is refused.
            Ok(n) if n == if contact { IK_CONTACT_PAYLOAD_LEN } else { IK_PAYLOAD_LEN } => {}
            _ => return Ok(false),
        }
        let Some(remote) = hs.remote_static() else { return Ok(false) };
        let (invite_id, rest) = payload.split_at(16);
        let (onion, commit) = rest.split_at(32);
        // Connected through our card, the peer's next session dials as a plain contact.
        let named = yields || *invite_id == self.invite_id || (contact && self.ever_connected && *invite_id == [0; 16]);
        let same_dial = first || yields || self.ever_connected || !contact || *commit == self.dial_commit[..];
        // A continued direct chat knows its peer before the first connection too.
        let pinned = !first || self.continued;
        if !named || !same_dial || (pinned && remote != self.remote) || remote == self.local || !allow(&remote) {
            return Ok(false);
        }
        if self.state == State::Connected {
            self.suspended_at_ms = now_ms;
        }
        self.drop_path();
        self.remote = remote;
        self.peer_onion.copy_from_slice(onion);
        if yields {
            // Our own dial ends here: its nonce was never revealed.
            self.yielded = Some(self.invite_id);
            self.yields += 1;
            self.role = Role::Offerer;
            self.nonce = None;
            self.m1_len = 0;
        }
        if contact {
            // The same dialer may come back with this one.
            self.invite_id.copy_from_slice(invite_id);
            self.dial_commit.copy_from_slice(commit);
        }
        self.my_e = None;
        self.state = State::Connecting;
        self.hs_deadline_ms = now_ms + HANDSHAKE_MS;
        self.last_rx_ms = now_ms;
        if let Err(e) = self.answer_dial(hs, frame, now_ms, sink) {
            self.handshake_failed(now_ms, e, sink);
        }
        Ok(true)
    }

    /// Tor host: sends message 2. The chat is connected by the dialer's HELLO, which proves that
    /// message 2 arrived and reveals the nonce of a contact dial; until then nothing else is
    /// sent, so a lost message 2 can be repeated without using a transport nonce twice.
    fn answer_dial(&mut self, mut hs: Handshake, m1: &[u8], now_ms: u64, sink: &mut impl FnMut(Event<'_>)) -> Result<(), ErrorCode> {
        Header { ftype: FrameType::Handshake, flags: 0, seq: 1 }.write(&mut self.m2).map_err(|_| ErrorCode::CryptoFailed)?;
        if hs.write(&mut self.m2[HEADER_LEN..])? != HS_MSG2_LEN {
            return Err(ErrorCode::CryptoFailed);
        }
        let (tr, hh) = hs.finish()?;
        self.tr = Some(tr);
        self.hh = hh;
        if !self.ever_connected {
            self.first_hh.get_or_insert(hh);
            self.m1.get_mut(..m1.len()).ok_or(ErrorCode::CryptoFailed)?.copy_from_slice(m1);
            self.m1_len = m1.len() as u16;
        }
        self.last_tx_ms = now_ms;
        sink(Event::Send(&self.m2));
        Ok(())
    }

    // ---- rendezvous ----

    /// Renders the remote description (offer for the answerer, answer for the offerer).
    pub fn remote_sdp<'o>(&self, out: &'o mut [u8; MAX_SDP_LEN]) -> Result<&'o str, ErrorCode> {
        let role = match self.role {
            Role::Answerer => sdp::Role::Offer,
            Role::Offerer => sdp::Role::Answer,
        };
        let n = sdp::render_remote(&self.remote_ice, role, session_id(&self.invite_id), 2, out).map_err(|_| ErrorCode::InvalidInvite)?;
        core::str::from_utf8(&out[..n]).map_err(|_| ErrorCode::InvalidInvite)
    }

    /// Whether the peer named a relay server, in the code or in an ICE restart (§9.6).
    pub fn peer_relayed(&self) -> bool {
        self.relay_signalled || self.remote_ice.relayed()
    }

    /// The addresses in the peer's code once more, as `candidate:…` values under labels of round
    /// `round` (from 1), for [`Self::awaits_offerer`]: `f(value)`.
    pub fn knock(&self, round: usize, mut f: impl FnMut(&str)) {
        for (i, c) in self.remote_ice.candidates().iter().enumerate() {
            let mut line = [0u8; 160];
            let mut b = Buf::new(&mut line);
            if c.render_sdp(round * MAX_CANDIDATES + i, &mut b).is_ok()
                && let n = b.len()
                && let Ok(s) = core::str::from_utf8(&line[2..n])
            {
                f(s);
            }
        }
    }

    /// Renders the peer's in-band re-offer or re-answer (§13 T1) for the current connection.
    /// The DTLS roles of the connection are kept: the path's answerer is the DTLS client.
    pub fn render_signal<'o>(&mut self, ice: &IceParams, offer: bool, out: &'o mut [u8; MAX_SDP_LEN]) -> Result<&'o str, ErrorCode> {
        let role = match (offer, self.role) {
            (true, _) => sdp::Role::Offer,
            (false, Role::Offerer) => sdp::Role::Answer,
            (false, Role::Answerer) => sdp::Role::AnswerPassive,
        };
        self.sdp_version += 1;
        let ice = self.privacy.filter_remote(ice, self.drop_ipv6);
        self.relay_signalled |= ice.relayed();
        let n = sdp::render_remote(&ice, role, session_id(&self.invite_id), self.sdp_version, out).map_err(|_| ErrorCode::InvalidInvite)?;
        core::str::from_utf8(&out[..n]).map_err(|_| ErrorCode::InvalidInvite)
    }

    /// Sends our re-offer or re-answer of an ICE restart over the open channel (§13 T1).
    pub fn signal(&mut self, now_ms: u64, offer: bool, local_sdp: &str, sink: &mut impl FnMut(Event<'_>)) -> Result<(), ErrorCode> {
        if !self.connected() {
            return Err(ErrorCode::PeerOffline);
        }
        let (privacy, drop_ipv6) = (self.privacy, self.drop_ipv6);
        let ice = sdp::parse_local(local_sdp, |c| privacy.keeps(c, drop_ipv6)).ok_or(ErrorCode::IceFailed)?;
        let rt = if offer { rtype::SIGNAL_OFFER } else { rtype::SIGNAL_ANSWER };
        self.send_records(now_ms, sink, |b| {
            let mut body = [0u8; MAX_CODE_LEN];
            let mut w = Buf::new(&mut body);
            w.u8(ice.n_cand)?;
            ice.encode_body(&mut w)?;
            let n = w.len();
            frame::write_record(b, rt, 0, &body[..n])
        })
    }

    /// Builds this side's code from the gathered local description.
    pub fn build_code(&mut self, id: &Identity, local_sdp: &str) -> Result<&[u8], ErrorCode> {
        if self.state != State::Gathering {
            return Err(ErrorCode::NotPermitted);
        }
        let (privacy, drop_ipv6) = (self.privacy, self.drop_ipv6);
        let ice = sdp::parse_local(local_sdp, |c| privacy.keeps(c, drop_ipv6)).ok_or(ErrorCode::IceFailed)?;
        let invite = self.role == Role::Offerer;
        let kind = match (invite, self.resume) {
            (true, false) => Kind::Invite,
            (false, false) => Kind::Answer,
            (true, true) => Kind::ResumeInvite,
            (false, true) => Kind::ResumeAnswer,
        };
        // The answer commits to the ephemeral key of our Noise message 2 (F-01).
        self.my_e = if invite { None } else { Some(Ephemeral::random()) };
        let code = Code {
            kind,
            flags: if invite { self.code_flags } else { 0 },
            invite_id: self.invite_id,
            room_id: if invite { self.room_id } else { [0; 16] },
            static_pk: self.local.0,
            onion_pk: [0; 32],
            commit: self.my_e.as_ref().map_or([0; COMMIT_LEN], Ephemeral::commit),
            expires_at: if invite { self.expires_at } else { 0 },
            ice,
        };
        if invite {
            let n = code.encode(&mut self.invite).map_err(|_| ErrorCode::InvalidInvite)?;
            self.invite_len = n as u16;
            self.state = State::AwaitingAnswer;
            Ok(&self.invite[..n])
        } else {
            let n = code.encode(&mut self.answer).map_err(|_| ErrorCode::InvalidInvite)?;
            self.answer_len = n as u16;
            self.arm_handshake(id)?;
            Ok(&self.answer[..n])
        }
    }

    /// Offerer: applies the answer (or resume answer) to the current invite.
    /// `scanned` = the answer came from the in-app scanner.
    pub fn apply_answer(&mut self, id: &Identity, answer: &[u8], now_s: u32, scanned: bool) -> Result<(), ErrorCode> {
        if self.role != Role::Offerer {
            return Err(ErrorCode::NotPermitted);
        }
        let c = Code::decode(answer)?;
        let want = if self.resume { Kind::ResumeAnswer } else { Kind::Answer };
        if c.kind != want || c.invite_id != self.invite_id {
            return Err(ErrorCode::AnswerMismatch);
        }
        match self.state {
            State::AwaitingAnswer => {}
            State::Gathering => return Err(ErrorCode::NotPermitted),
            _ => return Err(ErrorCode::InviteConsumed),
        }
        if now_s > self.expires_at {
            return Err(ErrorCode::ExpiredInvite);
        }
        if c.static_pk == self.local.0 || (self.ever_connected && c.static_pk != self.remote.0) {
            return Err(ErrorCode::AnswerMismatch);
        }
        self.remote = PeerId(c.static_pk);
        self.remote_ice = self.privacy.filter_remote(&c.ice, self.drop_ipv6);
        self.their_commit = Some(c.commit);
        self.answer[..answer.len()].copy_from_slice(answer);
        self.answer_len = answer.len() as u16;
        if !self.ever_connected {
            self.scanned = scanned;
        }
        self.arm_handshake(id)
    }

    fn arm_handshake(&mut self, id: &Identity) -> Result<(), ErrorCode> {
        // Each code serves one handshake, so the committed key is used once. The first path keeps
        // it until its channel opens: without a path the handshake may be the one over Tor.
        let keep = !self.ever_connected;
        let c = match self.role {
            Role::Offerer => {
                let h = self.their_commit.ok_or(ErrorCode::CryptoFailed)?;
                if !keep {
                    self.their_commit = None;
                }
                Commitment::Theirs(h)
            }
            Role::Answerer => Commitment::Mine(if keep { self.my_e.clone() } else { self.my_e.take() }.ok_or(ErrorCode::CryptoFailed)?),
        };
        let hs = Handshake::new(
            id,
            &self.remote,
            self.role == Role::Offerer,
            &self.invite[..self.invite_len as usize],
            &self.answer[..self.answer_len as usize],
            &c,
        )?;
        self.hs = Some(hs);
        self.state = State::Connecting;
        Ok(())
    }

    // ---- T3 resume (§13) ----

    /// Starts a new path of this chat with us as offerer; build the RESUME_INVITE next.
    pub fn resume_invite(&mut self, invite_id: [u8; 16], expires_at: u32) -> Result<(), ErrorCode> {
        if !self.ever_connected || self.tor || self.state == State::Closed {
            return Err(ErrorCode::NotPermitted);
        }
        self.drop_path();
        self.role = Role::Offerer;
        self.resume = true;
        self.state = State::Gathering;
        self.invite_id = invite_id;
        self.expires_at = expires_at;
        self.invite_len = 0;
        self.answer_len = 0;
        Ok(())
    }

    /// Accepts the peer's RESUME_INVITE: it must name this chat (room id) and this peer (key).
    pub fn accept_resume(&mut self, id: &Identity, code: &[u8], now_s: u32) -> Result<(), ErrorCode> {
        let c = Code::decode(code)?;
        if c.kind != Kind::ResumeInvite {
            return Err(ErrorCode::InvalidInvite);
        }
        if !self.ever_connected || self.tor || self.state == State::Closed || c.room_id != self.room_id {
            return Err(ErrorCode::InvalidRoom);
        }
        if c.static_pk != self.remote.0 {
            return Err(ErrorCode::AuthFailed);
        }
        // Only a path that is down (or failing) is replaced: everything checked above is public
        // to whoever saw the first invite, so a forged resume code must not tear down a live chat
        // and point it at the forger's addresses (security audit F-03).
        if self.state == State::Connected && !self.degraded {
            return Err(ErrorCode::NotPermitted);
        }
        Self::check_invite(id, &c, now_s)?;
        self.drop_path();
        self.resume = true;
        self.take_invite(&c, code);
        Ok(())
    }

    fn drop_path(&mut self) {
        self.hs = None;
        self.tr = None;
        self.hello_rx = false;
        self.hs_deadline_ms = 0;
        self.seek_since_ms = 0;
        self.seek_slow = false;
        self.rekey_base = 0;
        self.offer = None;
        self.fresh = None;
        // The next path sends every unconfirmed edit and delete again.
        self.ops.unsend();
        self.degraded = false;
        self.sdp_version = 2;
    }

    /// Direct mode: the codes were exchanged and no channel has opened on this path yet.
    #[inline]
    fn seeking(&self) -> bool {
        self.state == State::Connecting && !self.tor && self.hs_deadline_ms == 0
    }

    /// We answered a code and cannot know whether the other side has applied our answer. Until it
    /// does, its router may drop our packets, so a failed ICE check proves nothing yet. Our own
    /// router, though, lets the other side in only while we keep sending to it: the browser stops
    /// after 15 s, and has to be told to go on ([`Self::knock`], §9.7).
    pub fn awaits_offerer(&self) -> bool {
        self.seeking() && self.role == Role::Answerer
    }

    /// The browser does not always report that ICE found nothing (no usable pair: it stays
    /// "new"), so the search has an end of its own: [`SEEK_MS`] once both sides have the codes. The
    /// answerer waits as long as its answer may still be applied.
    fn seek(&mut self, now_ms: u64, sink: &mut impl FnMut(Event<'_>)) {
        if self.seek_since_ms == 0 {
            self.seek_since_ms = now_ms;
        }
        let from = if self.role == Role::Answerer { self.seek_since_ms.max(self.expires_at as u64 * 1000) } else { self.seek_since_ms };
        if now_ms >= from + SEEK_MS {
            self.path_lost(now_ms, ErrorCode::NoDirectPath, sink);
        } else if !self.seek_slow && self.role == Role::Answerer && now_ms >= self.seek_since_ms + SEEK_SLOW_MS && self.can_continue() && !self.ever_connected {
            self.seek_slow = true;
            sink(Event::SlowPath);
        }
    }

    /// The adapter lost the path (DataChannel closed or ICE failed). Before the first connection
    /// this ends the chat with `reason`; afterwards the chat is SUSPENDED and can be resumed.
    ///
    /// Tor, before the first connection (C-8): the host goes on waiting for its dialer; the
    /// dialer is SUSPENDED too (it dials again), up to [`FIRST_RETRIES`] times, or as long as
    /// messages wait. Direct mode, codes exchanged but no channel ever opened: the chat waits for
    /// the user's choice to go on through Tor (`Event::NoPath`).
    pub fn path_lost(&mut self, now_ms: u64, reason: ErrorCode, sink: &mut impl FnMut(Event<'_>)) {
        if self.state == State::Closed || self.state == State::Suspended {
            return;
        }
        if let Some(dial) = self.yielded.take() {
            // The peer's call that we took did not work out: we dial again ourselves.
            self.role = Role::Answerer;
            self.invite_id = dial;
            if !self.ever_connected {
                self.first_hh = None;
                self.m1_len = 0;
            }
            self.drop_path();
        } else if !self.ever_connected {
            if self.state == State::Connecting && self.can_continue() {
                self.drop_path();
                self.suspended_at_ms = now_ms;
                self.state = State::Suspended;
                sink(Event::NoPath(reason));
                return;
            }
            if self.tor && self.role == Role::Offerer {
                // `tr` stays: it has not carried a frame and belongs to the kept message 2.
                self.state = State::AwaitingAnswer;
                self.hs_deadline_ms = 0;
                return;
            }
            if !(self.tor && self.state == State::Connecting && (self.first_tries < FIRST_RETRIES || self.waits())) {
                self.fail(reason, sink);
                return;
            }
            // `hs` stays: it waits for message 2 to the message 1 we repeat.
            self.first_tries = self.first_tries.saturating_add(1);
            self.hs_deadline_ms = 0;
        } else {
            self.drop_path();
        }
        if self.suspended_at_ms == 0 {
            self.suspended_at_ms = now_ms;
        }
        self.state = State::Suspended;
        self.peer_typing(false, sink);
        sink(Event::Suspended);
    }

    /// The handshake of the current path failed with `e`. A suspended chat goes back to waiting
    /// for its peer (P-1): a bad resume must not end a chat that both people still hold.
    fn handshake_failed(&mut self, now_ms: u64, e: ErrorCode, sink: &mut impl FnMut(Event<'_>)) {
        if self.ever_connected || self.yielded.is_some() { self.path_lost(now_ms, e, sink) } else { self.fail(e, sink) }
    }

    // ---- transport ----

    /// DataChannel open. The path's offerer sends Noise message 1.
    /// Tor mode: the dialer's stream to the host is up; sends IK message 1 (`invite_id` ‖ our
    /// onion key).
    pub fn on_open(&mut self, now_ms: u64, sink: &mut impl FnMut(Event<'_>)) {
        if self.state != State::Connecting {
            return;
        }
        let res = match (self.tor, self.role) {
            (true, Role::Offerer) => return,
            (true, Role::Answerer) => self.send_tor_hello(now_ms, sink),
            (false, Role::Offerer) => self.send_handshake(0, now_ms, sink),
            (false, Role::Answerer) => Ok(()),
        };
        self.opened = true;
        self.hs_deadline_ms = now_ms + HANDSHAKE_MS;
        if let Err(e) = res {
            self.handshake_failed(now_ms, e, sink);
        }
    }

    /// IK message 1; a repeated one (C-8) byte for byte as before.
    fn send_tor_hello(&mut self, now_ms: u64, sink: &mut impl FnMut(Event<'_>)) -> Result<(), ErrorCode> {
        if self.m1_len == 0 {
            let hs = self.hs.as_mut().ok_or(ErrorCode::CryptoFailed)?;
            let mut payload = [0u8; IK_CONTACT_PAYLOAD_LEN];
            payload[..16].copy_from_slice(&self.invite_id);
            payload[16..IK_PAYLOAD_LEN].copy_from_slice(&self.onion_pk);
            let mut len = IK_PAYLOAD_LEN;
            if let Some(r) = &self.nonce {
                payload[IK_PAYLOAD_LEN..].copy_from_slice(&r.commit());
                len = IK_CONTACT_PAYLOAD_LEN;
            }
            Header { ftype: FrameType::Handshake, flags: 0, seq: 0 }.write(&mut self.m1).map_err(|_| ErrorCode::CryptoFailed)?;
            let n = hs.write_payload(&payload[..len], &mut self.m1[HEADER_LEN..])?;
            self.m1_len = (HEADER_LEN + n) as u16;
        }
        self.last_tx_ms = now_ms;
        sink(Event::Send(&self.m1[..self.m1_len as usize]));
        Ok(())
    }

    fn send_handshake(&mut self, seq: u64, now_ms: u64, sink: &mut impl FnMut(Event<'_>)) -> Result<(), ErrorCode> {
        let hs = self.hs.as_mut().ok_or(ErrorCode::CryptoFailed)?;
        Header { ftype: FrameType::Handshake, flags: 0, seq }.write(&mut self.tx).map_err(|_| ErrorCode::CryptoFailed)?;
        let n = hs.write(&mut self.tx[HEADER_LEN..HEADER_LEN + HS_MSG1_LEN.max(HS_MSG2_LEN)])?;
        self.last_tx_ms = now_ms;
        sink(Event::Send(&self.tx[..HEADER_LEN + n]));
        Ok(())
    }

    /// A frame arrived on the DataChannel. Decrypted in place inside `frame` (§11.6).
    pub fn on_frame(&mut self, now_ms: u64, frame: &mut [u8], sink: &mut impl FnMut(Event<'_>)) {
        if !matches!(self.state, State::Connecting | State::Connected) {
            return;
        }
        if let Err(e) = self.on_frame_inner(now_ms, frame, sink) {
            if self.state == State::Connecting {
                self.handshake_failed(now_ms, e, sink);
            } else {
                self.fail(e, sink);
            }
        }
    }

    fn on_frame_inner(&mut self, now_ms: u64, frame: &mut [u8], sink: &mut impl FnMut(Event<'_>)) -> Result<(), ErrorCode> {
        if frame.len() > MAX_FRAME {
            return Err(ErrorCode::MessageTooLarge);
        }
        // Before the handshake there is no channel to say goodbye in: the peer learns from our
        // version why we leave.
        if Header::other_version(frame) && self.tr.is_none() {
            sink(Event::Send(&Header::VERSION_NOTICE));
        }
        let h = Header::read(frame)?;
        self.last_rx_ms = now_ms;
        if self.degraded {
            self.degraded = false;
            sink(Event::Alive);
        }
        match h.ftype {
            FrameType::Handshake => self.on_handshake(now_ms, &frame[HEADER_LEN..], sink),
            FrameType::Transport => self.on_transport(now_ms, frame, sink),
        }
    }

    fn on_handshake(&mut self, now_ms: u64, msg: &[u8], sink: &mut impl FnMut(Event<'_>)) -> Result<(), ErrorCode> {
        if self.state != State::Connecting {
            return Err(ErrorCode::ProtocolMismatch);
        }
        let hs = self.hs.as_mut().ok_or(ErrorCode::ProtocolMismatch)?;
        if hs.is_my_turn() {
            return Err(ErrorCode::ProtocolMismatch);
        }
        hs.read(msg)?;
        self.complete_handshake(now_ms, sink)
    }

    /// After a handshake message was read (direct mode, or the Tor dialer): the responder replies
    /// with message 2, then both sides derive the transport keys and the chat is connected. (A
    /// Tor host: [`Self::answer_dial`].)
    fn complete_handshake(&mut self, now_ms: u64, sink: &mut impl FnMut(Event<'_>)) -> Result<(), ErrorCode> {
        if !self.hs.as_ref().is_some_and(Handshake::is_finished) {
            // Responder: reply with message 2, which finishes KK.
            self.send_handshake(1, now_ms, sink)?;
        }
        let (tr, hh) = self.hs.take().ok_or(ErrorCode::CryptoFailed)?.finish()?;
        self.tr = Some(tr);
        self.hh = hh;
        let sas = match &self.nonce {
            Some(r) => Sas::from_committed(&hh, r),
            None => Sas::from_handshake_hash(&hh),
        };
        self.set_connected(sas, now_ms, sink);
        self.greet(now_ms, sink)
    }

    /// The handshake is complete and, on a Tor host, confirmed. `sas` counts for the chat's first
    /// connection only.
    fn set_connected(&mut self, sas: Sas, now_ms: u64, sink: &mut impl FnMut(Event<'_>)) {
        self.state = State::Connected;
        self.hs_deadline_ms = 0;
        self.suspended_at_ms = 0;
        self.rekey_at_ms = now_ms + REKEY_MS;
        // Both sides start a connection as visible; a change is told at the next tick.
        (self.hidden, self.told_hidden) = (false, false);
        self.yielded = None;
        let resumed = self.ever_connected;
        if !resumed {
            self.ever_connected = true;
            // One-time material of the first connection (C-13).
            self.my_e = None;
            self.their_commit = None;
            self.first_hh = None;
            self.m1_len = 0;
            if self.room.is_none() {
                let me = if self.role == Role::Offerer { 0 } else { 1 };
                if me != self.me_idx {
                    // What a contact dialer wrote before the peer called it instead (§13.6).
                    self.pending.renumber(me);
                    self.own_timers.renumber(me);
                }
                (self.me_idx, self.peer_idx) = (me, 1 - me);
            }
        }
        let sas = *self.sas.get_or_insert(sas);
        sink(Event::Connected { sas, peer: self.remote, resumed });
    }

    /// The first frames of a connected path: HELLO, then everything still waiting.
    fn greet(&mut self, now_ms: u64, sink: &mut impl FnMut(Event<'_>)) -> Result<(), ErrorCode> {
        self.send_hello(now_ms, sink)?;
        if self.connected() { self.flush(now_ms, sink) } else { Ok(()) }
    }

    /// Resends every unacknowledged CHAT (the receiver drops duplicates), then every unconfirmed
    /// EDIT and DELETE (after the messages they name), and a pending READ.
    fn flush(&mut self, now_ms: u64, sink: &mut impl FnMut(Event<'_>)) -> Result<(), ErrorCode> {
        self.held_back = false;
        for seq in self.pending.acked() + 1..=self.pending.last() {
            self.transmit_slot(seq, now_ms, sink)?;
        }
        for i in 0..self.ops.edits() {
            self.transmit_edit(i, now_ms, sink)?;
        }
        for i in 0..self.ops.deletes() {
            self.transmit_delete(i, now_ms, sink)?;
        }
        self.maybe_send_read(now_ms, sink)
    }

    /// Sends waiting edit `i`, noting the frame that carries it.
    fn transmit_edit(&mut self, i: usize, now_ms: u64, sink: &mut impl FnMut(Event<'_>)) -> Result<(), ErrorCode> {
        let tr = self.tr.as_mut().ok_or(ErrorCode::PeerOffline)?;
        let (seq, text) = self.ops.send_edit(i, tr.tx_seq());
        let len = seal_records(tr, &mut self.tx, true, |b| {
            b.u8(rtype::EDIT)?;
            b.u8(0)?;
            b.u16((8 + text.len()) as u16)?;
            b.u64(seq)?;
            b.put(text)
        })?;
        self.last_tx_ms = now_ms;
        sink(Event::Send(&self.tx[..len]));
        Ok(())
    }

    fn transmit_delete(&mut self, i: usize, now_ms: u64, sink: &mut impl FnMut(Event<'_>)) -> Result<(), ErrorCode> {
        let tr = self.tr.as_mut().ok_or(ErrorCode::PeerOffline)?;
        let msg = self.ops.send_delete(i, tr.tx_seq());
        let mut body = [0u8; 9];
        body[0] = msg.sender;
        body[1..].copy_from_slice(&msg.seq.to_le_bytes());
        self.send_records(now_ms, sink, |b| frame::write_record(b, rtype::DELETE, 0, &body))
    }

    fn transmit_slot(&mut self, seq: u64, now_ms: u64, sink: &mut impl FnMut(Event<'_>)) -> Result<(), ErrorCode> {
        // The first HELLO tells whether the peer takes files. Until then a waiting file holds back
        // the messages, all of them: they arrive in order or not at all.
        if self.peer_caps == 0 && self.pending.has_files() {
            self.held_back = true;
            return Ok(());
        }
        let files = self.peer_caps & caps::FILES != 0;
        let voice = self.peer_caps & caps::VOICE != 0;
        let Some(slot) = self.pending.get_mut(seq) else { return Ok(()) };
        if slot.deleted {
            return Ok(());
        }
        let tr = self.tr.as_mut().ok_or(ErrorCode::PeerOffline)?;
        slot.sent = true;
        let slot = &*slot;
        let len = seal_records(tr, &mut self.tx, true, |b| {
            let (rf, text) = (slot.rflags, slot.text());
            let meta = if rf & rflags::FILE != 0 { FileMeta::decode(text) } else { None };
            // A file for a peer that would not understand it becomes a line of text.
            let instead = meta.filter(|_| !files);
            let rf = if instead.is_some() { rf & !rflags::FILE } else { rf };
            let body_len = instead.map_or(text.len(), |m| NO_FILES[0].len() + m.name.len() + NO_FILES[1].len());
            let ttl_len = if rf & rflags::TTL != 0 { 4 } else { 0 };
            let reply_len = if rf & rflags::REPLY != 0 { 9 } else { 0 };
            b.u8(rtype::CHAT)?;
            b.u8(rf)?;
            b.u16((8 + ttl_len + reply_len + body_len) as u16)?;
            b.u64(seq)?;
            if ttl_len != 0 {
                b.u32(slot.ttl_s)?;
            }
            if reply_len != 0 {
                b.u8(slot.reply.sender)?;
                b.u64(slot.reply.seq)?;
            }
            match instead {
                Some(m) => [NO_FILES[0], m.name, NO_FILES[1]].iter().try_for_each(|s| b.put(s.as_bytes())),
                // The same length: the header above stands.
                None => match meta.filter(|m| m.kind == FileKind::Voice && !voice) {
                    Some(m) => m.plain().encode(b),
                    None => b.put(text),
                },
            }
        })?;
        self.last_tx_ms = now_ms;
        sink(Event::Send(&self.tx[..len]));
        Ok(())
    }

    fn on_transport(&mut self, now_ms: u64, frame: &mut [u8], sink: &mut impl FnMut(Event<'_>)) -> Result<(), ErrorCode> {
        use ErrorCode::ProtocolMismatch as Bad;
        let range = self.tr.as_mut().ok_or(Bad)?.open(frame)?;
        let plain = &frame[range];
        let (me, peer) = (self.me_idx, self.peer_idx);
        let (in_room, observer) = (self.room.is_some(), self.peer_observer());
        let peer_owner = self.room.is_some_and(|r| r.peer_role == RoomRole::Owner);
        // A room link before its admission (owner) or its first state (member): the roles are not
        // known yet, so nothing that shows up in the room is taken from it, and nothing of it is
        // acknowledged (C-10).
        let outside = self.code_flags & flags::GROUP != 0 && !in_room;
        let mut ack = false;
        let mut pong = None;
        let mut send_identity = false;
        let mut greet = false;
        let mut unproved = false;
        let mut restarted = false;
        let mut load = false;
        for rec in Records::new(plain) {
            let rec = rec?;
            let mut r = Rd::new(rec.body);
            // HELLO opens every path, once. (A side that closes at once sends only GOODBYE.)
            match (self.hello_rx, rec.rtype) {
                (false, rtype::HELLO | rtype::GOODBYE) => {}
                (false, _) | (true, rtype::HELLO) => return Err(Bad),
                (true, _) => {}
            }
            if outside && matches!(rec.rtype, rtype::CHAT | rtype::READ | rtype::TYPING | rtype::EDIT | rtype::DELETE | rtype::REACT | rtype::FILE_GET | rtype::FILE_DATA | rtype::FILE_GONE) {
                continue;
            }
            match rec.rtype {
                rtype::HELLO => {
                    let (vmin, vmax) = (r.u8().ok_or(Bad)?, r.u8().ok_or(Bad)?);
                    if !(vmin..=vmax).contains(&ephem_proto::FRAME_VERSION) {
                        return Err(Bad);
                    }
                    let peer_caps = r.u32().ok_or(Bad)?;
                    let _max_msg = r.u16().ok_or(Bad)?;
                    let sign_pk = r.arr::<32>().ok_or(Bad)?;
                    let nl = r.u8().ok_or(Bad)? as usize;
                    let nick = r.take(nl).filter(|n| n.len() <= MAX_NICK && ephem_proto::card::valid_nick(n)).ok_or(Bad)?;
                    let session = r.arr::<8>().ok_or(Bad)?;
                    // The dialer of a contact dial reveals its nonce here and must have committed
                    // to exactly this one (C-1); everybody else ends the record.
                    let nonce = if self.tor && self.role == Role::Offerer && self.contact() {
                        let n = if r.remaining() == 32 { r.arr::<32>() } else { None };
                        let n = SasNonce::from_bytes(n.ok_or(ErrorCode::AuthFailed)?);
                        if n.commit() != self.dial_commit {
                            return Err(ErrorCode::AuthFailed);
                        }
                        Some(n)
                    } else if r.remaining() == 0 {
                        None
                    } else {
                        return Err(Bad);
                    };
                    // The peer proves the key we know it by, before anything it says counts.
                    let proved = self.proved(Records::new(plain).nth(1).transpose()?)?;
                    if self.peer_pq.is_some() && proved != self.peer_pq {
                        return Err(ErrorCode::NotProved);
                    }
                    unproved = self.peer_pq.is_some();
                    self.peer_pq = proved;
                    self.hello_rx = true;
                    self.peer_caps = peer_caps;
                    self.peer_sign_pk = sign_pk;
                    if self.state == State::Connecting {
                        // Tor host: the dialer has message 2, the chat is connected.
                        let sas = match (self.sas, self.first_hh.take(), &nonce) {
                            (Some(s), _, _) => s,
                            (None, Some(hh), Some(n)) => Sas::from_committed(&hh, n),
                            (None, Some(hh), None) => Sas::from_handshake_hash(&hh),
                            (None, None, _) => return Err(ErrorCode::CryptoFailed),
                        };
                        self.set_connected(sas, now_ms, sink);
                        greet = true;
                    }
                    // The host has checked our nonce: it is spent.
                    self.nonce = None;
                    if self.peer_session.is_some_and(|s| s != session) {
                        restarted = true;
                        self.peer_restarted(sink);
                    }
                    self.peer_session = Some(session);
                    // Files on their way when the last path broke go on where they stopped.
                    for f in self.fetches.iter_mut().flatten() {
                        f.asked = f.next;
                    }
                    load = true;
                    // The SAS is always mandatory for an identity transfer (§10.4).
                    let sas_optional = !self.transfer && self.scanned && self.peer_caps & caps::SCANNED != 0;
                    sink(Event::Hello { nick, sas_optional, sign_pk });
                }
                rtype::CHAT => {
                    let seq = r.u64().ok_or(Bad)?;
                    let ttl_s = if rec.rflags & rflags::TTL != 0 { r.u32().ok_or(Bad)? } else { 0 };
                    if !TTL_CHOICES.contains(&ttl_s) {
                        return Err(Bad);
                    }
                    let reply = if rec.rflags & rflags::REPLY != 0 {
                        let who = r.u8().ok_or(Bad)?;
                        let s = r.u64().ok_or(Bad)?;
                        if who == NO_INDEX {
                            return Err(Bad);
                        }
                        Some(MsgRef { sender: who, seq: s })
                    } else {
                        None
                    };
                    let text = r.take(r.remaining()).unwrap_or(&[]);
                    if text.len() > MAX_TEXT {
                        return Err(ErrorCode::MessageTooLarge);
                    }
                    let setting = rec.rflags & rflags::SETTING != 0;
                    let file = match rec.rflags & rflags::FILE != 0 {
                        true if setting => return Err(Bad),
                        true => Some(FileMeta::decode(text).ok_or(Bad)?),
                        false if core::str::from_utf8(text).is_err() => return Err(Bad),
                        false => None,
                    };
                    // Observers are read-only; in a room only the owner sets the timer (§11.7). Such
                    // records are acknowledged (no resends) but dropped.
                    let permitted = !observer && (!setting || !in_room || peer_owner);
                    if seq > self.chat_rx {
                        self.chat_rx = seq;
                        if !permitted {
                        } else if setting {
                            self.chat_ttl_s = ttl_s;
                            sink(Event::Setting { ttl_s, by: peer });
                        } else {
                            let msg = MsgRef { sender: peer, seq };
                            if ttl_s != 0
                                && let Some(old) = self.peer_timers.add(msg, ttl_s, file.is_some())
                            {
                                sink(Event::Expired(old));
                            }
                            self.peer_typing(false, sink);
                            sink(match file {
                                Some(meta) => Event::File { msg, meta, ttl_s, reply },
                                None => Event::Chat { msg, text, ttl_s, reply },
                            });
                        }
                    }
                    ack = true;
                }
                rtype::ACK => {
                    let seq = r.u64().ok_or(Bad)?;
                    let frames = r.u64().ok_or(Bad)?;
                    let news = seq > self.pending.acked();
                    if r.remaining() != 0 || frames > self.tr.as_ref().map_or(0, Transport::tx_seq) || !self.pending.ack(seq) {
                        return Err(Bad);
                    }
                    // A deleted message right behind the acknowledged ones waits for nothing.
                    self.pending.trim();
                    self.ops.confirm(frames);
                    if self.peer_caps & caps::READ == 0 {
                        self.own_timers.start_upto(seq, now_ms);
                    }
                    if news {
                        sink(Event::Delivered { seq });
                    }
                }
                rtype::CAPS => {
                    // Only what a user can change during a chat.
                    let new = r.u32().filter(|_| r.remaining() == 0).ok_or(Bad)? & (caps::READ | caps::TYPING);
                    self.peer_caps = self.peer_caps & !(caps::READ | caps::TYPING) | new;
                    if new & caps::READ == 0 {
                        // No READ will come for what it already has: its countdowns start now.
                        self.own_timers.start_upto(self.pending.acked(), now_ms);
                    }
                    if new & caps::TYPING == 0 {
                        self.peer_typing(false, sink);
                    }
                }
                rtype::READ => {
                    let seq = r.u64().ok_or(Bad)?;
                    self.own_timers.start_upto(seq, now_ms);
                    if self.settings.read_receipts {
                        sink(Event::Read { seq });
                    }
                }
                rtype::TYPING => {
                    let on = r.u8().ok_or(Bad)? != 0;
                    if self.settings.typing && !observer {
                        self.peer_typing(on, sink);
                        if on {
                            self.peer_typing_until = now_ms + TYPING_CLEAR_MS;
                        }
                    }
                }
                rtype::EDIT => {
                    let seq = r.u64().ok_or(Bad)?;
                    let text = r.take(r.remaining()).unwrap_or(&[]);
                    if text.is_empty() || text.len() > MAX_TEXT || core::str::from_utf8(text).is_err() {
                        return Err(Bad);
                    }
                    ack = true;
                    if seq <= self.chat_rx && !observer {
                        sink(Event::Edited { msg: MsgRef { sender: peer, seq }, text });
                    }
                }
                rtype::DELETE => {
                    let who = r.u8().ok_or(Bad)?;
                    let seq = r.u64().ok_or(Bad)?;
                    // Only the author deletes for everyone, or the room owner (moderation, §11.7);
                    // anything else, and anything from an observer, is dropped.
                    let own = who == peer && seq <= self.chat_rx;
                    let moderation = peer_owner && who != NO_INDEX;
                    ack = true;
                    if !observer && (own || moderation) {
                        if own {
                            self.peer_timers.remove(seq);
                        }
                        sink(Event::Deleted(MsgRef { sender: who, seq }));
                    }
                }
                rtype::REACT => {
                    let who = r.u8().ok_or(Bad)?;
                    let seq = r.u64().ok_or(Bad)?;
                    let n = r.u8().ok_or(Bad)? as usize;
                    let emoji = r.take(n).filter(|e| e.len() <= MAX_REACTION && core::str::from_utf8(e).is_ok()).ok_or(Bad)?;
                    let msg = MsgRef { sender: who, seq };
                    // In a room a reaction may target any member's message (the room layer knows them).
                    let known = if who == me {
                        seq <= self.pending.last()
                    } else if who == peer {
                        seq <= self.chat_rx
                    } else {
                        in_room && who != NO_INDEX
                    };
                    if known && seq != 0 && !observer {
                        sink(Event::Reaction { msg, emoji, by: peer });
                    }
                }
                rtype::FILE_GET => {
                    let (seq, off, len) = (r.u64().ok_or(Bad)?, r.u32().ok_or(Bad)?, r.u32().ok_or(Bad)?);
                    if r.remaining() != 0 || len > FILE_WINDOW || off.checked_add(len).is_none_or(|e| e > MAX_FILE) {
                        return Err(Bad);
                    }
                    if self.pending.given(seq) {
                        sink(Event::FileGet { seq, off, len });
                    }
                }
                rtype::FILE_DATA => {
                    let (seq, off) = (r.u64().ok_or(Bad)?, r.u32().ok_or(Bad)?);
                    let bytes = r.take(r.remaining()).unwrap_or(&[]);
                    // Only what we asked for, in order. The rest is of a load we gave up.
                    if let Some(slot) = self.fetches.iter_mut().find(|f| f.is_some_and(|f| f.seq == seq && f.next == off))
                        && let Some(f) = slot
                        && !bytes.is_empty()
                        && bytes.len() as u32 <= f.asked - f.next
                    {
                        f.next += bytes.len() as u32;
                        load = true;
                        sink(Event::FileData { seq, off, bytes });
                    }
                }
                rtype::FILE_GONE => {
                    let seq = r.u64().filter(|_| r.remaining() == 0).ok_or(Bad)?;
                    if self.drop_fetch(seq) {
                        sink(Event::FileGone { seq });
                    }
                }
                rtype::ROOM_STATE | rtype::ROOM_SIGNAL | rtype::ROOM_LEAVE => {
                    if self.code_flags & flags::GROUP == 0 {
                        return Err(Bad);
                    }
                    sink(Event::Room { rtype: rec.rtype, body: rec.body });
                }
                rtype::DEVICE if self.device => sink(Event::Device(rec.body)),
                rtype::ONION if !self.transfer && self.code_flags & flags::GROUP == 0 => {
                    self.contact_onion = Some(rec.body.try_into().map_err(|_| Bad)?);
                    sink(Event::Onion);
                }
                rtype::WAKE | rtype::MAIL | rtype::RING | rtype::INTRO if !self.transfer && !self.device && self.code_flags & flags::GROUP == 0 => {
                    if rec.body.len() > MAX_NOTE {
                        return Err(Bad);
                    }
                    sink(Event::Note(rec.rtype, rec.body));
                }
                rtype::CALL if !self.transfer && !self.device && self.code_flags & flags::GROUP == 0 => {
                    if rec.body.len() > MAX_CALL {
                        return Err(Bad);
                    }
                    sink(Event::Call(rec.body));
                }
                rtype::SIGNAL_OFFER | rtype::SIGNAL_ANSWER => {
                    let n = r.u8().ok_or(Bad)?;
                    let ice = IceParams::decode_body(&mut r, n).ok_or(Bad)?;
                    sink(if rec.rtype == rtype::SIGNAL_OFFER { Event::SignalOffer(ice) } else { Event::SignalAnswer(ice) });
                }
                rtype::IDENTITY_READY => {
                    // Only the sending (old) device waits for this.
                    if !self.transfer || self.role_is_receiver() {
                        return Err(ErrorCode::NotPermitted);
                    }
                    self.peer_ready = true;
                    sink(Event::PeerReady);
                    send_identity = self.sas_confirmed && !self.xfer.is_empty();
                }
                rtype::IDENTITY_CHUNK => {
                    // Only on a transfer link, to the receiver, after its user confirmed the SAS.
                    if !self.transfer || !self.role_is_receiver() || !self.sas_confirmed {
                        return Err(ErrorCode::NotPermitted);
                    }
                    let idx = r.u16().ok_or(Bad)?;
                    let total = r.u16().ok_or(Bad)?;
                    let data = r.take(r.remaining()).unwrap_or(&[]);
                    let max_chunks = MAX_IDENTITY.div_ceil(IDENTITY_CHUNK) as u16;
                    // `idx < total`: nothing is appended once the key file is complete (security audit F-07).
                    if idx != self.xfer_next || idx >= total || total == 0 || total > max_chunks || (idx > 0 && total != self.xfer_total) || data.len() > IDENTITY_CHUNK {
                        return Err(Bad);
                    }
                    if idx == 0 {
                        self.xfer = Vec::with_capacity(total as usize * IDENTITY_CHUNK);
                        self.xfer_total = total;
                    }
                    self.xfer.extend_from_slice(data);
                    self.xfer_next += 1;
                    if self.xfer_next == total {
                        sink(Event::IdentityReceived(&self.xfer));
                    }
                }
                rtype::PING => {
                    let t = r.u64().ok_or(Bad)?;
                    let hidden = r.u8().unwrap_or(0) != 0;
                    if hidden != self.hidden {
                        self.hidden = hidden;
                        sink(Event::PeerHidden(hidden));
                    }
                    pong = Some(t);
                }
                rtype::PONG => {
                    let t = r.u64().ok_or(Bad)?;
                    self.app_rtt_ms = now_ms.saturating_sub(t).min(u32::MAX as u64) as u32;
                }
                rtype::GOODBYE => {
                    // The one reason a peer's user should hear of: the safety codes differ.
                    let rejected = r.u16().ok_or(Bad)? == ErrorCode::SasRejected.code();
                    self.close_local();
                    sink(Event::Closed(if rejected { ErrorCode::SasRejected } else { ErrorCode::PeerOffline }));
                    return Ok(());
                }
                // The ratchet (§10.1). The frame that carries the record is already open, so each
                // key changes between two frames.
                //
                // | Offerer                        | Answerer                              |
                // |--------------------------------|---------------------------------------|
                // | REKEY (at a tick)              | REKEY_ANSWER, then a new sending key  |
                // | new receiving key, REKEY_DONE, | new receiving key                     |
                // | then a new sending key         |                                       |
                rtype::REKEY => {
                    // One at a time, and only from the path's offerer.
                    if self.role == Role::Offerer || self.fresh.is_some() {
                        return Err(Bad);
                    }
                    let mut answer = [0u8; ANSWER_LEN];
                    let fresh = pq::answer(rec.body.try_into().map_err(|_| Bad)?, &mut answer)?;
                    self.send_records(now_ms, sink, |b| frame::write_record(b, rtype::REKEY_ANSWER, 0, &answer))?;
                    self.tr.as_mut().ok_or(Bad)?.mix_tx(&fresh);
                    self.fresh = Some(fresh);
                }
                rtype::REKEY_ANSWER => {
                    let offer = self.offer.take().ok_or(Bad)?;
                    let fresh = offer.accept(rec.body.try_into().map_err(|_| Bad)?)?;
                    self.tr.as_mut().ok_or(Bad)?.mix_rx(&fresh);
                    self.send_records(now_ms, sink, |b| frame::write_record(b, rtype::REKEY_DONE, 0, &[]))?;
                    self.tr.as_mut().ok_or(Bad)?.mix_tx(&fresh);
                    self.keys_changed(now_ms);
                }
                rtype::REKEY_DONE => {
                    let fresh = self.fresh.take().filter(|_| rec.body.is_empty()).ok_or(Bad)?;
                    self.tr.as_mut().ok_or(Bad)?.mix_rx(&fresh);
                    self.keys_changed(now_ms);
                }
                rtype::PAD => {}
                _ if rec.rflags & rflags::IGNORABLE != 0 => {}
                _ => return Err(Bad),
            }
        }
        if greet {
            self.greet(now_ms, sink)?;
        } else if unproved || (self.held_back && self.peer_caps != 0) {
            self.flush(now_ms, sink)?;
        }
        if restarted && self.chat_ttl_s != 0 && self.room.is_none() && !self.pending.is_full() {
            // The peer's new session does not know the chat's timer.
            let ttl_s = self.chat_ttl_s;
            self.queue(now_ms, OutHeader { at: None, rf: rflags::SETTING | rflags::TTL, ttl_s, reply: MsgRef::NONE }, &[], sink)?;
        }
        if send_identity {
            self.send_identity_chunks(now_ms, sink)?;
        }
        if load {
            self.ask_files(now_ms, sink)?;
        }
        if ack || pong.is_some() {
            // `chat_seq` ‖ frames opened on this path: the latter confirms EDIT and DELETE.
            let mut body = [0u8; 16];
            body[..8].copy_from_slice(&self.chat_rx.to_le_bytes());
            body[8..].copy_from_slice(&self.tr.as_ref().map_or(0, Transport::rx_seq).to_le_bytes());
            self.send_records(now_ms, sink, |b| {
                if ack {
                    frame::write_record(b, rtype::ACK, 0, &body)?;
                }
                if let Some(t) = pong {
                    frame::write_record(b, rtype::PONG, 0, &t.to_le_bytes())?;
                }
                Ok(())
            })?;
        }
        Ok(())
    }

    /// Both directions have new keys: the next step is counted from here.
    fn keys_changed(&mut self, now_ms: u64) {
        self.rekeys += 1;
        self.rekey_at_ms = now_ms + REKEY_MS;
        self.rekey_base = self.frames();
    }

    /// Frames sent and received on this path.
    #[inline]
    fn frames(&self) -> u64 {
        self.tr.as_ref().map_or(0, |t| t.tx_seq() + t.rx_seq())
    }

    /// The peer's HELLO named another session than before (C-4): its receive and send state are
    /// new, so ours for it starts over too. Without this its new messages (numbered from 1) were
    /// taken for old ones, dropped, and still acknowledged.
    fn peer_restarted(&mut self, sink: &mut impl FnMut(Event<'_>)) {
        self.chat_rx = 0;
        self.read_upto = 0;
        self.read_sent = 0;
        self.peer_timers.shift();
        self.ops.forget_upto(self.me_idx, self.pending.acked());
        self.peer_typing(false, sink);
        for f in &mut self.fetches {
            if let Some(f) = f.take() {
                sink(Event::FileGone { seq: f.seq });
            }
        }
        sink(Event::PeerRestarted);
    }

    /// Peer typing indicator; `peer_typing_until` is the clear deadline (0 = not typing).
    fn peer_typing(&mut self, on: bool, sink: &mut impl FnMut(Event<'_>)) {
        let was = self.peer_typing_until != 0;
        if !on {
            self.peer_typing_until = 0;
        } else if !was {
            self.peer_typing_until = u64::MAX;
        }
        if on != was {
            sink(Event::PeerTyping(on));
        }
    }

    fn caps(&self) -> u32 {
        caps::RESUME
            | caps::FILES
            | caps::VOICE
            | caps::CALLS
            | caps::INTROS
            | if self.settings.read_receipts { caps::READ } else { 0 }
            | if self.settings.typing { caps::TYPING } else { 0 }
            | if self.scanned { caps::SCANNED } else { 0 }
    }

    fn send_hello(&mut self, now_ms: u64, sink: &mut impl FnMut(Event<'_>)) -> Result<(), ErrorCode> {
        let sign_pk = self.sign_pk;
        let nick = self.settings.nick;
        let nick_len = self.settings.nick_len as usize;
        let c = self.caps();
        let session = self.session_id;
        // Contact dialer: reveals the nonce message 1 committed to (C-1).
        let nonce = self.nonce.clone();
        let pk = *self.pq.public();
        let proof = self.proves().then(|| self.pq.sign(PROOF, &proof_message(&self.hh, &self.local)));
        self.send_records(now_ms, sink, |b| {
            // Straight into the TX buffer, which is encrypted in place: no other copy of the nonce.
            let len = 2 + 4 + 2 + 32 + 1 + nick_len + session.len() + nonce.as_ref().map_or(0, |r| r.bytes().len());
            b.u8(rtype::HELLO)?;
            b.u8(0)?;
            b.u16(len as u16)?;
            b.u8(ephem_proto::FRAME_VERSION)?;
            b.u8(ephem_proto::FRAME_VERSION)?;
            b.u32(c)?;
            b.u16(MAX_TEXT as u16)?;
            b.put(&sign_pk)?;
            b.u8(nick_len as u8)?;
            b.put(&nick[..nick_len])?;
            b.put(&session)?;
            if let Some(r) = &nonce {
                b.put(r.bytes())?;
            }
            let Some(sig) = &proof else { return Ok(()) };
            b.u8(rtype::PROOF)?;
            b.u8(rflags::IGNORABLE)?;
            b.u16((PK_LEN + SIG_LEN) as u16)?;
            b.put(&pk)?;
            b.put(sig)
        })
    }

    /// Builds records into the TX buffer, pads, seals in place and emits `Send`. No allocation.
    fn send_records(&mut self, now_ms: u64, sink: &mut impl FnMut(Event<'_>), fill: impl FnOnce(&mut Buf<'_>) -> Result<(), ()>) -> Result<(), ErrorCode> {
        self.send_frame(now_ms, true, sink, fill)
    }

    fn send_frame(&mut self, now_ms: u64, pad: bool, sink: &mut impl FnMut(Event<'_>), fill: impl FnOnce(&mut Buf<'_>) -> Result<(), ()>) -> Result<(), ErrorCode> {
        let tr = self.tr.as_mut().ok_or(ErrorCode::PeerOffline)?;
        let len = seal_records(tr, &mut self.tx, pad, fill)?;
        self.last_tx_ms = now_ms;
        sink(Event::Send(&self.tx[..len]));
        Ok(())
    }

    /// Whether records may go out: a peer we know by its post-quantum key has to prove it first.
    #[inline(always)]
    fn connected(&self) -> bool {
        self.state == State::Connected && (self.hello_rx || self.peer_pq.is_none())
    }

    /// Whether chats of this kind carry the proof (§31): not between our own devices, whose secret
    /// is stronger, nor an identity transfer, whose identities live for minutes.
    #[inline(always)]
    fn proves(&self) -> bool {
        !self.transfer && !self.device
    }

    /// The post-quantum key the peer proved with the record after its HELLO: `Ok(None)` without one
    /// (an older version), an error for a bad one.
    fn proved(&self, rec: Option<frame::Record<'_>>) -> Result<Option<Pin>, ErrorCode> {
        let Some(rec) = rec.filter(|r| r.rtype == rtype::PROOF && self.proves()) else { return Ok(None) };
        let (pk, sig) = rec.body.split_first_chunk::<PK_LEN>().ok_or(ErrorCode::NotProved)?;
        let sig: &[u8; SIG_LEN] = sig.try_into().map_err(|_| ErrorCode::NotProved)?;
        if ephem_pqsig::verify(pk, PROOF, &proof_message(&self.hh, &self.remote), sig) { Ok(Some(ephem_pqsig::pin(pk))) } else { Err(ErrorCode::NotProved) }
    }

    /// The page knows the peer by post-quantum key `pin` (a contact, a room member): the chat goes
    /// on only if it proves it. Counts until the path's HELLO.
    pub fn expect(&mut self, pin: Pin) {
        if !self.hello_rx && self.proves() && self.peer_pq.is_none() {
            self.peer_pq = Some(pin);
        }
    }

    /// Whether this path has had the peer's HELLO.
    #[inline(always)]
    pub fn greeted(&self) -> bool {
        self.hello_rx
    }

    /// The post-quantum key the peer proved on this path.
    pub fn peer_pq(&self) -> Option<Pin> {
        self.peer_pq.filter(|_| self.hello_rx)
    }

    // ---- user actions ----

    /// Whether messages can be written: from the first connection on, and to a contact we dial
    /// before it too (they go out when it answers, §13.6).
    #[inline]
    fn writable(&self) -> bool {
        self.state != State::Closed && (self.ever_connected || self.calling())
    }

    fn queue(&mut self, now_ms: u64, h: OutHeader, text: &[u8], sink: &mut impl FnMut(Event<'_>)) -> Result<u64, ErrorCode> {
        let OutHeader { at, rf, ttl_s, reply } = h;
        if self.transfer || self.me_observer() {
            return Err(ErrorCode::NotPermitted);
        }
        if !self.writable() {
            return Err(ErrorCode::PeerOffline);
        }
        let seq = match at {
            Some(seq) => self.pending.push_at(seq, rf, ttl_s, reply, text).ok_or(ErrorCode::Backpressure)?.seq,
            None if self.pending.is_full() => return Err(ErrorCode::Backpressure),
            None => self.pending.push(rf, ttl_s, reply, text).seq,
        };
        if self.connected() {
            self.transmit_slot(seq, now_ms, sink)?;
        }
        Ok(seq)
    }

    /// Sends (or queues while the path is down) one chat message with the chat's current
    /// self-destruct timer; returns its `chat_seq`. `at`: a room gives every link the same
    /// sequence number (§14.3); `None` takes the next one of this link.
    pub fn send_chat(&mut self, now_ms: u64, at: Option<u64>, text: &[u8], reply: Option<MsgRef>, sink: &mut impl FnMut(Event<'_>)) -> Result<u64, ErrorCode> {
        if text.is_empty() || text.len() > MAX_TEXT {
            return Err(ErrorCode::MessageTooLarge);
        }
        if core::str::from_utf8(text).is_err() {
            return Err(ErrorCode::ProtocolMismatch);
        }
        self.send_message(now_ms, at, 0, text, reply, sink)
    }

    /// Announces a file (§11.8) like a chat message: `meta` is an encoded [`FileMeta`].
    pub fn send_file(&mut self, now_ms: u64, at: Option<u64>, meta: &[u8], reply: Option<MsgRef>, sink: &mut impl FnMut(Event<'_>)) -> Result<u64, ErrorCode> {
        if FileMeta::decode(meta).is_none() {
            return Err(ErrorCode::MessageTooLarge);
        }
        self.send_message(now_ms, at, rflags::FILE, meta, reply, sink)
    }

    fn send_message(&mut self, now_ms: u64, at: Option<u64>, rf: u8, text: &[u8], reply: Option<MsgRef>, sink: &mut impl FnMut(Event<'_>)) -> Result<u64, ErrorCode> {
        let ttl = self.chat_ttl_s;
        let rf = rf | if ttl != 0 { rflags::TTL } else { 0 } | if reply.is_some() { rflags::REPLY } else { 0 };
        let seq = self.queue(now_ms, OutHeader { at, rf, ttl_s: ttl, reply: reply.unwrap_or(MsgRef::NONE) }, text, sink)?;
        if ttl != 0
            && let Some(old) = self.own_timers.add(MsgRef { sender: self.me_idx, seq }, ttl, false)
        {
            sink(Event::Expired(old));
        }
        self.typing_sent = false;
        Ok(seq)
    }

    /// Sets the chat's self-destruct timer (either person in 1:1, only the owner in a room) and
    /// notifies the peer. `at` as for [`Self::send_chat`].
    pub fn set_ttl(&mut self, now_ms: u64, at: Option<u64>, ttl_s: u32, sink: &mut impl FnMut(Event<'_>)) -> Result<u64, ErrorCode> {
        if !TTL_CHOICES.contains(&ttl_s) || self.room.is_some_and(|r| r.my_role != RoomRole::Owner) {
            return Err(ErrorCode::NotPermitted);
        }
        let rf = rflags::SETTING | if ttl_s != 0 { rflags::TTL } else { 0 };
        let seq = self.queue(now_ms, OutHeader { at, rf, ttl_s, reply: MsgRef::NONE }, &[], sink)?;
        self.chat_ttl_s = ttl_s;
        Ok(seq)
    }

    /// Room member: adopts the room's timer set by the owner on another link (§14.3), so every
    /// link stamps our messages with the same TTL. Nothing is sent.
    pub fn apply_ttl(&mut self, ttl_s: u32) {
        debug_assert!(TTL_CHOICES.contains(&ttl_s));
        self.chat_ttl_s = ttl_s;
    }

    /// Edits one of our messages. A message still pending is rewritten in place, so a peer that
    /// did not get it yet only receives the final version. If the peer may have it, the edit is
    /// kept until the peer confirmed it, over reconnects too (§11.3).
    pub fn edit(&mut self, now_ms: u64, seq: u64, text: &[u8], sink: &mut impl FnMut(Event<'_>)) -> Result<(), ErrorCode> {
        if text.is_empty() || text.len() > MAX_TEXT || core::str::from_utf8(text).is_err() {
            return Err(ErrorCode::MessageTooLarge);
        }
        if self.me_observer() || seq == 0 || seq > self.pending.last() || self.ops.deleting(MsgRef { sender: self.me_idx, seq }) {
            return Err(ErrorCode::NotPermitted);
        }
        if self.state == State::Closed {
            return Err(ErrorCode::PeerOffline);
        }
        let mut reached = true;
        if let Some(slot) = self.pending.get(seq) {
            if slot.deleted || slot.rflags & (rflags::SETTING | rflags::FILE) != 0 {
                return Err(ErrorCode::NotPermitted);
            }
            reached = slot.sent;
        }
        let op = if reached { Some(self.ops.edit(seq, text).ok_or(ErrorCode::Backpressure)?) } else { None };
        if let Some(slot) = self.pending.get_mut(seq) {
            let old = slot.len as usize;
            slot.text[..text.len()].copy_from_slice(text);
            if old > text.len() {
                slot.text[text.len()..old].fill(0);
            }
            slot.len = text.len() as u16;
        }
        match op {
            Some(i) if self.connected() => self.transmit_edit(i, now_ms, sink),
            _ => Ok(()),
        }
    }

    /// Deletes a message. Ours: for everyone (one that was never sent is simply dropped). Someone
    /// else's: for me only (nothing is sent), or for everyone by the room owner (moderation). A
    /// delete for everyone is kept until the peer confirmed it, over reconnects too (§11.3).
    pub fn delete(&mut self, now_ms: u64, msg: MsgRef, sink: &mut impl FnMut(Event<'_>)) -> Result<(), ErrorCode> {
        let own = msg.sender == self.me_idx;
        if !own && !self.room.is_some_and(|r| r.my_role == RoomRole::Owner) {
            if msg.sender == self.peer_idx {
                self.peer_timers.remove(msg.seq);
            }
            return Ok(());
        }
        if own && (msg.seq == 0 || msg.seq > self.pending.last()) {
            return Err(ErrorCode::NotPermitted);
        }
        if !self.writable() {
            return Err(ErrorCode::PeerOffline);
        }
        let reached = !own || self.pending.get(msg.seq).is_none_or(|s| s.sent);
        let op = if reached { Some(self.ops.delete(msg, own).ok_or(ErrorCode::Backpressure)?) } else { None };
        if own {
            self.own_timers.remove(msg.seq);
            if let Some(slot) = self.pending.get_mut(msg.seq) {
                slot.deleted = true;
                let len = slot.len as usize;
                slot.text[..len].fill(0);
                slot.len = 0;
            }
            self.pending.trim();
        }
        match op {
            Some(i) if self.connected() => self.transmit_delete(i, now_ms, sink),
            _ => Ok(()),
        }
    }

    /// Loads the peer's file `seq` of `size` bytes, from `off` on (what is there from an earlier
    /// try). It goes on by itself over reconnects, until the last [`Event::FileData`], or
    /// [`Event::FileGone`], or [`Self::cancel_fetch`].
    pub fn fetch(&mut self, now_ms: u64, seq: u64, size: u32, off: u32, sink: &mut impl FnMut(Event<'_>)) -> Result<(), ErrorCode> {
        if self.transfer || seq == 0 || seq > self.chat_rx || off >= size || size > MAX_FILE {
            return Err(ErrorCode::NotPermitted);
        }
        if self.state == State::Closed {
            return Err(ErrorCode::PeerOffline);
        }
        self.drop_fetch(seq);
        let free = self.fetches.iter_mut().find(|f| f.is_none()).ok_or(ErrorCode::Backpressure)?;
        *free = Some(Fetch { seq, size, next: off, asked: off });
        self.ask_files(now_ms, sink)
    }

    /// Stops loading file `seq`. What the peer has sent already is ignored.
    pub fn cancel_fetch(&mut self, seq: u64) {
        self.drop_fetch(seq);
    }

    fn drop_fetch(&mut self, seq: u64) -> bool {
        self.fetches.iter_mut().find(|f| f.is_some_and(|f| f.seq == seq)).is_some_and(|f| f.take().is_some())
    }

    /// Asks for more of every file whose window is half used.
    fn ask_files(&mut self, now_ms: u64, sink: &mut impl FnMut(Event<'_>)) -> Result<(), ErrorCode> {
        if !self.connected() || !self.hello_rx {
            return Ok(());
        }
        let window = if self.tor { FILE_WINDOW_TOR } else { FILE_WINDOW };
        for i in 0..MAX_FETCHES {
            let Some(f) = &mut self.fetches[i] else { continue };
            let done = f.next == f.size;
            let len = (window - (f.asked - f.next)).min(f.size - f.asked);
            if !done && (len == 0 || f.asked - f.next > window / 2) {
                continue;
            }
            let (seq, off) = (f.seq, f.asked);
            f.asked += len;
            if done {
                self.fetches[i] = None; // told with a request for nothing
            }
            self.send_records(now_ms, sink, |b| {
                b.u8(rtype::FILE_GET)?;
                b.u8(0)?;
                b.u16(16)?;
                b.u64(seq)?;
                b.u32(off)?;
                b.u32(len)
            })?;
        }
        Ok(())
    }

    /// Answers [`Event::FileGet`]: `n` bytes (at most [`FILE_CHUNK`]) of our file `seq` from
    /// `off`. `fill` writes them straight into the frame, where they are encrypted in place.
    pub fn send_file_data(&mut self, now_ms: u64, seq: u64, off: u32, n: usize, fill: impl FnOnce(&mut [u8]), sink: &mut impl FnMut(Event<'_>)) -> Result<(), ErrorCode> {
        if n == 0 || n > FILE_CHUNK {
            return Err(ErrorCode::MessageTooLarge);
        }
        if !self.connected() {
            return Err(ErrorCode::PeerOffline);
        }
        self.send_records(now_ms, sink, |b| {
            b.u8(rtype::FILE_DATA)?;
            b.u8(0)?;
            b.u16((12 + n) as u16)?;
            b.u64(seq)?;
            b.u32(off)?;
            fill(b.space(n)?);
            Ok(())
        })
    }

    /// Answers [`Event::FileGet`]: our file `seq` is not there any more.
    pub fn send_file_gone(&mut self, now_ms: u64, seq: u64, sink: &mut impl FnMut(Event<'_>)) -> Result<(), ErrorCode> {
        if !self.connected() {
            return Err(ErrorCode::PeerOffline);
        }
        self.send_records(now_ms, sink, |b| frame::write_record(b, rtype::FILE_GONE, 0, &seq.to_le_bytes()))
    }

    /// The content of the peer's file `seq` is on screen, or will never come: its self-destruct
    /// countdown starts now.
    pub fn file_shown(&mut self, now_ms: u64, seq: u64) {
        self.peer_timers.release(seq, now_ms);
    }

    /// Reacts to a message (ours or the peer's); an empty `emoji` removes our reaction.
    pub fn react(&mut self, now_ms: u64, msg: MsgRef, emoji: &[u8], sink: &mut impl FnMut(Event<'_>)) -> Result<(), ErrorCode> {
        if emoji.len() > MAX_REACTION || core::str::from_utf8(emoji).is_err() {
            return Err(ErrorCode::MessageTooLarge);
        }
        let known = if msg.sender == self.me_idx {
            msg.seq <= self.pending.last()
        } else if msg.sender == self.peer_idx {
            msg.seq <= self.chat_rx
        } else {
            self.room.is_some() && msg.sender != NO_INDEX
        };
        if self.transfer || self.me_observer() || msg.seq == 0 || !known {
            return Err(ErrorCode::NotPermitted);
        }
        if !self.connected() {
            return Err(ErrorCode::PeerOffline);
        }
        let who = msg.sender;
        self.send_records(now_ms, sink, |b| {
            b.u8(rtype::REACT)?;
            b.u8(0)?;
            b.u16((1 + 8 + 1 + emoji.len()) as u16)?;
            b.u8(who)?;
            b.u64(msg.seq)?;
            b.u8(emoji.len() as u8)?;
            b.put(emoji)
        })
    }

    /// The user confirmed that the SAS matches (§10.4). On an identity transfer (§7.6) the
    /// receiver tells the sender; the sender passes the encrypted key file to send, which goes
    /// out once both sides have confirmed.
    pub fn confirm_sas(&mut self, now_ms: u64, identity: Option<&[u8]>, sink: &mut impl FnMut(Event<'_>)) -> Result<(), ErrorCode> {
        if !self.connected() {
            return Err(ErrorCode::PeerOffline);
        }
        self.sas_confirmed = true;
        if !self.transfer {
            return Ok(());
        }
        if self.role_is_receiver() {
            return self.send_records(now_ms, sink, |b| frame::write_record(b, rtype::IDENTITY_READY, 0, &[]));
        }
        let blob = identity.ok_or(ErrorCode::NotPermitted)?;
        if blob.is_empty() || blob.len() > MAX_IDENTITY {
            return Err(ErrorCode::KeyfileInvalid);
        }
        self.xfer = blob.to_vec();
        if self.peer_ready {
            self.send_identity_chunks(now_ms, sink)?;
        }
        Ok(())
    }

    /// The receiver of a transfer is the device that made the TRANSFER invite (§7.6).
    #[inline]
    fn role_is_receiver(&self) -> bool {
        self.code_flags & flags::TRANSFER != 0 && self.me_idx == 0
    }

    fn send_identity_chunks(&mut self, now_ms: u64, sink: &mut impl FnMut(Event<'_>)) -> Result<(), ErrorCode> {
        let mut blob = core::mem::take(&mut self.xfer);
        let total = blob.len().div_ceil(IDENTITY_CHUNK) as u16;
        for (i, chunk) in blob.chunks(IDENTITY_CHUNK).enumerate() {
            // Not padded: its size is no secret (always full chunks of one key file).
            self.send_frame(now_ms, false, sink, |b| {
                b.u8(rtype::IDENTITY_CHUNK)?;
                b.u8(0)?;
                b.u16((4 + chunk.len()) as u16)?;
                b.u16(i as u16)?;
                b.u16(total)?;
                b.put(chunk)
            })?;
        }
        blob.fill(0);
        sink(Event::IdentitySent);
        Ok(())
    }

    /// Sends a room record (§14) on this link.
    pub fn send_room(&mut self, now_ms: u64, rt: u8, body: &[u8], sink: &mut impl FnMut(Event<'_>)) -> Result<(), ErrorCode> {
        if self.code_flags & flags::GROUP == 0 || !matches!(rt, rtype::ROOM_STATE | rtype::ROOM_SIGNAL | rtype::ROOM_LEAVE) {
            return Err(ErrorCode::NotPermitted);
        }
        if !self.connected() {
            return Err(ErrorCode::PeerOffline);
        }
        self.send_records(now_ms, sink, |b| frame::write_record(b, rt, 0, body))
    }

    /// The user has seen the peer's messages up to `seq` (on screen, page visible).
    /// Starts their self-destruct countdowns and sends a coalesced READ if enabled.
    pub fn mark_read(&mut self, now_ms: u64, seq: u64, sink: &mut impl FnMut(Event<'_>)) {
        let seq = seq.min(self.chat_rx);
        if seq <= self.read_upto {
            return;
        }
        self.read_upto = seq;
        self.peer_timers.start_upto(seq, now_ms);
        if let Err(e) = self.maybe_send_read(now_ms, sink) {
            self.fail(e, sink);
        }
    }

    /// Rooms (§11.7): the peer's message `seq` was on screen. Starts its self-destruct countdown;
    /// nothing is sent (rooms have no read receipts).
    pub fn mark_shown(&mut self, now_ms: u64, seq: u64) {
        self.peer_timers.start(seq, now_ms);
    }

    /// The running self-destruct timers, ours then the peer's. A room keeps them when a link ends:
    /// its messages stay on screen (§14.3).
    pub fn timers(&self) -> (&[Timer], &[Timer]) {
        (self.own_timers.as_slice(), self.peer_timers.as_slice())
    }

    fn maybe_send_read(&mut self, now_ms: u64, sink: &mut impl FnMut(Event<'_>)) -> Result<(), ErrorCode> {
        if !self.settings.read_receipts || !self.connected() || self.read_upto <= self.read_sent || now_ms.saturating_sub(self.read_sent_ms) < READ_EVERY_MS {
            return Ok(());
        }
        let upto = self.read_upto;
        self.send_records(now_ms, sink, |b| frame::write_record(b, rtype::READ, 0, &upto.to_le_bytes()))?;
        self.read_sent = upto;
        self.read_sent_ms = now_ms;
        Ok(())
    }

    /// The user changed the receipt or typing setting during the chat (1:1 only; reciprocal: off =
    /// neither sent nor shown, §11.7). A connected peer is told, because without READ our
    /// self-destruct countdown at its side starts at delivery; a later HELLO tells the others.
    pub fn set_receipts(&mut self, now_ms: u64, read_receipts: bool, typing: bool, sink: &mut impl FnMut(Event<'_>)) {
        if (read_receipts, typing) == (self.settings.read_receipts, self.settings.typing) || self.state == State::Closed {
            return;
        }
        if !typing {
            // Takes a "typing" we sent back, and hides the peer's.
            self.typing(now_ms, false, sink);
            self.peer_typing(false, sink);
        }
        if read_receipts && !self.settings.read_receipts {
            // What was read while receipts were off is not reported afterwards.
            self.read_sent = self.read_sent.max(self.read_upto);
        }
        self.settings.read_receipts = read_receipts;
        self.settings.typing = typing;
        if !self.connected() {
            return;
        }
        let c = self.caps();
        if let Err(e) = self.send_records(now_ms, sink, |b| frame::write_record(b, rtype::CAPS, 0, &c.to_le_bytes())) {
            self.fail(e, sink);
        }
    }

    /// Composer activity. Sends TYPING at most every 3 s while typing, and 0 when it stops.
    pub fn typing(&mut self, now_ms: u64, active: bool, sink: &mut impl FnMut(Event<'_>)) {
        if !self.settings.typing || !self.connected() || self.me_observer() {
            return;
        }
        let send = if active { !self.typing_sent || now_ms.saturating_sub(self.typing_sent_ms) >= TYPING_EVERY_MS } else { self.typing_sent };
        if !send {
            return;
        }
        let v = active as u8;
        if let Err(e) = self.send_records(now_ms, sink, |b| frame::write_record(b, rtype::TYPING, 0, &[v])) {
            self.fail(e, sink);
            return;
        }
        self.typing_sent = active;
        self.typing_sent_ms = now_ms;
    }

    /// Timer input (driven by the adapter, e.g. every 1 s). `page_hidden` is sent in PING.
    pub fn tick(&mut self, now_ms: u64, page_hidden: bool, sink: &mut impl FnMut(Event<'_>)) {
        self.own_timers.expire(now_ms, |m| sink(Event::Expired(m)));
        self.peer_timers.expire(now_ms, |m| sink(Event::Expired(m)));
        match self.state {
            State::AwaitingAnswer if now_ms / 1000 > self.expires_at as u64 => {
                if self.ever_connected {
                    // An unanswered resume invite: back to waiting for another one.
                    if self.suspended_at_ms == 0 {
                        self.suspended_at_ms = now_ms;
                    }
                    self.state = State::Suspended;
                    sink(Event::Suspended);
                } else {
                    self.fail(if self.continued { ErrorCode::PeerOffline } else { ErrorCode::ExpiredInvite }, sink);
                }
                return;
            }
            State::Connecting if self.hs_deadline_ms != 0 && now_ms >= self.hs_deadline_ms => {
                self.path_lost(now_ms, ErrorCode::ConnectionTimeout, sink);
                return;
            }
            State::Connecting if self.seeking() => {
                self.seek(now_ms, sink);
                return;
            }
            State::Suspended if now_ms.saturating_sub(self.suspended_at_ms) >= SUSPEND_GRACE_MS && !self.waits() => {
                self.close_local();
                sink(Event::Closed(ErrorCode::PeerOffline));
                return;
            }
            State::Connected => {}
            _ => return,
        }
        if self.peer_typing_until != 0 && now_ms >= self.peer_typing_until {
            self.peer_typing(false, sink);
        }
        if now_ms.saturating_sub(self.last_rx_ms) >= DEGRADED_AFTER_MS && !self.degraded {
            self.degraded = true;
            sink(Event::Degraded);
        }
        if let Err(e) = self.maybe_send_read(now_ms, sink) {
            self.fail(e, sink);
            return;
        }
        // The path's offerer proposes; the next proposal waits for the answer to this one.
        if self.role == Role::Offerer && self.offer.is_none() && rekey_due(now_ms, self.rekey_at_ms, self.frames(), self.rekey_base) {
            let offer = Offer::random();
            if let Err(e) = self.send_records(now_ms, sink, |b| frame::write_record(b, rtype::REKEY, 0, offer.bytes())) {
                self.fail(e, sink);
                return;
            }
            self.offer = Some(offer);
        }
        // At once when our tab was hidden or shown: a side that only answers pings has no other.
        if now_ms.saturating_sub(self.last_tx_ms) < PING_IDLE_MS && page_hidden == self.told_hidden {
            return;
        }
        let mut body = [0u8; 9];
        body[..8].copy_from_slice(&now_ms.to_le_bytes());
        body[8] = page_hidden as u8;
        match self.send_records(now_ms, sink, |b| frame::write_record(b, rtype::PING, 0, &body)) {
            Ok(()) => self.told_hidden = page_hidden,
            Err(e) => self.fail(e, sink),
        }
    }

    /// Leaves the chat: sends GOODBYE if connected, then wipes keys and pending messages.
    pub fn close(&mut self, now_ms: u64, sink: &mut impl FnMut(Event<'_>)) {
        if self.can_say_goodbye() {
            let code = ErrorCode::PeerOffline.code().to_le_bytes();
            let _ = self.send_records(now_ms, sink, |b| frame::write_record(b, rtype::GOODBYE, 0, &code));
        }
        self.close_local();
    }

    /// Ends the chat because of `e` (reported to the peer when possible).
    pub fn abort(&mut self, e: ErrorCode, sink: &mut impl FnMut(Event<'_>)) {
        self.fail(e, sink);
    }

    /// A Tor host may close between message 2 and the dialer's HELLO: the dialer is told too.
    #[inline]
    fn can_say_goodbye(&self) -> bool {
        self.tr.is_some() && matches!(self.state, State::Connecting | State::Connected)
    }

    /// Wipes everything but the self-destruct timers: they hold no content, and a room still
    /// needs them ([`Self::timers`]).
    fn close_local(&mut self) {
        self.state = State::Closed;
        self.drop_path();
        self.my_e = None;
        self.their_commit = None;
        self.nonce = None;
        self.yielded = None;
        self.first_hh = None;
        self.m1_len = 0;
        self.xfer.fill(0);
        self.xfer.clear();
        self.pending.clear();
        self.ops.clear();
        self.fetches = [None; MAX_FETCHES];
        self.tx.fill(0);
    }

    fn fail(&mut self, e: ErrorCode, sink: &mut impl FnMut(Event<'_>)) {
        if self.state == State::Closed {
            return;
        }
        if self.can_say_goodbye() {
            let code = e.code().to_le_bytes();
            let _ = self.send_records(0, sink, |b| frame::write_record(b, rtype::GOODBYE, 0, &code));
        }
        self.close_local();
        sink(Event::Closed(e));
    }
}

#[cfg(test)]
mod tests;
