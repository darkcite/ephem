// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright 2026 Anton (darkcite)
//! Regression tests for the security audit of 2026-10-03 (docs/security/) and for the core review
//! of 2026-12 (C-1 to C-13, P-1): each was a working exploit or a reproduced failure of the
//! session before its fix.

use ephem_core::messages::{MsgRef, PENDING_CAP, RESTART_SHIFT};
use ephem_core::room::RoomRole;
use ephem_core::session::{CONTACT_PROLOGUE, Event, FIRST_RETRIES, HANDSHAKE_MS, Privacy, RoomLink, Session, Settings, State};
use ephem_crypto::Identity;
use ephem_crypto::noise::{Commitment, Ephemeral, Handshake, IK_CONTACT_PAYLOAD_LEN, IK_PAYLOAD_LEN, MAX_HS_MSG_LEN, Transport};
use ephem_crypto::sas::{Sas, SasNonce};
use ephem_proto::ErrorCode;
use ephem_proto::buf::Buf;
use ephem_proto::candidate::CandidateBin;
use ephem_proto::code::{COMMIT_LEN, Code, Cred, IceParams, Kind, MAX_CODE_LEN, flags};
use ephem_proto::frame::{FrameType, HEADER_LEN, Header, MAX_FRAME, MAX_TEXT, TAG_LEN, rtype, write_record};
use ephem_proto::sdp::MAX_SDP_LEN;

const NOW_S: u32 = 1_790_000_000;
const NOW_MS: u64 = NOW_S as u64 * 1000;

fn ice(cands: &[(&str, &str, &str)]) -> IceParams {
    let mut i = IceParams { ufrag: Cred::new(b"A/uL").unwrap(), pwd: Cred::new(b"55bZhqbovQp1LFLkFt9yUC/k").unwrap(), fingerprint: [7; 32], ..IceParams::EMPTY };
    for (a, p, t) in cands {
        assert!(i.push(CandidateBin::from_sdp_parts(a, p, t).unwrap()));
    }
    i
}

const ALICE_SDP: &str = "v=0\r\na=candidate:1 1 udp 2122260223 9090b126-3aae-4a3e-b714-5d089ddfbff0.local 5000 typ host\r\na=ice-ufrag:abcd\r\na=ice-pwd:55bZhqbovQp1LFLkFt9yUC/k\r\na=fingerprint:sha-256 01:01:01:01:01:01:01:01:01:01:01:01:01:01:01:01:01:01:01:01:01:01:01:01:01:01:01:01:01:01:01:01\r\n";

/// F-02: in LAN-only mode with Drop IPv6, the peer's public and IPv6 candidates never reach the
/// browser (it would send connectivity checks to them from our public address).
#[test]
fn remote_candidates_follow_the_privacy_mode() {
    let attacker = Identity::from_seed(&[9; 32]);
    let victim = Identity::from_seed(&[1; 32]);
    let cands = [("198.51.100.7", "40000", "srflx"), ("2001:db8::7", "40001", "srflx"), ("203.0.113.5", "40002", "host"), ("192.168.1.20", "40003", "host"), ("fd00::20", "40004", "host")];
    let inv = Code {
        kind: Kind::Invite, flags: 0, invite_id: [1; 16], room_id: [2; 16], static_pk: attacker.peer_id().0, onion_pk: [0; 32], commit: [0; COMMIT_LEN],
        expires_at: NOW_S + 300,
        ice: ice(&cands),
    };
    let mut buf = [0u8; MAX_CODE_LEN];
    let n = inv.encode(&mut buf).unwrap();
    let mut out = [0u8; MAX_SDP_LEN];

    let s = Session::answerer(&victim, &buf[..n], NOW_S, Privacy::LanOnly, true, Settings::default(), false).unwrap();
    let sdp = s.remote_sdp(&mut out).unwrap();
    assert!(!sdp.contains("198.51.100.7") && !sdp.contains("2001:db8::7") && !sdp.contains("203.0.113.5") && !sdp.contains("fd00::20"), "{sdp}");
    assert!(sdp.contains("192.168.1.20 40003 typ host"), "a LAN address stays: {sdp}");

    let s = Session::answerer(&victim, &buf[..n], NOW_S, Privacy::Default, true, Settings::default(), false).unwrap();
    let sdp = s.remote_sdp(&mut out).unwrap();
    assert!(sdp.contains("198.51.100.7") && !sdp.contains("2001:db8::7") && !sdp.contains("fd00::20"), "{sdp}");

    let s = Session::answerer(&victim, &buf[..n], NOW_S, Privacy::Default, false, Settings::default(), false).unwrap();
    assert!(s.remote_sdp(&mut out).unwrap().contains("2001:db8::7"), "unchanged without Drop IPv6");
}

/// A connected Alice (real Session) and a hand-driven Bob that holds the transport keys.
struct Rig {
    alice: Session,
    bob_tx: Transport,
    out: Vec<Vec<u8>>,
    events: Vec<String>,
}

