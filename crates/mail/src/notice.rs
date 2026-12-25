// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright 2026 Anton (darkcite)
//! The public announcement of a channel or board whose owner wants it to be found by searching
//! (docs/P2P-CHAT.md §36): one replaceable Nostr event, so relays keep only the newest, signed with
//! a key that only the owner can derive. Its proof of work (NIP-13) makes thousands of false ones
//! costly; the page checks it (`app/find.js`). What the event says is signed by the channel itself.

use crate::{Event, finish, hex};
use core::fmt::Write;
use k256::schnorr::SigningKey;
use sha2::{Digest, Sha256};

/// Replaceable (NIP-01: 10000–19999), not used by any NIP.
pub const KIND: u32 = 18437;
/// How long relays are asked to keep it (NIP-40); renewed every week.
pub const KEEP_S: u64 = 30 * 24 * 3600;
/// Zero bits its id starts with: about a million tries.
pub const BITS: u32 = 20;
/// The nonce's digits: a fixed width, so that only they change between two tries.
const DIGITS: usize = 10;

/// The key the announcement of the channel or board with `seed` is signed with: relays and readers
/// cannot tell whose it is before they read it, and a leak of one key does not reach the other.
fn key(seed: &[u8; 32]) -> Option<SigningKey> {
    let mut k: [u8; 32] = Sha256::new().chain_update(b"ephem/notice/key/1").chain_update(seed).finalize().into();
    let key = SigningKey::from_bytes(&k).ok();
    zeroize::Zeroize::zeroize(&mut k);
    key
}

/// The Nostr key of that announcement.
pub fn author(seed: &[u8; 32]) -> Option<[u8; 32]> {
    Some(key(seed)?.verifying_key().to_bytes().into())
}

/// An announcement on its way to enough proof of work.
pub struct Work {
    key: SigningKey,
    author: String,
    created_at: u64,
    content: String,
    /// The hash of all that comes before the nonce.
    head: Sha256,
    /// All that comes after it.
    tail: String,
    nonce: u64,
}

impl Work {
    /// `content` needs no escapes in JSON.
    pub fn new(seed: &[u8; 32], content: String, created_at: u64) -> Option<Self> {
        let key = key(seed)?;
        let author = hex(&key.verifying_key().to_bytes());
        let head = Sha256::new_with_prefix(format!("[0,\"{author}\",{created_at},{KIND},[[\"expiration\",\"{}\"],[\"nonce\",\"", created_at + KEEP_S));
        let tail = format!("\",\"{BITS}\"]],\"{content}\"]");
        Some(Self { key, author, created_at, content, head, tail, nonce: 0 })
    }

    /// Tries the next `tries` nonces; the event once one is good enough.
    pub fn go(&mut self, tries: u32) -> Option<Event> {
        for _ in 0..tries {
            let mut digits = [b'0'; DIGITS];
            let mut n = self.nonce;
            for d in digits.iter_mut().rev() {
                *d += (n % 10) as u8;
                n /= 10;
            }
            self.nonce += 1;
            let id: [u8; 32] = self.head.clone().chain_update(digits).chain_update(&self.tail).finalize().into();
            if u32::from_be_bytes([id[0], id[1], id[2], id[3]]).leading_zeros() >= BITS {
                let mut tags = String::with_capacity(96);
                let _ = write!(tags, "[[\"expiration\",\"{}\"],[\"nonce\",\"{:0DIGITS$}\",\"{BITS}\"]]", self.created_at + KEEP_S, self.nonce - 1);
                return Some(finish(&self.key, &self.author, id, KIND, self.created_at, &tags, &self.content));
            }
        }
        None
    }
}

/// The owner takes the announcement back: an empty one that replaces it, and a request to delete
/// it (NIP-09), for relays that heed only one of them.
pub fn back(seed: &[u8; 32], created_at: u64) -> Option<[Event; 2]> {
    let key = key(seed)?;
    let author: [u8; 32] = key.verifying_key().to_bytes().into();
    Some([
        crate::event(&key, &author, KIND, created_at, &format!("[[\"expiration\",\"{}\"]]", created_at + KEEP_S), ""),
        crate::event(&key, &author, crate::KIND_DELETE, created_at, &format!("[[\"a\",\"{KIND}:{}:\"],[\"k\",\"{KIND}\"]]", hex(&author)), ""),
    ])
}

#[cfg(test)]
mod tests {
    use super::*;

    const SEED: [u8; 32] = [5; 32];
    const NOW: u64 = 1_798_200_000;

    #[test]
    fn enough_work_and_a_valid_id() {
        let mut w = Work::new(&SEED, "abc".into(), NOW).unwrap();
        let e = loop {
            if let Some(e) = w.go(10_000) {
                break e;
            }
        };
        assert!(e.id.starts_with("00000"));
        let pk = hex(&author(&SEED).unwrap());
        let tags = e.json.split("\"tags\":").nth(1).unwrap().split(",\"content\"").next().unwrap();
        assert_eq!(hex(&Sha256::digest(format!("[0,\"{pk}\",{NOW},{KIND},{tags},\"abc\"]"))), e.id);
    }

    #[test]
    fn taken_back() {
        let [empty, del] = back(&SEED, NOW).unwrap();
        assert!(empty.json.contains("\"kind\":18437") && empty.json.contains("\"content\":\"\""));
        assert!(del.json.contains("\"kind\":5") && del.json.contains(&format!("18437:{}:", hex(&author(&SEED).unwrap()))));
        assert_ne!(author(&SEED), author(&[6; 32]));
    }
}
