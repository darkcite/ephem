// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright 2026 Anton (darkcite)
//! The vault (docs/P2P-CHAT.md §D.11): what one identity's devices share about its channels,
//! so a device that has only the identity finds them and can keep posting.
//!
//! ```text
//! IPNS record (V2-only, the vault name) ─▶ value "/ipfs/<CIDv1 raw, identity multihash>"
//!   the CID inlines: nonce(24) ‖ XChaCha20-Poly1305(vault key, AAD, padded plaintext) ‖ tag(16)
//!   plaintext = u16 length ‖ dag-cbor {v: 2, dev, until, ch: [entry…], bd: [board…]} ‖ zero padding
//! ```
//!
//! The ciphertext rides inside the record, so reading it needs no block from anyone; the
//! record lives on the public DHT (published through a Tor exit). Keys come from the identity
//! seed (`Identity::vault_seeds`); the name links to nothing else. Setup path: owned buffers.

use crate::cbor::{self, Value};
use crate::cid::{Cid, RAW, base32, unbase32};
use crate::ipns::{self, Record, RecordError};
use crate::pkarr;
use crate::varint;
use chacha20poly1305::aead::{AeadInPlace, KeyInit};
use chacha20poly1305::{Tag, XChaCha20Poly1305, XNonce};
use ed25519_dalek::SigningKey;
use sha2::{Digest, Sha256};

/// Largest padded plaintext: the record stays under the 10 KiB IPNS limit (base32 text of the
/// inline CID is 1.6× the ciphertext; asserted in the tests).
pub const MAX_PLAIN: usize = 5632;
/// Padding buckets: the size of the record says little about what changed.
const BUCKETS: [usize; 5] = [512, 1024, 2048, 4096, MAX_PLAIN];
const NONCE: usize = 24;
const TAG: usize = 16;
const AAD: &[u8] = b"ephem-vault-v1";
const IDENTITY_MH: u64 = 0x00;
/// Vault record lifetime (as channel records, §D.5.2); devices republish every 12 h (§D.11.3).
pub const VALIDITY_S: u64 = 30 * 24 * 3600;
pub const TTL_NS: u64 = 60_000_000_000;
/// Owned channels a vault lists (the page looks at indices 0‥16).
pub const MAX_ENTRIES: usize = 16;
/// Owned boards (docs/BOARDS.md G.4: indices 0‥3).
pub const MAX_BOARDS: usize = 4;
/// The vault format this app writes. Version 2 adds boards (G.13), version 3 the post-quantum
/// signatures (`q`, §31). A vault of a newer version is never overwritten here (its device says
/// "update the app"): an app that signs with Ed25519 alone does not go on publishing records that
/// readers no longer take.
pub const VERSION: u64 = 3;

/// One owned channel as the vault remembers it: enough to list it, re-sign its manifest and
/// continue its chain without holding its blocks (§D.11.3 step 4).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Entry {
    pub index: u32,
    pub title: String,
    /// Dropped (empty) only when the vault would not fit otherwise.
    pub about: String,
    pub created: u64,
    pub mirrors: Vec<String>,
    /// The newest page of posts (`None`: no post yet).
    pub head: Option<Cid>,
    /// Posts in the whole chain, and the last `seq`.
    pub count: u64,
    pub last_seq: u64,
    /// The sequence of the channel's own latest IPNS record.
    pub record_seq: u64,
    /// That record is signed with the post-quantum key too: one without is not the owner's.
    pub pq: bool,
}

/// Which device writes (hosts and posts) the channels, until when (Unix seconds).
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Lease {
    pub device: [u8; 16],
    pub until: u64,
}

