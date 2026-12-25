// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright 2026 Anton (darkcite)
//! Identity (§7.1): one 32-byte seed, keys derived with domain-separated HKDF-BLAKE2s.

use blake2::{Blake2s256, Digest};
use hkdf::SimpleHkdf;
use zeroize::{Zeroize, ZeroizeOnDrop};

/// X25519 static public key. Not hashed.
#[repr(C)]
#[derive(Copy, Clone, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub struct PeerId(pub [u8; 32]);

impl PeerId {
    /// `anon_` + first 6 hex digits of `BLAKE2s(PeerId)`. Display only, not authentication.
    pub fn handle(&self) -> [u8; 11] {
        const HEX: &[u8; 16] = b"0123456789abcdef";
        let h = Blake2s256::digest(self.0);
        let mut out = *b"anon_000000";
        for i in 0..3 {
            out[5 + 2 * i] = HEX[(h[i] >> 4) as usize];
            out[6 + 2 * i] = HEX[(h[i] & 15) as usize];
        }
        out
    }

    /// The contact fingerprint of this peer and `other` (docs/CONTACTS-UX.md §3.2): 12 decimal
    /// digits from `BLAKE2s("ephem-contact-fp-v1" ‖ min ‖ max)` of the two PeerIds, the same on
    /// both sides and in every chat. Compared in person, it verifies a contact without a chat
    /// (the chat's safety code comes from each handshake and exists only during a chat).
    pub fn fingerprint(&self, other: &PeerId) -> u64 {
        let (lo, hi) = if self.0 <= other.0 { (self, other) } else { (other, self) };
        let mut h = Blake2s256::new();
        h.update(b"ephem-contact-fp-v1");
        h.update(lo.0);
        h.update(hi.0);
        let d = h.finalize();
        u64::from_le_bytes([d[0], d[1], d[2], d[3], d[4], d[5], d[6], d[7]]) % 1_000_000_000_000
    }

    /// Web Lock name that keeps one identity in one tab (§7.2):
    /// `p2pchat-id-` + first 16 hex digits of `BLAKE2s(PeerId)`.
    pub fn lock_name(&self) -> [u8; 27] {
        const HEX: &[u8; 16] = b"0123456789abcdef";
        let h = Blake2s256::digest(self.0);
        let mut out = *b"p2pchat-id-0000000000000000";
        for i in 0..8 {
            out[11 + 2 * i] = HEX[(h[i] >> 4) as usize];
            out[12 + 2 * i] = HEX[(h[i] & 15) as usize];
        }
        out
    }
}

#[derive(Zeroize, ZeroizeOnDrop)]
pub struct Identity {
    seed: [u8; 32],
    x_secret: [u8; 32],
    #[zeroize(skip)]
    peer_id: PeerId,
    #[zeroize(skip)]
    sign_pk: [u8; 32],
    pq: ephem_pqsig::Key,
}

fn derive(seed: &[u8; 32], info: &[u8]) -> [u8; 32] {
    let mut out = [0u8; 32];
    SimpleHkdf::<Blake2s256>::new(None, seed)
        .expand(info, &mut out)
        .expect("32 bytes is a valid HKDF-BLAKE2s output length");
    out
}

impl Identity {
    /// A fresh temporary identity (§7.2 default).
    pub fn generate() -> Self {
        let mut seed = [0u8; 32];
        crate::random(&mut seed);
        let id = Self::from_seed(&seed);
        seed.zeroize();
        id
    }

    pub fn from_seed(seed: &[u8; 32]) -> Self {
        let mut x_secret = derive(seed, b"p2pchat/x25519");
        let xs = x25519_dalek::StaticSecret::from(x_secret);
        let peer_id = PeerId(*x25519_dalek::PublicKey::from(&xs).as_bytes());
        // Clamping is applied by x25519 at use; store the same bytes snow will receive.
        x_secret = xs.to_bytes();
        let mut ed = derive(seed, b"p2pchat/ed25519");
        let sign_pk = ed25519_dalek::SigningKey::from_bytes(&ed).verifying_key().to_bytes();
        let pq = ephem_pqsig::Key::beside(&ed);
        ed.zeroize();
        Self { seed: *seed, x_secret, peer_id, sign_pk, pq }
    }

