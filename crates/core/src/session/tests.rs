// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright 2026 Anton (darkcite)
//! Two sessions run against each other through an in-memory "network".

use super::*;
use core::fmt::Write;
use ephem_crypto::pq::OFFER_LEN;

const NOW_S: u32 = 1_790_000_000;
const NOW_MS: u64 = NOW_S as u64 * 1000;

fn local_sdp(ufrag: &str, fp: u8, mdns: &str, port: u16) -> ([u8; 1024], usize) {
    let mut out = [0u8; 1024];
    let mut b = Buf::new(&mut out);
    write!(
        b,
        "v=0\r\na=candidate:1 1 udp 2122260223 {mdns}.local {port} typ host\r\n\
         a=candidate:2 1 udp 2122260223 192.168.1.5 {port} typ host\r\n\
         a=candidate:3 1 udp 1686052607 203.0.113.9 {port} typ srflx raddr 0.0.0.0 rport 0\r\n\
         a=ice-ufrag:{ufrag}\r\na=ice-pwd:55bZhqbovQp1LFLkFt9yUC/k\r\na=fingerprint:sha-256 "
    )
    .unwrap();
    for i in 0..32 {
        write!(b, "{}{:02X}", if i > 0 { ":" } else { "" }, fp).unwrap();
    }
    b.put(b"\r\n").unwrap();
    let n = b.len();
    (out, n)
}

fn sdp_str(x: &([u8; 1024], usize)) -> &str {
    core::str::from_utf8(&x.0[..x.1]).unwrap()
}

/// Frames in flight from one side (copied, as the network would).
struct Wire {
    frames: Vec<Vec<u8>>,
}

#[derive(Default)]
struct Seen {
    sas: Option<Sas>,
    connects: u32,
    resumed: bool,
    sas_optional: Option<bool>,
    chats: Vec<(u64, Vec<u8>, u32, Option<MsgRef>)>,
    settings: Vec<u32>,
    edited: Vec<(u64, Vec<u8>)>,
    deleted: Vec<MsgRef>,
    expired: Vec<MsgRef>,
    delivered: u64,
    read: u64,
    typing: Option<bool>,
    hidden: Option<bool>,
    suspended: u32,
    restarted: u32,
    closed: Option<ErrorCode>,
    nick: Vec<u8>,
    reactions: Vec<(MsgRef, Vec<u8>)>,
    signals: Vec<(bool, IceParams)>,
    peer_ready: bool,
    identity_sent: bool,
    identity: Vec<u8>,
    device: Vec<Vec<u8>>,
    room: Vec<(u8, Vec<u8>)>,
    no_path: Option<ErrorCode>,
    slow: u32,
    onion: bool,
    wake: Vec<u8>,
    mail: Vec<u8>,
    call: Vec<u8>,
    kinds: Vec<(FileKind, u16)>,
    files: Vec<(u64, String, u32, u32)>,
    gets: Vec<(u64, u32, u32)>,
    data: Vec<(u64, u32, Vec<u8>)>,
    gone: Vec<u64>,
    told: Vec<(u64, u32)>,
}

fn sink<'w>(wire: &'w mut Wire, seen: &'w mut Seen) -> impl FnMut(Event<'_>) + 'w {
    move |e| match e {
        Event::Send(f) => wire.frames.push(f.to_vec()),
        Event::Connected { sas, resumed, .. } => {
            seen.sas = Some(sas);
            seen.connects += 1;
            seen.resumed = resumed;
        }
        Event::Hello { sas_optional, nick, .. } => {
            seen.sas_optional = Some(sas_optional);
            seen.nick = nick.to_vec();
        }
        Event::Reaction { msg, emoji, .. } => seen.reactions.push((msg, emoji.to_vec())),
        Event::Room { rtype, body } => seen.room.push((rtype, body.to_vec())),
        Event::SignalOffer(ice) => seen.signals.push((true, ice)),
        Event::SignalAnswer(ice) => seen.signals.push((false, ice)),
        Event::PeerReady => seen.peer_ready = true,
        Event::Device(b) => seen.device.push(b.to_vec()),
        Event::IdentitySent => seen.identity_sent = true,
        Event::IdentityReceived(b) => seen.identity = b.to_vec(),
        Event::Chat { msg, text, ttl_s, reply } => seen.chats.push((msg.seq, text.to_vec(), ttl_s, reply)),
        Event::File { msg, meta, ttl_s, .. } => {
            seen.files.push((msg.seq, meta.name.to_owned(), meta.size, ttl_s));
            seen.kinds.push((meta.kind, meta.width));
        }
        Event::FileGet { seq, off, len: 0 } => seen.told.push((seq, off)),
        Event::FileGet { seq, off, len } => seen.gets.push((seq, off, len)),
        Event::FileData { seq, off, bytes } => seen.data.push((seq, off, bytes.to_vec())),
        Event::FileGone { seq } => seen.gone.push(seq),
        Event::Setting { ttl_s, .. } => seen.settings.push(ttl_s),
        Event::Edited { msg, text } => seen.edited.push((msg.seq, text.to_vec())),
        Event::Deleted(m) => seen.deleted.push(m),
        Event::Expired(m) => seen.expired.push(m),
        Event::Delivered { seq } => seen.delivered = seq,
        Event::Read { seq } => seen.read = seq,
        Event::PeerTyping(t) => seen.typing = Some(t),
        Event::Suspended => seen.suspended += 1,
        Event::Closed(e) => seen.closed = Some(e),
        Event::PeerRestarted => seen.restarted += 1,
        Event::PeerHidden(h) => seen.hidden = Some(h),
        Event::NoPath(e) => seen.no_path = Some(e),
        Event::SlowPath => seen.slow += 1,
        Event::Onion => seen.onion = true,
        Event::Note(rtype::WAKE, b) => seen.wake = b.to_vec(),
        Event::Note(_, b) => seen.mail = b.to_vec(),
        Event::Call(b) => seen.call = b.to_vec(),
        Event::Degraded | Event::Alive => {}
    }
}

struct Side {
    id: Identity,
    s: Box<Session>,
    out: Wire,
    seen: Seen,
}

struct Pair {
    a: Side,
    b: Side,
    now: u64,
}

macro_rules! act {
    ($side:expr, $method:ident ( $($arg:expr),* )) => {{
        let side = &mut $side;
        let mut k = sink(&mut side.out, &mut side.seen);
        side.s.$method($($arg,)* &mut k)
    }};
}

impl Pair {
    /// Delivers everything in flight, both ways, until quiet.
    fn settle(&mut self) {
        for _ in 0..16 {
            let fa: Vec<Vec<u8>> = self.a.out.frames.drain(..).collect();
            let fb: Vec<Vec<u8>> = self.b.out.frames.drain(..).collect();
            if fa.is_empty() && fb.is_empty() {
                return;
            }
            for mut f in fa {
                let now = self.now;
                act!(self.b, on_frame(now, &mut f));
            }
            for mut f in fb {
                let now = self.now;
                act!(self.a, on_frame(now, &mut f));
            }
        }
        panic!("network never settled");
    }

    /// Both sides lose the path (frames in flight are lost too).
    fn cut(&mut self) {
        self.a.out.frames.clear();
        self.b.out.frames.clear();
        let now = self.now;
        act!(self.a, path_lost(now, ErrorCode::IceFailed));
        act!(self.b, path_lost(now, ErrorCode::IceFailed));
    }

    /// `resumer` makes a RESUME_INVITE, the other side answers, the path reconnects.
    fn resume(&mut self, a_resumes: bool) {
        let (sdp_x, sdp_y) = (local_sdp("RRRR", 0xCC, "2222b126-3aae-4a3e-b714-5d089ddfbff0", 41000), local_sdp("QQQQ", 0xDD, "3333b126-3aae-4a3e-b714-5d089ddfbff0", 42000));
        let (x, y) = if a_resumes { (&mut self.a, &mut self.b) } else { (&mut self.b, &mut self.a) };
        x.s.resume_invite([5; 16], NOW_S + 600).unwrap();
        let inv = x.s.build_code(&x.id, sdp_str(&sdp_x)).unwrap().to_vec();
        assert_eq!(Code::decode(&inv).unwrap().kind, Kind::ResumeInvite);
        y.s.accept_resume(&y.id, &inv, NOW_S).unwrap();
        let ans = y.s.build_code(&y.id, sdp_str(&sdp_y)).unwrap().to_vec();
        assert_eq!(Code::decode(&ans).unwrap().kind, Kind::ResumeAnswer);
        x.s.apply_answer(&x.id, &ans, NOW_S, false).unwrap();
        let now = self.now;
        if a_resumes {
            act!(self.a, on_open(now));
            act!(self.b, on_open(now));
        } else {
            act!(self.b, on_open(now));
            act!(self.a, on_open(now));
        }
        self.settle();
    }
}

fn connect_with(sa: Settings, sb: Settings, a_scanned: bool, b_scanned: bool) -> Pair {
    let mut p = armed(sa, sb, a_scanned, b_scanned);
    act!(p.b, on_open(NOW_MS));
    act!(p.a, on_open(NOW_MS));
    assert_eq!(p.a.out.frames.len(), 1);
    p.settle();
    p
}

/// Both codes are exchanged; the channel is not open yet.
fn armed(sa: Settings, sb: Settings, a_scanned: bool, b_scanned: bool) -> Pair {
    let alice = Identity::from_seed(&[1; 32]);
    let bob = Identity::from_seed(&[2; 32]);
    let mut a = Box::new(Session::offerer(&alice, [7; 16], [9; 16], NOW_S + 300, Privacy::Default, false, sa));
    let invite = a.build_code(&alice, sdp_str(&local_sdp("AAAA", 0xAA, "9090b126-3aae-4a3e-b714-5d089ddfbff0", 40000))).unwrap().to_vec();
    let mut b = Box::new(Session::answerer(&bob, &invite, NOW_S, Privacy::Default, false, sb, b_scanned).unwrap());
    let mut sdp = [0u8; MAX_SDP_LEN];
    assert!(b.remote_sdp(&mut sdp).unwrap().contains("a=setup:actpass"));
    let answer = b.build_code(&bob, sdp_str(&local_sdp("BBBB", 0xBB, "1111b126-3aae-4a3e-b714-5d089ddfbff0", 50000))).unwrap().to_vec();
    a.apply_answer(&alice, &answer, NOW_S + 10, a_scanned).unwrap();
    assert_eq!(a.apply_answer(&alice, &answer, NOW_S + 10, a_scanned), Err(ErrorCode::InviteConsumed));
    let r = a.remote_sdp(&mut sdp).unwrap();
    assert!(r.contains("a=setup:active") && r.contains("a=ice-ufrag:BBBB"));
    Pair {
        a: Side { id: alice, s: a, out: Wire { frames: vec![] }, seen: Seen::default() },
        b: Side { id: bob, s: b, out: Wire { frames: vec![] }, seen: Seen::default() },
        now: NOW_MS,
    }
}

fn connect() -> Pair {
    connect_with(Settings::default(), Settings::default(), false, false)
}

#[test]
fn handshake_hello_sas() {
    let p = connect();
    assert_eq!(p.a.s.state(), State::Connected);
    assert_eq!(p.b.s.state(), State::Connected);
    assert!(p.a.seen.sas.is_some() && p.a.seen.sas == p.b.seen.sas, "SAS equal on both sides");
    assert_eq!(p.a.seen.sas_optional, Some(false), "codes by link → SAS prompted");
    assert!(!p.a.seen.resumed);
    let q = connect_with(Settings::default(), Settings::default(), true, true);
    assert_eq!((q.a.seen.sas_optional, q.b.seen.sas_optional), (Some(true), Some(true)), "both scanned → optional");
    let q = connect_with(Settings::default(), Settings::default(), true, false);
    assert_eq!(q.a.seen.sas_optional, Some(false));
}

