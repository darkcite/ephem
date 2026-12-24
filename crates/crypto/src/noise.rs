// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright 2026 Anton (darkcite)
//! Noise sessions (§10.1): KK for direct mode (both static keys known from the codes), IK for
//! Tor mode (§28.4: the dialer knows the inviter's key from the one-way invite; the inviter
//! learns the dialer's key from message 1).
//!
//! Both are hybrids with ML-KEM-768 (since frame version 3), without another round trip:
//! - message 1 carries the initiator's one-time ML-KEM key in its encrypted payload;
//! - after Noise message 2 come the ciphertext and a 16-byte key confirmation;
//! - both split keys are replaced by `HKDF(k ‖ kem_secret)` before the first transport frame, so
//!   everything from HELLO on needs both X25519 and ML-KEM broken.
//!
//! **The ciphertext is deliberately not part of the handshake hash**, from which the safety code
//! is made. The responder picks it last: were it hashed, a man in the middle could try
//! ciphertexts until two safety codes match (about 10⁶ tries), which the commitment to the
//! responder's Noise key exists to prevent (F-01). It is authenticated by the key confirmation
//! instead, which only the two ends of the Noise handshake can compute.
//!
//! snow runs only the 1-RTT handshake (setup path, may allocate). After the handshake the raw
//! split keys drive ChaCha20-Poly1305 directly, so that transport frames are:
//! - encrypted and decrypted **in place** in the caller's frame buffer (§11.6, zero copy);
//! - authenticated together with the 12-byte outer header as AAD (§11.1);
//! - numbered by an implicit 64-bit nonce that must equal the header `seq`.
//!
//! The nonce follows the Noise spec for ChaChaPoly: 4 zero bytes ‖ n (LE). It keeps counting when
//! the ratchet ([`crate::pq`]) replaces a key.

use crate::identity::{Identity, PeerId};
use crate::pq::{self, CT_LEN, EK_LEN, Fresh, KemSecret, Shared};
use crate::sas::SAS_COMMIT_LEN;
use chacha20poly1305::aead::{AeadInPlace, KeyInit};
use chacha20poly1305::{ChaCha20Poly1305, Key, Nonce, Tag};
use blake2::{Blake2s256, Digest};
use ephem_proto::ErrorCode;
use ephem_proto::code::{COMMIT_LEN, MAX_CODE_LEN};
use ephem_proto::frame::{FrameType, HEADER_LEN, Header, TAG_LEN};
use zeroize::{Zeroize, ZeroizeOnDrop, Zeroizing};

pub const PARAMS: &str = "Noise_KK_25519_ChaChaPoly_BLAKE2s";
pub const PARAMS_IK: &str = "Noise_IK_25519_ChaChaPoly_BLAKE2s";
pub const PROLOGUE_TAG: &[u8] = b"p2pchat/1";
/// A Noise message without payload: 32 B ephemeral + 16 B tag.
const NOISE_LEN: usize = 48;
/// Key confirmation at the end of message 2.
const CONFIRM_LEN: usize = 16;
/// KK message 1.
pub const HS_MSG1_LEN: usize = NOISE_LEN + EK_LEN;
/// Message 2 of either pattern.
pub const HS_MSG2_LEN: usize = NOISE_LEN + CT_LEN + CONFIRM_LEN;
/// Payload of IK message 1 (Tor mode), before the ML-KEM key: `invite_id` ‖ the dialer's onion key.
pub const IK_PAYLOAD_LEN: usize = 16 + 32;
/// Payload of IK message 1 of a contact or card dial: the same ‖ the dialer's SAS commitment
/// (security review C-1).
pub const IK_CONTACT_PAYLOAD_LEN: usize = IK_PAYLOAD_LEN + SAS_COMMIT_LEN;
/// IK message 1: ephemeral 32 + encrypted static 32+16 + encrypted payload and ML-KEM key.
pub const IK_MSG1_LEN: usize = 32 + 48 + IK_PAYLOAD_LEN + EK_LEN + 16;
/// Largest handshake message (message 1 of a contact dial).
pub const MAX_HS_MSG_LEN: usize = IK_MSG1_LEN + SAS_COMMIT_LEN;