    #[inline(always)]
    pub fn peer_id(&self) -> PeerId {
        self.peer_id
    }

    /// Ed25519 public key sent in HELLO (bound to the `PeerId` by the Noise channel).
    #[inline(always)]
    pub fn sign_pk(&self) -> [u8; 32] {
        self.sign_pk
    }

    /// The post-quantum key beside the signing key (§31): proves this identity in every chat.
    #[inline(always)]
    pub fn pq(&self) -> &ephem_pqsig::Key {
        &self.pq
    }

    #[inline(always)]
    pub(crate) fn x_secret(&self) -> &[u8; 32] {
        &self.x_secret
    }

    #[inline(always)]
    pub fn seed(&self) -> &[u8; 32] {
        &self.seed
    }

    /// Ed25519 signature with the identity's signing key (room state, §14.2). Setup path: the
    /// signing key is re-derived from the seed and wiped after use.
    pub fn sign(&self, msg: &[u8]) -> [u8; 64] {
        use ed25519_dalek::Signer;
        let mut ed = derive(&self.seed, b"p2pchat/ed25519");
        let sig = ed25519_dalek::SigningKey::from_bytes(&ed).sign(msg).to_bytes();
        ed.zeroize();
        sig
    }

    /// The onion service secret of Tor mode (§28.4, §28.7): an Ed25519 seed derived from the
    /// identity seed, so a saved identity keeps its `.onion` address across sessions and devices.
    /// A separate key from the signing key (no key reuse across protocols). Wipe after use.
    pub fn onion_secret(&self) -> [u8; 32] {
        derive(&self.seed, b"p2pchat/onion-ed25519")
    }

    /// The link between two devices of this person (§7.7): the seed of its onion service, the seed
    /// of the home device's identity on it, and the secret that opens it. Only who has the key file
    /// can derive them, and nothing on the network ties that service to the identity. The caller
    /// wipes them.
    pub fn device_seeds(&self) -> ([u8; 32], [u8; 32], [u8; 32]) {
        (derive(&self.seed, b"p2pchat/device-onion"), derive(&self.seed, b"p2pchat/device-home"), derive(&self.seed, b"p2pchat/device-secret"))
    }

    /// The vault (§D.11): the Ed25519 seed of its IPNS name and its XChaCha20-Poly1305 key.
    /// One-way from the identity seed, from each other and from every channel key, so the
    /// vault cannot be linked to the chat identity or to any channel. The caller wipes both.
    pub fn vault_seeds(&self) -> ([u8; 32], [u8; 32]) {
        (derive(&self.seed, b"p2pchat/vault-sign"), derive(&self.seed, b"p2pchat/vault-key"))
    }

    /// Public channel number `index` (§D.3): its Ed25519 signing seed (the IPNS name is its
    /// public key) and its onion service seed. One-way from the identity seed and from each
    /// other, so a channel cannot be linked to the chat identity. The caller wipes both.
    pub fn channel_seeds(&self, index: u32) -> ([u8; 32], [u8; 32]) {
        let mut info = [0u8; 26];
        let n = b"p2pchat/channel/".len();
        info[..n].copy_from_slice(b"p2pchat/channel/");
        info[n..n + 4].copy_from_slice(&index.to_be_bytes());
        let sign = derive(&self.seed, &info[..n + 4]);
        let m = b"p2pchat/channel-onion/".len();
        info[..m].copy_from_slice(b"p2pchat/channel-onion/");
        info[m..m + 4].copy_from_slice(&index.to_be_bytes());
        (sign, derive(&self.seed, &info[..m + 4]))
    }