#[test]
fn chat_ack_read_rekey_close() {
    let mut p = connect();
    let seq = act!(p.a, send_chat(NOW_MS, None, "héllo".as_bytes(), None)).unwrap();
    p.settle();
    assert_eq!(p.b.seen.chats, vec![(1, "héllo".as_bytes().to_vec(), 0, None)]);
    assert_eq!(p.a.seen.delivered, seq);
    assert_eq!(p.a.s.pending_count(), 0);

    act!(p.b, mark_read(NOW_MS + 2000, 1));
    p.settle();
    assert_eq!(p.a.seen.read, 1);

    let r = act!(p.b, send_chat(NOW_MS, None, b"hi", Some(MsgRef { sender: 0, seq: 1 }))).unwrap();
    p.settle();
    assert_eq!(p.a.seen.chats[0].3, Some(MsgRef { sender: 0, seq: 1 }), "reply refers to Alice's message");
    assert_eq!(r, 1);

    act!(p.a, tick(NOW_MS + REKEY_MS, false));
    p.settle();
    act!(p.a, send_chat(NOW_MS, None, b"after rekey", None)).unwrap();
    p.settle();
    assert_eq!(p.b.seen.chats.len(), 2);
    assert!(p.b.seen.closed.is_none());

    act!(p.a, close(NOW_MS));
    p.settle();
    assert_eq!(p.b.seen.closed, Some(ErrorCode::PeerOffline));
    assert_eq!(p.b.s.state(), State::Closed);
}

#[test]
fn edit_delete_typing() {
    let mut p = connect();
    act!(p.a, send_chat(NOW_MS, None, b"typo", None)).unwrap();
    p.settle();
    act!(p.a, edit(NOW_MS, 1, b"fixed")).unwrap();
    p.settle();
    assert_eq!(p.b.seen.edited, vec![(1, b"fixed".to_vec())]);
    assert_eq!(act!(p.a, edit(NOW_MS, 9, b"x")), Err(ErrorCode::NotPermitted), "not our message");

    act!(p.a, delete(NOW_MS, MsgRef { sender: 0, seq: 1 })).unwrap();
    p.settle();
    assert_eq!(p.b.seen.deleted, vec![MsgRef { sender: 0, seq: 1 }]);
    act!(p.b, delete(NOW_MS, MsgRef { sender: 0, seq: 1 })).unwrap();
    assert!(p.a.out.frames.is_empty() && p.b.out.frames.is_empty(), "delete-for-me sends nothing");

    act!(p.a, typing(NOW_MS, true));
    p.settle();
    assert_eq!(p.b.seen.typing, Some(true));
    act!(p.a, typing(NOW_MS + 100, true));
    assert!(p.a.out.frames.is_empty(), "rate limited");
    act!(p.b, tick(NOW_MS + TYPING_CLEAR_MS, false));
    assert_eq!(p.b.seen.typing, Some(false), "cleared after 6 s");
    act!(p.a, typing(NOW_MS + 200, false));
    p.settle();
    act!(p.a, send_chat(NOW_MS, None, b"x", None)).unwrap();
    act!(p.a, typing(NOW_MS + 300, true));
    p.settle();
    assert_eq!(p.b.seen.typing, Some(true));
    act!(p.a, send_chat(NOW_MS, None, b"y", None)).unwrap();
    p.settle();
    assert_eq!(p.b.seen.typing, Some(false), "a message clears typing");
}

#[test]
fn receipts_and_typing_are_reciprocal() {
    let off = Settings { read_receipts: false, typing: false, ..Settings::default() };
    let mut p = connect_with(Settings::default(), off, false, false);
    act!(p.a, send_chat(NOW_MS, None, b"1", None)).unwrap();
    p.settle();
    act!(p.b, mark_read(NOW_MS + 5000, 1));
    p.settle();
    assert_eq!(p.a.seen.read, 0, "Bob does not send READ");
    act!(p.a, typing(NOW_MS, true));
    p.settle();
    assert_eq!(p.b.seen.typing, None, "Bob does not see typing");
    act!(p.b, typing(NOW_MS, true));
    assert!(p.b.out.frames.is_empty(), "Bob does not send typing");
}

/// UID-10: the settings change during a chat, on both sides of the rule.
#[test]
fn receipts_and_typing_change_during_a_chat() {
    let mut p = connect();
    act!(p.b, set_ttl(NOW_MS, None, 5)).unwrap();
    p.settle();
    act!(p.a, typing(NOW_MS, true));
    act!(p.b, typing(NOW_MS, true));
    p.settle();
    assert_eq!((p.a.seen.typing, p.b.seen.typing), (Some(true), Some(true)));
    let seq = act!(p.a, send_chat(NOW_MS, None, b"1", None)).unwrap();
    p.settle();
    act!(p.b, set_receipts(NOW_MS, false, false));
    assert_eq!(p.b.seen.typing, Some(false), "hidden at once");
    p.settle();
    assert_eq!(p.a.seen.typing, Some(false), "and taken back at the peer");
    // Neither sent nor shown.
    act!(p.a, typing(NOW_MS + 4_000, true));
    act!(p.b, typing(NOW_MS + 4_000, true));
    act!(p.b, mark_read(NOW_MS + 4_000, seq));
    p.settle();
    assert_eq!((p.a.seen.typing, p.b.seen.typing, p.a.seen.read), (Some(false), Some(false), 0));
    // No READ will come, so our countdown started when the peer turned receipts off.
    act!(p.a, tick(NOW_MS + 5_000, false));
    assert_eq!(p.a.seen.expired, vec![MsgRef { sender: 0, seq }]);
    // On again: what was read meanwhile is not reported, new messages are.
    act!(p.b, set_receipts(NOW_MS + 6_000, true, true));
    act!(p.b, tick(NOW_MS + 8_000, false));
    p.settle();
    assert_eq!(p.a.seen.read, 0);
    let seq = act!(p.a, send_chat(NOW_MS + 9_000, None, b"2", None)).unwrap();
    p.settle();
    act!(p.b, mark_read(NOW_MS + 9_000, seq));
    p.settle();
    assert_eq!(p.a.seen.read, seq);
}

#[test]
fn self_destruct() {
    let mut p = connect();
    act!(p.a, set_ttl(NOW_MS, None, 5)).unwrap();
    assert_eq!(act!(p.a, set_ttl(NOW_MS, None, 7)), Err(ErrorCode::NotPermitted));
    p.settle();
    assert_eq!(p.b.seen.settings, vec![5]);
    assert_eq!(p.b.s.chat_ttl(), 5, "either person sets it for both");
    let seq = act!(p.a, send_chat(NOW_MS, None, b"secret", None)).unwrap();
    p.settle();
    assert_eq!(p.b.seen.chats[0].2, 5);
    // Countdowns start when read (recipient) and when READ arrives (sender).
    act!(p.b, tick(NOW_MS + 60_000, false));
    act!(p.a, tick(NOW_MS + 60_000, false));
    assert!(p.a.seen.expired.is_empty() && p.b.seen.expired.is_empty());
    act!(p.b, mark_read(NOW_MS + 60_000, seq));
    p.settle();
    act!(p.b, tick(NOW_MS + 64_999, false));
    assert!(p.b.seen.expired.is_empty());
    act!(p.b, tick(NOW_MS + 65_000, false));
    act!(p.a, tick(NOW_MS + 65_000, false));
    assert_eq!(p.b.seen.expired, vec![MsgRef { sender: 0, seq }]);
    assert_eq!(p.a.seen.expired, vec![MsgRef { sender: 0, seq }]);
    act!(p.b, set_ttl(NOW_MS, None, 0)).unwrap();
    p.settle();
    assert_eq!(p.a.seen.settings, vec![0]);
    act!(p.a, send_chat(NOW_MS, None, b"plain", None)).unwrap();
    p.settle();
    assert_eq!(p.b.seen.chats.last().unwrap().2, 0);
}

#[test]
fn resume_resends_pending_and_keeps_seq() {
    let mut p = connect();
    act!(p.a, send_chat(NOW_MS, None, b"one", None)).unwrap();
    p.settle();
    p.cut();
    assert_eq!((p.a.seen.suspended, p.b.seen.suspended), (1, 1));
    assert_eq!(p.a.s.state(), State::Suspended);
    // Typed while offline: queued; edit and delete rewrite the queue in place.
    let s2 = act!(p.a, send_chat(NOW_MS, None, b"two (draft)", None)).unwrap();
    let s3 = act!(p.a, send_chat(NOW_MS, None, b"three", None)).unwrap();
    let s4 = act!(p.a, send_chat(NOW_MS, None, b"four", None)).unwrap();
    act!(p.a, edit(NOW_MS, s2, b"two")).unwrap();
    act!(p.a, delete(NOW_MS, MsgRef { sender: 0, seq: s3 })).unwrap();
    assert!(p.a.out.frames.is_empty(), "nothing sent while suspended");
    assert_eq!(p.a.s.pending_count(), 3);
    act!(p.a, edit(NOW_MS, 1, b"one!")).unwrap(); // delivered already: the edit waits for the peer

    // Bob sends the resume invite this time: roles of the path swap, chat state does not.
    p.resume(false);
    assert_eq!(p.a.s.state(), State::Connected);
    assert!(p.a.seen.resumed && p.b.seen.resumed);
    let got: Vec<(u64, &[u8])> = p.b.seen.chats.iter().map(|c| (c.0, c.1.as_slice())).collect();
    assert_eq!(got, vec![(1, &b"one"[..]), (s2, &b"two"[..]), (s4, &b"four"[..])], "final versions only, deleted never sent");
    assert_eq!(p.b.seen.edited, vec![(1, b"one!".to_vec())]);
    assert!(p.b.seen.deleted.is_empty(), "the peer never had it");
    assert_eq!(p.a.s.pending_count(), 0);

    // Messages and replies keep working across the new path in both directions.
    act!(p.b, send_chat(NOW_MS, None, b"back", Some(MsgRef { sender: 0, seq: s4 }))).unwrap();
    p.settle();
    assert_eq!(p.a.seen.chats.last().unwrap().3, Some(MsgRef { sender: 0, seq: s4 }));

    // Cut while frames are in flight: the unacked message is resent after the next resume.
    act!(p.a, send_chat(NOW_MS, None, b"lost in flight", None)).unwrap();
    p.cut();
    p.resume(true);
    assert_eq!(p.b.seen.chats.last().unwrap().1, b"lost in flight".to_vec());
    let n = p.b.seen.chats.len();
    p.cut();
    p.resume(true);
    assert_eq!(p.b.seen.chats.len(), n, "nothing duplicated");
}

#[test]
fn resume_is_bound_to_chat_and_peer() {
    let mut p = connect();
    p.cut();
    let sdp = local_sdp("RRRR", 0xCC, "2222b126-3aae-4a3e-b714-5d089ddfbff0", 41000);
    p.a.s.resume_invite([5; 16], NOW_S + 600).unwrap();
    let mut inv = p.a.s.build_code(&p.a.id, sdp_str(&sdp)).unwrap().to_vec();
    // A stranger cannot use it.
    let mallory = Identity::from_seed(&[3; 32]);
    let mut m = Session::offerer(&mallory, [1; 16], [1; 16], NOW_S + 300, Privacy::Default, false, Settings::default());
    assert_eq!(m.accept_resume(&mallory, &inv, NOW_S), Err(ErrorCode::InvalidRoom));
    // Wrong room id.
    inv[4 + 16] ^= 1;
    assert_eq!(p.b.s.accept_resume(&p.b.id, &inv, NOW_S), Err(ErrorCode::InvalidRoom));
    inv[4 + 16] ^= 1;
    // Wrong static key.
    inv[4 + 32] ^= 1;
    assert_eq!(p.b.s.accept_resume(&p.b.id, &inv, NOW_S), Err(ErrorCode::AuthFailed));
    inv[4 + 32] ^= 1;
    assert!(p.b.s.accept_resume(&p.b.id, &inv, NOW_S).is_ok());
}

#[test]
fn suspended_grace_and_first_path_failure() {
    let mut p = connect();
    p.cut();
    act!(p.a, tick(NOW_MS + SUSPEND_GRACE_MS - 1, false));
    assert!(p.a.seen.closed.is_none());
    act!(p.a, tick(NOW_MS + SUSPEND_GRACE_MS, false));
    assert_eq!(p.a.seen.closed, Some(ErrorCode::PeerOffline));

    // Before the first connection a lost path ends the chat with the adapter's reason.
    let alice = Identity::from_seed(&[1; 32]);
    let mut s = Session::offerer(&alice, [7; 16], [9; 16], NOW_S + 300, Privacy::Default, false, Settings::default());
    let mut w = Wire { frames: vec![] };
    let mut seen = Seen::default();
    s.path_lost(NOW_MS, ErrorCode::NoDirectPath, &mut sink(&mut w, &mut seen));
    assert_eq!(seen.closed, Some(ErrorCode::NoDirectPath));
    assert_eq!(s.send_chat(NOW_MS, None, b"x", None, &mut sink(&mut w, &mut seen)), Err(ErrorCode::PeerOffline));
}