/// One owned board (docs/BOARDS.md G.13): enough to list it, bound its numbers and continue it
/// without its blocks. Each board has its own lease, so moving channels never moves boards.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct BoardEntry {
    pub index: u32,
    pub title: String,
    /// The root of its last record (`None`: unknown).
    pub root: Option<Cid>,
    pub next_no: u64,
    /// Its last record's sequence and when this entry was written (Unix seconds).
    pub seq: u64,
    pub updated: u64,
    pub mirrors: Vec<String>,
    /// The device hosting it, until when.
    pub lease: Lease,
    /// As [`Entry::pq`].
    pub pq: bool,
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Vault {
    pub lease: Lease,
    pub entries: Vec<Entry>,
    pub boards: Vec<BoardEntry>,
}

#[derive(Copy, Clone, Debug, PartialEq, Eq)]
pub enum VaultError {
    /// Even without `about` texts and mirror lists the vault is larger than [`MAX_PLAIN`].
    TooLarge,
    Record(RecordError),
    /// Not an inline CID, a bad tag (wrong key or tampered), or malformed plaintext.
    Invalid,
    /// Written by a newer app (a version this one does not know): read-only here; the record's
    /// sequence is given so the device never publishes below it.
    Newer(u64),
}

impl BoardEntry {
    fn value(&self) -> Value {
        cbor::map(vec![
            ("i", Value::Uint(u64::from(self.index))),
            ("t", Value::Text(self.title.clone())),
            ("r", self.root.clone().map_or(Value::Null, Value::Link)),
            ("n", Value::Uint(self.next_no)),
            ("s", Value::Uint(self.seq)),
            ("u", Value::Uint(self.updated)),
            ("m", Value::Array(self.mirrors.iter().cloned().map(Value::Text).collect())),
            ("dev", Value::Bytes(self.lease.device.to_vec())),
            ("until", Value::Uint(self.lease.until)),
            ("q", Value::Bool(self.pq)),
        ])
    }

    fn from_value(v: &Value) -> Option<Self> {
        let uint = |k: &str| v.get(k).and_then(Value::uint);
        let root = match v.get("r")? {
            Value::Null => None,
            Value::Link(c) => Some(c.clone()),
            _ => return None,
        };
        Some(BoardEntry {
            index: u32::try_from(uint("i")?).ok().filter(|i| (*i as usize) < MAX_BOARDS)?,
            title: v.get("t")?.text()?.to_owned(),
            root,
            next_no: uint("n")?,
            seq: uint("s")?,
            updated: uint("u")?,
            mirrors: v.get("m")?.array()?.iter().map(|m| m.text().map(str::to_owned)).collect::<Option<_>>()?,
            lease: Lease { device: v.get("dev")?.bytes()?.try_into().ok()?, until: uint("until")? },
            pq: v.get("q") == Some(&Value::Bool(true)),
        })
    }
}

impl Entry {
    fn value(&self) -> Value {
        cbor::map(vec![
            ("i", Value::Uint(u64::from(self.index))),
            ("t", Value::Text(self.title.clone())),
            ("a", Value::Text(self.about.clone())),
            ("c", Value::Uint(self.created)),
            ("m", Value::Array(self.mirrors.iter().cloned().map(Value::Text).collect())),
            ("h", self.head.clone().map_or(Value::Null, Value::Link)),
            ("n", Value::Uint(self.count)),
            ("s", Value::Uint(self.last_seq)),
            ("r", Value::Uint(self.record_seq)),
            ("q", Value::Bool(self.pq)),
        ])
    }

    fn from_value(v: &Value) -> Option<Self> {
        let text = |k: &str| v.get(k).and_then(Value::text).map(str::to_owned);
        let uint = |k: &str| v.get(k).and_then(Value::uint);
        let head = match v.get("h")? {
            Value::Null => None,
            Value::Link(c) => Some(c.clone()),
            _ => return None,
        };
        let e = Entry {
            index: u32::try_from(uint("i")?).ok()?,
            title: text("t")?,
            about: text("a")?,
            created: uint("c")?,
            mirrors: v.get("m")?.array()?.iter().map(|m| m.text().map(str::to_owned)).collect::<Option<_>>()?,
            head,
            count: uint("n")?,
            last_seq: uint("s")?,
            record_seq: uint("r")?,
            pq: v.get("q") == Some(&Value::Bool(true)),
        };
        (e.last_seq >= e.count && (e.head.is_some() == (e.count > 0))).then_some(e)
    }
}