fn rig(transfer: bool) -> Rig {
    let e = Ephemeral::random();
    let c = e.commit();
    try_rig(transfer, e, c).unwrap()
}

/// Alice runs a real Session; Bob answers by hand with ephemeral key `e` and the commitment `c`
/// in his answer code. `None`: Alice refused the handshake.
fn try_rig(transfer: bool, e: Ephemeral, c: [u8; COMMIT_LEN]) -> Option<Rig> {
    let a = Identity::from_seed(&[1; 32]);
    let b = Identity::from_seed(&[2; 32]);
    let mut alice = if transfer {
        Session::transfer_receiver(&a, [3; 16], [4; 16], NOW_S + 300, Privacy::Default, false)
    } else {
        Session::offerer(&a, [3; 16], [4; 16], NOW_S + 300, Privacy::Default, false, Settings::default())
    };
    let invite = alice.build_code(&a, ALICE_SDP).unwrap().to_vec();
    let ans = Code { kind: Kind::Answer, flags: 0, invite_id: [3; 16], room_id: [0; 16], static_pk: b.peer_id().0, onion_pk: [0; 32], commit: c, expires_at: 0, ice: ice(&[("198.51.100.9", "4000", "srflx")]) };
    let mut abuf = [0u8; MAX_CODE_LEN];
    let an = ans.encode(&mut abuf).unwrap();
    alice.apply_answer(&a, &abuf[..an], NOW_S, false).unwrap();
    let mut out: Vec<Vec<u8>> = Vec::new();
    alice.on_open(NOW_MS, &mut |ev| if let Event::Send(f) = ev { out.push(f.to_vec()) });
    let m1 = out.pop().unwrap();
    let mut hs = Handshake::new(&b, &a.peer_id(), false, &invite, &abuf[..an], &Commitment::Mine(e)).unwrap();
    hs.read(&m1[HEADER_LEN..]).unwrap();
    let mut m2 = [0u8; HEADER_LEN + MAX_HS_MSG_LEN];
    Header { ftype: FrameType::Handshake, flags: 0, seq: 1 }.write(&mut m2).unwrap();
    let n = hs.write(&mut m2[HEADER_LEN..]).unwrap();
    let mut f = m2[..HEADER_LEN + n].to_vec();
    alice.on_frame(NOW_MS, &mut f, &mut |_| {});
    if alice.state() != State::Connected {
        return None;
    }
    let (bob_tx, _) = hs.finish().unwrap();
    Some(Rig { alice, bob_tx, out: Vec::new(), events: Vec::new() })
}

impl Rig {
    fn send(&mut self, rt: u8, body: &[u8]) {
        let mut f = [0u8; MAX_FRAME];
        let n = {
            let mut b = Buf::new(&mut f[HEADER_LEN..MAX_FRAME - 16]);
            write_record(&mut b, rt, 0, body).unwrap();
            b.len()
        };
        let len = self.bob_tx.seal(&mut f, n).unwrap();
        let (out, ev) = (&mut self.out, &mut self.events);
        self.alice.on_frame(NOW_MS, &mut f[..len], &mut |e| match e {
            Event::Send(x) => out.push(x.to_vec()),
            Event::Hello { nick, .. } => ev.push(format!("hello {:?}", core::str::from_utf8(nick).unwrap())),
            Event::IdentityReceived(b) => ev.push(format!("identity {}", b.len())),
            Event::Closed(e) => ev.push(format!("closed {e:?}")),
            _ => {}
        });
    }
}

/// F-04: a HELLO nickname with tabs and new lines (it forged rows in the adapter's member and
/// contact lists), an invisible suffix or a check mark closes the session instead of being shown.
#[test]
fn hello_nick_with_row_separators_is_refused() {
    for (nick, ok) in [(&b"\n3\t0\tanon_abcdef\tme\tBoss"[..], false), ("Alice\u{200B}".as_bytes(), false), ("Alice \u{2714}".as_bytes(), false), (b"Alice", true)] {
        let mut r = rig(false);
        let mut body = vec![ephem_proto::FRAME_VERSION; 2];
        body.extend_from_slice(&0u32.to_le_bytes());
        body.extend_from_slice(&4096u16.to_le_bytes());
        body.extend_from_slice(&[5; 32]);
        body.push(nick.len() as u8);
        body.extend_from_slice(nick);
        body.extend_from_slice(&[6; 8]); // session id
        r.send(rtype::HELLO, &body);
        assert_eq!(r.events.iter().any(|e| e.starts_with("hello")), ok, "{:?}", r.events);
        assert_eq!(r.alice.state() == State::Connected, ok);
    }
}

/// F-01: an answerer that sends message 2 with an ephemeral key other than the one its answer
/// committed to (what a man in the middle grinding for matching safety codes must do) is refused.
#[test]
fn uncommitted_ephemeral_is_refused() {
    let committed = Ephemeral::random();
    assert!(try_rig(false, Ephemeral::random(), committed.commit()).is_none(), "another key than the committed one");
    assert!(try_rig(false, committed.clone(), committed.commit()).is_some(), "the committed key");
}