#[test]
fn tamper_closes() {
    let mut p = connect();
    act!(p.a, send_chat(NOW_MS, None, b"x", None)).unwrap();
    p.a.out.frames[0][HEADER_LEN] ^= 1;
    p.settle();
    assert_eq!(p.b.seen.closed, Some(ErrorCode::CryptoFailed));
    assert_eq!(p.b.s.state(), State::Closed);
}

#[test]
fn privacy_filter_and_expiry() {
    let alice = Identity::from_seed(&[1; 32]);
    let bob = Identity::from_seed(&[2; 32]);
    let sdp = local_sdp("AAAA", 0xAA, "9090b126-3aae-4a3e-b714-5d089ddfbff0", 40000);
    for (mode, want) in [(Privacy::LanOnly, 1), (Privacy::Default, 2), (Privacy::MaxConnectivity, 3)] {
        let mut a = Session::offerer(&alice, [7; 16], [9; 16], NOW_S + 300, mode, false, Settings::default());
        let c = Code::decode(a.build_code(&alice, sdp_str(&sdp)).unwrap()).unwrap();
        assert_eq!(c.ice.n_cand, want, "{mode:?}");
        assert_eq!(c.flags & flags::LAN_ONLY != 0, mode == Privacy::LanOnly);
    }
    let mut a = Session::offerer(&alice, [7; 16], [9; 16], NOW_S + 300, Privacy::Default, false, Settings::default());
    let inv = a.build_code(&alice, sdp_str(&sdp)).unwrap().to_vec();
    let late = NOW_S + 300 + SKEW_S + 1;
    assert_eq!(Session::answerer(&bob, &inv, late, Privacy::Default, false, Settings::default(), false).err(), Some(ErrorCode::ExpiredInvite));
    assert_eq!(Session::answerer(&alice, &inv, NOW_S, Privacy::Default, false, Settings::default(), false).err(), Some(ErrorCode::InvalidInvite), "own invite");
    let mut w = Wire { frames: vec![] };
    let mut seen = Seen::default();
    a.tick(NOW_MS + 301_000, false, &mut sink(&mut w, &mut seen));
    assert_eq!(seen.closed, Some(ErrorCode::ExpiredInvite));
    assert!(w.frames.is_empty(), "nothing sent before a channel exists");
}

#[test]
fn nickname_reactions_and_app_rtt() {
    let mut named = Settings::default();
    assert!(named.set_nick("Алиса".as_bytes()));
    assert!(!named.set_nick(&[b'x'; 33]));
    let mut p = connect_with(named, Settings::default(), false, false);
    assert_eq!(p.b.seen.nick, "Алиса".as_bytes());
    assert!(p.a.seen.nick.is_empty());

    act!(p.a, send_chat(NOW_MS, None, b"hi", None)).unwrap();
    p.settle();
    act!(p.b, react(NOW_MS, MsgRef { sender: 0, seq: 1 }, "👍".as_bytes())).unwrap();
    act!(p.a, react(NOW_MS, MsgRef { sender: 0, seq: 1 }, "🎉".as_bytes())).unwrap();
    p.settle();
    assert_eq!(p.a.seen.reactions, vec![(MsgRef { sender: 0, seq: 1 }, "👍".as_bytes().to_vec())]);
    assert_eq!(p.b.seen.reactions, vec![(MsgRef { sender: 0, seq: 1 }, "🎉".as_bytes().to_vec())]);
    act!(p.b, react(NOW_MS, MsgRef { sender: 0, seq: 1 }, b"")).unwrap();
    p.settle();
    assert_eq!(p.a.seen.reactions[1].1, b"", "empty removes");
    assert_eq!(act!(p.b, react(NOW_MS, MsgRef { sender: 0, seq: 9 }, b"x")), Err(ErrorCode::NotPermitted), "unknown message");
    assert_eq!(act!(p.b, react(NOW_MS, MsgRef { sender: 0, seq: 1 }, &[b'x'; 33])), Err(ErrorCode::MessageTooLarge));

    act!(p.a, tick(NOW_MS + PING_IDLE_MS, false));
    p.now = NOW_MS + PING_IDLE_MS + 40;
    p.settle();
    let d = p.a.s.diag(NOW_MS + PING_IDLE_MS + 40);
    assert_eq!(d.app_rtt_ms, 40, "PING→PONG");
    assert_eq!(d.rekeys, 0);
}

#[test]
fn in_band_ice_restart_signals() {
    let mut p = connect();
    let sdp = local_sdp("NEWU", 0xAA, "5555b126-3aae-4a3e-b714-5d089ddfbff0", 43000);
    // Bob (the path's answerer, DTLS client) re-offers; Alice answers.
    act!(p.b, signal(NOW_MS, true, sdp_str(&sdp))).unwrap();
    p.settle();
    let (offer, ice) = p.a.seen.signals[0];
    assert!(offer && ice.ufrag.as_str() == "NEWU");
    let mut out = [0u8; MAX_SDP_LEN];
    let r = p.a.s.render_signal(&ice, true, &mut out).unwrap();
    assert!(r.contains("a=setup:actpass") && r.contains(" 3 IN IP4"), "re-offer, version 3");
    act!(p.a, signal(NOW_MS, false, sdp_str(&local_sdp("ANSW", 0xBB, "6666b126-3aae-4a3e-b714-5d089ddfbff0", 44000)))).unwrap();
    p.settle();
    let (offer, ice) = p.b.seen.signals[0];
    assert!(!offer);
    // Alice was the DTLS server (she offered first), so her re-answer is rendered passive for Bob.
    let r = p.b.s.render_signal(&ice, false, &mut out).unwrap();
    assert!(r.contains("a=setup:passive"));
    // And Alice renders Bob's answers as active.
    let r = p.a.s.render_signal(&ice, false, &mut out).unwrap();
    assert!(r.contains("a=setup:active") && r.contains(" 4 IN IP4"));
}

/// A relay server that answered too late for the code may come in a restart, and is no foreign one.
#[test]
fn a_restart_may_name_a_relay_server() {
    let mut p = connect();
    assert!(!p.a.s.peer_relayed());
    let mut sdp = local_sdp("NEWU", 0xAA, "5555b126-3aae-4a3e-b714-5d089ddfbff0", 43000);
    let relay = b"a=candidate:9 1 udp 1000 203.0.113.7 3478 typ relay raddr 0.0.0.0 rport 0\r\n";
    sdp.0[sdp.1..sdp.1 + relay.len()].copy_from_slice(relay);
    sdp.1 += relay.len();
    act!(p.b, signal(NOW_MS, true, sdp_str(&sdp))).unwrap();
    p.settle();
    let (_, ice) = p.a.seen.signals[0];
    let mut out = [0u8; MAX_SDP_LEN];
    p.a.s.render_signal(&ice, true, &mut out).unwrap();
    assert!(p.a.s.peer_relayed() && !p.b.s.peer_relayed());
}

/// Old device (Bob, signed in) sends its key file to a new device (Alice, TRANSFER invite).
#[test]
fn identity_transfer() {
    let new_dev = Identity::from_seed(&[5; 32]);
    let old_dev = Identity::from_seed(&[6; 32]);
    let mut a = Box::new(Session::transfer_receiver(&new_dev, [7; 16], [9; 16], NOW_S + 300, Privacy::Default, false));
    let invite = a.build_code(&new_dev, sdp_str(&local_sdp("AAAA", 0xAA, "9090b126-3aae-4a3e-b714-5d089ddfbff0", 40000))).unwrap().to_vec();
    assert_ne!(Code::decode(&invite).unwrap().flags & flags::TRANSFER, 0);
    let mut b = Box::new(Session::answerer(&old_dev, &invite, NOW_S, Privacy::Default, false, Settings::default(), true).unwrap());
    assert!(b.transfer());
    let answer = b.build_code(&old_dev, sdp_str(&local_sdp("BBBB", 0xBB, "1111b126-3aae-4a3e-b714-5d089ddfbff0", 50000))).unwrap().to_vec();
    a.apply_answer(&new_dev, &answer, NOW_S, true).unwrap();
    let mut p = Pair {
        a: Side { id: new_dev, s: a, out: Wire { frames: vec![] }, seen: Seen::default() },
        b: Side { id: old_dev, s: b, out: Wire { frames: vec![] }, seen: Seen::default() },
        now: NOW_MS,
    };
    act!(p.b, on_open(NOW_MS));
    act!(p.a, on_open(NOW_MS));
    p.settle();
    assert_eq!(p.a.seen.sas_optional, Some(false), "SAS mandatory even when both scanned");
    assert_eq!(act!(p.b, send_chat(NOW_MS, None, b"x", None)), Err(ErrorCode::NotPermitted), "not a chat");

    let blob: Vec<u8> = (0..30_000u32).map(|i| (i * 7) as u8).collect();
    // Old device confirms first: nothing is sent until the new device confirms too.
    act!(p.b, confirm_sas(NOW_MS, Some(&blob))).unwrap();
    assert!(p.b.out.frames.is_empty());
    act!(p.a, confirm_sas(NOW_MS, None)).unwrap();
    p.settle();
    assert!(p.b.seen.peer_ready && p.b.seen.identity_sent);
    assert_eq!(p.a.seen.identity, blob, "3 chunks reassembled");
    assert!(p.a.seen.closed.is_none() && p.b.seen.closed.is_none());
}

#[test]
fn sas_confirm_on_a_normal_chat_sends_nothing() {
    // Outside a TRANSFER link a confirmed SAS never starts an identity transfer.
    let mut p = connect();
    assert_eq!(act!(p.b, confirm_sas(NOW_MS, Some(b"x"))), Ok(()), "plain SAS confirm");
    assert!(p.b.out.frames.is_empty(), "no transfer on a normal chat");
}

// ---- rooms (§14) ----------------------------------------------------------------------------

use crate::room::{self, RoomRole, RoomState};
use ephem_crypto::seal;

const ROOM: [u8; 16] = [0x42; 16];

/// A connected pairwise room link between `x` (offerer) and `y` (answerer) of room `ROOM`.
fn group_link(x_seed: u8, y_seed: u8, extra: u8) -> Pair {
    let (xi, yi) = (Identity::from_seed(&[x_seed; 32]), Identity::from_seed(&[y_seed; 32]));
    let mut x = Box::new(Session::offerer(&xi, [x_seed ^ y_seed; 16], ROOM, NOW_S + 300, Privacy::Default, false, Settings::default()));
    x.add_flags(flags::GROUP | extra);
    let inv = x.build_code(&xi, sdp_str(&local_sdp("XXXX", x_seed, "9090b126-3aae-4a3e-b714-5d089ddfbff0", 40000))).unwrap().to_vec();
    let mut y = Box::new(Session::answerer(&yi, &inv, NOW_S, Privacy::Default, false, Settings::default(), false).unwrap());
    let ans = y.build_code(&yi, sdp_str(&local_sdp("YYYY", y_seed, "1111b126-3aae-4a3e-b714-5d089ddfbff0", 50000))).unwrap().to_vec();
    x.apply_answer(&xi, &ans, NOW_S, false).unwrap();
    let mut p = Pair { a: Side { id: xi, s: x, out: Wire { frames: vec![] }, seen: Seen::default() }, b: Side { id: yi, s: y, out: Wire { frames: vec![] }, seen: Seen::default() }, now: NOW_MS };
    act!(p.b, on_open(NOW_MS));
    act!(p.a, on_open(NOW_MS));
    p.settle();
    assert_eq!(p.a.s.state(), State::Connected);
    p
}

fn set_link(side: &mut Side, me: u8, peer: u8, my_role: RoomRole, peer_role: RoomRole) {
    side.s.set_room(crate::session::RoomLink { me, peer, my_role, peer_role });
}