impl Vault {
    fn encode(&self) -> Vec<u8> {
        cbor::map(vec![
            ("v", Value::Uint(VERSION)),
            ("dev", Value::Bytes(self.lease.device.to_vec())),
            ("until", Value::Uint(self.lease.until)),
            ("ch", Value::Array(self.entries.iter().map(Entry::value).collect())),
            ("bd", Value::Array(self.boards.iter().map(BoardEntry::value).collect())),
        ])
        .encode()
    }

    /// Versions 1 (channels only) to 3; `Err(true)`: a newer version, `Err(false)`: malformed.
    fn decode(b: &[u8]) -> Result<Self, bool> {
        let v = Value::decode(b).ok_or(false)?;
        let version = v.get("v").and_then(Value::uint).ok_or(false)?;
        if version > VERSION {
            return Err(true);
        }
        let inner = || {
            let entries: Vec<Entry> = v.get("ch")?.array()?.iter().map(Entry::from_value).collect::<Option<_>>()?;
            let boards: Vec<BoardEntry> = match (version, v.get("bd")) {
                (1, _) => Vec::new(),
                (_, Some(b)) => b.array()?.iter().map(BoardEntry::from_value).collect::<Option<_>>()?,
                _ => return None,
            };
            if entries.len() > MAX_ENTRIES || boards.len() > MAX_BOARDS {
                return None;
            }
            Some(Vault { lease: Lease { device: v.get("dev")?.bytes()?.try_into().ok()?, until: v.get("until")?.uint()? }, entries, boards })
        };
        inner().ok_or(false)
    }

    /// The padded plaintext; drops `about` texts, then the channels' mirror lists, then the
    /// boards', if that is what it takes to fit (their own manifests still have them).
    fn plaintext(&self) -> Result<Vec<u8>, VaultError> {
        let mut v = self.clone();
        let mut enc = v.encode();
        if enc.len() + 2 > MAX_PLAIN {
            v.entries.iter_mut().for_each(|e| e.about.clear());
            enc = v.encode();
        }
        if enc.len() + 2 > MAX_PLAIN {
            v.entries.iter_mut().for_each(|e| e.mirrors.clear());
            enc = v.encode();
        }
        if enc.len() + 2 > MAX_PLAIN {
            v.boards.iter_mut().for_each(|b| b.mirrors.clear());
            enc = v.encode();
        }
        let size = BUCKETS.iter().copied().find(|&b| enc.len() + 2 <= b).ok_or(VaultError::TooLarge)?;
        let mut out = vec![0u8; size];
        out[..2].copy_from_slice(&(enc.len() as u16).to_be_bytes());
        out[2..2 + enc.len()].copy_from_slice(&enc);
        Ok(out)
    }
}

fn aad(sequence: u64) -> [u8; AAD.len() + 8] {
    let mut a = [0u8; AAD.len() + 8];
    a[..AAD.len()].copy_from_slice(AAD);
    a[AAD.len()..].copy_from_slice(&sequence.to_be_bytes());
    a
}

/// `/ipfs/b…`: a CIDv1, raw codec, identity multihash of `data` (the data is the CID).
fn inline_path(data: &[u8]) -> String {
    let mut b = Vec::with_capacity(data.len() + 6);
    varint::put(&mut b, 1);
    varint::put(&mut b, RAW);
    varint::put(&mut b, IDENTITY_MH);
    varint::put(&mut b, data.len() as u64);
    b.extend_from_slice(data);
    format!("/ipfs/b{}", base32(&b))
}

fn inline_data(path: &str) -> Option<Vec<u8>> {
    let b = unbase32(path.strip_prefix("/ipfs/b")?)?;
    let (ver, a) = varint::get(&b)?;
    let (codec, c) = varint::get(&b[a..])?;
    let (mh, d) = varint::get(&b[a + c..])?;
    let (len, e) = varint::get(&b[a + c + d..])?;
    let start = a + c + d + e;
    (ver == 1 && codec == RAW && mh == IDENTITY_MH && b.len() - start == usize::try_from(len).ok()?).then(|| b[start..].to_vec())
}