/// F-03: a resume invite built from public values (the room id and the peer's key) must not
/// tear down a live chat and point it at the forger's addresses.
#[test]
fn forged_resume_invite_does_not_drop_a_live_chat() {
    let mut r = rig(false);
    let alice = Identity::from_seed(&[1; 32]);
    let bob = Identity::from_seed(&[2; 32]);
    let forged = Code {
        kind: Kind::ResumeInvite, flags: 0, invite_id: [0xEE; 16], room_id: r.alice.room_id(), static_pk: bob.peer_id().0, onion_pk: [0; 32],
        commit: [0; COMMIT_LEN], expires_at: NOW_S + 300, ice: ice(&[("198.51.100.66", "50000", "srflx")]),
    };
    let mut buf = [0u8; MAX_CODE_LEN];
    let n = forged.encode(&mut buf).unwrap();
    assert!(r.alice.accept_resume(&alice, &buf[..n], NOW_S).is_err());
    assert_eq!(r.alice.state(), State::Connected, "the live path stays");
}

// ---- core review of 2026-12: two sessions over Tor streams ------------------------------------

#[derive(Default)]
struct Log {
    frames: Vec<Vec<u8>>,
    events: Vec<String>,
    sas: Option<Sas>,
}

impl Log {
    fn sink(&mut self) -> impl FnMut(Event<'_>) + '_ {
        |e| match e {
            Event::Send(f) => self.frames.push(f.to_vec()),
            Event::Connected { sas, resumed, .. } => {
                self.sas = Some(sas);
                self.events.push(if resumed { "resumed" } else { "connected" }.into());
            }
            Event::Chat { msg, text, .. } => self.events.push(format!("chat {} {}", msg.seq, String::from_utf8_lossy(text))),
            Event::Edited { msg, text } => self.events.push(format!("edited {} {}", msg.seq, String::from_utf8_lossy(text))),
            Event::Deleted(m) => self.events.push(format!("deleted {}:{}", m.sender, m.seq)),
            Event::Expired(m) => self.events.push(format!("expired {}:{}", m.sender, m.seq)),
            Event::Delivered { seq } => self.events.push(format!("delivered {seq}")),
            Event::Setting { ttl_s, .. } => self.events.push(format!("setting {ttl_s}")),
            Event::Hello { .. } => self.events.push("hello".into()),
            Event::PeerRestarted => self.events.push("restarted".into()),
            Event::Suspended => self.events.push("suspended".into()),
            Event::Closed(e) => self.events.push(format!("closed {e:?}")),
            _ => {}
        }
    }

    fn has(&self, what: &str) -> bool {
        self.events.iter().any(|e| e == what)
    }
}

/// `h` hosts (member 0 of a 1:1 chat), `d` dials (member 1).
struct Tor {
    ih: Identity,
    id: Identity,
    h: Session,
    d: Session,
    lh: Log,
    ld: Log,
}

fn ident(n: u8) -> Identity {
    Identity::from_seed(&[n; 32])
}

fn contact_host(id: &Identity) -> Session {
    Session::tor_contact_host(id, Settings::default(), [0; 16])
}

fn contact_dialer(id: &Identity, to: &Identity) -> Session {
    Session::tor_contact_dialer(id, to.peer_id(), to.onion_pk(), Settings::default(), [0; 16])
}

impl Tor {
    fn contact() -> Self {
        let (ih, id) = (ident(3), ident(4));
        let (h, d) = (contact_host(&ih), contact_dialer(&id, &ih));
        Self { ih, id, h, d, lh: Log::default(), ld: Log::default() }
    }

    fn invite() -> Self {
        let (ih, id) = (ident(3), ident(4));
        let h = Session::tor_host(&ih, [1; 16], [2; 16], NOW_S + 300, Settings::default());
        let d = Session::tor_dialer(&id, h.local_code(), NOW_S, Settings::default(), false).unwrap();
        Self { ih, id, h, d, lh: Log::default(), ld: Log::default() }
    }

    fn up(mut self) -> Self {
        assert_eq!(self.dial(), Ok(true));
        self.settle();
        assert_eq!((self.h.state(), self.d.state()), (State::Connected, State::Connected));
        self
    }

    /// Message 1 of a (re)dial.
    fn m1(&mut self) -> Vec<u8> {
        self.ld.frames.clear();
        self.d.tor_dial(&self.id).unwrap();
        self.d.on_open(NOW_MS, &mut self.ld.sink());
        self.ld.frames.remove(0)
    }

    fn accept(&mut self, m1: &[u8]) -> Result<bool, ErrorCode> {
        self.h.tor_accept(&self.ih, NOW_MS, m1, |_| true, &mut self.lh.sink())
    }

