// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright 2026 Anton (darkcite)
//! The post-quantum half of the hybrid key exchange (§10.1): ML-KEM-768 (FIPS 203).
//!
//! It is always used **together** with X25519 and mixed into keys that X25519 already protects,
//! so an attacker must break both, and a flaw in the ML-KEM code leaves the security of X25519.
//! Two places use it:
//! - the Noise handshake ([`crate::noise::Handshake`]): the initiator's one-time ML-KEM key
//!   travels in message 1, the ciphertext with message 2;
//! - the ratchet ([`Offer`], [`answer`]): every 10 minutes a fresh X25519 and ML-KEM exchange
//!   inside the channel, so a stolen key stops being useful.
//!
//! Nothing here allocates. The randomness is the platform's ([`crate::random`]); the library
//! only gets it handed over.

use blake2::{Blake2s256, Digest};
use ephem_proto::ErrorCode;
use hkdf::SimpleHkdf;
use ml_kem::kem::{Decapsulate, KeyExport, KeyInit};
use ml_kem::ml_kem_768::{Ciphertext, DecapsulationKey, EncapsulationKey};
use ml_kem::{B32, Key, Seed};
use x25519_dalek::{PublicKey, StaticSecret};
use zeroize::{Zeroize, ZeroizeOnDrop, Zeroizing};

/// ML-KEM-768 public ("encapsulation") key.
pub const EK_LEN: usize = 1184;
/// ML-KEM-768 ciphertext.
pub const CT_LEN: usize = 1088;
/// Ratchet offer: X25519 public key ‖ ML-KEM public key.
pub const OFFER_LEN: usize = 32 + EK_LEN;
/// Ratchet answer: X25519 public key ‖ ML-KEM ciphertext.
pub const ANSWER_LEN: usize = 32 + CT_LEN;

/// A shared secret, wiped when dropped.
pub type Shared = Zeroizing<[u8; 32]>;

/// A one-time ML-KEM key pair, kept as its 64-byte seed `d ‖ z` (FIPS 203 §7.1); the 2,400-byte
/// private key is computed again when the ciphertext arrives.
#[derive(Zeroize, ZeroizeOnDrop)]
pub struct KemSecret([u8; 64]);

impl KemSecret {
    /// A fresh key pair; its public key goes to `ek`.
    pub fn generate(ek: &mut [u8; EK_LEN]) -> Self {
        let mut seed = [0u8; 64];
        crate::random(&mut seed);
        let s = Self(seed);
        seed.zeroize();
        ek.copy_from_slice(&s.key().encapsulation_key().to_bytes());
        s
    }

    fn key(&self) -> DecapsulationKey {
        let mut seed = Seed::from(self.0);
        let key = DecapsulationKey::new(&seed);
        seed.zeroize();
        key
    }

    /// A ciphertext that was not made for this key gives an unrelated secret, not an error
    /// (implicit rejection, FIPS 203 §7.3): callers must confirm the resulting key.
    pub fn decapsulate(&self, ct: &[u8; CT_LEN]) -> Shared {
        shared(self.key().decapsulate(&Ciphertext::from(*ct)))
    }
}

/// Makes a secret for the holder of `ek`; the ciphertext goes to `ct`. Fails if `ek` is not a
/// valid key (FIPS 203 §7.2).
pub fn encapsulate(ek: &[u8; EK_LEN], ct: &mut [u8; CT_LEN]) -> Result<Shared, ErrorCode> {
    let ek = EncapsulationKey::new(&Key::<EncapsulationKey>::from(*ek)).map_err(|_| ErrorCode::CryptoFailed)?;
    let mut m = [0u8; 32];
    crate::random(&mut m);
    let mut seed = B32::from(m);
    let (c, k) = ek.encapsulate_deterministic(&seed);
    m.zeroize();
    seed.zeroize();
    ct.copy_from_slice(&c);
    Ok(shared(k))
}

fn shared(mut k: B32) -> Shared {
    let s = Zeroizing::new(k.into());
    k.zeroize();
    s
}

/// `HKDF-BLAKE2s(salt = transcript, ikm = k ‖ a ‖ b, info)`: a key that is secret as long as one
/// of its inputs is.
pub(crate) fn mix<const N: usize>(k: &[u8; 32], a: &[u8; 32], b: &[u8; 32], transcript: &[u8; 32], info: &[u8]) -> [u8; N] {
    let mut ikm = [0u8; 96];
    ikm[..32].copy_from_slice(k);
    ikm[32..64].copy_from_slice(a);
    ikm[64..].copy_from_slice(b);
    let mut out = [0u8; N];
    SimpleHkdf::<Blake2s256>::new(Some(transcript), &ikm).expand(info, &mut out).expect("short output");
    ikm.zeroize();
    out
}