/// The responder's Noise ephemeral key, drawn **before** its code is written, so the code can
/// commit to it (security audit F-01, §10.4). Without the commitment the responder, who sends
/// message 2 and so picks its ephemeral key last, could try keys until the safety codes of two
/// handshakes it sits between match (about 10⁶ tries for the 6 digits). Used for one handshake.
#[derive(Clone, Zeroize, ZeroizeOnDrop)]
pub struct Ephemeral {
    secret: [u8; 32],
}

impl Ephemeral {
    pub fn random() -> Self {
        let mut secret = [0u8; 32];
        crate::random(&mut secret);
        Self { secret }
    }

    /// The commitment the responder's code carries.
    pub fn commit(&self) -> [u8; COMMIT_LEN] {
        commit(x25519_dalek::PublicKey::from(&x25519_dalek::StaticSecret::from(self.secret)).as_bytes())
    }
}

/// `BLAKE2s("ephem-e-commit-v1" ‖ e)[..16]`: binding for the committer (finding another key with
/// the same commitment is a 2⁶⁴ birthday search at best, and gains one extra try).
pub fn commit(e_pub: &[u8; 32]) -> [u8; COMMIT_LEN] {
    let mut h = Blake2s256::new();
    h.update(b"ephem-e-commit-v1");
    h.update(e_pub);
    let d = h.finalize();
    let mut out = [0u8; COMMIT_LEN];
    out.copy_from_slice(&d[..COMMIT_LEN]);
    out
}

/// What one side of a handshake brings to the commitment: the responder its committed key, the
/// initiator the commitment it read from the responder's code. Contact dials (no codes, §28.7)
/// use none: there the **dialer** commits, to a nonce ([`crate::sas::SasNonce`]). Reconnections of
/// a Tor chat use none either: they never change its safety code.
#[derive(Clone)]
pub enum Commitment {
    None,
    /// Responder: use this ephemeral key in message 2.
    Mine(Ephemeral),
    /// Initiator: message 2's ephemeral key must have this commitment.
    Theirs([u8; COMMIT_LEN]),
}

/// The ML-KEM side of a handshake.
#[allow(clippy::large_enum_variant)] // One per handshake, kept in place: no allocation.
enum Kem {
    /// Nothing yet: message 1 was not written or read.
    Idle,
    /// Initiator: the key pair whose public key is in message 1.
    Mine(KemSecret),
    /// Responder: the initiator's public key.
    Theirs([u8; EK_LEN]),
    /// Both secrets are mixed: the transport keys.
    Done { i2r: Zeroizing<[u8; 32]>, r2i: Zeroizing<[u8; 32]> },
}

pub struct Handshake {
    hs: snow::HandshakeState,
    expect: Option<[u8; COMMIT_LEN]>,
    kem: Kem,
}

fn apply<'b>(builder: snow::Builder<'b>, c: &'b Commitment) -> snow::Builder<'b> {
    match c {
        // The only way snow takes a chosen ephemeral key; its name is about tests, the key here
        // is fresh from the CSPRNG and used once.
        Commitment::Mine(e) => builder.fixed_ephemeral_key_for_testing_only(&e.secret),
        _ => builder,
    }
}

fn expected(c: &Commitment) -> Option<[u8; COMMIT_LEN]> {
    match c {
        Commitment::Theirs(h) => Some(*h),
        _ => None,
    }
}