/// The vault's IPNS name, from its signing seed.
pub fn name(sign_seed: &[u8; 32]) -> Cid {
    Cid::ipns_name(&SigningKey::from_bytes(sign_seed).verifying_key().to_bytes())
}

/// The signed vault record: `vault` sealed with `key` under `nonce` (24 random bytes, fresh for
/// every record), as record `sequence`, valid from `now_s` for [`VALIDITY_S`].
pub fn seal(sign_seed: &[u8; 32], key: &[u8; 32], vault: &Vault, sequence: u64, now_s: u64, nonce: &[u8; NONCE]) -> Result<Vec<u8>, VaultError> {
    let mut plain = vault.plaintext()?;
    let tag = XChaCha20Poly1305::new(key.into()).encrypt_in_place_detached(XNonce::from_slice(nonce), &aad(sequence), &mut plain).map_err(|_| VaultError::Invalid)?;
    let mut sealed = Vec::with_capacity(NONCE + plain.len() + TAG);
    sealed.extend_from_slice(nonce);
    sealed.extend_from_slice(&plain);
    sealed.extend_from_slice(&tag);
    let r = Record { value: inline_path(&sealed), sequence, validity: now_s + VALIDITY_S, ttl_ns: TTL_NS, pq: None };
    Ok(ipns::create_v2(&SigningKey::from_bytes(sign_seed), &r))
}

/// Verifies a vault record for `name` at `now_s` and opens it with `key`: the vault and the
/// record's sequence.
pub fn open(name: &Cid, key: &[u8; 32], record: &[u8], now_s: u64) -> Result<(Vault, u64), VaultError> {
    let r = ipns::verify(name, record, now_s, None).map_err(VaultError::Record)?;
    unseal(key, inline_data(&r.value).ok_or(VaultError::Invalid)?, r.sequence)
}

fn unseal(key: &[u8; 32], mut sealed: Vec<u8>, sequence: u64) -> Result<(Vault, u64), VaultError> {
    if sealed.len() < NONCE + TAG + 2 {
        return Err(VaultError::Invalid);
    }
    let tag = Tag::clone_from_slice(&sealed[sealed.len() - TAG..]);
    let nonce = XNonce::clone_from_slice(&sealed[..NONCE]);
    let n = sealed.len() - TAG;
    let body = &mut sealed[NONCE..n];
    XChaCha20Poly1305::new(key.into()).decrypt_in_place_detached(&nonce, &aad(sequence), body, &tag).map_err(|_| VaultError::Invalid)?;
    let len = usize::from(u16::from_be_bytes([body[0], body[1]]));
    let enc = body.get(2..2 + len).ok_or(VaultError::Invalid)?;
    let v = Vault::decode(enc).map_err(|newer| if newer { VaultError::Newer(sequence) } else { VaultError::Invalid })?;
    Ok((v, sequence))
}

/// `sequence(8) ‖ parts ‖ part`, then a piece of the sealed vault.
const PART_HEAD: usize = 10;
const PART: usize = pkarr::MAX_DATA - PART_HEAD;
/// Parts of the largest vault.
pub const MAX_PARTS: usize = (NONCE + MAX_PLAIN + TAG).div_ceil(PART);

/// The key of part `i` of the vault's second copy (§33): nobody can tell that the parts belong
/// together, or to the vault's name.
fn part_key(sign_seed: &[u8; 32], i: usize) -> SigningKey {
    let mut seed: [u8; 32] = Sha256::new().chain_update(b"ephem-vault-part-v1").chain_update(sign_seed).chain_update([i as u8]).finalize().into();
    let key = SigningKey::from_bytes(&seed);
    seed.fill(0);
    key
}

/// The name of part `i` at a pkarr relay, and its key.
pub fn part_name(sign_seed: &[u8; 32], i: usize) -> [u8; 32] {
    part_key(sign_seed, i).verifying_key().to_bytes()
}