    /// Board number `index` (docs/BOARDS.md G.4): `[signing seed, onion seed, PoW secret,
    /// owner-state key]`, each `HKDF(seed, "p2pchat/board…/" ‖ u32 index)`. One-way from the
    /// identity seed, from each other and from every channel key. The caller wipes all four.
    pub fn board_seeds(&self, index: u32) -> [[u8; 32]; 4] {
        let mut info = [0u8; 28];
        let mut one = |label: &[u8]| {
            info[..label.len()].copy_from_slice(label);
            info[label.len()..label.len() + 4].copy_from_slice(&index.to_be_bytes());
            derive(&self.seed, &info[..label.len() + 4])
        };
        [one(b"p2pchat/board/"), one(b"p2pchat/board-onion/"), one(b"p2pchat/board-pow/"), one(b"p2pchat/board-own/")]
    }

    /// A trip key (G.4): `HKDF(seed, "p2pchat/board-trip/" ‖ board name ‖ "/" ‖ label)`, an
    /// Ed25519 seed. Stable for this identity, board and label; unlinkable across boards. A trip
    /// signature removes deniability (the UI says so). The caller wipes it.
    pub fn trip_seed(&self, board: &str, label: &str) -> [u8; 32] {
        let mut info = Vec::with_capacity(20 + board.len() + 1 + label.len());
        info.extend_from_slice(b"p2pchat/board-trip/");
        info.extend_from_slice(board.as_bytes());
        info.push(b'/');
        info.extend_from_slice(label.as_bytes());
        derive(&self.seed, &info)
    }

    /// A board mirror's onion key (BF-5): `HKDF(seed, "p2pchat/board-mirror/" ‖ board name)`, so
    /// the mirror keeps its address on every visit and nothing secret sits in browser storage.
    /// The caller wipes it.
    pub fn board_mirror_seed(&self, board: &str) -> [u8; 32] {
        let mut info = Vec::with_capacity(22 + board.len());
        info.extend_from_slice(b"p2pchat/board-mirror/");
        info.extend_from_slice(board.as_bytes());
        derive(&self.seed, &info)
    }

    /// A direct chat that goes on through Tor (§13.5): `[onion service seed, Noise prologue,
    /// invite id]`, each `HKDF(DH(our key, peer key), "p2pchat/continue-…/" ‖ room id ‖ min ‖ max)`
    /// of the two PeerIds. Both people derive the same three from the codes they exchanged, and
    /// nobody else can: no new code is needed. The caller wipes the seed.
    pub fn continue_seeds(&self, peer: &PeerId, room_id: &[u8; 16]) -> [[u8; 32]; 3] {
        let mine = self.peer_id();
        let (lo, hi) = if mine.0 <= peer.0 { (&mine, peer) } else { (peer, &mine) };
        let mut dh = self.dh(peer);
        let mut info = [0u8; 27 + 16 + 64];
        let mut one = |label: &[u8; 27]| {
            info[..27].copy_from_slice(label);
            info[27..43].copy_from_slice(room_id);
            info[43..75].copy_from_slice(&lo.0);
            info[75..].copy_from_slice(&hi.0);
            derive(&dh, &info)
        };
        let out = [one(b"p2pchat/continue-onion-key/"), one(b"p2pchat/continue-prologue-/"), one(b"p2pchat/continue-invite-id/")];
        dh.zeroize();
        out
    }

    /// The onion service public key of `seed` (an Ed25519 seed).
    pub fn onion_pk_of(seed: &[u8; 32]) -> [u8; 32] {
        ed25519_dalek::SigningKey::from_bytes(seed).verifying_key().to_bytes()
    }

    /// The onion service public key (the `.onion` address is its base32 form).
    pub fn onion_pk(&self) -> [u8; 32] {
        let mut s = self.onion_secret();
        let pk = Self::onion_pk_of(&s);
        s.zeroize();
        pk
    }

    /// X25519 of our static key with `peer` (sealed signalling, §14.4).
    pub fn dh(&self, peer: &PeerId) -> [u8; 32] {
        let xs = x25519_dalek::StaticSecret::from(self.x_secret);
        *xs.diffie_hellman(&x25519_dalek::PublicKey::from(peer.0)).as_bytes()
    }
}