impl Handshake {
    /// `initiator` = the offerer (§10.1). Prologue = `"p2pchat/1" ‖ invite ‖ answer`.
    pub fn new(id: &Identity, remote: &PeerId, initiator: bool, invite: &[u8], answer: &[u8], c_: &Commitment) -> Result<Self, ErrorCode> {
        debug_assert!(invite.len() <= MAX_CODE_LEN && answer.len() <= MAX_CODE_LEN);
        let mut prologue = [0u8; PROLOGUE_TAG.len() + 2 * MAX_CODE_LEN];
        let a = PROLOGUE_TAG.len();
        let b = a + invite.len();
        let c = b + answer.len();
        prologue[..a].copy_from_slice(PROLOGUE_TAG);
        prologue[a..b].copy_from_slice(invite);
        prologue[b..c].copy_from_slice(answer);
        let params = PARAMS.parse().map_err(|_| ErrorCode::CryptoFailed)?;
        let builder = snow::Builder::new(params)
            .local_private_key(id.x_secret())
            .and_then(|b| b.remote_public_key(&remote.0))
            .and_then(|b| b.prologue(&prologue[..c]))
            .map_err(|_| ErrorCode::CryptoFailed)?;
        let builder = apply(builder, c_);
        let hs = if initiator { builder.build_initiator() } else { builder.build_responder() };
        Ok(Self { hs: hs.map_err(|_| ErrorCode::CryptoFailed)?, expect: expected(c_), kem: Kem::Idle })
    }

    /// Tor mode (§28.4), the dialer: Noise IK to the inviter's static key. `prologue` =
    /// the Tor invite code (the same bytes on both sides).
    /// `c`: the host's commitment from the invite (first connection), or `Commitment::None`.
    pub fn ik_initiator(id: &Identity, remote: &PeerId, prologue: &[u8], c: &Commitment) -> Result<Self, ErrorCode> {
        let builder = snow::Builder::new(PARAMS_IK.parse().map_err(|_| ErrorCode::CryptoFailed)?)
            .local_private_key(id.x_secret())
            .and_then(|b| b.remote_public_key(&remote.0))
            .and_then(|b| b.prologue(prologue))
            .map_err(|_| ErrorCode::CryptoFailed)?;
        Ok(Self { hs: builder.build_initiator().map_err(|_| ErrorCode::CryptoFailed)?, expect: expected(c), kem: Kem::Idle })
    }

    /// Tor mode, the inviter: Noise IK responder; the dialer's key arrives in message 1.
    /// `c`: the key the invite committed to (first connection), or `Commitment::None`.
    pub fn ik_responder(id: &Identity, prologue: &[u8], c: &Commitment) -> Result<Self, ErrorCode> {
        let builder = snow::Builder::new(PARAMS_IK.parse().map_err(|_| ErrorCode::CryptoFailed)?)
            .local_private_key(id.x_secret())
            .and_then(|b| b.prologue(prologue))
            .map_err(|_| ErrorCode::CryptoFailed)?;
        let builder = apply(builder, c);
        Ok(Self { hs: builder.build_responder().map_err(|_| ErrorCode::CryptoFailed)?, expect: expected(c), kem: Kem::Idle })
    }

    /// Initiator, reading message 2: its first 32 bytes are the responder's ephemeral key, which
    /// must match the commitment from the responder's code before anything else is done.
    fn check_commitment(&self, msg: &[u8]) -> Result<(), ErrorCode> {
        match self.expect {
            Some(h) if self.hs.is_initiator() => {
                let e: &[u8; 32] = msg.get(..32).and_then(|e| e.try_into().ok()).ok_or(ErrorCode::CryptoFailed)?;
                if commit(e) == h { Ok(()) } else { Err(ErrorCode::AuthFailed) }
            }
            _ => Ok(()),
        }
    }