/// The vault `record` of [`seal`] again as pkarr records, for when the service that keeps the
/// record is not there: the same sealed bytes in 1 to [`MAX_PARTS`] parts, `(name, body)` each.
pub fn parts(sign_seed: &[u8; 32], record: &[u8], timestamp_us: u64) -> Option<Vec<([u8; 32], Vec<u8>)>> {
    let r = ipns::verify(&name(sign_seed), record, 0, None).ok()?;
    let sealed = inline_data(&r.value)?;
    let n = sealed.len().div_ceil(PART);
    sealed
        .chunks(PART)
        .enumerate()
        .map(|(i, piece)| {
            let mut data = Vec::with_capacity(PART_HEAD + piece.len());
            data.extend_from_slice(&r.sequence.to_be_bytes());
            data.extend_from_slice(&[n as u8, i as u8]);
            data.extend_from_slice(piece);
            let key = part_key(sign_seed, i);
            Some((key.verifying_key().to_bytes(), pkarr::sign(&key, timestamp_us, &data)?))
        })
        .collect()
}

/// One part as read back.
pub struct Part {
    pub sequence: u64,
    /// Parts of this version.
    pub count: usize,
    /// When it was published (Unix µs).
    pub timestamp_us: u64,
    piece: Vec<u8>,
}

/// Verifies the body a relay gave for part `i`.
pub fn part(sign_seed: &[u8; 32], i: usize, body: &[u8]) -> Option<Part> {
    let (timestamp_us, data) = pkarr::open(&part_name(sign_seed, i), body)?;
    let (head, piece) = data.split_first_chunk::<PART_HEAD>()?;
    let count = usize::from(head[8]);
    (usize::from(head[9]) == i && i < count && count <= MAX_PARTS).then(|| Part { sequence: u64::from_be_bytes(head[..8].try_into().expect("8 bytes")), count, timestamp_us, piece: piece.to_vec() })
}