/// Hash of everything both sides said in one exchange.
pub(crate) fn transcript(label: &[u8], a: &[u8], b: &[u8]) -> [u8; 32] {
    let mut h = Blake2s256::new();
    h.update(label);
    h.update(a);
    h.update(b);
    h.finalize().into()
}

/// The result of one ratchet exchange, the same on both sides: mixed into the key of each
/// direction when that direction switches ([`crate::noise::Transport::mix_tx`]).
#[derive(Zeroize, ZeroizeOnDrop)]
pub struct Fresh {
    dh: [u8; 32],
    kem: [u8; 32],
    transcript: [u8; 32],
}

impl Fresh {
    fn new(x: &[u8; 32], their_x: &[u8; 32], kem: &Shared, offer: &[u8; OFFER_LEN], answer: &[u8; ANSWER_LEN]) -> Result<Self, ErrorCode> {
        let dh = StaticSecret::from(*x).diffie_hellman(&PublicKey::from(*their_x));
        // A key of small order would make the X25519 half known to everybody.
        if !dh.was_contributory() {
            return Err(ErrorCode::CryptoFailed);
        }
        Ok(Self { dh: *dh.as_bytes(), kem: **kem, transcript: transcript(b"ephem-ratchet-v1", offer, answer) })
    }

    /// The two keys, one per direction, of a talk that begins with this exchange (§40).
    pub fn keys(&self) -> [Shared; 2] {
        let mut both: [u8; 64] = mix(&[0; 32], &self.dh, &self.kem, &self.transcript, b"ephem-tip-keys");
        let mut out = [Zeroizing::new([0; 32]), Zeroizing::new([0; 32])];
        out[0].copy_from_slice(&both[..32]);
        out[1].copy_from_slice(&both[32..]);
        both.zeroize();
        out
    }

    pub(crate) fn mix_into(&self, k: &mut [u8; 32]) {
        let mut new: [u8; 32] = mix(k, &self.dh, &self.kem, &self.transcript, b"ephem-ratchet-key");
        k.copy_from_slice(&new);
        new.zeroize();
    }
}

/// The proposer's half of a ratchet exchange, kept until the answer arrives.
pub struct Offer {
    x: Zeroizing<[u8; 32]>,
    kem: KemSecret,
    /// The offer as sent.
    sent: [u8; OFFER_LEN],
}

impl Offer {
    pub fn random() -> Self {
        let mut o = Self { x: Zeroizing::new([0; 32]), kem: KemSecret([0; 64]), sent: [0; OFFER_LEN] };
        crate::random(&mut *o.x);
        let (x, ek) = o.sent.split_at_mut(32);
        x.copy_from_slice(PublicKey::from(&StaticSecret::from(*o.x)).as_bytes());
        o.kem = KemSecret::generate(ek.try_into().expect("EK_LEN"));
        o
    }

    /// The bytes for the peer.
    #[inline]
    pub fn bytes(&self) -> &[u8; OFFER_LEN] {
        &self.sent
    }

    pub fn accept(&self, answer: &[u8; ANSWER_LEN]) -> Result<Fresh, ErrorCode> {
        let (x, ct) = split::<CT_LEN>(answer);
        Fresh::new(&self.x, x, &self.kem.decapsulate(ct), &self.sent, answer)
    }
}

/// Answers the peer's ratchet offer: the answer for it goes to `out`.
pub fn answer(offer: &[u8; OFFER_LEN], out: &mut [u8; ANSWER_LEN]) -> Result<Fresh, ErrorCode> {
    let (their_x, ek) = split::<EK_LEN>(offer);
    let mut x = Zeroizing::new([0u8; 32]);
    crate::random(&mut *x);
    let (my_x, ct) = out.split_at_mut(32);
    my_x.copy_from_slice(PublicKey::from(&StaticSecret::from(*x)).as_bytes());
    let kem = encapsulate(ek, ct.try_into().expect("CT_LEN"))?;
    Fresh::new(&x, their_x, &kem, offer, out)
}