#[test]
fn room_state_intro_roles_and_moderation() {
    use RoomRole::{Member, Observer, Owner};
    // Owner O (seed 1) invites A (seed 2, member) and B (seed 3, observer).
    let mut oa = group_link(1, 2, 0);
    let mut ob = group_link(1, 3, flags::OBSERVER);
    assert_ne!(ob.b.s.code_flags() & flags::OBSERVER, 0, "role requested in the invite");
    let owner = Identity::from_seed(&[1; 32]);
    let mut st = RoomState::new(ROOM, &owner);
    let a_idx = st.admit(oa.b.id.peer_id(), oa.b.id.sign_pk(), oa.a.s.peer_pq(), Member).unwrap();
    let b_idx = st.admit(ob.b.id.peer_id(), ob.b.id.sign_pk(), ob.a.s.peer_pq(), Observer).unwrap();
    set_link(&mut oa.a, 0, a_idx, Owner, Member);
    set_link(&mut ob.a, 0, b_idx, Owner, Observer);

    // The signed state reaches both; each verifies it against the owner's key from HELLO.
    let blob = st.sign(&owner).body(true).to_vec();
    act!(oa.a, send_room(NOW_MS, rtype::ROOM_STATE, &blob)).unwrap();
    act!(ob.a, send_room(NOW_MS, rtype::ROOM_STATE, &blob)).unwrap();
    oa.settle();
    ob.settle();
    for (link, idx, role) in [(&mut oa, a_idx, Member), (&mut ob, b_idx, Observer)] {
        let (rt, body) = link.b.seen.room.pop().unwrap();
        assert_eq!(rt, rtype::ROOM_STATE);
        let got = RoomState::verify(&body, &owner.peer_id(), &link.b.s.peer_sign_pk(), link.b.s.peer_pq().as_ref()).unwrap();
        assert_eq!(got, st);
        assert!(got.members.iter().all(|m| m.pq.is_some()), "the members' keys are in it");
        set_link(&mut link.b, idx, 0, role, Owner);
    }

    // Introduction A → B through O: A offers, sealed for B; O forwards what it cannot read.
    let (ai, bi) = (Identity::from_seed(&[2; 32]), Identity::from_seed(&[3; 32]));
    let mut ab_a = Box::new(Session::offerer(&ai, [0x77; 16], ROOM, NOW_S + 300, Privacy::Default, false, Settings::default()));
    ab_a.add_flags(flags::GROUP);
    let inv = ab_a.build_code(&ai, sdp_str(&local_sdp("ABAB", 0xAB, "2222b126-3aae-4a3e-b714-5d089ddfbff0", 41000))).unwrap().to_vec();
    let sealed = seal::seal(&ai, &bi.peer_id(), &room::seal_context(&ROOM, a_idx, b_idx), &inv);
    act!(oa.b, send_room(NOW_MS, rtype::ROOM_SIGNAL, &room::signal_encode(a_idx, b_idx, &sealed))).unwrap();
    oa.settle();
    let (_, sig) = oa.a.seen.room.pop().unwrap();
    let (from, to, boxed) = room::signal_decode(&sig).unwrap();
    assert_eq!((from, to), (a_idx, b_idx), "owner checks `from` = the member on this link");
    assert!(seal::open(&owner, &ai.peer_id(), &room::seal_context(&ROOM, from, to), boxed).is_none(), "owner cannot read it");
    let mut tampered = boxed.to_vec();
    tampered[20] ^= 1;
    assert!(seal::open(&bi, &ai.peer_id(), &room::seal_context(&ROOM, from, to), &tampered).is_none(), "owner cannot alter it");
    let code = seal::open(&bi, &ai.peer_id(), &room::seal_context(&ROOM, from, to), boxed).unwrap();
    assert_eq!(Code::decode(&code).unwrap().static_pk, st.member(a_idx).unwrap().peer.0, "B checks the key against the signed state");
    let mut ab_b = Box::new(Session::answerer(&bi, &code, NOW_S, Privacy::Default, false, Settings::default(), false).unwrap());
    let ans = ab_b.build_code(&bi, sdp_str(&local_sdp("BABA", 0xBA, "3333b126-3aae-4a3e-b714-5d089ddfbff0", 42000))).unwrap().to_vec();
    ab_a.apply_answer(&ai, &ans, NOW_S, false).unwrap();
    let mut ab = Pair { a: Side { id: ai, s: ab_a, out: Wire { frames: vec![] }, seen: Seen::default() }, b: Side { id: bi, s: ab_b, out: Wire { frames: vec![] }, seen: Seen::default() }, now: NOW_MS };
    set_link(&mut ab.a, a_idx, b_idx, Member, Observer);
    set_link(&mut ab.b, b_idx, a_idx, Observer, Member);
    act!(ab.b, on_open(NOW_MS));
    act!(ab.a, on_open(NOW_MS));
    ab.settle();
    assert_eq!(ab.a.s.state(), State::Connected, "direct A↔B link");

    // One room message, the same (sender, seq) on every link (§14.3).
    act!(oa.b, send_chat(NOW_MS, Some(1), b"hello room", None)).unwrap();
    act!(ab.a, send_chat(NOW_MS, Some(1), b"hello room", None)).unwrap();
    oa.settle();
    ab.settle();
    assert_eq!(oa.a.seen.chats[0].0, 1);
    assert_eq!(ab.b.seen.chats[0].0, 1);
    // The owner replies to A's message on its link to B: the quote names A (a third party for that link).
    act!(ob.a, send_chat(NOW_MS, Some(1), b"re", Some(MsgRef { sender: a_idx, seq: 1 }))).unwrap();
    ob.settle();
    assert_eq!(ob.b.seen.chats[0].3, Some(MsgRef { sender: a_idx, seq: 1 }));

    // Observers are read-only: locally refused, and dropped by every receiver even if forced.
    assert_eq!(act!(ab.b, send_chat(NOW_MS, Some(1), b"x", None)), Err(ErrorCode::NotPermitted));
    set_link(&mut ab.b, b_idx, a_idx, Member, Member); // a lying observer
    act!(ab.b, send_chat(NOW_MS, Some(1), b"sneaky", None)).unwrap();
    act!(ab.b, delete(NOW_MS, MsgRef { sender: b_idx, seq: 1 })).unwrap();
    ab.settle();
    assert!(ab.a.seen.chats.is_empty() && ab.a.seen.deleted.is_empty(), "A drops what an observer sends");
    assert!(ab.a.seen.closed.is_none());

    // Owner moderation: O deletes A's message for everyone; a member cannot.
    act!(ob.a, delete(NOW_MS, MsgRef { sender: a_idx, seq: 1 })).unwrap();
    ob.settle();
    assert_eq!(ob.b.seen.deleted, vec![MsgRef { sender: a_idx, seq: 1 }]);
    // ... and on its link to the author, whose own copy goes too.
    act!(oa.a, delete(NOW_MS, MsgRef { sender: a_idx, seq: 1 })).unwrap();
    oa.settle();
    assert_eq!(oa.b.seen.deleted, vec![MsgRef { sender: a_idx, seq: 1 }]);
    act!(ab.a, delete(NOW_MS, MsgRef { sender: 0, seq: 1 })).unwrap();
    assert!(ab.a.out.frames.is_empty(), "a member's delete of someone else's message stays local");
    // Only the owner sets the room timer.
    assert_eq!(act!(oa.b, set_ttl(NOW_MS, Some(2), 60)), Err(ErrorCode::NotPermitted));
    act!(oa.a, set_ttl(NOW_MS, Some(2), 60)).unwrap();
    oa.settle();
    assert_eq!(oa.b.seen.settings, vec![60]);
}

#[test]
fn room_records_only_on_room_links() {
    let mut p = connect();
    assert_eq!(act!(p.a, send_room(NOW_MS, rtype::ROOM_STATE, b"x")), Err(ErrorCode::NotPermitted));
}

/// Tor mode (§28.4): one-way invite, Noise IK, the host picks the stream by decrypting message 1,
/// and the dialer redials after a loss (same handshake, pinned key).
#[test]
fn tor_invite_ik_handshake_and_redial() {
    let (ha, hb) = (Identity::from_seed(&[1; 32]), Identity::from_seed(&[2; 32]));
    let host = Session::tor_host(&ha, [0x51; 16], [0x52; 16], NOW_S + 300, Settings::default());
    let invite = host.local_code().to_vec();
    assert_eq!(invite.len(), ephem_proto::code::TOR_CODE_LEN);
    let c = Code::decode(&invite).unwrap();
    assert_eq!((c.kind, c.onion_pk, c.static_pk), (Kind::TorInvite, ha.onion_pk(), ha.peer_id().0));
    let dialer = Session::tor_dialer(&hb, &invite, NOW_S, Settings::default(), true).unwrap();
    let mut p = Pair { a: Side { id: ha, s: Box::new(host), out: Wire { frames: vec![] }, seen: Seen::default() }, b: Side { id: hb, s: Box::new(dialer), out: Wire { frames: vec![] }, seen: Seen::default() }, now: NOW_MS };

    // Another chat of the host (other invite) must not take the stream.
    let mut other = Session::tor_host(&p.a.id, [0x61; 16], [0x62; 16], NOW_S + 300, Settings::default());
    p.b.s.tor_dial(&p.b.id).unwrap();
    act!(p.b, on_open(NOW_MS));
    let msg1 = p.b.out.frames.remove(0);
    let (mut w, mut s) = (Wire { frames: vec![] }, Seen::default());
    assert_eq!(other.tor_accept(&p.a.id, NOW_MS, &msg1, |_| true, &mut sink(&mut w, &mut s)), Ok(false), "not its invite");
    let id = Identity::from_seed(&[1; 32]); // the host's identity (Identity is not Clone)
    assert_eq!(act!(p.a, tor_accept(&id, NOW_MS, &msg1, |_| true)), Ok(true));
    p.settle();
    assert_eq!(p.a.s.state(), State::Connected);
    assert_eq!(p.b.s.state(), State::Connected);
    assert_eq!(p.a.seen.sas, p.b.seen.sas, "same SAS");
    assert_eq!(p.a.s.remote(), p.b.id.peer_id(), "the host learned the dialer's key");
    assert_eq!(p.a.s.peer_onion(), p.b.id.onion_pk(), "and its onion key");
    assert_eq!(p.b.s.peer_onion(), p.a.id.onion_pk());
    act!(p.b, send_chat(NOW_MS, None, b"over tor", None)).unwrap();
    p.settle();
    assert_eq!(p.a.seen.chats[0].1, b"over tor");

    // The stream drops; a message is queued; the dialer redials; the host takes the new stream
    // only from the pinned key.
    p.cut();
    act!(p.a, send_chat(NOW_MS, None, b"while away", None)).unwrap();
    let intruder = Identity::from_seed(&[9; 32]);
    let mut fake = Session::tor_dialer(&intruder, &invite, NOW_S, Settings::default(), false).unwrap();
    fake.tor_dial(&intruder).unwrap();
    let (mut w, mut s) = (Wire { frames: vec![] }, Seen::default());
    fake.on_open(NOW_MS, &mut sink(&mut w, &mut s));
    assert_eq!(act!(p.a, tor_accept(&id, NOW_MS, &w.frames[0], |_| true)), Ok(false), "only the pinned peer may resume");
    p.b.s.tor_dial(&p.b.id).unwrap();
    act!(p.b, on_open(NOW_MS));
    let msg1 = p.b.out.frames.remove(0);
    assert_eq!(act!(p.a, tor_accept(&id, NOW_MS, &msg1, |_| true)), Ok(true));
    p.settle();
    assert!(p.b.seen.resumed);
    assert_eq!(p.b.seen.chats.last().unwrap().1, b"while away", "queued message delivered after the redial");
}

/// Tor mode (§28.7): a contact dials the stored onion without an invite; the host accepts only
/// keys in its contacts, and an invite host does not take a contact's stream.
#[test]
fn tor_contact_dial() {
    let (ha, hb) = (Identity::from_seed(&[3; 32]), Identity::from_seed(&[4; 32]));
    let (a_key, b_key) = (ha.peer_id(), hb.peer_id());
    let host = Session::tor_contact_host(&ha, Settings::default(), [0; 16]);
    let dialer = Session::tor_contact_dialer(&hb, a_key, ha.onion_pk(), Settings::default(), [0; 16]);
    assert!(host.contact() && dialer.contact());
    assert_eq!(dialer.peer_onion(), ha.onion_pk());
    let mut p = Pair { a: Side { id: ha, s: Box::new(host), out: Wire { frames: vec![] }, seen: Seen::default() }, b: Side { id: hb, s: Box::new(dialer), out: Wire { frames: vec![] }, seen: Seen::default() }, now: NOW_MS };
    p.b.s.tor_dial(&p.b.id).unwrap();
    act!(p.b, on_open(NOW_MS));
    let msg1 = p.b.out.frames.remove(0);
    let id = Identity::from_seed(&[3; 32]);
    let (mut w, mut s) = (Wire { frames: vec![] }, Seen::default());
    let mut invite_host = Session::tor_host(&id, [0x71; 16], [0x72; 16], NOW_S + 300, Settings::default());
    assert_eq!(invite_host.tor_accept(&id, NOW_MS, &msg1, |_| true, &mut sink(&mut w, &mut s)), Ok(false), "an invite does not take a contact's stream");
    assert_eq!(act!(p.a, tor_accept(&id, NOW_MS, &msg1, |k| *k != b_key)), Ok(false), "not a contact");
    assert_eq!(p.a.s.state(), State::AwaitingAnswer);
    assert_eq!(act!(p.a, tor_accept(&id, NOW_MS, &msg1, |k| *k == b_key)), Ok(true));
    p.settle();
    assert_eq!((p.a.s.state(), p.b.s.state()), (State::Connected, State::Connected));
    assert_eq!(p.a.seen.sas, p.b.seen.sas);
    assert_eq!(p.a.s.remote(), b_key);
    assert_eq!(p.a.s.peer_onion(), p.b.id.onion_pk());
    act!(p.a, send_chat(NOW_MS, None, b"hi contact", None)).unwrap();
    p.settle();
    assert_eq!(p.b.seen.chats[0].1, b"hi contact");
}