/// Verifies an Ed25519 signature made by [`Identity::sign`].
pub fn verify(sign_pk: &[u8; 32], msg: &[u8], sig: &[u8; 64]) -> bool {
    let Ok(pk) = ed25519_dalek::VerifyingKey::from_bytes(sign_pk) else { return false };
    pk.verify_strict(msg, &ed25519_dalek::Signature::from_bytes(sig)).is_ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn contact_fingerprint_is_symmetric() {
        let (a, b, c) = (PeerId([1; 32]), PeerId([2; 32]), PeerId([3; 32]));
        assert_eq!(a.fingerprint(&b), b.fingerprint(&a));
        assert_ne!(a.fingerprint(&b), a.fingerprint(&c));
        assert!(a.fingerprint(&b) < 1_000_000_000_000);
    }

    #[test]
    fn device_link_keys_are_separate() {
        let id = Identity::from_seed(&[1; 32]);
        let (onion, home, secret) = id.device_seeds();
        let all = [onion, home, secret, id.onion_secret(), *id.seed(), id.vault_seeds().0, id.vault_seeds().1];
        for (i, a) in all.iter().enumerate() {
            assert!(!all[..i].contains(a));
        }
        assert_eq!(id.device_seeds(), Identity::from_seed(&[1; 32]).device_seeds());
        assert_ne!(onion, Identity::from_seed(&[2; 32]).device_seeds().0);
    }

    #[test]
    fn deterministic_and_distinct() {
        let a = Identity::from_seed(&[1; 32]);
        let b = Identity::from_seed(&[1; 32]);
        let c = Identity::from_seed(&[2; 32]);
        assert_eq!(a.peer_id(), b.peer_id());
        assert_ne!(a.peer_id(), c.peer_id());
        assert_ne!(a.sign_pk(), a.peer_id().0);
        let h = a.peer_id().handle();
        assert!(h.starts_with(b"anon_") && h[5..].iter().all(u8::is_ascii_hexdigit));
        let l = a.peer_id().lock_name();
        assert!(l.starts_with(b"p2pchat-id-") && l[11..].iter().all(u8::is_ascii_hexdigit));
        assert_eq!(&l[11..17], &h[5..11], "same hash prefix as the handle");
    }

    #[test]
    fn board_keys_are_separate() {
        let a = Identity::from_seed(&[1; 32]);
        let [sign, onion, pow, own] = a.board_seeds(0);
        let [sign1, ..] = a.board_seeds(1);
        let (ch_sign, ch_onion) = a.channel_seeds(0);
        let (t1, t2, t3) = (a.trip_seed("k51a", "me"), a.trip_seed("k51b", "me"), a.trip_seed("k51a", "other"));
        let all = [sign, onion, pow, own, sign1, ch_sign, ch_onion, a.onion_secret(), t1, t2, t3];
        for i in 0..all.len() {
            for j in i + 1..all.len() {
                assert_ne!(all[i], all[j], "{i} and {j}");
            }
        }
        assert_eq!(a.board_seeds(0), Identity::from_seed(&[1; 32]).board_seeds(0), "the same on every device");
    }

    #[test]
    fn sign_verify_and_dh() {
        let a = Identity::from_seed(&[1; 32]);
        let b = Identity::from_seed(&[2; 32]);
        let sig = a.sign(b"room state");
        assert!(verify(&a.sign_pk(), b"room state", &sig));
        assert!(!verify(&a.sign_pk(), b"room statE", &sig));
        assert!(!verify(&b.sign_pk(), b"room state", &sig));
        assert_eq!(a.dh(&b.peer_id()), b.dh(&a.peer_id()), "static-static DH is symmetric");
    }

    #[test]
    fn random_identities_differ() {
        assert_ne!(Identity::generate().peer_id(), Identity::generate().peer_id());
    }
}