    /// Writes the next handshake message; `payload` only in IK message 1. (Setup path: the
    /// payload and the ML-KEM key are copied once, to be encrypted as one Noise payload.)
    pub fn write_payload(&mut self, payload: &[u8], out: &mut [u8]) -> Result<usize, ErrorCode> {
        if self.hs.is_initiator() {
            let mut buf = [0u8; IK_CONTACT_PAYLOAD_LEN + EK_LEN];
            let n = payload.len() + EK_LEN;
            buf.get_mut(..payload.len()).ok_or(ErrorCode::CryptoFailed)?.copy_from_slice(payload);
            let ek = buf.get_mut(payload.len()..n).and_then(|b| b.try_into().ok()).ok_or(ErrorCode::CryptoFailed)?;
            self.kem = Kem::Mine(KemSecret::generate(ek));
            return self.hs.write_message(&buf[..n], out).map_err(|_| ErrorCode::CryptoFailed);
        }
        let Kem::Theirs(ek) = &self.kem else { return Err(ErrorCode::CryptoFailed) };
        let out = out.get_mut(..HS_MSG2_LEN).ok_or(ErrorCode::CryptoFailed)?;
        let (noise, rest) = out.split_at_mut(NOISE_LEN);
        let (ct, confirm) = rest.split_at_mut(CT_LEN);
        let ct: &mut [u8; CT_LEN] = ct.try_into().map_err(|_| ErrorCode::CryptoFailed)?;
        let secret = pq::encapsulate(ek, ct)?;
        if self.hs.write_message(payload, noise).map_err(|_| ErrorCode::CryptoFailed)? != NOISE_LEN {
            return Err(ErrorCode::CryptoFailed);
        }
        confirm.copy_from_slice(&self.mix(&secret, ct)?);
        Ok(HS_MSG2_LEN)
    }

    /// Reads a handshake message and its payload (IK message 1); returns the payload length.
    pub fn read_payload(&mut self, msg: &[u8], payload: &mut [u8]) -> Result<usize, ErrorCode> {
        self.check_commitment(msg)?;
        if !self.hs.is_initiator() {
            let mut buf = [0u8; IK_CONTACT_PAYLOAD_LEN + EK_LEN];
            let n = self.hs.read_message(msg, &mut buf).map_err(|_| ErrorCode::CryptoFailed)?;
            let n = n.checked_sub(EK_LEN).ok_or(ErrorCode::CryptoFailed)?;
            let (app, ek) = buf.split_at(n);
            payload.get_mut(..n).ok_or(ErrorCode::CryptoFailed)?.copy_from_slice(app);
            self.kem = Kem::Theirs(ek[..EK_LEN].try_into().map_err(|_| ErrorCode::CryptoFailed)?);
            return Ok(n);
        }
        if msg.len() != HS_MSG2_LEN {
            return Err(ErrorCode::CryptoFailed);
        }
        let (noise, rest) = msg.split_at(NOISE_LEN);
        let (ct, confirm) = rest.split_at(CT_LEN);
        let ct: &[u8; CT_LEN] = ct.try_into().map_err(|_| ErrorCode::CryptoFailed)?;
        let Kem::Mine(key) = &self.kem else { return Err(ErrorCode::CryptoFailed) };
        let secret = key.decapsulate(ct);
        self.hs.read_message(noise, &mut []).map_err(|_| ErrorCode::CryptoFailed)?;
        // No early exit: the comparison takes the same time wherever the bytes differ.
        let diff = self.mix(&secret, ct)?.iter().zip(confirm).fold(0, |d, (a, b)| d | (a ^ b));
        if diff == 0 { Ok(0) } else { Err(ErrorCode::CryptoFailed) }
    }

    /// Noise is finished: mixes the ML-KEM secret into both split keys and returns the key
    /// confirmation. A ciphertext changed on the way gives other keys (implicit rejection), so
    /// the confirmation does not match and the handshake fails.
    fn mix(&mut self, secret: &Shared, ct: &[u8; CT_LEN]) -> Result<[u8; CONFIRM_LEN], ErrorCode> {
        let hh = self.hash()?;
        let t = pq::transcript(b"ephem-hybrid-v1", &hh, ct);
        let (mut i2r, mut r2i) = self.hs.dangerously_get_raw_split();
        let key = |k: &[u8; 32]| Zeroizing::new(pq::mix(k, &[0; 32], secret, &t, b"ephem-hybrid-key"));
        let confirm = pq::mix(&r2i, &i2r, secret, &t, b"ephem-hybrid-confirm");
        self.kem = Kem::Done { i2r: key(&i2r), r2i: key(&r2i) };
        i2r.zeroize();
        r2i.zeroize();
        Ok(confirm)
    }