/// Tor mode, contact cards (§28.4 case 3): a dial carrying the host's card secret is taken by
/// the card session from any key; a contact session (zero secret) does not take it, and a wrong
/// secret is taken by neither.
#[test]
fn tor_card_dial() {
    let (ha, hb) = (Identity::from_seed(&[5; 32]), Identity::from_seed(&[6; 32]));
    let secret = [0x5c; 16];
    let id = Identity::from_seed(&[5; 32]);
    let dial = |secret: [u8; 16]| {
        let hb = Identity::from_seed(&[6; 32]);
        let mut d = Session::tor_contact_dialer(&hb, ha.peer_id(), ha.onion_pk(), Settings::default(), secret);
        d.tor_dial(&hb).unwrap();
        let (mut w, mut s) = (Wire { frames: vec![] }, Seen::default());
        d.on_open(NOW_MS, &mut sink(&mut w, &mut s));
        (d, w.frames.remove(0))
    };
    let (mut w, mut s) = (Wire { frames: vec![] }, Seen::default());
    let (_, wrong) = dial([0x11; 16]);
    let mut card = Session::tor_contact_host(&id, Settings::default(), secret);
    assert_eq!(card.tor_accept(&id, NOW_MS, &wrong, |_| true, &mut sink(&mut w, &mut s)), Ok(false), "wrong secret");
    let (dialer, msg1) = dial(secret);
    let mut contacts = Session::tor_contact_host(&id, Settings::default(), [0; 16]);
    assert_eq!(contacts.tor_accept(&id, NOW_MS, &msg1, |_| true, &mut sink(&mut w, &mut s)), Ok(false), "not a contact dial");
    let mut p = Pair { a: Side { id: ha, s: Box::new(card), out: Wire { frames: vec![] }, seen: Seen::default() }, b: Side { id: hb, s: Box::new(dialer), out: Wire { frames: vec![] }, seen: Seen::default() }, now: NOW_MS };
    assert_eq!(act!(p.a, tor_accept(&id, NOW_MS, &msg1, |_| true)), Ok(true));
    p.settle();
    assert_eq!((p.a.s.state(), p.b.s.state()), (State::Connected, State::Connected));
    assert_eq!(p.a.s.remote(), p.b.id.peer_id());
    assert_eq!(p.a.seen.sas, p.b.seen.sas);
}

/// §10.1: the frame count triggers the ratchet also when it passes 2^20 between two ticks.
#[test]
fn rekey_counts_frames_since_the_last_one() {
    assert!(!rekey_due(0, 1, REKEY_FRAMES - 1, 0));
    assert!(rekey_due(0, 1, REKEY_FRAMES, 0) && rekey_due(0, 1, REKEY_FRAMES + 7, 0));
    assert!(!rekey_due(0, 1, REKEY_FRAMES + 8, REKEY_FRAMES + 7), "counted from the last one");
    assert!(rekey_due(1, 1, 0, 0), "10 minutes");
    let mut p = connect();
    // Only the path's offerer proposes, and once.
    act!(p.b, tick(NOW_MS + REKEY_MS, false));
    p.settle();
    assert_eq!((p.a.s.rekeys, p.b.s.rekeys), (0, 0));
    act!(p.a, tick(NOW_MS + REKEY_MS, false));
    let n = p.a.out.frames.len();
    act!(p.a, tick(NOW_MS + REKEY_MS + 1000, false));
    assert_eq!(p.a.out.frames.len(), n, "the proposal waits for its answer");
    p.settle();
    assert_eq!((p.a.s.rekeys, p.b.s.rekeys), (1, 1));
    assert!(p.a.s.offer.is_none() && p.b.s.fresh.is_none(), "nothing of the exchange is kept");
    assert!(p.a.s.rekey_base > 0);
    p.cut();
    p.resume(true);
    assert_eq!(p.a.s.rekey_base, 0, "a new path has new keys");
}

/// The keys change while both people write: every message arrives, in order, whatever was in
/// flight at each step; several rounds, and one interrupted by a lost path.
#[test]
fn ratchet_under_traffic() {
    let mut p = connect();
    let mut now = NOW_MS;
    for round in 0..5u32 {
        now += REKEY_MS;
        act!(p.a, tick(now, false));
        // One delivery per turn, a message from each side before and after every step.
        for step in 0..8u32 {
            act!(p.a, send_chat(now, None, format!("a{round}.{step}").as_bytes(), None)).unwrap();
            act!(p.b, send_chat(now, None, format!("b{round}.{step}").as_bytes(), None)).unwrap();
            for mut f in p.a.out.frames.drain(..).collect::<Vec<_>>() {
                act!(p.b, on_frame(now, &mut f));
            }
            for mut f in p.b.out.frames.drain(..step as usize % 3).collect::<Vec<_>>() {
                act!(p.a, on_frame(now, &mut f));
            }
        }
        p.settle();
        assert_eq!((p.a.s.rekeys, p.b.s.rekeys), (round + 1, round + 1));
    }
    let texts = |s: &Seen| s.chats.iter().map(|c| String::from_utf8(c.1.clone()).unwrap()).collect::<Vec<_>>();
    let want = |who: char| (0..5).flat_map(|r| (0..8).map(move |s| format!("{who}{r}.{s}"))).collect::<Vec<_>>();
    assert_eq!((texts(&p.b.seen), texts(&p.a.seen)), (want('a'), want('b')));
    assert_eq!((p.a.seen.closed, p.b.seen.closed), (None, None));

    // The path dies between the answer and its confirmation: the next path starts clean.
    act!(p.a, tick(now + REKEY_MS, false));
    for mut f in p.a.out.frames.drain(..).collect::<Vec<_>>() {
        act!(p.b, on_frame(now, &mut f));
    }
    assert!(p.a.s.offer.is_some() && p.b.s.fresh.is_some());
    p.cut();
    assert!(p.a.s.offer.is_none() && p.b.s.fresh.is_none());
    p.resume(true);
    act!(p.a, send_chat(now, None, b"later", None)).unwrap();
    p.settle();
    assert_eq!(p.b.seen.chats.last().unwrap().1, b"later");
}

/// A ratchet record out of turn, repeated or of the wrong length ends the chat: an authenticated
/// peer never sends one.
#[test]
fn ratchet_out_of_turn_is_refused() {
    let offer = Offer::random();
    let cases: [(bool, u8, &[u8]); 6] = [
        (true, rtype::REKEY_ANSWER, &[1; ANSWER_LEN]), // to an offerer that proposed nothing
        (true, rtype::REKEY, offer.bytes()),           // the answerer never proposes
        (true, rtype::REKEY_DONE, &[]),
        (false, rtype::REKEY_DONE, &[]),
        (false, rtype::REKEY, &offer.bytes()[1..]),
        (false, rtype::REKEY, &[0; OFFER_LEN]), // no usable key
    ];
    for (to_offerer, rt, body) in cases {
        let mut p = connect();
        let (from, to) = if to_offerer { (&mut p.b, &mut p.a) } else { (&mut p.a, &mut p.b) };
        from.s.send_records(NOW_MS, &mut sink(&mut from.out, &mut from.seen), |b| frame::write_record(b, rt, 0, body)).unwrap();
        let mut f = from.out.frames.remove(0);
        act!(*to, on_frame(NOW_MS, &mut f));
        assert!(to.seen.closed.is_some(), "record {rt:#x} to_offerer={to_offerer}");
    }
    // A second proposal before the first one is finished.
    let mut p = connect();
    for left in [1, 0] {
        p.a.s.send_records(NOW_MS, &mut sink(&mut p.a.out, &mut p.a.seen), |b| frame::write_record(b, rtype::REKEY, 0, offer.bytes())).unwrap();
        let mut f = p.a.out.frames.remove(0);
        act!(p.b, on_frame(NOW_MS, &mut f));
        assert_eq!(p.b.seen.closed.is_none(), left == 1);
    }
}

/// C-13: the one-time material of the first connection is gone once it was used, and all of it
/// when the chat closes.
#[test]
fn one_time_secrets_are_dropped() {
    let (ha, hb) = (Identity::from_seed(&[1; 32]), Identity::from_seed(&[2; 32]));
    let mut host = Session::tor_host(&ha, [0x51; 16], [0x52; 16], NOW_S + 300, Settings::default());
    let mut dialer = Session::tor_dialer(&hb, host.local_code(), NOW_S, Settings::default(), true).unwrap();
    let mut unused = Session::tor_host(&ha, [0x53; 16], [0x52; 16], NOW_S + 300, Settings::default());
    assert!(unused.my_e.is_some());
    unused.close(NOW_MS, &mut |_| {});
    assert!(unused.my_e.is_none(), "closed without a dial");

    let (mut w, mut s) = (Wire { frames: vec![] }, Seen::default());
    dialer.tor_dial(&hb).unwrap();
    dialer.on_open(NOW_MS, &mut sink(&mut w, &mut s));
    let m1 = w.frames.remove(0);
    assert_eq!(host.tor_accept(&ha, NOW_MS, &m1, |_| true, &mut sink(&mut w, &mut s)), Ok(true));
    assert!(host.my_e.is_none(), "it served its handshake");
    dialer.on_frame(NOW_MS, &mut w.frames.remove(0), &mut sink(&mut w, &mut s));
    host.on_frame(NOW_MS, &mut w.frames.remove(0), &mut sink(&mut w, &mut s));
    for x in [&host, &dialer] {
        assert_eq!(x.state(), State::Connected);
        assert!(x.their_commit.is_none() && x.first_hh.is_none() && x.m1_len == 0 && x.nonce.is_none());
    }
    let code = host.local_code().to_vec();
    host.add_flags(flags::GROUP);
    assert_eq!(host.local_code(), code, "a used invite is not written again without its key");
}

#[test]
fn hidden_tab_is_told_at_once_by_either_side() {
    let mut p = connect();
    // `b` only ever answers pings; its tab is hidden and shown again.
    for (dt, hidden) in [(1_000, true), (2_000, false)] {
        p.now = NOW_MS + dt;
        let now = p.now;
        act!(p.b, tick(now, hidden));
        p.settle();
        assert_eq!(p.a.seen.hidden, Some(hidden));
        act!(p.b, tick(now, hidden));
        assert!(p.b.out.frames.is_empty(), "said once");
    }
}

#[test]
fn another_protocol_version_is_named() {
    let mut p = connect();
    act!(p.a, send_chat(NOW_MS, None, b"hi", None)).unwrap();
    let mut f = p.a.out.frames.remove(0);
    f[0] = 1;
    act!(p.b, on_frame(NOW_MS, &mut f));
    assert_eq!(p.b.seen.closed, Some(ErrorCode::ProtocolMismatch));
}

/// The side that refuses an older or newer first message tells the other one, which would
/// otherwise wait on its invite.
#[test]
fn another_version_is_told_to_both() {
    let mut p = armed(Settings::default(), Settings::default(), false, false);
    act!(p.a, on_open(NOW_MS));
    let mut m1 = p.a.out.frames.remove(0);
    m1[0] -= 1;
    act!(p.b, on_frame(NOW_MS, &mut m1));
    assert_eq!(p.b.seen.closed, Some(ErrorCode::ProtocolMismatch));
    let mut notice = p.b.out.frames.remove(0);
    assert_eq!(notice, Header::VERSION_NOTICE);
    assert!(p.b.out.frames.is_empty());
    notice[0] = 9; // as the other version sees it
    act!(p.a, on_frame(NOW_MS, &mut notice));
    assert_eq!(p.a.seen.closed, Some(ErrorCode::ProtocolMismatch));
}

