// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright 2026 Anton (darkcite)
//! Short authentication string (§10.4).
//!
//! `s = BLAKE2s("p2pchat-sas" ‖ handshake_hash)`; 6 digits from `s[0..3]`, 4 emoji from `s[3..7]`.
//! The fixed 256-entry emoji table is the contiguous block U+1F400..=U+1F4FF (animals, objects);
//! the UI renders entry `b` as `U+1F400 + b` followed by U+FE0F (emoji presentation).
//!
//! Contact and card dials (§28.4) have no code in which the responder could commit to its key, so
//! there the dialer commits instead: `s = BLAKE2s("p2pchat-sas/2" ‖ handshake_hash ‖ r)`, see
//! [`SasNonce`].

use blake2::{Blake2s256, Digest};
use zeroize::{Zeroize, ZeroizeOnDrop};

pub const EMOJI_BASE: u32 = 0x1F400;

#[derive(Copy, Clone, Debug, PartialEq, Eq)]
pub struct Sas {
    /// 0..=999_999, shown zero-padded to 6 digits.
    pub digits: u32,
    /// Indices into the emoji table.
    pub emoji: [u8; 4],
}

impl Sas {
    pub fn from_handshake_hash(hh: &[u8]) -> Self {
        let mut h = Blake2s256::new();
        h.update(b"p2pchat-sas");
        h.update(hh);
        Self::cut(h)
    }

    /// The safety code of a contact or card dial, whose dialer committed to `r` in message 1.
    pub fn from_committed(hh: &[u8; 32], r: &SasNonce) -> Self {
        let mut h = Blake2s256::new();
        h.update(b"p2pchat-sas/2");
        h.update(hh);
        h.update(r.0);
        Self::cut(h)
    }

    fn cut(h: Blake2s256) -> Self {
        let s = h.finalize();
        Self {
            digits: u32::from_le_bytes([s[0], s[1], s[2], 0]) % 1_000_000,
            emoji: [s[3], s[4], s[5], s[6]],
        }
    }

    /// `ddd ddd` as ASCII.
    pub fn digits_ascii(&self) -> [u8; 7] {
        let mut out = *b"000 000";
        let mut v = self.digits;
        for i in [6usize, 5, 4, 2, 1, 0] {
            out[i] = b'0' + (v % 10) as u8;
            v /= 10;
        }
        out
    }
}

/// Length of the dialer's commitment to its nonce.
pub const SAS_COMMIT_LEN: usize = 16;

/// The dialer's nonce `r` of a contact or card dial (security review C-1). IK message 1 carries
/// [`Self::commit`], the dialer's HELLO reveals `r`, and both sides mix it into the safety code.
///
/// Why: message 2 is the responder's, so its ephemeral key is the last input to the handshake
/// hash. Without `r` a responder could try keys until the 6 digits match those of another
/// handshake (about 10⁶ tries, seconds of work). With it, the hash is fixed by message 2 while
/// `r` is still unknown to the responder, and `r` is fixed by message 1 before the dialer sees
/// message 2. Neither side picks last with full knowledge. The complete argument, retries and a
/// man in the middle included, is at `Session::tor_accept`.
#[derive(Clone, Zeroize, ZeroizeOnDrop)]
pub struct SasNonce([u8; 32]);

impl SasNonce {
    pub fn random() -> Self {
        let mut r = [0u8; 32];
        crate::random(&mut r);
        let n = Self(r);
        r.zeroize();
        n
    }

    /// The revealed nonce, as received.
    pub fn from_bytes(r: [u8; 32]) -> Self {
        Self(r)
    }

    pub fn bytes(&self) -> &[u8; 32] {
        &self.0
    }

    /// `BLAKE2s("ephem-sas-commit-v1" ‖ r)[..16]`. Hiding: `r` has 256 random bits. Binding: two
    /// nonces with one commitment are a 2⁶⁴ birthday search, and gain one extra try.
    pub fn commit(&self) -> [u8; SAS_COMMIT_LEN] {
        let mut h = Blake2s256::new();
        h.update(b"ephem-sas-commit-v1");
        h.update(self.0);
        let d = h.finalize();
        let mut out = [0u8; SAS_COMMIT_LEN];
        out.copy_from_slice(&d[..SAS_COMMIT_LEN]);
        out
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn digits_format() {
        let s = Sas { digits: 42_007, emoji: [0; 4] };
        assert_eq!(&s.digits_ascii(), b"042 007");
        let a = Sas::from_handshake_hash(&[1; 32]);
        assert_eq!(a, Sas::from_handshake_hash(&[1; 32]));
        assert_ne!(a, Sas::from_handshake_hash(&[2; 32]));
        assert!(a.digits < 1_000_000);
    }

    /// C-1: the committed code depends on both the handshake and the nonce, and is a separate
    /// domain from the code of invites.
    #[test]
    fn committed_code() {
        let (r, q) = (SasNonce::random(), SasNonce::random());
        assert_ne!(r.commit(), q.commit());
        assert_eq!(SasNonce::from_bytes(*r.bytes()).commit(), r.commit());
        let s = Sas::from_committed(&[1; 32], &r);
        assert_eq!(s, Sas::from_committed(&[1; 32], &r));
        assert_ne!(s, Sas::from_committed(&[1; 32], &q));
        assert_ne!(s, Sas::from_committed(&[2; 32], &r));
        assert_ne!(s, Sas::from_handshake_hash(&[1; 32]));
    }
}