/// X25519 key ‖ `N` more bytes.
#[inline]
fn split<const N: usize>(b: &[u8]) -> (&[u8; 32], &[u8; N]) {
    let (x, rest) = b.split_at(32);
    (x.try_into().expect("32"), rest.try_into().expect("the caller's array has 32 + N bytes"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn kem_round_trip_and_wrong_ciphertext() {
        let (mut ek, mut ct) = ([0; EK_LEN], [0; CT_LEN]);
        let s = KemSecret::generate(&mut ek);
        let k = encapsulate(&ek, &mut ct).unwrap();
        assert_eq!(k, s.decapsulate(&ct));
        ct[500] ^= 1;
        assert_ne!(k, s.decapsulate(&ct), "implicit rejection");
        // Coefficients of 0xFFF are ≥ q = 3329: not a key.
        assert!(encapsulate(&[0xFF; EK_LEN], &mut ct).is_err());
    }

    #[test]
    fn ratchet_agrees_and_depends_on_every_byte() {
        let run = |flip_offer: Option<usize>, flip_answer: Option<usize>| {
            let o = Offer::random();
            let mut sent = *o.bytes();
            if let Some(i) = flip_offer {
                sent[i] ^= 1;
            }
            let mut a = [0; ANSWER_LEN];
            let theirs = answer(&sent, &mut a).ok()?;
            if let Some(i) = flip_answer {
                a[i] ^= 1;
            }
            let mine = o.accept(&a).ok()?;
            let (mut k1, mut k2) = ([9; 32], [9; 32]);
            mine.mix_into(&mut k1);
            theirs.mix_into(&mut k2);
            assert_ne!(k1, [9; 32]);
            Some(k1 == k2)
        };
        assert_eq!(run(None, None), Some(true));
        for i in [0, 31, 32, 700, OFFER_LEN - 1] {
            assert_ne!(run(Some(i), None), Some(true), "offer byte {i}");
        }
        for i in [0, 31, 32, 700, ANSWER_LEN - 1] {
            assert_ne!(run(None, Some(i)), Some(true), "answer byte {i}");
        }
        // A small-order X25519 key is refused.
        let mut zero = *Offer::random().bytes();
        zero[..32].fill(0);
        assert!(answer(&zero, &mut [0; ANSWER_LEN]).is_err());
    }

    /// Each half counts on its own: the key changes with either secret.
    #[test]
    fn both_halves_are_mixed() {
        let f = |dh: u8, kem: u8| Fresh { dh: [dh; 32], kem: [kem; 32], transcript: [1; 32] };
        let k = |f: Fresh| {
            let mut k = [7; 32];
            f.mix_into(&mut k);
            k
        };
        assert_ne!(k(f(1, 2)), k(f(1, 3)));
        assert_ne!(k(f(1, 2)), k(f(2, 2)));
    }

    /// NIST's vectors for ML-KEM-768 (ACVP, FIPS 203): all of key generation and decapsulation,
    /// five of encapsulation. Long outputs are compared by their BLAKE2s hash.
    #[test]
    #[allow(deprecated)] // `from_expanded`: the vectors give expanded private keys.
    fn nist_vectors() {
        use ml_kem::ExpandedKeyEncoding;
        fn hex(s: &str) -> Vec<u8> {
            (0..s.len()).step_by(2).map(|i| u8::from_str_radix(&s[i..i + 2], 16).unwrap()).collect()
        }
        fn arr<const N: usize>(s: &str) -> [u8; N] {
            hex(s).try_into().unwrap()
        }
        let hash = |b: &[u8]| -> [u8; 32] { Blake2s256::digest(b).into() };
        let mut seen = [0; 3];
        for line in include_str!("../tests/vectors/ml_kem_768.txt").lines().filter(|l| !l.starts_with('#')) {
            let f: Vec<&str> = line.split(' ').collect();
            match f[0] {
                "keygen" => {
                    let key = KemSecret([hex(f[2]), hex(f[3])].concat().try_into().unwrap()).key();
                    assert_eq!(hash(&key.encapsulation_key().to_bytes()), arr(f[4]), "{} {}", f[0], f[1]);
                    assert_eq!(hash(&key.to_expanded_bytes()), arr(f[5]), "{} {}", f[0], f[1]);
                    seen[0] += 1;
                }
                "encap" => {
                    let ek = EncapsulationKey::new(&Key::<EncapsulationKey>::from(arr::<EK_LEN>(f[2]))).unwrap();
                    let (c, k) = ek.encapsulate_deterministic(&B32::from(arr(f[3])));
                    assert_eq!((hash(&c), <[u8; 32]>::from(k)), (arr(f[4]), arr(f[5])), "{} {}", f[0], f[1]);
                    seen[1] += 1;
                }
                "decap" => {
                    let dk = DecapsulationKey::from_expanded_bytes(&arr::<2400>(f[2]).into()).unwrap();
                    let k = dk.decapsulate(&Ciphertext::from(arr::<CT_LEN>(f[3])));
                    assert_eq!(<[u8; 32]>::from(k), arr(f[4]), "{} {} {}", f[0], f[1], f[5]);
                    seen[2] += 1;
                }
                other => panic!("{other}"),
            }
        }
        assert_eq!(seen, [25, 5, 10]);
    }
}