    fn hash(&self) -> Result<[u8; 32], ErrorCode> {
        self.hs.get_handshake_hash().try_into().map_err(|_| ErrorCode::CryptoFailed)
    }

    /// The peer's static key (IK responder after message 1).
    pub fn remote_static(&self) -> Option<PeerId> {
        let k = self.hs.get_remote_static()?;
        let mut p = [0u8; 32];
        p.copy_from_slice(k.get(..32)?);
        Some(PeerId(p))
    }

    #[inline]
    pub fn is_my_turn(&self) -> bool {
        self.hs.is_my_turn()
    }

    #[inline]
    pub fn is_finished(&self) -> bool {
        self.hs.is_handshake_finished()
    }

    pub fn write(&mut self, out: &mut [u8]) -> Result<usize, ErrorCode> {
        self.write_payload(&[], out)
    }

    pub fn read(&mut self, msg: &[u8]) -> Result<(), ErrorCode> {
        self.read_payload(msg, &mut []).map(|_| ())
    }

    /// Consumes the finished handshake: transport keys and the handshake hash, from which the
    /// session derives the safety code ([`crate::sas::Sas`]).
    pub fn finish(self) -> Result<(Transport, [u8; 32]), ErrorCode> {
        let Kem::Done { i2r, r2i } = &self.kem else { return Err(ErrorCode::CryptoFailed) };
        let (tx, rx) = if self.hs.is_initiator() { (i2r, r2i) } else { (r2i, i2r) };
        Ok((Transport { tx_key: **tx, rx_key: **rx, tx_n: 0, rx_n: 0 }, self.hash()?))
    }
}

#[derive(Zeroize, ZeroizeOnDrop)]
pub struct Transport {
    tx_key: [u8; 32],
    rx_key: [u8; 32],
    tx_n: u64,
    rx_n: u64,
}

#[inline(always)]
fn nonce(n: u64) -> Nonce {
    let mut b = [0u8; 12];
    b[4..].copy_from_slice(&n.to_le_bytes());
    b.into()
}

impl Transport {
    /// Next outgoing nonce (`seq` of the next frame).
    #[inline(always)]
    pub fn tx_seq(&self) -> u64 {
        self.tx_n
    }

    /// Frames opened on this path (acknowledges EDIT and DELETE records, §11.3).
    #[inline(always)]
    pub fn rx_seq(&self) -> u64 {
        self.rx_n
    }

    /// Seals a frame in place. Layout of `frame`: `[header 12][plaintext plain_len][room for tag 16]`.
    /// Writes the header (seq = nonce), encrypts, appends the tag, returns the frame length.
    pub fn seal(&mut self, frame: &mut [u8], plain_len: usize) -> Result<usize, ErrorCode> {
        let end = HEADER_LEN + plain_len;
        if end + TAG_LEN > frame.len() || self.tx_n == u64::MAX {
            debug_assert!(self.tx_n != u64::MAX, "nonce space exhausted");
            return Err(ErrorCode::MessageTooLarge);
        }
        Header { ftype: FrameType::Transport, flags: 0, seq: self.tx_n }
            .write(frame)
            .map_err(|_| ErrorCode::MessageTooLarge)?;
        let (hdr, body) = frame.split_at_mut(HEADER_LEN);
        let tag = ChaCha20Poly1305::new(Key::from_slice(&self.tx_key))
            .encrypt_in_place_detached(&nonce(self.tx_n), hdr, &mut body[..plain_len])
            .map_err(|_| ErrorCode::CryptoFailed)?;
        body[plain_len..plain_len + TAG_LEN].copy_from_slice(&tag);
        self.tx_n += 1;
        Ok(end + TAG_LEN)
    }

