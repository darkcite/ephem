// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright 2026 Anton (darkcite)
//! pkarr records (docs/P2P-CHAT.md §33): up to [`MAX_DATA`] bytes, signed with an Ed25519 key and
//! kept in the BitTorrent DHT under that key. HTTP relays pass them on:
//!
//! ```text
//! PUT|GET https://<relay>/<z-base-32 key>   body = signature(64) ‖ timestamp(8, µs) ‖ DNS packet
//!   signature over "3:seqi<timestamp>e1:v<length>:" ‖ packet                       (BEP 44)
//!   packet = one TXT answer, _ephem.<z-base-32 key>, its strings joined = our data
//! ```
//!
//! What it carries here: where a channel or board can be read now ([`sign_where`]), and the parts of
//! the vault ([`crate::vault::parts`]). Setup path: owned buffers.

use ed25519_dalek::{Signature, Signer, SigningKey, VerifyingKey};

/// The DHT takes no larger value.
const MAX_PACKET: usize = 1000;
const HEAD: usize = 64 + 8;
/// The largest body a relay takes or gives.
pub const MAX_BODY: usize = HEAD + MAX_PACKET;
/// DNS header, the name (`_ephem` ‖ key ‖ root), type, class, TTL, data length.
const PREFIX: usize = 12 + (1 + LABEL.len()) + (1 + Z32) + 1 + 10;
const LABEL: &[u8] = b"_ephem";
/// Length of a key in z-base-32.
const Z32: usize = 52;
/// The most of our data in one record: every 255 bytes take a length byte.
pub const MAX_DATA: usize = MAX_PACKET - PREFIX - 4;
const TTL_S: u32 = 300;

/// The key as relays and the packet's name write it (z-base-32, 52 characters).
pub fn text(pk: &[u8; 32]) -> String {
    const ALPHABET: &[u8; 32] = b"ybndrfg8ejkmcpqxot1uwisza345h769";
    let mut out = String::with_capacity(Z32);
    let (mut acc, mut bits) = (0u32, 0u32);
    for &b in pk {
        acc = acc << 8 | u32::from(b);
        bits += 8;
        while bits >= 5 {
            bits -= 5;
            out.push(ALPHABET[(acc >> bits) as usize & 31] as char);
        }
    }
    out.push(ALPHABET[(acc << (5 - bits)) as usize & 31] as char);
    out
}

/// Everything of the packet before the TXT strings, `len` bytes of which follow.
fn prefix(pk: &[u8; 32], len: usize) -> [u8; PREFIX] {
    let mut p = [0u8; PREFIX];
    p[2] = 0x84; // an authoritative answer
    p[7] = 1; // with one record
    let mut at = 12;
    for label in [LABEL, text(pk).as_bytes()] {
        p[at] = label.len() as u8;
        p[at + 1..at + 1 + label.len()].copy_from_slice(label);
        at += 1 + label.len();
    }
    at += 1; // the root
    p[at + 1] = 16; // TXT
    p[at + 3] = 1; // IN
    p[at + 4..at + 8].copy_from_slice(&TTL_S.to_be_bytes());
    p[at + 8..at + 10].copy_from_slice(&(len as u16).to_be_bytes());
    p
}

fn signable(timestamp_us: u64, packet: &[u8]) -> Vec<u8> {
    let mut m = format!("3:seqi{timestamp_us}e1:v{}:", packet.len()).into_bytes();
    m.extend_from_slice(packet);
    m
}

/// The signed body for a relay. `None`: `data` is empty or larger than [`MAX_DATA`].
pub fn sign(key: &SigningKey, timestamp_us: u64, data: &[u8]) -> Option<Vec<u8>> {
    if data.is_empty() || data.len() > MAX_DATA {
        return None;
    }
    let mut packet = Vec::with_capacity(MAX_PACKET);
    packet.extend_from_slice(&prefix(&key.verifying_key().to_bytes(), data.len() + data.len().div_ceil(255)));
    for s in data.chunks(255) {
        packet.push(s.len() as u8);
        packet.extend_from_slice(s);
    }
    let mut body = Vec::with_capacity(HEAD + packet.len());
    body.extend_from_slice(&key.sign(&signable(timestamp_us, &packet)).to_bytes());
    body.extend_from_slice(&timestamp_us.to_be_bytes());
    body.extend_from_slice(&packet);
    Some(body)
}

/// Verifies a relay's body for `pk`: its timestamp and our data. Only packets as [`sign`] writes
/// them are taken.
pub fn open(pk: &[u8; 32], body: &[u8]) -> Option<(u64, Vec<u8>)> {
    if body.len() > MAX_BODY {
        return None;
    }
    let (sig, rest) = body.split_first_chunk::<64>()?;
    let (ts, packet) = rest.split_first_chunk::<8>()?;
    let ts = u64::from_be_bytes(*ts);
    VerifyingKey::from_bytes(pk).ok()?.verify_strict(&signable(ts, packet), &Signature::from_bytes(sig)).ok()?;
    let mut strings = packet.strip_prefix(&prefix(pk, packet.len().checked_sub(PREFIX)?))?;
    let mut data = Vec::with_capacity(strings.len());
    while let Some((&n, rest)) = strings.split_first() {
        let (s, rest) = rest.split_at_checked(usize::from(n))?;
        data.extend_from_slice(s);
        strings = rest;
    }
    Some((ts, data))
}