/// Opens the vault from all its parts, in order; parts of different versions do not open.
pub fn join(key: &[u8; 32], parts: &[Part]) -> Result<(Vault, u64), VaultError> {
    let first = parts.first().ok_or(VaultError::Invalid)?;
    if parts.len() != first.count || parts.iter().any(|p| p.sequence != first.sequence || p.count != first.count) {
        return Err(VaultError::Invalid);
    }
    unseal(key, parts.iter().flat_map(|p| p.piece.iter().copied()).collect(), first.sequence)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::cid::DAG_CBOR;

    const NOW: u64 = 1_790_000_000;

    fn entry(i: u32, about: usize) -> Entry {
        Entry {
            index: i,
            title: format!("Channel {i}"),
            about: "a".repeat(about),
            created: NOW,
            mirrors: vec![format!("{}.onion", "m".repeat(56)); 8],
            head: Some(Cid::of(DAG_CBOR, &i.to_be_bytes())),
            count: 70,
            last_seq: 71,
            record_seq: 9,
            pq: true,
        }
    }

    fn vault(n: u32, about: usize) -> Vault {
        Vault { lease: Lease { device: [7; 16], until: NOW + 900 }, entries: (0..n).map(|i| entry(i, about)).collect(), boards: Vec::new() }
    }

    #[test]
    fn seal_and_open() {
        let (sign, key) = ([1; 32], [2; 32]);
        let v = vault(3, 200);
        let rec = seal(&sign, &key, &v, 5, NOW, &[3; 24]).unwrap();
        assert_eq!(open(&name(&sign), &key, &rec, NOW + 60), Ok((v.clone(), 5)));
        assert_eq!(open(&name(&sign), &[9; 32], &rec, NOW), Err(VaultError::Invalid), "another identity's key");
        assert!(matches!(open(&name(&[4; 32]), &key, &rec, NOW), Err(VaultError::Record(_))), "another name");
        let empty = Vault::default();
        let rec = seal(&sign, &key, &empty, 1, NOW, &[3; 24]).unwrap();
        assert_eq!(open(&name(&sign), &key, &rec, NOW), Ok((empty, 1)));
    }

    #[test]
    fn the_second_copy_opens_from_all_its_parts() {
        let (sign, key) = ([1; 32], [2; 32]);
        let us = NOW * 1_000_000;
        for (v, count) in [(Vault::default(), 1), (vault(1, 200), 2), (vault(1, 4000), MAX_PARTS)] {
            let rec = seal(&sign, &key, &v, 5, NOW, &[3; 24]).unwrap();
            let bodies = parts(&sign, &rec, us).unwrap();
            assert_eq!(bodies.len(), count);
            let read = |bodies: &[([u8; 32], Vec<u8>)]| -> Vec<Part> { bodies.iter().enumerate().map(|(i, (_, b))| part(&sign, i, b).unwrap()).collect() };
            for (i, (name, b)) in bodies.iter().enumerate() {
                assert_eq!(*name, part_name(&sign, i));
                assert!(part(&[9; 32], i, b).is_none(), "another identity's");
                assert!(part(&sign, i + 1, b).is_none(), "another part's");
            }
            let got = read(&bodies);
            assert!(got.iter().all(|p| p.count == count && p.timestamp_us == us));
            assert_eq!(join(&key, &got), open(&name(&sign), &key, &rec, NOW));
            assert_eq!(join(&[9; 32], &got), Err(VaultError::Invalid));
            assert_eq!(join(&key, &got[1..]), Err(VaultError::Invalid), "one is missing");
            if count > 1 {
                let newer = parts(&sign, &seal(&sign, &key, &v, 6, NOW, &[4; 24]).unwrap(), us + 1).unwrap();
                let mut mixed = read(&bodies);
                mixed[1] = read(&newer).remove(1);
                assert_eq!(join(&key, &mixed), Err(VaultError::Invalid), "half replaced by a newer version");
            }
        }
        assert!(parts(&[9; 32], &seal(&sign, &key, &vault(1, 1), 5, NOW, &[3; 24]).unwrap(), us).is_none(), "not our record");
    }

    #[test]
    fn padding_hides_small_changes() {
        let (sign, key) = ([1; 32], [2; 32]);
        let a = seal(&sign, &key, &vault(1, 10), 1, NOW, &[3; 24]).unwrap();
        let b = seal(&sign, &key, &vault(1, 90), 1, NOW, &[3; 24]).unwrap();
        assert_eq!(a.len(), b.len());
    }

    #[test]
    fn the_largest_vault_fits_an_ipns_record() {
        let (sign, key) = ([1; 32], [2; 32]);
        // 16 channels with the longest texts: `about`s go, then the mirror lists.
        let mut big = vault(MAX_ENTRIES as u32, 1024);
        big.entries.iter_mut().for_each(|e| e.title = "t".repeat(128));
        let rec = seal(&sign, &key, &big, u64::MAX, NOW, &[3; 24]).unwrap();
        assert!(rec.len() <= ipns::MAX_RECORD, "{} bytes", rec.len());
        let (v, _) = open(&name(&sign), &key, &rec, NOW).unwrap();
        assert!(v.entries.iter().all(|e| e.about.is_empty() && e.title.len() == 128));
        // A padded plaintext of the maximum size, too.
        let v = Vault { lease: Lease::default(), entries: vec![Entry { about: "x".repeat(4800), ..entry(0, 0) }], boards: Vec::new() };
        assert!(v.plaintext().unwrap().len() == MAX_PLAIN);
        assert!(seal(&sign, &key, &v, 1, NOW, &[3; 24]).unwrap().len() <= ipns::MAX_RECORD);
    }

    #[test]
    fn tampering_and_garbage_fail() {
        let (sign, key) = ([1; 32], [2; 32]);
        let rec = seal(&sign, &key, &vault(2, 5), 5, NOW, &[3; 24]).unwrap();
        for i in (0..rec.len()).step_by(97) {
            let mut bad = rec.clone();
            bad[i] ^= 0x20;
            assert!(open(&name(&sign), &key, &bad, NOW).is_err(), "byte {i}");
        }
        assert_eq!(inline_data("/ipfs/bafyreigbtj4x7ip5legnfznufuopl4sg4knzc2cof6duas4b3q2fy6swua"), None, "a hashed CID is not inline");
        assert_eq!(inline_data(&inline_path(b"hello")).as_deref(), Some(&b"hello"[..]));
    }

    fn board(i: u32) -> BoardEntry {
        BoardEntry {
            index: i,
            title: "t".repeat(128),
            root: Some(Cid::of(DAG_CBOR, &i.to_be_bytes())),
            next_no: 1234,
            seq: 1_790_000_000_000,
            updated: NOW,
            mirrors: vec![format!("{}.onion", "m".repeat(56)); 8],
            lease: Lease { device: [i as u8; 16], until: NOW + 900 },
            pq: true,
        }
    }

    #[test]
    fn boards_and_their_leases() {
        let (sign, key) = ([1; 32], [2; 32]);
        let mut v = vault(MAX_ENTRIES as u32, 1024);
        v.entries.iter_mut().for_each(|e| e.title = "t".repeat(128));
        v.boards = (0..MAX_BOARDS as u32).map(board).collect();
        let rec = seal(&sign, &key, &v, 7, NOW, &[3; 24]).unwrap();
        assert!(rec.len() <= ipns::MAX_RECORD, "16 channels and 4 boards fit: {} bytes", rec.len());
        let (back, _) = open(&name(&sign), &key, &rec, NOW).unwrap();
        assert!(back.boards.iter().zip(&v.boards).all(|(a, b)| a.index == b.index && a.lease == b.lease && a.next_no == b.next_no && a.root == b.root), "boards and their leases");
        let small = Vault { boards: v.boards.clone(), ..Vault::default() };
        let (back, _) = open(&name(&sign), &key, &seal(&sign, &key, &small, 8, NOW, &[3; 24]).unwrap(), NOW).unwrap();
        assert_eq!(back.boards, v.boards, "with room, boards keep their mirror lists too");
    }

    #[test]
    fn a_version_1_vault_still_opens_and_a_newer_one_is_refused() {
        let (sign, key) = ([1; 32], [2; 32]);
        let seal_raw = |enc: Vec<u8>, seq: u64| {
            let mut plain = vec![0u8; 1024];
            plain[..2].copy_from_slice(&(enc.len() as u16).to_be_bytes());
            plain[2..2 + enc.len()].copy_from_slice(&enc);
            let tag = XChaCha20Poly1305::new((&key).into()).encrypt_in_place_detached(XNonce::from_slice(&[3; 24]), &aad(seq), &mut plain).unwrap();
            let mut sealed = [3u8; 24].to_vec();
            sealed.extend_from_slice(&plain);
            sealed.extend_from_slice(&tag);
            ipns::create_v2(&SigningKey::from_bytes(&sign), &Record { value: inline_path(&sealed), sequence: seq, validity: NOW + VALIDITY_S, ttl_ns: TTL_NS, pq: None })
        };
        let v1 = cbor::map(vec![("v", Value::Uint(1)), ("dev", Value::Bytes(vec![7; 16])), ("until", Value::Uint(NOW)), ("ch", Value::Array(vec![entry(0, 3).value()]))]).encode();
        let (v, _) = open(&name(&sign), &key, &seal_raw(v1, 4), NOW).unwrap();
        assert!(v.entries.len() == 1 && v.boards.is_empty(), "an older app's vault");
        let v4 = cbor::map(vec![("v", Value::Uint(VERSION + 1)), ("dev", Value::Bytes(vec![7; 16])), ("until", Value::Uint(NOW)), ("ch", Value::Array(vec![]))]).encode();
        assert_eq!(open(&name(&sign), &key, &seal_raw(v4, 9), NOW), Err(VaultError::Newer(9)), "never overwritten by this app");
    }
}