    fn dial(&mut self) -> Result<bool, ErrorCode> {
        let m1 = self.m1();
        self.accept(&m1)
    }

    fn deliver_d(&mut self) {
        for mut f in std::mem::take(&mut self.lh.frames) {
            self.d.on_frame(NOW_MS, &mut f, &mut self.ld.sink());
        }
    }

    fn deliver_h(&mut self) {
        for mut f in std::mem::take(&mut self.ld.frames) {
            self.h.on_frame(NOW_MS, &mut f, &mut self.lh.sink());
        }
    }

    fn settle(&mut self) {
        while !self.lh.frames.is_empty() || !self.ld.frames.is_empty() {
            self.deliver_d();
            self.deliver_h();
        }
    }

    /// The stream dies with everything in flight.
    fn cut(&mut self) {
        self.lh.frames.clear();
        self.ld.frames.clear();
        self.h.path_lost(NOW_MS, ErrorCode::IceFailed, &mut self.lh.sink());
        self.d.path_lost(NOW_MS, ErrorCode::IceFailed, &mut self.ld.sink());
    }

    fn quiet(&mut self) {
        self.lh.events.clear();
        self.ld.events.clear();
    }
}

fn hs_frame(seq: u64, msg: &[u8]) -> Vec<u8> {
    let mut f = vec![0u8; HEADER_LEN];
    Header { ftype: FrameType::Handshake, flags: 0, seq }.write(&mut f).unwrap();
    f.extend_from_slice(msg);
    f
}

fn hello_body(reveal: &[u8]) -> Vec<u8> {
    let mut b = vec![ephem_proto::FRAME_VERSION; 2];
    b.extend_from_slice(&0u32.to_le_bytes());
    b.extend_from_slice(&4096u16.to_le_bytes());
    b.extend_from_slice(&[5; 32]);
    b.push(0);
    b.extend_from_slice(&[6; 8]);
    b.extend_from_slice(reveal);
    b
}

fn sealed(t: &mut Transport, rt: u8, body: &[u8]) -> Vec<u8> {
    let mut f = vec![0u8; MAX_FRAME];
    let n = {
        let mut b = Buf::new(&mut f[HEADER_LEN..MAX_FRAME - TAG_LEN]);
        write_record(&mut b, rt, 0, body).unwrap();
        b.len()
    };
    let len = t.seal(&mut f, n).unwrap();
    f.truncate(len);
    f
}

/// Mallory's own contact dial to `host`: message 1 with commitment `commit`.
fn mallory_dials(mal: &Identity, host: &Identity, commit: &[u8]) -> (Handshake, Vec<u8>) {
    let mut hs = Handshake::ik_initiator(mal, &host.peer_id(), CONTACT_PROLOGUE, &Commitment::None).unwrap();
    let mut p = [0u8; IK_CONTACT_PAYLOAD_LEN];
    p[16..48].copy_from_slice(&mal.onion_pk());
    p[48..48 + commit.len()].copy_from_slice(commit);
    let mut m = [0u8; MAX_HS_MSG_LEN];
    let n = hs.write_payload(&p[..48 + commit.len()], &mut m).unwrap();
    (hs, hs_frame(0, &m[..n]))
}

/// C-1, Mallory answers a contact dial: when she must choose message 2 she knows the handshake
/// hash of every candidate, but not the code Bob will show for it (it was
/// `Sas::from_handshake_hash`, and she tried keys until it matched another handshake's).
#[test]
fn responder_cannot_compute_the_code_of_a_contact_dial() {
    let (bob, mal) = (ident(20), ident(21));
    let mut b = contact_dialer(&bob, &mal);
    b.tor_dial(&bob).unwrap();
    let mut l = Log::default();
    b.on_open(NOW_MS, &mut l.sink());
    let m1 = l.frames.remove(0);
    let mut hs = Handshake::ik_responder(&mal, CONTACT_PROLOGUE, &Commitment::None).unwrap();
    let mut p = [0u8; IK_CONTACT_PAYLOAD_LEN];
    assert_eq!(hs.read_payload(&m1[HEADER_LEN..], &mut p), Ok(IK_CONTACT_PAYLOAD_LEN));
    let commit = &p[IK_PAYLOAD_LEN..];
    let mut m2 = [0u8; MAX_HS_MSG_LEN];
    let n = hs.write(&mut m2).unwrap();
    let (mut tr, hh) = hs.finish().unwrap();
    b.on_frame(NOW_MS, &mut hs_frame(1, &m2[..n]), &mut l.sink());
    let shown = l.sas.expect("Bob shows a code after message 2");
    assert_ne!(shown, Sas::from_handshake_hash(&hh), "not a function of what Mallory chose");
    // Only now does Bob's HELLO reveal the nonce, the one he had committed to.
    let mut hello = l.frames.remove(0);
    let r = tr.open(&mut hello).unwrap();
    let len = u16::from_le_bytes([hello[r.start + 2], hello[r.start + 3]]) as usize;
    let nonce: [u8; 32] = hello[r.start + 4 + len - 32..r.start + 4 + len].try_into().unwrap();
    let nonce = SasNonce::from_bytes(nonce);
    assert_eq!(nonce.commit(), commit);
    assert_eq!(shown, Sas::from_committed(&hh, &nonce));

    // Cutting the stream gives her no second guess: Bob's code stays that of the first handshake.
    b.path_lost(NOW_MS, ErrorCode::IceFailed, &mut l.sink());
    b.tor_dial(&bob).unwrap();
    l.frames.clear();
    b.on_open(NOW_MS, &mut l.sink());
    let mut hs = Handshake::ik_responder(&mal, CONTACT_PROLOGUE, &Commitment::None).unwrap();
    hs.read_payload(&l.frames.remove(0)[HEADER_LEN..], &mut p).unwrap();
    assert_eq!(&p[IK_PAYLOAD_LEN..], nonce.commit(), "the unconfirmed dial keeps its nonce");
    let n = hs.write(&mut m2).unwrap();
    b.on_frame(NOW_MS, &mut hs_frame(1, &m2[..n]), &mut l.sink());
    assert_eq!((l.sas, l.has("resumed")), (Some(shown), true));
}

/// C-1, Mallory dials: the host shows nothing before it checked her nonce, closes on a wrong or
/// a missing one, and does not take a dial without a commitment.
#[test]
fn host_shows_nothing_before_the_nonce_is_checked() {
    let (alice, mal) = (ident(3), ident(21));
    let (good, other) = (SasNonce::random(), SasNonce::random());
    for (reveal, ok) in [(&good.bytes()[..], true), (&other.bytes()[..], false), (&[][..], false), (&good.bytes()[..31], false)] {
        let mut h = contact_host(&alice);
        let mut l = Log::default();
        let (mut hs, m1) = mallory_dials(&mal, &alice, &good.commit());
        assert_eq!(h.tor_accept(&alice, NOW_MS, &m1, |_| true, &mut l.sink()), Ok(true));
        assert!(l.events.is_empty() && l.sas.is_none() && h.state() == State::Connecting, "{:?}", l.events);
        hs.read(&l.frames.remove(0)[HEADER_LEN..]).unwrap();
        assert!(l.frames.is_empty(), "nothing but message 2 before the dialer's first frame");
        let (mut tr, hh) = hs.finish().unwrap();
        h.on_frame(NOW_MS, &mut sealed(&mut tr, rtype::HELLO, &hello_body(reveal)), &mut l.sink());
        if ok {
            assert_eq!(l.events, ["connected", "hello"]);
            assert_eq!(l.sas, Some(Sas::from_committed(&hh, &good)));
        } else {
            assert_eq!((l.events, l.sas, h.state()), (vec!["closed AuthFailed".to_owned()], None, State::Closed));
        }
    }
    let mut l = Log::default();
    let (_, old) = mallory_dials(&mal, &alice, &[]);
    let mut h = contact_host(&alice);
    assert_eq!(h.tor_accept(&alice, NOW_MS, &old, |_| true, &mut l.sink()), Ok(false), "the length before the fix");
    assert_eq!((h.state(), l.frames.len()), (State::AwaitingAnswer, 0), "unanswered");
}

/// C-1, Mallory dials, sees the code first and leaves if it does not match: the session gives
/// her no other code, whatever she sends next.
#[test]
fn dialer_cannot_retry_within_a_session() {
    let (alice, mal) = (ident(3), ident(21));
    let mut h = contact_host(&alice);
    let mut l = Log::default();
    let r = SasNonce::random();
    let accept = |h: &mut Session, m: &[u8], l: &mut Log| h.tor_accept(&alice, NOW_MS, m, |_| true, &mut l.sink());
    let (mut hs, m1) = mallory_dials(&mal, &alice, &r.commit());
    assert_eq!(accept(&mut h, &m1, &mut l), Ok(true));
    hs.read(&l.frames.remove(0)[HEADER_LEN..]).unwrap();
    let (_, first) = hs.finish().unwrap();
    h.path_lost(NOW_MS, ErrorCode::IceFailed, &mut l.sink());
    let (_, m1) = mallory_dials(&mal, &alice, &SasNonce::random().commit());
    assert_eq!(accept(&mut h, &m1, &mut l), Ok(false), "another nonce");
    let (_, m1) = mallory_dials(&ident(22), &alice, &r.commit());
    assert_eq!(accept(&mut h, &m1, &mut l), Ok(false), "another key");
    let (mut hs, m1) = mallory_dials(&mal, &alice, &r.commit());
    assert_eq!(accept(&mut h, &m1, &mut l), Ok(true), "a real dialer that lost its HELLO comes back like this");
    hs.read(&l.frames.remove(0)[HEADER_LEN..]).unwrap();
    let (mut tr, second) = hs.finish().unwrap();
    assert_ne!(first, second);
    assert!(l.events.is_empty());
    h.on_frame(NOW_MS, &mut sealed(&mut tr, rtype::HELLO, &hello_body(r.bytes())), &mut l.sink());
    assert_eq!(l.sas, Some(Sas::from_committed(&first, &r)), "still the code of the first handshake");
}

/// C-1, C-8: whatever frame of the first connection is lost, both sides end up with one code.
#[test]
fn a_lost_first_frame_costs_a_redial_only() {
    for make in [Tor::contact as fn() -> Tor, Tor::invite] {
        // Message 1 lost, twice; then message 2; then the dialer's HELLO.
        let mut p = make();
        let a = p.m1();
        p.d.path_lost(NOW_MS, ErrorCode::IceFailed, &mut p.ld.sink());
        assert_eq!(p.d.state(), State::Suspended, "dials again");
        let b = p.m1();
        assert_eq!(a, b, "the same message 1");
        assert_eq!(p.accept(&b), Ok(true));
        let m2 = p.lh.frames.clone();
        p.cut();
        assert!(p.lh.events.is_empty(), "the host has shown nothing yet: {:?}", p.lh.events);
        let c = p.m1();
        assert_eq!(p.accept(&c), Ok(true));
        assert_eq!(p.lh.frames, m2, "the same message 2, so the committed key served one handshake");
        p.deliver_d();
        assert_eq!(p.d.state(), State::Connected);
        p.d.send_chat(NOW_MS, None, b"early", None, &mut p.ld.sink()).unwrap();
        p.cut();
        assert_eq!(p.h.state(), State::AwaitingAnswer);
        assert_eq!(p.dial(), Ok(true));
        p.settle();
        assert_eq!((p.h.state(), p.d.state()), (State::Connected, State::Connected));
        assert!(p.lh.sas.is_some() && p.lh.sas == p.ld.sas, "one code");
        assert!(p.lh.has("connected") && p.lh.has("chat 1 early"), "{:?}", p.lh.events);
        assert!(!p.ld.has("restarted") && !p.lh.has("restarted"));
        // Later redials are ordinary.
        p.cut();
        assert_eq!(p.dial(), Ok(true));
        p.settle();
        assert_eq!((p.h.state(), p.d.state()), (State::Connected, State::Connected));
        assert_eq!(p.lh.sas, p.ld.sas);
    }
    // Bounded: a host that never answers does not keep the dialer busy for ever.
    let mut p = Tor::contact();
    for i in 0..=FIRST_RETRIES {
        p.m1();
        p.d.path_lost(NOW_MS, ErrorCode::IceFailed, &mut p.ld.sink());
        assert_eq!(p.d.state(), if i < FIRST_RETRIES { State::Suspended } else { State::Closed });
    }
}

/// C-8: a used invite does not serve a second, different message 1 with its committed key.
#[test]
fn committed_key_serves_one_message_1() {
    let mut p = Tor::invite();
    assert_eq!(p.dial(), Ok(true));
    let code = p.h.local_code().to_vec();
    p.cut();
    let mut again = Session::tor_dialer(&p.id, &code, NOW_S, Settings::default(), false).unwrap();
    again.tor_dial(&p.id).unwrap();
    let mut l = Log::default();
    again.on_open(NOW_MS, &mut l.sink());
    let m1 = l.frames.remove(0);
    p.accept(&m1).unwrap();
    assert_eq!(p.h.local_code(), code, "the prologue of later dials does not change");
    for mut f in std::mem::take(&mut p.lh.frames) {
        again.on_frame(NOW_MS, &mut f, &mut l.sink());
    }
    assert_eq!(l.events, ["closed AuthFailed"], "a fresh key, which the invite did not commit to");
}

/// C-3: an edit or delete of a message whose ACK was lost, or one that was itself in flight,
/// reaches the peer after the reconnect.
#[test]
fn edits_and_deletes_survive_a_reconnect() {
    let mut p = Tor::contact().up();
    let me = 0;
    let s = p.h.send_chat(NOW_MS, None, b"secret", None, &mut p.lh.sink()).unwrap();
    let e = p.h.send_chat(NOW_MS, None, b"typo", None, &mut p.lh.sink()).unwrap();
    p.deliver_d();
    p.cut(); // both arrived, the ACKs did not
    p.h.delete(NOW_MS, MsgRef { sender: me, seq: s }, &mut p.lh.sink()).unwrap();
    p.h.edit(NOW_MS, e, b"fixed", &mut p.lh.sink()).unwrap();
    p.quiet();
    p.dial().unwrap();
    p.settle();
    assert!(p.ld.has(&format!("deleted {me}:{s}")) && p.ld.has(&format!("edited {e} fixed")), "{:?}", p.ld.events);
    assert_eq!(p.h.pending_count(), 0);

    // In flight when the path dies, twice; the message itself was delivered long ago.
    let q = p.h.send_chat(NOW_MS, None, b"another", None, &mut p.lh.sink()).unwrap();
    p.settle();
    p.quiet();
    p.h.edit(NOW_MS, e, b"fixed again", &mut p.lh.sink()).unwrap();
    p.h.delete(NOW_MS, MsgRef { sender: me, seq: q }, &mut p.lh.sink()).unwrap();
    p.cut();
    p.dial().unwrap();
    p.deliver_d();
    p.deliver_h();
    p.cut(); // the host sent them again, lost again
    p.dial().unwrap();
    p.settle();
    assert!(p.ld.has(&format!("deleted {me}:{q}")) && p.ld.has(&format!("edited {e} fixed again")), "{:?}", p.ld.events);
    // Confirmed: not sent once more.
    p.quiet();
    p.cut();
    p.dial().unwrap();
    p.settle();
    assert!(!p.ld.events.iter().any(|e| e.starts_with("deleted") || e.starts_with("edited")), "{:?}", p.ld.events);
}

/// C-4: one side of a contact chat reloads its tab and dials (or is dialled) again while the
/// other still holds the chat: nothing is lost, nothing is falsely delivered, nobody closes.
#[test]
fn a_restarted_peer_starts_over() {
    for n in [1u64, 3] {
        for dialer_reloads in [true, false] {
            let mut p = Tor::contact().up();
            for i in 0..n {
                let (s, l) = if dialer_reloads { (&mut p.d, &mut p.ld) } else { (&mut p.h, &mut p.lh) };
                s.send_chat(NOW_MS, None, format!("old{i}").as_bytes(), None, &mut l.sink()).unwrap();
            }
            p.settle();
            p.cut();
            let kept = if dialer_reloads { p.lh.sas } else { p.ld.sas };
            if dialer_reloads {
                p.h.set_ttl(NOW_MS, None, 30, &mut p.lh.sink()).unwrap();
                p.d = contact_dialer(&p.id, &p.ih);
            } else {
                p.d.set_ttl(NOW_MS, None, 30, &mut p.ld.sink()).unwrap();
                p.h = contact_host(&p.ih);
            }
            p.quiet();
            assert_eq!(p.dial(), Ok(true));
            p.settle();
            let (fresh, lf, old, lo) = if dialer_reloads { (&mut p.d, &mut p.ld, &p.h, &p.lh) } else { (&mut p.h, &mut p.lh, &p.d, &p.ld) };
            assert_eq!((fresh.state(), old.state()), (State::Connected, State::Connected));
            assert!(lo.has("resumed") && lo.has("restarted") && !lf.has("restarted"), "{:?}", lo.events);
            assert_eq!(lo.sas, kept, "the code of a chat never changes");
            assert!(lf.has("setting 30"), "the new session learns the timer: {:?}", lf.events);
            let seq = fresh.send_chat(NOW_MS, None, b"IMPORTANT", None, &mut lf.sink()).unwrap();
            p.settle();
            let (lf, lo) = if dialer_reloads { (&p.ld, &p.lh) } else { (&p.lh, &p.ld) };
            assert!(lo.has(&format!("chat {seq} IMPORTANT")), "n={n} {dialer_reloads}: {:?}", lo.events);
            assert!(lf.has(&format!("delivered {seq}")));
        }
    }
}

/// C-4: the timers of messages from before the restart go on under their new numbers.
#[test]
fn old_timers_survive_a_restart() {
    let mut p = Tor::contact().up();
    p.d.set_ttl(NOW_MS, None, 5, &mut p.ld.sink()).unwrap();
    let s = p.d.send_chat(NOW_MS, None, b"x", None, &mut p.ld.sink()).unwrap();
    p.settle();
    p.h.mark_read(NOW_MS, s, &mut p.lh.sink());
    p.cut();
    p.d = contact_dialer(&p.id, &p.ih);
    p.dial().unwrap();
    p.settle();
    p.h.tick(NOW_MS + 5_000, false, &mut p.lh.sink());
    assert!(p.lh.has(&format!("expired 1:{}", s + RESTART_SHIFT)), "{:?}", p.lh.events);
}

/// C-2: in a room the countdown starts when the message was shown, without a READ.
#[test]
fn shown_room_messages_expire() {
    let mut p = Tor::contact().up();
    p.d.set_ttl(NOW_MS, None, 5, &mut p.ld.sink()).unwrap();
    for _ in 0..2 {
        p.d.send_chat(NOW_MS, None, b"x", None, &mut p.ld.sink()).unwrap();
    }
    p.settle();
    p.h.mark_shown(NOW_MS, 3);
    assert!(p.lh.frames.is_empty(), "nothing is sent");
    p.h.tick(NOW_MS + 5_000, false, &mut p.lh.sink());
    assert!(p.lh.has("expired 1:3") && !p.lh.has("expired 1:2"), "only what was shown: {:?}", p.lh.events);
}

/// C-9: a handshake that hangs after the stream opened is a lost path after 30 s, on both sides
/// and before and after the first connection; dialling time does not count.
#[test]
fn a_hanging_handshake_is_a_lost_path() {
    let mut p = Tor::contact();
    p.d.tor_dial(&p.id).unwrap();
    p.d.tick(NOW_MS + 10 * HANDSHAKE_MS, false, &mut p.ld.sink());
    assert_eq!(p.d.state(), State::Connecting, "still dialling");
    let m1 = p.m1();
    p.accept(&m1).unwrap();
    for (s, l, after) in [(&mut p.d, &mut p.ld, State::Suspended), (&mut p.h, &mut p.lh, State::AwaitingAnswer)] {
        s.tick(NOW_MS + HANDSHAKE_MS - 1, false, &mut l.sink());
        assert_eq!(s.state(), State::Connecting);
        s.tick(NOW_MS + HANDSHAKE_MS, false, &mut l.sink());
        assert_eq!(s.state(), after);
    }
    let mut p = Tor::contact().up();
    p.cut();
    p.m1();
    p.d.tick(NOW_MS + HANDSHAKE_MS, false, &mut p.ld.sink());
    assert_eq!(p.d.state(), State::Suspended);
}

/// C-10: a joiner's link gives nothing to the room before the owner admitted it with a role.
#[test]
fn nothing_from_a_link_that_is_not_admitted() {
    let mut p = Tor::contact().up();
    p.h.add_flags(flags::GROUP | flags::OBSERVER);
    p.quiet();
    p.d.send_chat(NOW_MS, None, b"observer posts", None, &mut p.ld.sink()).unwrap();
    p.d.set_ttl(NOW_MS, None, 5, &mut p.ld.sink()).unwrap();
    p.settle();
    assert!(p.lh.events.is_empty() && p.h.chat_ttl() == 0, "{:?}", p.lh.events);
    assert!(p.ld.events.is_empty(), "and nothing is acknowledged: {:?}", p.ld.events);
    assert_eq!(p.h.state(), State::Connected);
}

/// C-11: a member that was away for more than a ring of messages receives again afterwards.
#[test]
fn a_long_absence_does_not_silence_a_link() {
    let mut p = Tor::contact().up();
    p.h.set_room(RoomLink { me: 0, peer: 1, my_role: RoomRole::Owner, peer_role: RoomRole::Member });
    p.cut();
    let send = |p: &mut Tor, seq| p.h.send_chat(NOW_MS, Some(seq), b"m", None, &mut p.lh.sink());
    let missed = (1..=600).filter(|&s| send(&mut p, s) == Err(ErrorCode::Backpressure)).count();
    assert_eq!(missed, 600 - PENDING_CAP, "the caller is told");
    p.dial().unwrap();
    p.settle();
    assert_eq!(send(&mut p, 601), Ok(601));
    p.settle();
    assert!(p.ld.has("chat 601 m"));
}

/// P-1: a failed handshake of a later path leaves the chat suspended, not closed.
#[test]
fn a_failed_resume_keeps_the_chat() {
    let mut p = Tor::contact().up();
    p.cut();
    let m1 = p.m1();
    p.accept(&m1).unwrap();
    p.lh.frames[0][HEADER_LEN] ^= 1;
    p.deliver_d();
    assert_eq!(p.d.state(), State::Suspended, "{:?}", p.ld.events);
    p.h.on_frame(NOW_MS, &mut [0; 40], &mut p.lh.sink());
    assert_eq!(p.h.state(), State::Suspended, "{:?}", p.lh.events);
    // A failed resume does not restart the grace period, and does not cut it short either.
    p.d.tick(NOW_MS + 1000, false, &mut p.ld.sink());
    assert_eq!(p.d.state(), State::Suspended);
    assert_eq!(p.dial(), Ok(true));
    p.settle();
    assert_eq!((p.h.state(), p.d.state()), (State::Connected, State::Connected));
}

/// Padding (§11.1): the length on the wire does not tell the length of a message, and the
/// largest message with every option still fits a frame.
#[test]
fn frame_lengths_are_buckets() {
    let mut p = Tor::contact().up();
    p.h.set_ttl(NOW_MS, None, 60, &mut p.lh.sink()).unwrap();
    p.settle();
    let reply = Some(MsgRef { sender: 0, seq: 1 });
    let mut lens = Vec::new();
    for n in (1..MAX_TEXT).step_by(13).chain([MAX_TEXT]) {
        let text = vec![b'a'; n];
        p.h.send_chat(NOW_MS, None, &text, reply, &mut p.lh.sink()).unwrap();
        let f = p.lh.frames.last().unwrap().len();
        assert!(f <= MAX_FRAME);
        lens.push(f - HEADER_LEN - TAG_LEN);
        p.settle();
    }
    lens.dedup();
    assert_eq!(lens, [64, 128, 256, 512, 1024, 2048, 4096, 5120]);
    assert_eq!((p.h.state(), p.h.pending_count()), (State::Connected, 0));
}