const WHERE: u8 = 1;
/// The owner's address and a full mirror list.
const MAX_ONIONS: usize = 1 + crate::channel::MAX_MIRRORS;

/// Where a channel or board can be read now, signed by its owner with the key of its name:
/// `1 ‖ onion key(32)…`, the owner's address first (what is not an address is left out). It
/// vouches for no content: what is read there is verified like everything else, the post-quantum
/// signature included (§31). No address: the owner took the record back.
pub fn sign_where(key: &SigningKey, timestamp_us: u64, onions: &[String]) -> Option<Vec<u8>> {
    let mut data = Vec::with_capacity(1 + 32 * MAX_ONIONS);
    data.push(WHERE);
    for pk in onions.iter().filter_map(|o| crate::onion::key(o)).take(MAX_ONIONS) {
        data.extend_from_slice(&pk);
    }
    sign(key, timestamp_us, &data)
}

/// The addresses in a relay's body for the name with key `pk` (none: taken back), and when they
/// were signed (µs).
pub fn open_where(pk: &[u8; 32], body: &[u8]) -> Option<(u64, Vec<String>)> {
    let (ts, data) = open(pk, body)?;
    let (keys, []) = data.strip_prefix(&[WHERE])?.as_chunks::<32>() else { return None };
    (keys.len() <= MAX_ONIONS).then(|| (ts, keys.iter().map(crate::onion::address).collect()))
}

#[cfg(test)]
mod tests {
    use super::*;

    const NOW_US: u64 = 1_798_200_000_000_000;

    fn key() -> SigningKey {
        SigningKey::from_bytes(&[7; 32])
    }

    #[test]
    fn a_record_opens_only_as_signed() {
        let pk = key().verifying_key().to_bytes();
        for n in [1, 255, 256, 510, 700, MAX_DATA] {
            let data: Vec<u8> = (0..n).map(|i| i as u8).collect();
            let body = sign(&key(), NOW_US, &data).unwrap();
            assert!(body.len() <= MAX_BODY, "{n}: {}", body.len());
            assert_eq!(open(&pk, &body), Some((NOW_US, data)));
            for at in [0, 63, 64, 71, 72, 90, body.len() - 1] {
                let mut bad = body.clone();
                bad[at] ^= 1;
                assert_eq!(open(&pk, &bad), None, "{n}: byte {at}");
            }
            assert_eq!(open(&pk, &body[..body.len() - 1]), None);
        }
        assert_eq!(sign(&key(), NOW_US, &[0; MAX_DATA + 1]), None);
        assert_eq!(sign(&key(), NOW_US, &[]), None);
        assert_eq!(open(&pk, &[]), None);
        let other = SigningKey::from_bytes(&[8; 32]).verifying_key().to_bytes();
        assert_eq!(open(&other, &sign(&key(), NOW_US, b"x").unwrap()), None);
    }

    /// Signed by the key, but not a packet of ours: other programs may use the same key.
    #[test]
    fn a_foreign_packet_is_none() {
        let packet = [0u8; 40];
        let mut body = key().sign(&signable(NOW_US, &packet)).to_bytes().to_vec();
        body.extend_from_slice(&NOW_US.to_be_bytes());
        body.extend_from_slice(&packet);
        assert_eq!(open(&key().verifying_key().to_bytes(), &body), None);
    }

    #[test]
    fn z_base_32() {
        let t = text(&key().verifying_key().to_bytes());
        assert_eq!(t.len(), Z32);
        assert_eq!(text(&[0; 32]), "y".repeat(52));
        assert_eq!(text(&[0xff; 32]), format!("{}o", "9".repeat(51)));
    }

    #[test]
    fn where_round_trip() {
        let pk = key().verifying_key().to_bytes();
        let all: Vec<String> = (0..9).map(|i| crate::onion::address(&[i; 32])).collect();
        let read = |onions: &[String]| open_where(&pk, &sign_where(&key(), NOW_US, onions).unwrap());
        assert_eq!(read(&all), Some((NOW_US, all.clone())));
        assert_eq!(read(&["example.com".into(), all[3].clone()]), Some((NOW_US, vec![all[3].clone()])));
        assert_eq!(read(&[]), Some((NOW_US, vec![])), "taken back");
        for data in [&[1u8; 33 + 5][..], &[1; 1 + 32 * 10], &[2; 33]] {
            assert_eq!(open_where(&pk, &sign(&key(), NOW_US, data).unwrap()), None, "cut short, too many, a later format");
        }
    }
}
