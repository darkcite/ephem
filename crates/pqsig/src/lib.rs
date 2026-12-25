// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright 2026 Anton (darkcite)
//! The post-quantum half of the hybrid signatures (§31): ML-DSA-65 (FIPS 204).
//!
//! It is always used **beside** Ed25519, never instead of it: a forger must break both, and a
//! flaw in the ML-DSA code leaves the protection of Ed25519. The key is derived from the seed of
//! the Ed25519 key it stands beside. That is safe: a quantum computer recovers the Ed25519
//! *scalar* from the public key, and the scalar is a hash of the seed.
//!
//! Others know the key by its [`Pin`], a 32-byte hash small enough for links and contact entries.
//! Nothing here allocates.

#![no_std]

use ml_dsa::{EncodedSignature, EncodedVerifyingKey, ExpandedSigningKey, MlDsa65, Seed, Signature, VerifyingKey};
use sha2::{Digest, Sha256};
use zeroize::{Zeroize, ZeroizeOnDrop};

pub const PK_LEN: usize = 1952;
pub const SIG_LEN: usize = 3309;

/// `SHA-256("ephem-ml-dsa-65" ‖ public key)`: how a key is remembered and compared.
pub type Pin = [u8; 32];

pub fn pin(pk: &[u8; PK_LEN]) -> Pin {
    Sha256::new().chain_update(b"ephem-ml-dsa-65").chain_update(pk).finalize().into()
}

/// A signing key, kept as its seed; the expanded key (some 60 KB) exists only while it signs.
#[derive(Clone, Zeroize, ZeroizeOnDrop)]
pub struct Key {
    seed: [u8; 32],
    #[zeroize(skip)]
    pk: [u8; PK_LEN],
}

impl Key {
    /// The key beside the Ed25519 key whose seed is `ed_seed`.
    pub fn beside(ed_seed: &[u8; 32]) -> Self {
        Self::from_seed(Sha256::new().chain_update(b"ephem-ml-dsa-65-beside-ed25519").chain_update(ed_seed).finalize().into())
    }

    fn from_seed(seed: [u8; 32]) -> Self {
        let mut k = Self { seed, pk: [0; PK_LEN] };
        let pk = k.expand().verifying_key().encode();
        k.pk.copy_from_slice(&pk);
        k
    }

    fn expand(&self) -> ExpandedSigningKey<MlDsa65> {
        let mut seed = Seed::from(self.seed);
        let k = ExpandedSigningKey::from_seed(&seed);
        seed.zeroize();
        k
    }

    #[inline(always)]
    pub fn public(&self) -> &[u8; PK_LEN] {
        &self.pk
    }

    pub fn pin(&self) -> Pin {
        pin(&self.pk)
    }

    /// Signs `msg` for the purpose `context` (FIPS 204's context string, under 256 bytes): a
    /// signature made for one purpose never verifies for another. Deterministic.
    pub fn sign(&self, context: &'static [u8], msg: &[u8]) -> [u8; SIG_LEN] {
        let sig = self.expand().sign_deterministic(msg, context).expect("a context under 256 bytes");
        let mut out = [0; SIG_LEN];
        out.copy_from_slice(&sig.encode());
        out
    }
}

/// Whether `sig` over `msg` for `context` is by the holder of `pk`.
pub fn verify(pk: &[u8; PK_LEN], context: &[u8], msg: &[u8], sig: &[u8; SIG_LEN]) -> bool {
    let key = VerifyingKey::<MlDsa65>::decode(&EncodedVerifyingKey::<MlDsa65>::from(*pk));
    Signature::<MlDsa65>::decode(&EncodedSignature::<MlDsa65>::from(*sig)).is_some_and(|s| key.verify_with_context(msg, context, &s))
}

#[cfg(test)]
mod tests {
    extern crate std;
    use super::*;
    use std::vec::Vec;

    #[test]
    fn signs_for_one_purpose_only() {
        let k = Key::beside(&[7; 32]);
        let sig = k.sign(b"a", b"message");
        assert!(verify(k.public(), b"a", b"message", &sig));
        assert!(!verify(k.public(), b"b", b"message", &sig), "another purpose");
        assert!(!verify(k.public(), b"a", b"massage", &sig));
        assert!(!verify(Key::beside(&[8; 32]).public(), b"a", b"message", &sig));
        let mut bad = sig;
        bad[SIG_LEN - 1] ^= 0xff; // the hint: must be refused, not panic
        assert!(!verify(k.public(), b"a", b"message", &bad));
        assert!(!verify(&[0xff; PK_LEN], b"a", b"message", &[0xff; SIG_LEN]));
        assert_eq!(k.pin(), Key::beside(&[7; 32]).pin());
    }

    /// NIST's vectors for ML-DSA-65 (ACVP, FIPS 204).
    #[test]
    #[allow(deprecated)] // `from_expanded`: the vectors give expanded private keys.
    fn nist_vectors() {
        fn hex(s: &str) -> Vec<u8> {
            if s == "-" { Vec::new() } else { (0..s.len()).step_by(2).map(|i| u8::from_str_radix(&s[i..i + 2], 16).unwrap()).collect() }
        }
        fn arr<const N: usize>(s: &str) -> [u8; N] {
            hex(s).try_into().unwrap()
        }
        let hash = |b: &[u8]| -> [u8; 32] { Sha256::digest(b).into() };
        let mut seen = [0; 3];
        for line in include_str!("../tests/vectors/ml_dsa_65.txt").lines().filter(|l| !l.starts_with('#')) {
            let f: Vec<&str> = line.split(' ').collect();
            match f[0] {
                "keygen" => {
                    assert_eq!(hash(Key::from_seed(arr(f[2])).public()), arr(f[3]), "{} {}", f[0], f[1]);
                    seen[0] += 1;
                }
                "sign" => {
                    let k = ExpandedSigningKey::<MlDsa65>::from_expanded(&arr::<4032>(f[2]).into());
                    let sig = k.sign_deterministic(&hex(f[4]), &hex(f[3])).unwrap();
                    assert_eq!(hash(&sig.encode()), arr(f[5]), "{} {}", f[0], f[1]);
                    seen[1] += 1;
                }
                "verify" => {
                    assert_eq!(verify(&arr(f[2]), &hex(f[3]), &hex(f[4]), &arr(f[5])), f[6] == "pass", "{} {}", f[0], f[1]);
                    seen[2] += 1;
                }
                other => panic!("{other}"),
            }
        }
        assert_eq!(seen, [25, 4, 15]);
    }
}