    /// Opens a transport frame in place; returns the plaintext range within `frame`.
    /// Any nonce other than the expected one is fatal (ordered, reliable channel, §10.1).
    pub fn open(&mut self, frame: &mut [u8]) -> Result<core::ops::Range<usize>, ErrorCode> {
        if frame.len() < HEADER_LEN + TAG_LEN {
            return Err(ErrorCode::ProtocolMismatch);
        }
        let h = Header::read(frame)?;
        if h.ftype != FrameType::Transport {
            return Err(ErrorCode::ProtocolMismatch);
        }
        if h.seq != self.rx_n || self.rx_n == u64::MAX {
            return Err(ErrorCode::CryptoFailed);
        }
        let plain_end = frame.len() - TAG_LEN;
        let (hdr, body) = frame.split_at_mut(HEADER_LEN);
        let (ct, tag) = body.split_at_mut(plain_end - HEADER_LEN);
        ChaCha20Poly1305::new(Key::from_slice(&self.rx_key))
            .decrypt_in_place_detached(&nonce(self.rx_n), hdr, ct, Tag::from_slice(tag))
            .map_err(|_| ErrorCode::CryptoFailed)?;
        self.rx_n += 1;
        Ok(HEADER_LEN..plain_end)
    }

    /// Ratchet: call right after sealing the last frame under the old key.
    #[inline]
    pub fn mix_tx(&mut self, f: &Fresh) {
        f.mix_into(&mut self.tx_key);
    }

