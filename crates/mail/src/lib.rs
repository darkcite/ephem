// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright 2026 Anton (darkcite)
//! What two contacts leave for each other at Nostr relays: messages for the one who is away
//! (docs/P2P-CHAT.md §34), and calls without a code (§35).
//!
//! In a chat, each side hands the other a random 32-byte key: the start of a **chain** that only
//! the two of them know. Letter `n` of a chain has a key of its own, and the chain moves on by a
//! hash, so a key that is gone opens nothing that came before:
//!
//! ```text
//! K(n+1) = H("next", K(n))    seal key = H("seal", K(n))    signing key = H("sign", K(n))
//! ```
//!
//! A letter is one Nostr event (NIP-01), signed with its one-time key. Both sides can compute the
//! key's public half, so the reader asks relays for exactly the letters that may exist; to
//! everybody else each letter comes from a different stranger. The seal proves the writer (nobody
//! else knows the chain), so the reader checks no signature: that is the relay's concern.

use chacha20poly1305::aead::{AeadInPlace, KeyInit};
use chacha20poly1305::{ChaCha20Poly1305, Key, Nonce, Tag};
use ephem_proto::b64url;
use ephem_proto::frame::MAX_TEXT;
use k256::schnorr::SigningKey;
use sha2::{Digest, Sha256};
use zeroize::{Zeroize, Zeroizing};

pub mod notice;

/// The event kind of a letter: a regular event (NIP-01: relays keep it), not used by any NIP.
pub const KIND: u32 = 8437;
/// The event kind of a call and its answer: ephemeral (NIP-01: relays pass it on and do not keep
/// it), not used by any NIP.
pub const KIND_RING: u32 = 28437;
/// NIP-09: asks relays to delete an event.
const KIND_DELETE: u32 = 5;
/// How long relays are asked to keep a letter (NIP-40).
pub const KEEP_S: u64 = 14 * 24 * 3600;
/// `version ‖ at u32 ‖ replaces u32 ‖ len u16`.
const HEAD: usize = 11;
const VERSION: u8 = 1;
pub const NONCE: usize = 12;
const TAG: usize = 16;
/// A letter's size before sealing: relays see one of three sizes only.
const SIZES: [usize; 3] = [512, 2048, HEAD + MAX_TEXT];
/// The longest `content`: the largest size, sealed, in base64url.
const MAX_CONTENT: usize = (NONCE + SIZES[2] + TAG).div_ceil(3) * 4;
/// The longest event written here.
const MAX_EVENT: usize = 7 * 1024;

pub type Chain = [u8; 32];

fn derive(label: &[u8; 4], k: &Chain) -> Zeroizing<Chain> {
    // The label has a fixed length: no two inputs run into each other.
    Zeroizing::new(Sha256::new().chain_update(b"ephem/mail/1").chain_update(label).chain_update(k).finalize().into())
}

/// The chain key `steps` letters further on.
pub fn advance(k: &Chain, steps: u32) -> Zeroizing<Chain> {
    let mut k = Zeroizing::new(*k);
    for _ in 0..steps {
        k = derive(b"next", &k);
    }
    k
}

/// The one-time signing key of the letter at `k` (`None` with probability 2⁻¹²⁸).
fn signer(k: &Chain) -> Option<SigningKey> {
    SigningKey::from_bytes(&derive(b"sign", k)[..]).ok()
}

/// The Nostr public key (hex) the letter at `k` is published under.
pub fn name(k: &Chain) -> Option<String> {
    Some(hex(&signer(k)?.verifying_key().to_bytes()))
}

/// What a letter says.
#[derive(Debug, PartialEq, Eq)]
pub struct Letter {
    /// When it was written, Unix seconds (the writer's clock).
    pub at: u32,
    /// The number of the letter this one replaces (an edit; without text: a deletion).
    pub replaces: Option<u32>,
    pub text: String,
}

/// An event ready for relays, and its id.
pub struct Event {
    pub id: String,
    pub json: String,
}

/// Seals `letter` for the place at `k`. `created_at` and `random` come from the caller; the event
/// expires [`KEEP_S`] later.
pub fn write(k: &Chain, letter: &Letter, created_at: u64, random: &[u8; NONCE]) -> Option<Event> {
    sealed(k, letter, KIND, &format!("[[\"expiration\",\"{}\"]]", created_at + KEEP_S), created_at, random)
}

/// A call at `k`, or the answer to one at its [`reply`] key: `text` for somebody who listens now.
pub fn ring(k: &Chain, text: &str, created_at: u64, random: &[u8; NONCE]) -> Option<Event> {
    let letter = Letter { at: created_at as u32, replaces: None, text: text.to_owned() };
    sealed(k, &letter, KIND_RING, "[]", created_at, random)
}

/// The key for the answer to the call at `k`: used once, so it starts no chain.
pub fn reply(k: &Chain) -> Zeroizing<Chain> {
    derive(b"repl", k)
}