fn side(id: Identity, s: Session) -> Side {
    Side { id, s: Box::new(s), out: Wire { frames: vec![] }, seen: Seen::default() }
}

/// Two contacts whose tabs both dial the other one; `x` has the smaller key.
fn callers() -> Pair {
    let (mut x, mut y) = (Identity::from_seed(&[3; 32]), Identity::from_seed(&[4; 32]));
    if x.peer_id() > y.peer_id() {
        core::mem::swap(&mut x, &mut y);
    }
    let a = Session::tor_contact_dialer(&x, y.peer_id(), y.onion_pk(), Settings::default(), [0; 16]);
    let b = Session::tor_contact_dialer(&y, x.peer_id(), x.onion_pk(), Settings::default(), [0; 16]);
    Pair { a: side(x, a), b: side(y, b), now: NOW_MS }
}

/// A dialer's next stream is up: its first frame.
fn ring(s: &mut Side, now: u64) -> Vec<u8> {
    s.s.tor_dial(&s.id).unwrap();
    act!(*s, on_open(now));
    s.out.frames.remove(0)
}

/// `s` is offered an incoming stream's first frame.
fn offer(s: &mut Side, now: u64, m1: &[u8]) -> bool {
    let Side { id, s, out, seen } = s;
    s.tor_accept(id, now, m1, |_| true, &mut sink(out, seen)).unwrap()
}

/// §30: where a device can be woken travels inside the chat, and can be taken back.
#[test]
fn wake_address_goes_through_the_chat() {
    let mut p = connect();
    act!(p.a, send_note(NOW_MS, rtype::WAKE, b"address")).unwrap();
    p.settle();
    assert_eq!(p.b.seen.wake, b"address");
    act!(p.a, send_note(NOW_MS, rtype::WAKE, &vec![7; MAX_NOTE])).unwrap();
    p.settle();
    assert_eq!(p.b.seen.wake.len(), MAX_NOTE);
    act!(p.a, send_note(NOW_MS, rtype::WAKE, b"")).unwrap();
    p.settle();
    assert_eq!(p.b.seen.wake, b"");
    assert_eq!(act!(p.a, send_note(NOW_MS, rtype::WAKE, &vec![7; MAX_NOTE + 1])), Err(ErrorCode::NotPermitted));
    // §34: the other kind of note is told apart; nothing else goes this way.
    act!(p.a, send_note(NOW_MS, rtype::MAIL, b"key")).unwrap();
    p.settle();
    assert_eq!((&p.b.seen.mail[..], &p.b.seen.wake[..]), (&b"key"[..], &b""[..]));
    assert_eq!(act!(p.a, send_note(NOW_MS, rtype::CALL, b"x")), Err(ErrorCode::NotPermitted));
}

/// §7.5: a direct chat tells a saved contact our onion key; a Tor chat has it from the handshake.
#[test]
fn direct_chat_tells_the_onion() {
    let mut p = connect();
    let onion = p.a.id.onion_pk();
    assert_eq!(p.b.s.contact_onion(), None);
    act!(p.a, send_onion(NOW_MS, &onion)).unwrap();
    p.settle();
    assert!(p.b.seen.onion);
    assert_eq!(p.b.s.contact_onion(), Some(onion));
    assert_eq!(p.a.s.contact_onion(), None, "one side only");
    assert_eq!((p.a.s.state(), p.b.s.state()), (State::Connected, State::Connected));
}

/// §13.6: messages for a contact that is away are kept while we dial, survive every lost stream
/// and the grace period, and arrive in order once it answers.
#[test]
fn outbox_before_the_first_connection() {
    let mut p = callers();
    *p.b.s = Session::tor_contact_host(&p.b.id, Settings::default(), [0; 16]);
    assert_eq!(p.a.s.me_idx(), 1);
    let first = act!(p.a, send_chat(NOW_MS, None, b"are you there?", None)).unwrap();
    act!(p.a, send_chat(NOW_MS, None, b"about that", Some(MsgRef { sender: 1, seq: first }))).unwrap();
    let gone = act!(p.a, send_chat(NOW_MS, None, b"never mind", None)).unwrap();
    act!(p.a, delete(NOW_MS, MsgRef { sender: 1, seq: gone })).unwrap();
    assert_eq!(act!(p.b, send_chat(NOW_MS, None, b"x", None)), Err(ErrorCode::PeerOffline), "a host has nobody yet");
    let mut now = NOW_MS;
    for _ in 0..2 * FIRST_RETRIES {
        ring(&mut p.a, now);
        act!(p.a, path_lost(now, ErrorCode::IceFailed));
        now += SUSPEND_GRACE_MS;
        act!(p.a, tick(now, false));
        assert_eq!(p.a.s.state(), State::Suspended, "goes on while messages wait");
    }
    p.now = now;
    let m1 = ring(&mut p.a, now);
    assert!(offer(&mut p.b, now, &m1));
    p.settle();
    let got: Vec<_> = p.b.seen.chats.iter().map(|c| (c.0, c.1.as_slice(), c.3)).collect();
    assert_eq!(got, [(1, &b"are you there?"[..], None), (2, &b"about that"[..], Some(MsgRef { sender: 1, seq: 1 }))]);
    assert_eq!(p.a.s.pending_count(), 0);
    assert_eq!(p.a.seen.sas, p.b.seen.sas);

    // Nothing waits any more: the grace counts again.
    p.cut();
    act!(p.a, tick(now + SUSPEND_GRACE_MS, false));
    assert_eq!(p.a.s.state(), State::Closed);
}

/// Without messages a contact dialer still gives up as before (C-8).
#[test]
fn dialer_without_messages_gives_up() {
    let mut p = callers();
    for _ in 0..=FIRST_RETRIES {
        ring(&mut p.a, NOW_MS);
        act!(p.a, path_lost(NOW_MS, ErrorCode::IceFailed));
    }
    assert_eq!(p.a.s.state(), State::Closed);
}

/// §13.6: both call at once. Exactly one of the two calls goes through, both see the same code,
/// and what both wrote before arrives, replies naming the right person.
#[test]
fn both_call_at_once() {
    let mut p = callers();
    for s in [&mut p.a, &mut p.b] {
        act!(*s, send_chat(NOW_MS, None, b"one", None)).unwrap();
        act!(*s, send_chat(NOW_MS, None, b"two", Some(MsgRef { sender: 1, seq: 1 }))).unwrap();
    }
    let (ma, mb) = (ring(&mut p.a, NOW_MS), ring(&mut p.b, NOW_MS));
    assert!(!offer(&mut p.b, NOW_MS, &ma), "the larger key goes on dialling");
    assert!(offer(&mut p.a, NOW_MS, &mb), "the smaller one gives way");
    p.settle();
    assert_eq!((p.a.s.state(), p.b.s.state()), (State::Connected, State::Connected));
    assert_eq!(p.a.seen.sas, p.b.seen.sas);
    assert_eq!((p.a.s.me_idx(), p.b.s.me_idx()), (0, 1));
    for (s, them) in [(&p.a, 1), (&p.b, 0)] {
        assert_eq!(s.seen.chats.len(), 2);
        assert_eq!(s.seen.chats[1].3, Some(MsgRef { sender: them, seq: 1 }), "a reply to the writer's own message");
        assert_eq!(s.s.pending_count(), 0);
    }
}

/// §13.6: a call we took that comes to nothing does not cost us ours, and a caller that never
/// confirms gets no more tries than at a contact host (C-1, rule 3).
#[test]
fn a_taken_call_that_fails() {
    let mut p = callers();
    act!(p.a, send_chat(NOW_MS, None, b"hi", None)).unwrap();
    ring(&mut p.a, NOW_MS);
    act!(p.a, path_lost(NOW_MS, ErrorCode::IceFailed));
    for _ in 0..YIELDS {
        let mb = ring(&mut p.b, NOW_MS);
        assert!(offer(&mut p.a, NOW_MS, &mb));
        assert_eq!(p.a.s.role(), Role::Offerer);
        assert!(p.a.seen.sas.is_none(), "no code before the caller confirmed");
        act!(p.a, path_lost(NOW_MS, ErrorCode::IceFailed));
        act!(p.b, path_lost(NOW_MS, ErrorCode::IceFailed));
        assert_eq!((p.a.s.role(), p.a.s.state()), (Role::Answerer, State::Suspended));
        p.a.out.frames.clear();
    }
    let mb = ring(&mut p.b, NOW_MS);
    assert!(!offer(&mut p.a, NOW_MS, &mb), "enough for this minute");
    act!(p.b, path_lost(NOW_MS, ErrorCode::IceFailed));
    // Ours goes through, to the peer's own dialer.
    let ma = ring(&mut p.a, NOW_MS);
    assert!(offer(&mut p.b, NOW_MS, &ma));
    p.settle();
    assert_eq!(p.b.seen.chats[0].1, b"hi");
    assert_eq!(p.a.seen.sas, p.b.seen.sas);

    // Somebody else's call is not taken, whatever it carries.
    let mut q = callers();
    let mallory = Identity::from_seed(&[9; 32]);
    let m = Session::tor_contact_dialer(&mallory, q.a.id.peer_id(), q.a.id.onion_pk(), Settings::default(), [0; 16]);
    let m1 = ring(&mut side(mallory, m), NOW_MS);
    assert!(!offer(&mut q.a, NOW_MS, &m1));
}

/// §13.6: the dialer's tab is gone and the host has messages for it: the host calls back, a new
/// tab of the same person takes the call.
#[test]
fn host_calls_back() {
    let mut p = callers();
    *p.b.s = Session::tor_contact_host(&p.b.id, Settings::default(), [0; 16]);
    let m1 = ring(&mut p.a, NOW_MS);
    assert!(offer(&mut p.b, NOW_MS, &m1));
    p.settle();
    p.cut();
    assert!(!p.b.s.call_back(NOW_MS + CALL_BACK_MS), "nothing to say");
    act!(p.b, send_chat(NOW_MS, None, b"you left early", None)).unwrap();
    assert!(!p.b.s.call_back(NOW_MS + CALL_BACK_MS - 1), "the dialer may still come");
    let later = NOW_MS + 2 * SUSPEND_GRACE_MS;
    act!(p.b, tick(later, false));
    assert!(p.b.s.call_back(later));
    assert_eq!(p.b.s.peer_onion(), p.a.id.onion_pk());
    *p.a.s = Session::tor_contact_host(&p.a.id, Settings::default(), [0; 16]);
    p.a.seen = Seen::default();
    p.now = later;
    let m1 = ring(&mut p.b, later);
    assert!(offer(&mut p.a, later, &m1));
    p.settle();
    assert_eq!(p.a.seen.chats[0].1, b"you left early");
    act!(p.a, send_chat(later, None, b"back", None)).unwrap();
    p.settle();
    assert_eq!(p.b.seen.chats.last().unwrap().1, b"back");
}

/// Neither browser reports a failure: the inviter gives up after 45 s, whoever answered only once
/// the invite has expired (the answer may be applied late), but is offered Tor earlier.
#[test]
fn a_search_without_an_end() {
    let mut p = armed(Settings::default(), Settings::default(), true, true);
    let expires = p.b.s.expires_at() as u64 * 1000;
    assert!(!p.a.s.awaits_offerer() && p.b.s.awaits_offerer());
    for t in [NOW_MS, NOW_MS + SEEK_SLOW_MS, NOW_MS + SEEK_MS - 1] {
        act!(p.a, tick(t, false));
        act!(p.b, tick(t, false));
    }
    assert_eq!((p.a.seen.slow, p.b.seen.slow), (0, 1), "said once");
    assert_eq!((p.a.s.state(), p.b.s.state()), (State::Connecting, State::Connecting));
    act!(p.a, tick(NOW_MS + SEEK_MS, false));
    assert_eq!((p.a.s.state(), p.a.seen.no_path), (State::Suspended, Some(ErrorCode::NoDirectPath)));
    act!(p.b, tick(expires, false));
    assert_eq!(p.b.s.state(), State::Connecting, "the answer may still be applied");
    act!(p.b, tick(expires.max(NOW_MS) + SEEK_MS, false));
    assert_eq!(p.b.seen.no_path, Some(ErrorCode::NoDirectPath));
}