    /// Ratchet: call right after opening the peer's last frame under the old key.
    #[inline]
    pub fn mix_rx(&mut self, f: &Fresh) {
        f.mix_into(&mut self.rx_key);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use ephem_proto::frame::MAX_FRAME;

    fn pair() -> (Transport, [u8; 32], Transport, [u8; 32]) {
        let a = Identity::from_seed(&[1; 32]);
        let b = Identity::from_seed(&[2; 32]);
        let mut i = Handshake::new(&a, &b.peer_id(), true, b"INV", b"ANS", &Commitment::None).unwrap();
        let mut r = Handshake::new(&b, &a.peer_id(), false, b"INV", b"ANS", &Commitment::None).unwrap();
        let mut m = [0u8; MAX_HS_MSG_LEN];
        let n = i.write(&mut m).unwrap();
        assert_eq!(n, HS_MSG1_LEN);
        r.read(&m[..n]).unwrap();
        let n = r.write(&mut m).unwrap();
        assert_eq!(n, HS_MSG2_LEN);
        i.read(&m[..n]).unwrap();
        let (ti, si) = i.finish().unwrap();
        let (tr, sr) = r.finish().unwrap();
        (ti, si, tr, sr)
    }

    #[test]
    fn ik_tor_handshake() {
        let host = Identity::from_seed(&[1; 32]);
        let dialer = Identity::from_seed(&[2; 32]);
        let mut i = Handshake::ik_initiator(&dialer, &host.peer_id(), b"TOR-INVITE", &Commitment::None).unwrap();
        let mut r = Handshake::ik_responder(&host, b"TOR-INVITE", &Commitment::None).unwrap();
        let payload = [7u8; IK_PAYLOAD_LEN];
        let mut m = [0u8; MAX_HS_MSG_LEN];
        let n = i.write_payload(&payload, &mut m).unwrap();
        assert_eq!(n, IK_MSG1_LEN);
        let mut got = [0u8; IK_PAYLOAD_LEN];
        assert_eq!(r.read_payload(&m[..n], &mut got).unwrap(), IK_PAYLOAD_LEN);
        assert_eq!(got, payload);
        assert_eq!(r.remote_static(), Some(dialer.peer_id()), "the host learns the dialer's key");
        let n = r.write(&mut m).unwrap();
        assert_eq!(n, HS_MSG2_LEN);
        i.read(&m[..n]).unwrap();
        let (_, si) = i.finish().unwrap();
        let (_, sr) = r.finish().unwrap();
        assert_eq!(si, sr);

        // Wrong prologue (another invite) or a responder with another key: message 1 fails.
        let mut i = Handshake::ik_initiator(&dialer, &host.peer_id(), b"TOR-INVITE", &Commitment::None).unwrap();
        let n = i.write_payload(&payload, &mut m).unwrap();
        assert!(Handshake::ik_responder(&host, b"OTHER", &Commitment::None).unwrap().read_payload(&m[..n], &mut got).is_err());
        let other = Identity::from_seed(&[3; 32]);
        assert!(Handshake::ik_responder(&other, b"TOR-INVITE", &Commitment::None).unwrap().read_payload(&m[..n], &mut got).is_err());
        assert_ne!(host.onion_pk(), host.sign_pk(), "separate onion key");
        assert_eq!(host.onion_pk(), Identity::from_seed(&[1; 32]).onion_pk(), "stable");
    }

    #[test]
    fn handshake_sas_and_transport() {
        let (mut ti, si, mut tr, sr) = pair();
        assert_eq!(si, sr);
        let mut f = [0u8; MAX_FRAME];
        for round in 0..3u8 {
            f[HEADER_LEN..HEADER_LEN + 5].copy_from_slice(b"hello");
            f[HEADER_LEN] = round;
            let n = ti.seal(&mut f, 5).unwrap();
            let r = tr.open(&mut f[..n]).unwrap();
            assert_eq!(&f[r.start + 1..r.end], b"ello");
            assert_eq!(f[r.start], round);
        }
        // Ratchet, one direction: the other one keeps its key.
        let (offer, mut ans) = (pq::Offer::random(), [0; pq::ANSWER_LEN]);
        let theirs = pq::answer(offer.bytes(), &mut ans).unwrap();
        let stolen = tr.rx_key;
        ti.mix_tx(&offer.accept(&ans).unwrap());
        tr.mix_rx(&theirs);
        // A key stolen before the step does not open what comes after it.
        let mut thief = Transport { tx_key: tr.tx_key, rx_key: stolen, tx_n: tr.tx_n, rx_n: tr.rx_n };
        let n = ti.seal(&mut f, 1).unwrap();
        assert!(thief.open(&mut { f }[..n]).is_err());
        assert!(tr.open(&mut f[..n]).is_ok());
        // Reverse direction.
        let n = tr.seal(&mut f, 2).unwrap();
        assert!(ti.open(&mut f[..n]).is_ok());
    }

    #[test]
    fn tamper_replay_and_prologue() {
        let (mut ti, _, mut tr, _) = pair();
        let mut f = [0u8; 64];
        let n = ti.seal(&mut f, 4).unwrap();
        f[4] ^= 1; // header seq: AAD
        assert!(tr.open(&mut f[..n]).is_err());
        let (mut ti, _, mut tr, _) = pair();
        let n = ti.seal(&mut f, 4).unwrap();
        let copy = f;
        tr.open(&mut f[..n]).unwrap();
        let mut again = copy;
        assert_eq!(tr.open(&mut again[..n]), Err(ErrorCode::CryptoFailed), "replay");

        // Different prologue (tampered code) → handshake fails.
        let a = Identity::from_seed(&[1; 32]);
        let b = Identity::from_seed(&[2; 32]);
        let mut i = Handshake::new(&a, &b.peer_id(), true, b"INV", b"ANS", &Commitment::None).unwrap();
        let mut r = Handshake::new(&b, &a.peer_id(), false, b"INV", b"ANX", &Commitment::None).unwrap();
        let mut m = [0u8; MAX_HS_MSG_LEN];
        let n = i.write(&mut m).unwrap();
        assert!(r.read(&m[..n]).is_err());
    }

    /// F-01: the initiator accepts message 2 only with the ephemeral key the responder's code
    /// committed to; a responder that picks another key (the grinding attack) is refused.
    #[test]
    fn responder_ephemeral_is_committed() {
        let (a, b) = (Identity::from_seed(&[1; 32]), Identity::from_seed(&[2; 32]));
        let e = Ephemeral::random();
        let run = |mine: Ephemeral, theirs: [u8; COMMIT_LEN]| {
            let mut i = Handshake::new(&a, &b.peer_id(), true, b"INV", b"ANS", &Commitment::Theirs(theirs)).unwrap();
            let mut r = Handshake::new(&b, &a.peer_id(), false, b"INV", b"ANS", &Commitment::Mine(mine)).unwrap();
            let mut m = [0u8; MAX_HS_MSG_LEN];
            let n = i.write(&mut m).unwrap();
            r.read(&m[..n]).unwrap();
            let n = r.write(&mut m).unwrap();
            i.read(&m[..n])
        };
        assert_eq!(run(e.clone(), e.commit()), Ok(()));
        assert_eq!(run(Ephemeral::random(), e.commit()), Err(ErrorCode::AuthFailed));

        // Tor mode: the host commits in its invite.
        let host_e = Ephemeral::random();
        let mut i = Handshake::ik_initiator(&a, &b.peer_id(), b"TOR", &Commitment::Theirs(host_e.commit())).unwrap();
        let mut r = Handshake::ik_responder(&b, b"TOR", &Commitment::Mine(host_e)).unwrap();
        let mut m = [0u8; MAX_HS_MSG_LEN];
        let mut p = [0u8; IK_PAYLOAD_LEN];
        let n = i.write_payload(&[7; IK_PAYLOAD_LEN], &mut m).unwrap();
        r.read_payload(&m[..n], &mut p).unwrap();
        let n = r.write(&mut m).unwrap();
        assert!(i.read(&m[..n]).is_ok() && i.is_finished());
    }

    /// The ML-KEM part of message 2: any changed byte fails the handshake, and the ciphertext
    /// does not move the handshake hash. (If it did, a responder could keep its committed key and
    /// try ciphertexts until the safety code fits, F-01.)
    #[test]
    fn ciphertext_is_confirmed_but_not_in_the_safety_code() {
        let (a, b) = (Identity::from_seed(&[1; 32]), Identity::from_seed(&[2; 32]));
        let e = Ephemeral::random();
        let mut i = Handshake::new(&a, &b.peer_id(), true, b"INV", b"ANS", &Commitment::Theirs(e.commit())).unwrap();
        let mut m1 = [0u8; HS_MSG1_LEN];
        assert_eq!(i.write(&mut m1), Ok(HS_MSG1_LEN));
        let respond = || {
            let mut r = Handshake::new(&b, &a.peer_id(), false, b"INV", b"ANS", &Commitment::Mine(e.clone())).unwrap();
            r.read(&m1).unwrap();
            let mut m2 = [0u8; HS_MSG2_LEN];
            assert_eq!(r.write(&mut m2), Ok(HS_MSG2_LEN));
            (m2, r.finish().unwrap())
        };
        let ((m2, (t, hh)), (other, (u, hh2))) = (respond(), respond());
        assert_eq!(m2[..NOISE_LEN], other[..NOISE_LEN]);
        assert_ne!(m2[NOISE_LEN..], other[NOISE_LEN..], "a fresh ciphertext each time");
        assert_eq!(hh, hh2, "same safety code whatever the ciphertext");
        assert_ne!(t.tx_key, u.tx_key, "but other keys");

        // Same Noise state, a confirmation or ciphertext that does not belong to it.
        let accepts = |m2: &[u8]| {
            let mut i = Handshake::new(&a, &b.peer_id(), true, b"INV", b"ANS", &Commitment::Theirs(e.commit())).unwrap();
            let mut m1 = [0u8; HS_MSG1_LEN];
            i.write(&mut m1).unwrap();
            let mut r = Handshake::new(&b, &a.peer_id(), false, b"INV", b"ANS", &Commitment::Mine(e.clone())).unwrap();
            r.read(&m1).unwrap();
            let mut own = [0u8; HS_MSG2_LEN];
            r.write(&mut own).unwrap();
            for (o, d) in own.iter_mut().zip(m2) {
                *o ^= d;
            }
            i.read(&own).is_ok()
        };
        assert!(accepts(&[]));
        for at in [0, 40, NOISE_LEN, NOISE_LEN + 600, NOISE_LEN + CT_LEN, HS_MSG2_LEN - 1] {
            let mut d = [0u8; HS_MSG2_LEN];
            d[at] = 1;
            assert!(!accepts(&d), "byte {at}");
        }
        assert_eq!(i.read(&m2[..NOISE_LEN]), Err(ErrorCode::CryptoFailed), "message 2 of an older version");
    }
}