fn sealed(k: &Chain, letter: &Letter, kind: u32, tags: &str, created_at: u64, random: &[u8; NONCE]) -> Option<Event> {
    let need = HEAD + letter.text.len();
    let size = *SIZES.iter().find(|s| **s >= need)?;
    let sk = signer(k)?;
    let author: [u8; 32] = sk.verifying_key().to_bytes().into();
    let mut sealed = Vec::with_capacity(NONCE + size + TAG);
    sealed.extend_from_slice(random);
    sealed.push(VERSION);
    sealed.extend_from_slice(&letter.at.to_le_bytes());
    sealed.extend_from_slice(&letter.replaces.map_or(0, |n| n + 1).to_le_bytes());
    sealed.extend_from_slice(&(letter.text.len() as u16).to_le_bytes());
    sealed.extend_from_slice(letter.text.as_bytes());
    sealed.resize(NONCE + size, 0);
    let tag = ChaCha20Poly1305::new(Key::from_slice(&derive(b"seal", k)[..]))
        .encrypt_in_place_detached(Nonce::from_slice(random), &author, &mut sealed[NONCE..])
        .ok()?;
    sealed.extend_from_slice(&tag);
    let mut text = [0u8; MAX_CONTENT];
    let n = b64url::encode(&sealed, &mut text).ok()?;
    Some(event(&sk, &author, kind, created_at, tags, core::str::from_utf8(&text[..n]).ok()?))
}

/// Opens what an event of the letter at `k` carries; `None` if it is not that letter.
pub fn open(k: &Chain, content: &str) -> Option<Letter> {
    let mut buf = Zeroizing::new([0u8; MAX_CONTENT]);
    let n = b64url::decode(content.as_bytes(), &mut buf[..]).ok()?;
    let size = n.checked_sub(NONCE + TAG)?;
    if !SIZES.contains(&size) {
        return None;
    }
    // The costly step, so only now: whoever sent this may have sent thousands.
    let author: [u8; 32] = signer(k)?.verifying_key().to_bytes().into();
    // Opened in place.
    let (nonce, rest) = buf[..n].split_at_mut(NONCE);
    let (body, tag) = rest.split_at_mut(size);
    ChaCha20Poly1305::new(Key::from_slice(&derive(b"seal", k)[..]))
        .decrypt_in_place_detached(Nonce::from_slice(nonce), &author, body, Tag::from_slice(tag))
        .ok()?;
    if body[0] != VERSION {
        return None;
    }
    let u32_at = |i: usize| u32::from_le_bytes([body[i], body[i + 1], body[i + 2], body[i + 3]]);
    let len = u16::from_le_bytes([body[9], body[10]]) as usize;
    let text = core::str::from_utf8(body.get(HEAD..HEAD + len)?).ok()?;
    Some(Letter { at: u32_at(1), replaces: u32_at(5).checked_sub(1), text: text.to_owned() })
}

/// Asks relays to delete event `id` of the letter at `k`: whoever knows the chain can.
pub fn delete(k: &Chain, id: &str, created_at: u64) -> Option<Event> {
    if id.len() != 64 || !id.bytes().all(|b| b.is_ascii_hexdigit()) {
        return None;
    }
    let sk = signer(k)?;
    let author: [u8; 32] = sk.verifying_key().to_bytes().into();
    Some(event(&sk, &author, KIND_DELETE, created_at, &format!("[[\"e\",\"{id}\"],[\"k\",\"{KIND}\"]]"), ""))
}

/// A signed NIP-01 event. `tags` is JSON, `content` needs no escapes.
fn event(sk: &SigningKey, author: &[u8; 32], kind: u32, created_at: u64, tags: &str, content: &str) -> Event {
    let author = hex(author);
    let id = Sha256::digest(format!("[0,\"{author}\",{created_at},{kind},{tags},\"{content}\"]")).into();
    finish(sk, &author, id, kind, created_at, tags, content)
}

/// The event with `id`, signed. `author` is `sk`'s public key in hex.
fn finish(sk: &SigningKey, author: &str, id: [u8; 32], kind: u32, created_at: u64, tags: &str, content: &str) -> Event {
    // No randomness of ours in the nonce (BIP 340 allows it): the key signs one letter and, at
    // most, its deletion.
    let sig = sk.sign_raw(&id, &[0; 32]).expect("signing with a valid key").to_bytes();
    let id = hex(&id);
    let json = format!("{{\"id\":\"{id}\",\"pubkey\":\"{author}\",\"created_at\":{created_at},\"kind\":{kind},\"tags\":{tags},\"content\":\"{content}\",\"sig\":\"{}\"}}", hex(&sig));
    debug_assert!(json.len() <= MAX_EVENT);
    Event { id, json }
}