/// §13.5: no direct path after both codes were exchanged. Both go on through Tor without new
/// codes; the meeting point is the same for both, and for nobody else.
#[test]
fn continue_through_tor_without_a_first_path() {
    let mut p = armed(Settings::default(), Settings::default(), true, true);
    let commit = p.a.s.their_commit;
    for s in [&mut p.a, &mut p.b] {
        act!(*s, path_lost(NOW_MS, ErrorCode::NoDirectPath));
        assert_eq!((s.s.state(), s.seen.no_path, s.seen.closed), (State::Suspended, Some(ErrorCode::NoDirectPath), None));
        assert_eq!(act!(*s, send_chat(NOW_MS, None, b"x", None)), Err(ErrorCode::PeerOffline));
    }
    let (sa, sb) = (p.a.s.continue_over_tor(&p.a.id, NOW_MS).unwrap(), p.b.s.continue_over_tor(&p.b.id, NOW_MS).unwrap());
    assert_eq!(sa, sb);
    assert_eq!(p.a.s.peer_onion(), Identity::onion_pk_of(&sa));
    assert_eq!((p.a.s.role(), p.b.s.role()), (Role::Answerer, Role::Offerer), "the answerer hosts");
    assert_eq!(p.a.s.their_commit, commit, "the host stays bound to the key its answer committed to");
    assert_eq!(p.a.s.continue_over_tor(&p.a.id, NOW_MS), Err(ErrorCode::NotPermitted), "once");
    let mallory = Identity::from_seed(&[9; 32]);
    assert_ne!(mallory.continue_seeds(&p.b.id.peer_id(), &p.b.s.room_id())[0], sa);

    // Somebody else at the meeting point, even with the whole transcript of the codes.
    let mut m = Session::tor_contact_dialer(&mallory, p.b.id.peer_id(), [0; 32], Settings::default(), [0; 16]);
    m.invite = p.a.s.invite;
    m.invite_len = p.a.s.invite_len;
    m.invite_id = p.a.s.invite_id;
    let m1 = ring(&mut side(mallory, m), NOW_MS);
    assert!(!offer(&mut p.b, NOW_MS, &m1), "only the person from the codes");
    assert!(p.b.s.my_e.is_some(), "and the committed key is still unused");

    let m1 = ring(&mut p.a, NOW_MS);
    assert!(offer(&mut p.b, NOW_MS, &m1));
    p.settle();
    assert_eq!((p.a.s.state(), p.b.s.state()), (State::Connected, State::Connected));
    assert_eq!(p.a.seen.sas, p.b.seen.sas);
    assert_eq!(p.a.seen.sas_optional, Some(true), "both codes were scanned in person");
    assert!(p.a.s.their_commit.is_none() && p.b.s.my_e.is_none());
    assert_eq!((p.a.s.contact_onion(), p.b.s.contact_onion()), (None, None), "the meeting point is not a contact address");
    let onion = p.a.id.onion_pk();
    act!(p.a, send_onion(NOW_MS, &onion)).unwrap();
    act!(p.b, send_chat(NOW_MS, None, b"through tor", None)).unwrap();
    p.settle();
    assert_eq!(p.b.s.contact_onion(), Some(onion));
    assert_eq!(p.a.seen.chats[0].1, b"through tor");
}

/// §13.5: a chat that was connected goes on through Tor with its messages and numbering; reconnect
/// codes are over.
#[test]
fn continue_through_tor_after_a_loss() {
    for swapped in [false, true] {
        let mut p = connect();
        act!(p.a, send_chat(NOW_MS, None, b"first", None)).unwrap();
        p.settle();
        let sas = p.a.seen.sas;
        assert_eq!(p.a.s.continue_over_tor(&p.a.id, NOW_MS), Err(ErrorCode::NotPermitted), "a live path stays");
        p.cut();
        if swapped {
            // A direct reconnect with the roles the other way round, then another loss.
            p.resume(false);
            p.cut();
        }
        act!(p.a, send_chat(NOW_MS, None, b"while away", None)).unwrap();
        let seeds = [p.a.s.continue_over_tor(&p.a.id, NOW_MS).unwrap(), p.b.s.continue_over_tor(&p.b.id, NOW_MS).unwrap()];
        assert_eq!(seeds[0], seeds[1]);
        assert_eq!((p.a.s.role(), p.b.s.role()), (Role::Answerer, Role::Offerer));
        assert_eq!(p.a.s.resume_invite([5; 16], NOW_S + 600), Err(ErrorCode::NotPermitted));
        act!(p.b, tick(NOW_MS + CONTINUE_WAIT_MS - 1, false));
        assert_eq!(p.b.s.state(), State::Suspended, "waits for the other person");
        let m1 = ring(&mut p.a, NOW_MS);
        assert!(offer(&mut p.b, NOW_MS, &m1));
        p.settle();
        assert!(p.a.seen.resumed && p.b.seen.resumed);
        assert_eq!((p.a.seen.sas, p.b.seen.sas), (sas, sas));
        assert_eq!(p.b.seen.chats.last().map(|c| (c.0, c.1.as_slice())), Some((2, &b"while away"[..])));
        // The next loss: the dialer dials again.
        p.cut();
        let m1 = ring(&mut p.a, NOW_MS);
        assert!(offer(&mut p.b, NOW_MS, &m1));
        p.settle();
        assert_eq!(p.b.s.state(), State::Connected);
    }
}

/// §13.5: what cannot go on through Tor: a chat whose channel opened before it failed (its
/// committed key may be spent), a room link, an identity transfer.
#[test]
fn continue_through_tor_refused() {
    let mut p = armed(Settings::default(), Settings::default(), false, false);
    act!(p.b, on_open(NOW_MS));
    act!(p.b, path_lost(NOW_MS, ErrorCode::IceFailed));
    assert_eq!(p.b.seen.closed, Some(ErrorCode::IceFailed));
    let mut p = armed(Settings::default(), Settings::default(), false, false);
    p.a.s.add_flags(flags::GROUP);
    act!(p.a, path_lost(NOW_MS, ErrorCode::NoDirectPath));
    assert_eq!((p.a.seen.closed, p.a.seen.no_path), (Some(ErrorCode::NoDirectPath), None));
    let mut p = armed(Settings::default(), Settings::default(), false, false);
    p.b.s.transfer = true;
    assert_eq!(p.b.s.continue_over_tor(&p.b.id, NOW_MS), Err(ErrorCode::NotPermitted));
    // Nobody comes: the chat ends after the wait.
    let mut p = armed(Settings::default(), Settings::default(), false, false);
    act!(p.b, path_lost(NOW_MS, ErrorCode::NoDirectPath));
    p.b.s.continue_over_tor(&p.b.id, NOW_MS).unwrap();
    act!(p.b, tick(NOW_MS + CONTINUE_WAIT_MS + 1000, false));
    assert_eq!(p.b.seen.closed, Some(ErrorCode::PeerOffline));
}

// ---- files (§11.8) ----

use ephem_proto::file::{FileKind, MAX_META};

fn meta(size: u32, name: &str) -> Vec<u8> {
    let mut buf = [0u8; MAX_META];
    let mut b = Buf::new(&mut buf);
    FileMeta { size, kind: FileKind::File, width: 0, height: 0, name }.encode(&mut b).unwrap();
    b.as_slice().to_vec()
}

/// Byte `i` of every test file.
fn byte(i: usize) -> u8 {
    (i * 7 + i / 251) as u8
}

/// `a` answers everything `b` asked for, `limit` pieces at most.
fn serve(p: &mut Pair, limit: usize) {
    let now = p.now;
    let mut left = limit;
    for (seq, off, len) in std::mem::take(&mut p.a.seen.gets) {
        let mut at = off;
        while at < off + len && left > 0 {
            let n = FILE_CHUNK.min((off + len - at) as usize);
            act!(p.a, send_file_data(now, seq, at, n, |out| out.iter_mut().enumerate().for_each(|(i, x)| *x = byte(at as usize + i)))).unwrap();
            at += n as u32;
            left -= 1;
        }
    }
}

/// The pieces `b` got, joined; panics on a gap or an overlap.
fn joined(p: &Pair, from: u32) -> usize {
    let mut at = from as usize;
    for (_, off, bytes) in &p.b.seen.data {
        assert_eq!(*off as usize, at, "in order, without gaps");
        assert!(bytes.iter().enumerate().all(|(i, x)| *x == byte(at + i)));
        at += bytes.len();
    }
    at
}

#[test]
fn file_is_loaded_in_windows_over_a_reconnect() {
    let mut p = connect();
    let size = 3 * FILE_WINDOW + 12_345;
    let seq = act!(p.a, send_file(NOW_MS, None, &meta(size, "report.pdf"), None)).unwrap();
    p.settle();
    assert_eq!(p.b.seen.files, vec![(seq, "report.pdf".to_owned(), size, 0)]);
    assert_eq!(p.a.seen.delivered, seq, "the announcement is a message like any other");
    assert!(p.a.seen.gets.is_empty() && p.b.seen.chats.is_empty(), "nothing is loaded unasked");
    assert_eq!(act!(p.a, edit(NOW_MS, seq, b"x")), Ok(()), "(the page offers no edit of a file)");
    p.settle();

    act!(p.b, fetch(NOW_MS, seq, size, 0)).unwrap();
    p.settle();
    assert_eq!(p.a.seen.gets, vec![(seq, 0, FILE_WINDOW)], "one window ahead");
    // The path breaks in the middle of a window.
    serve(&mut p, 20);
    p.settle();
    let had = joined(&p, 0);
    assert_eq!(had, 20 * FILE_CHUNK);
    p.a.seen.gets.clear();
    p.cut();
    p.resume(true);
    assert_eq!(p.a.seen.gets, vec![(seq, had as u32, FILE_WINDOW)], "goes on where it stopped");
    // A message written meanwhile is not held up by more than the window.
    act!(p.a, send_chat(NOW_MS, None, b"hello", None)).unwrap();
    for _ in 0..20 {
        serve(&mut p, usize::MAX);
        p.settle();
    }
    assert_eq!(joined(&p, 0), size as usize);
    assert_eq!(p.b.seen.chats.len(), 1);
    assert_eq!(p.a.seen.told, vec![(seq, size)], "the sender learns that all of it arrived");
    assert!(p.a.seen.gets.is_empty() && p.b.seen.gone.is_empty());
}

#[test]
fn file_pieces_nobody_asked_for_are_dropped() {
    let mut p = connect();
    let seq = act!(p.a, send_file(NOW_MS, None, &meta(100_000, "a"), None)).unwrap();
    p.settle();
    let put = |p: &mut Pair, off: u32, n: usize| {
        act!(p.a, send_file_data(NOW_MS, seq, off, n, |o| o.fill(1))).unwrap();
        p.settle();
        p.b.seen.data.len()
    };
    assert_eq!(put(&mut p, 0, 10), 0, "not loading");
    act!(p.b, fetch(NOW_MS, seq, 100_000, 0)).unwrap();
    p.settle();
    assert_eq!(put(&mut p, 5, 10), 0, "not the next piece");
    assert_eq!(put(&mut p, 0, 10), 1);
    assert_eq!(put(&mut p, 0, 10), 1, "twice");
    p.b.s.cancel_fetch(seq);
    assert_eq!(put(&mut p, 10, 10), 1, "given up");
    // More bytes than the file has.
    act!(p.b, fetch(NOW_MS, seq, 100_000, 99_995)).unwrap();
    p.settle();
    assert_eq!(put(&mut p, 99_995, 10), 1);
    assert_eq!(put(&mut p, 99_995, 5), 2);
    // Limits and what is not ours to ask for.
    assert_eq!(act!(p.b, fetch(NOW_MS, seq + 1, 10, 0)), Err(ErrorCode::NotPermitted));
    assert_eq!(act!(p.b, fetch(NOW_MS, seq, 10, 10)), Err(ErrorCode::NotPermitted));
    for i in 0..=MAX_FETCHES as u64 {
        act!(p.a, send_file(NOW_MS, None, &meta(50, "b"), None)).unwrap();
        p.settle();
        let r = act!(p.b, fetch(NOW_MS, seq + 1 + i, 50, 0));
        assert_eq!(r, if i < MAX_FETCHES as u64 { Ok(()) } else { Err(ErrorCode::Backpressure) });
    }
    p.settle();
    act!(p.a, send_file_gone(NOW_MS, seq + 1)).unwrap();
    act!(p.a, send_file_gone(NOW_MS, seq + 1)).unwrap();
    p.settle();
    assert_eq!(p.b.seen.gone, vec![seq + 1], "told once");
    assert_eq!(act!(p.a, send_file(NOW_MS, None, b"junk", None)), Err(ErrorCode::MessageTooLarge));
    assert!(p.a.seen.closed.is_none() && p.b.seen.closed.is_none());
}