fn hex(b: &[u8]) -> String {
    const DIGITS: &[u8; 16] = b"0123456789abcdef";
    let mut s = String::with_capacity(b.len() * 2);
    for x in b {
        s.push(DIGITS[(x >> 4) as usize] as char);
        s.push(DIGITS[(x & 15) as usize] as char);
    }
    s
}

/// The chain key `steps` letters after the one in a buffer of the page's, which is wiped.
pub fn take(bytes: &mut [u8], steps: u32) -> Option<Zeroizing<Chain>> {
    let k = <Chain>::try_from(&*bytes).ok().map(Zeroizing::new);
    bytes.zeroize();
    Some(advance(&*k?, steps))
}

#[cfg(test)]
mod tests {
    use super::*;

    const K: Chain = [7; 32];
    const NOW: u64 = 1_798_200_000;

    fn letter(text: &str, replaces: Option<u32>) -> Letter {
        Letter { at: NOW as u32, replaces, text: text.into() }
    }

    fn content(e: &Event) -> &str {
        e.json.split("\"content\":\"").nth(1).unwrap().split('"').next().unwrap()
    }

    #[test]
    fn a_letter_opens_only_in_its_place() {
        for (text, replaces) in [("", Some(0)), ("hi", None), ("Привет 👋", Some(41)), (&"x".repeat(MAX_TEXT), None)] {
            let l = letter(text, replaces);
            let e = write(&K, &l, NOW, &[3; 12]).unwrap();
            assert!(e.json.len() <= MAX_EVENT);
            assert_eq!(open(&K, content(&e)), Some(l));
            assert_eq!(open(&advance(&K, 1), content(&e)), None);
        }
    }

    #[test]
    fn too_long_or_changed() {
        assert!(write(&K, &letter(&"x".repeat(MAX_TEXT + 1), None), NOW, &[0; 12]).is_none());
        let e = write(&K, &letter("hi", None), NOW, &[3; 12]).unwrap();
        let c = content(&e);
        for bad in [String::new(), c[4..].to_owned(), format!("B{}", &c[1..]), "*".repeat(c.len())] {
            assert_eq!(open(&K, &bad), None);
        }
    }

    #[test]
    fn sizes_tell_little() {
        let len = |n: usize| write(&K, &letter(&"x".repeat(n), None), NOW, &[3; 12]).unwrap().json.len();
        assert_eq!(len(0), len(512 - HEAD));
        assert_eq!(len(513 - HEAD), len(2048 - HEAD));
        assert_eq!(len(2049 - HEAD), len(MAX_TEXT));
    }

    #[test]
    fn the_chain_moves_on() {
        assert_eq!(*advance(&advance(&K, 2), 3), *advance(&K, 5));
        let names: std::collections::HashSet<_> = (0..20).map(|n| name(&advance(&K, n)).unwrap()).collect();
        assert_eq!(names.len(), 20);
        let mut b = K;
        assert_eq!(*take(&mut b, 5).unwrap(), *advance(&K, 5));
        assert_eq!(b, [0; 32]);
        assert!(take(&mut [0; 31], 0).is_none());
    }

    /// The id and the signature, as a relay checks them (NIP-01, BIP 340).
    #[test]
    fn relays_accept_the_events() {
        let e = write(&K, &letter("hi", None), NOW, &[3; 12]).unwrap();
        let d = delete(&K, &e.id, NOW).unwrap();
        for (e, kind, tags) in [(&e, KIND, format!("[[\"expiration\",\"{}\"]]", NOW + KEEP_S)), (&d, 5, format!("[[\"e\",\"{}\"],[\"k\",\"{KIND}\"]]", e.id))] {
            let pk = name(&K).unwrap();
            let id = Sha256::digest(format!("[0,\"{pk}\",{NOW},{kind},{tags},\"{}\"]", content(e)));
            assert_eq!(hex(&id), e.id);
            let sig = e.json.split("\"sig\":\"").nth(1).unwrap().trim_end_matches("\"}");
            let sig: Vec<u8> = (0..64).map(|i| u8::from_str_radix(&sig[2 * i..2 * i + 2], 16).unwrap()).collect();
            signer(&K).unwrap().verifying_key().verify_raw(&id, &sig.as_slice().try_into().unwrap()).unwrap();
        }
        assert!(delete(&K, "\"]]", NOW).is_none());
    }

    #[test]
    fn a_call_and_its_answer_have_names_and_keys_of_their_own() {
        let call = ring(&K, "invite", NOW, &[1; NONCE]).unwrap();
        assert!(call.json.contains("\"kind\":28437,\"tags\":[]"));
        assert_eq!(open(&K, content(&call)), Some(letter("invite", None)));
        let r = reply(&K);
        assert!(name(&r) != name(&K) && name(&r) != name(&advance(&K, 1)));
        let answer = ring(&r, "answer", NOW, &[2; NONCE]).unwrap();
        assert_eq!(open(&r, content(&answer)), Some(letter("answer", None)));
        assert_eq!(open(&K, content(&answer)), None);
    }
}