#[test]
fn file_for_a_peer_that_does_not_take_files() {
    let mut p = connect();
    p.a.s.peer_caps &= !caps::FILES;
    act!(p.a, send_file(NOW_MS, None, &meta(5, "cat.jpg"), None)).unwrap();
    p.settle();
    let text = String::from_utf8(p.b.seen.chats[0].1.clone()).unwrap();
    assert!(p.b.seen.files.is_empty() && text.contains("cat.jpg") && text.contains("too old"), "{text}");
}

#[test]
fn voice_message_and_a_peer_that_knows_files_only() {
    let mut p = connect();
    let mut buf = [0u8; MAX_META];
    let mut b = Buf::new(&mut buf);
    FileMeta { size: 900, kind: FileKind::Voice, width: 12, height: 0, name: "voice.webm" }.encode(&mut b).unwrap();
    act!(p.a, send_file(NOW_MS, None, b.as_slice(), None)).unwrap();
    p.a.s.peer_caps &= !caps::VOICE;
    act!(p.a, send_file(NOW_MS, None, b.as_slice(), None)).unwrap();
    act!(p.a, send_chat(NOW_MS, None, b"heard?", None)).unwrap();
    p.settle();
    assert_eq!(p.b.seen.kinds, vec![(FileKind::Voice, 12), (FileKind::File, 0)]);
    assert_eq!(p.b.seen.files.iter().map(|f| (f.1.as_str(), f.2)).collect::<Vec<_>>(), vec![("voice.webm", 900); 2]);
    assert_eq!(p.b.seen.chats.len(), 1);
}

#[test]
fn file_written_before_the_first_connection() {
    let mut p = callers();
    act!(p.a, send_chat(NOW_MS, None, b"look", None)).unwrap();
    act!(p.a, send_file(NOW_MS, None, &meta(5, "cat.jpg"), None)).unwrap();
    act!(p.a, send_chat(NOW_MS, None, b"cute", None)).unwrap();
    let m1 = ring(&mut p.a, NOW_MS);
    assert!(offer(&mut p.b, NOW_MS, &m1));
    p.settle();
    assert_eq!(p.b.seen.files, vec![(2, "cat.jpg".to_owned(), 5, 0)], "a file, not the line for old versions");
    assert_eq!(p.b.seen.chats.iter().map(|c| c.0).collect::<Vec<_>>(), vec![1, 3]);
    assert_eq!((p.a.seen.delivered, p.a.s.pending_count()), (3, 0));
}

#[test]
fn self_destruct_of_a_file_waits_for_its_content() {
    let mut p = connect();
    act!(p.a, set_ttl(NOW_MS, None, 5)).unwrap();
    let (x, y) = (act!(p.a, send_file(NOW_MS, None, &meta(5, "x"), None)).unwrap(), act!(p.a, send_file(NOW_MS, None, &meta(5, "y"), None)).unwrap());
    p.settle();
    act!(p.b, mark_read(NOW_MS + 1000, y));
    act!(p.b, tick(NOW_MS + 60_000, false));
    assert!(p.b.seen.expired.is_empty(), "announced, not loaded yet");
    p.b.s.file_shown(NOW_MS + 60_000, x);
    act!(p.b, tick(NOW_MS + 65_000, false));
    assert_eq!(p.b.seen.expired, vec![MsgRef { sender: 0, seq: x }]);
    act!(p.b, tick(NOW_MS + 1000 + 5000 + crate::messages::HOLD_MS, false));
    assert_eq!(p.b.seen.expired.len(), 2, "never loaded: not kept for ever");
}

/// A member that joined a room at message 5 cannot ask for the files of messages 1 to 4, nobody
/// can ask for more than a window, and none of it closes the link.
#[test]
fn file_requests_nobody_is_entitled_to() {
    let mut p = group_link(1, 2, 0);
    set_link(&mut p.a, 0, 1, RoomRole::Owner, RoomRole::Observer);
    set_link(&mut p.b, 1, 0, RoomRole::Observer, RoomRole::Owner);
    act!(p.a, send_file(NOW_MS, Some(5), &meta(50, "a"), None)).unwrap();
    p.settle();
    let ask = |p: &mut Pair, seq: u64, off: u32, len: u32| {
        act!(p.b, send_records_for_test(|b| {
            b.u8(rtype::FILE_GET)?;
            b.u8(0)?;
            b.u16(16)?;
            b.u64(seq)?;
            b.u32(off)?;
            b.u32(len)
        }));
        p.settle();
        std::mem::take(&mut p.a.seen.gets)
    };
    assert_eq!(ask(&mut p, 4, 0, 50), vec![], "sent before it joined");
    assert_eq!(ask(&mut p, 6, 0, 50), vec![], "not sent yet");
    assert_eq!(ask(&mut p, 5, 0, 50), vec![(5, 0, 50)], "an observer may load what it was sent");
    assert!(p.a.seen.closed.is_none());
    ask(&mut p, 5, 0, FILE_WINDOW + 1);
    assert_eq!(p.a.seen.closed, Some(ErrorCode::ProtocolMismatch), "more than a window is no honest request");
}

impl Session {
    fn send_records_for_test(&mut self, fill: impl FnOnce(&mut Buf<'_>) -> Result<(), ()>, sink: &mut impl FnMut(Event<'_>)) {
        self.send_records(NOW_MS, sink, fill).unwrap();
    }
}

/// Two devices of one person (§7.7): the link takes any key with the secret, carries the page's
/// bytes both ways and over a redial, and nothing of it works on a chat.
#[test]
fn device_link() {
    let (home, away) = (Identity::from_seed(&[8; 32]), Identity::generate());
    let secret = [0x3d; 16];
    let host = Session::device_host(&home, secret);
    let dialer = Session::device_dialer(&away, home.peer_id(), [9; 32], secret);
    let mut p = Pair { a: Side { id: home, s: Box::new(host), out: Wire { frames: vec![] }, seen: Seen::default() }, b: Side { id: away, s: Box::new(dialer), out: Wire { frames: vec![] }, seen: Seen::default() }, now: NOW_MS };
    assert_eq!(act!(p.b, send_device(NOW_MS, 1, b"early")), Err(ErrorCode::PeerOffline));
    for round in 0..2u8 {
        p.b.s.tor_dial(&p.b.id).unwrap();
        act!(p.b, on_open(NOW_MS));
        let msg1 = p.b.out.frames.remove(0);
        let id = Identity::from_seed(&[8; 32]);
        if round == 0 {
            let (mut w, mut s) = (Wire { frames: vec![] }, Seen::default());
            let mut other = Session::device_host(&id, [0; 16]);
            assert_eq!(other.tor_accept(&id, NOW_MS, &msg1, |_| true, &mut sink(&mut w, &mut s)), Ok(false), "another secret");
        }
        assert_eq!(act!(p.a, tor_accept(&id, NOW_MS, &msg1, |_| true)), Ok(true));
        p.settle();
        assert_eq!((p.a.s.state(), p.b.s.state()), (State::Connected, State::Connected));
        act!(p.b, send_device(NOW_MS, 2, &[round; crate::session::MAX_DEVICE])).unwrap();
        act!(p.a, send_device(NOW_MS, 3, &[round])).unwrap();
        assert_eq!(act!(p.a, send_device(NOW_MS, 3, &[0; crate::session::MAX_DEVICE + 1])), Err(ErrorCode::MessageTooLarge));
        p.settle();
        let got = p.a.seen.device.pop().unwrap();
        assert_eq!((got[0], got.len(), got[1]), (2, 1 + crate::session::MAX_DEVICE, round));
        assert_eq!(p.b.seen.device.pop().unwrap(), [3, round]);
        act!(p.a, path_lost(NOW_MS, ErrorCode::IceFailed));
        act!(p.b, path_lost(NOW_MS, ErrorCode::IceFailed));
    }
}

/// §31: both sides prove their post-quantum key in the first frame, also to someone who knows it.
#[test]
fn identities_are_proved() {
    let p = connect();
    assert_eq!((p.a.s.peer_pq(), p.b.s.peer_pq()), (Some(p.b.id.pq().pin()), Some(p.a.id.pq().pin())));
    let mut p = armed(Settings::default(), Settings::default(), false, false);
    p.a.s.expect(p.b.id.pq().pin());
    p.b.s.expect(p.a.id.pq().pin());
    act!(p.b, on_open(NOW_MS));
    act!(p.a, on_open(NOW_MS));
    p.settle();
    act!(p.a, send_chat(NOW_MS, None, b"hello", None)).unwrap();
    p.settle();
    assert_eq!(p.b.seen.chats.len(), 1);
}

/// §31: Bob's X25519 and Ed25519 keys are not enough to be Bob for Alice, who knows his
/// post-quantum key: with another one, or without any (an "older version"), the chat ends and
/// nothing she wrote has left.
#[test]
fn a_stolen_classical_key_is_not_enough() {
    for old_version in [false, true] {
        let mut p = connect();
        p.cut();
        act!(p.a, send_chat(NOW_MS, None, b"for Bob only", None)).unwrap();
        if old_version {
            p.b.s.device = true; // sends no proof
        } else {
            p.b.s.pq = ephem_pqsig::Key::beside(&[66; 32]);
        }
        p.resume(false);
        assert_eq!(p.a.seen.closed, Some(ErrorCode::NotProved), "older version: {old_version}");
        assert!(p.b.seen.chats.is_empty());

        // The same on the first connection, with the key from the contact list.
        let mut p = armed(Settings::default(), Settings::default(), false, false);
        p.a.s.expect(p.b.id.pq().pin());
        if old_version {
            p.b.s.device = true;
        } else {
            p.b.s.pq = ephem_pqsig::Key::beside(&[66; 32]);
        }
        act!(p.b, on_open(NOW_MS));
        act!(p.a, on_open(NOW_MS));
        p.settle();
        assert_eq!(p.a.seen.closed, Some(ErrorCode::NotProved));
        assert!(p.a.s.peer_pq().is_none());
    }
}

/// §31: a proof made for one connection, or by the other side, proves nothing on another.
#[test]
fn a_proof_is_for_one_connection_and_one_side() {
    let (mut p, q) = (connect(), connect());
    let message = proof_message(&q.a.s.hh, &q.b.s.local);
    let replayed = q.b.s.pq.sign(PROOF, &message);
    let mut body = q.b.s.pq.public().to_vec();
    body.extend_from_slice(&replayed);
    let rec = |body| Some(frame::Record { rtype: rtype::PROOF, rflags: 0, body });
    assert_eq!(q.a.s.proved(rec(&body)), Ok(Some(q.b.id.pq().pin())));
    assert_eq!(p.a.s.proved(rec(&body)), Err(ErrorCode::NotProved), "another handshake");
    assert_eq!(q.b.s.proved(rec(&body)), Err(ErrorCode::NotProved), "sent back to its maker");
    assert_eq!(q.a.s.proved(rec(&body[1..])), Err(ErrorCode::NotProved));
    p.settle();
}

/// §32: what the pages say about a call goes through a 1:1 chat with a peer that knows calls.
#[test]
fn introductions_go_to_versions_that_know_them() {
    let mut p = connect();
    act!(p.a, send_note(NOW_MS, rtype::INTRO, b"{}")).unwrap();
    p.settle();
    assert_eq!(p.b.seen.mail, b"{}");
    p.a.s.peer_caps &= !caps::INTROS;
    assert!(!p.a.s.takes_intros());
    assert_eq!(act!(p.a, send_note(NOW_MS, rtype::INTRO, b"{}")), Err(ErrorCode::NotPermitted));
}

#[test]
fn calls_are_set_up_inside_the_chat() {
    let mut p = connect();
    act!(p.a, send_call(NOW_MS, &vec![7; MAX_CALL])).unwrap();
    p.settle();
    assert_eq!(p.b.seen.call, vec![7; MAX_CALL]);
    assert_eq!(act!(p.a, send_call(NOW_MS, &vec![7; MAX_CALL + 1])), Err(ErrorCode::NotPermitted));
    p.a.s.peer_caps &= !caps::CALLS;
    assert!(!p.a.s.takes_calls());
    assert_eq!(act!(p.a, send_call(NOW_MS, b"x")), Err(ErrorCode::NotPermitted));
}
