// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright 2026 Anton (darkcite)
//! Contacts (§7.5): a fixed-capacity table that lives in RAM while signed in and on disk only
//! inside the encrypted key file (TLV 0x01). Saved identities only. Setup/UI path: allocations
//! here happen on sign-in, on edits and on save, never while chatting.

use crate::identity::PeerId;
use ephem_pqsig::Pin;
use ephem_proto::buf::Rd;

pub const MAX_CONTACTS: usize = 256;
pub const MAX_NICK: usize = 32;
/// Key-file TLV types (§7.3).
pub const TLV_CONTACTS: u8 = 0x01;
pub const TLV_CARD: u8 = 0x04;
/// Settings sections the adapter keeps as opaque UTF-8 in the key file's other sections
/// (Appendix F): custom Tor bridge lines, the channels followed, the boards mirrored and
/// published to IPFS (BF-5: not in plain browser storage).
pub const TLV_TOR_BRIDGES: u8 = 0x05;
pub const TLV_FOLLOWS: u8 = 0x06;
pub const TLV_BOARDS: u8 = 0x07;
/// Where this person's devices and their contacts' can be woken (§30).
pub const TLV_WAKE: u8 = 0x08;
/// The contacts' post-quantum keys (§31): `PeerId ‖ pin` each. A section of its own, which older
/// versions keep as they find it.
pub const TLV_PINS: u8 = 0x09;

/// The keys of letters for people who are away (§34). Each opens or signs one letter, on one device:
/// never in a file or on a link that leaves it.
pub const TLV_MAIL: u8 = 0x0a;
/// Keys for calls without a code (§35), on this device only, like [`TLV_MAIL`].
pub const TLV_RING: u8 = 0x0b;

/// The value of section `t` in a TLV area (`others` of [`Contacts::from_tlv`]).
pub fn section(tlv: &[u8], t: u8) -> Option<&[u8]> {
    let mut r = Rd::new(tlv);
    while r.remaining() > 0 {
        let (k, len) = (r.u8()?, r.u16()? as usize);
        let v = r.take(len)?;
        if k == t {
            return Some(v);
        }
    }
    None
}

/// Replaces (or with an empty `value`, removes) section `t` in a TLV area; the other sections
/// keep their order. `false` if `value` does not fit a section (64 KiB).
pub fn set_section(tlv: &mut Vec<u8>, t: u8, value: &[u8]) -> bool {
    if value.len() > u16::MAX as usize {
        return false;
    }
    let mut out = Vec::with_capacity(tlv.len() + 3 + value.len());
    let mut r = Rd::new(tlv);
    while r.remaining() > 0 {
        let (Some(k), Some(len)) = (r.u8(), r.u16()) else { break };
        let Some(v) = r.take(len as usize) else { break };
        if k != t {
            out.push(k);
            out.extend_from_slice(&len.to_le_bytes());
            out.extend_from_slice(v);
        }
    }
    if !value.is_empty() {
        out.push(t);
        out.extend_from_slice(&(value.len() as u16).to_le_bytes());
        out.extend_from_slice(value);
    }
    tlv.fill(0);
    *tlv = out;
    true
}
/// Default lifetime of a new contact card (§7.5).
pub const CARD_TTL_S: u32 = 30 * 24 * 3600;

pub mod cflags {
    /// The SAS was compared with this peer.
    pub const VERIFIED: u8 = 1 << 0;
    pub const HAS_ONION: u8 = 1 << 1;
    pub const HAS_SIGN: u8 = 1 << 2;
    /// Added from their contact card, whose secret opens the first Tor dial (§28.4 case 3).
    pub const FROM_CARD: u8 = 1 << 3;
    pub const KNOWN: u8 = VERIFIED | HAS_ONION | HAS_SIGN | FROM_CARD;
}

#[derive(Copy, Clone, Debug, PartialEq, Eq)]
pub struct Contact {
    pub peer_id: PeerId,
    pub flags: u8,
    pub onion_pk: [u8; 32],
    pub sign_pk: [u8; 32],
    /// The secret of the card this contact was added from (flag `FROM_CARD`).
    pub card_secret: [u8; 16],
    pub added_at: u32,
    /// The post-quantum key this contact has proved: from then on, no chat without it.
    pub pq: Option<Pin>,
    nick_len: u8,
    nick: [u8; MAX_NICK],
}

impl Contact {
    #[inline]
    pub fn nick(&self) -> &[u8] {
        &self.nick[..self.nick_len as usize]
    }

    #[inline(always)]
    pub fn verified(&self) -> bool {
        self.flags & cflags::VERIFIED != 0
    }

    fn set_nick(&mut self, nick: &[u8]) -> bool {
        if nick.len() > MAX_NICK || !ephem_proto::card::valid_nick(nick) {
            return false;
        }
        self.nick = [0; MAX_NICK];
        self.nick[..nick.len()].copy_from_slice(nick);
        self.nick_len = nick.len() as u8;
        true
    }

    fn encode(&self, out: &mut Vec<u8>) {
        out.extend_from_slice(&self.peer_id.0);
        out.push(self.flags);
        if self.flags & cflags::HAS_ONION != 0 {
            out.extend_from_slice(&self.onion_pk);
        }
        if self.flags & cflags::HAS_SIGN != 0 {
            out.extend_from_slice(&self.sign_pk);
        }
        if self.flags & cflags::FROM_CARD != 0 {
            out.extend_from_slice(&self.card_secret);
        }
        out.extend_from_slice(&self.added_at.to_le_bytes());
        out.push(self.nick_len);
        out.extend_from_slice(self.nick());
    }

    fn decode(r: &mut Rd<'_>) -> Option<Self> {
        let peer_id = PeerId(r.arr::<32>()?);
        let flags = r.u8()?;
        if flags & !cflags::KNOWN != 0 {
            return None;
        }
        let onion_pk = if flags & cflags::HAS_ONION != 0 { r.arr::<32>()? } else { [0; 32] };
        let sign_pk = if flags & cflags::HAS_SIGN != 0 { r.arr::<32>()? } else { [0; 32] };
        let card_secret = if flags & cflags::FROM_CARD != 0 { r.arr::<16>()? } else { [0; 16] };
        let added_at = r.u32()?;
        let n = r.u8()? as usize;
        let mut c = Contact { peer_id, flags, onion_pk, sign_pk, card_secret, added_at, pq: None, nick_len: 0, nick: [0; MAX_NICK] };
        let nick = r.take(n)?;
        // A name saved by an older version may break today's rules (F-04): keep the contact and
        // drop the name (the handle is shown instead) rather than refuse the whole key file.
        if !c.set_nick(nick) && core::str::from_utf8(nick).is_err() {
            return None;
        }
        Some(c)
    }
}

/// Why a contact operation was refused.
#[derive(Copy, Clone, Debug, PartialEq, Eq)]
pub enum ContactError {
    Full,
    BadNick,
    NotFound,
    Exists,
}

/// Our own contact card's secret (TLV 0x04): whoever holds a card with it may dial us once.
#[derive(Copy, Clone, Debug, PartialEq, Eq)]
pub struct OwnCard {
    pub secret: [u8; 16],
    /// Unix seconds; 0 = never.
    pub expires_at: u32,
}

impl OwnCard {
    #[inline(always)]
    pub fn live(&self, now_s: u32) -> bool {
        self.expires_at == 0 || now_s <= self.expires_at
    }
}

#[derive(Default)]
pub struct Contacts {
    list: Vec<Contact>,
    /// Our current contact card (none until the user shows one).
    pub card: Option<OwnCard>,
}

impl Contacts {
    pub fn new() -> Self {
        Self { list: Vec::with_capacity(MAX_CONTACTS), card: None }
    }

    /// Adds a contact from their card (§7.5): unverified, with their onion key and the card's
    /// secret. An existing contact keeps its verification and nickname; it gains the onion key if
    /// it had none, and its next dial uses this card's secret (they may have declined the first
    /// request, or never answered it).
    pub fn add_from_card(&mut self, peer: PeerId, onion_pk: [u8; 32], secret: [u8; 16], nick: &[u8], now_s: u32) -> Result<(), ContactError> {
        if let Some(c) = self.list.iter_mut().find(|c| c.peer_id == peer) {
            if c.flags & cflags::HAS_ONION == 0 {
                c.onion_pk = onion_pk;
                c.flags |= cflags::HAS_ONION;
            }
            c.flags |= cflags::FROM_CARD;
            c.card_secret = secret;
            return Ok(());
        }
        if self.list.len() >= MAX_CONTACTS {
            return Err(ContactError::Full);
        }
        let mut c = Contact {
            peer_id: peer,
            flags: cflags::HAS_ONION | cflags::FROM_CARD,
            onion_pk,
            sign_pk: [0; 32],
            card_secret: secret,
            added_at: now_s,
            pq: None,
            nick_len: 0,
            nick: [0; MAX_NICK],
        };
        if !c.set_nick(nick) {
            return Err(ContactError::BadNick);
        }
        self.list.push(c);
        Ok(())
    }

    /// The contact now knows us (a connection went through): later dials are contact dials,
    /// so the card's secret is no longer needed (and may have been reset since).
    pub fn card_used(&mut self, peer: &PeerId) {
        if let Some(c) = self.list.iter_mut().find(|c| c.peer_id == *peer) {
            c.flags &= !cflags::FROM_CARD;
            c.card_secret = [0; 16];
        }
    }

    #[inline]
    pub fn list(&self) -> &[Contact] {
        &self.list
    }

    pub fn get(&self, peer: &PeerId) -> Option<&Contact> {
        self.list.iter().find(|c| c.peer_id == *peer)
    }

    /// A verified contact whose nickname equals `nick` (ASCII case-insensitive) but whose key is
    /// not `peer`: someone calling themselves by that name (impersonation warning, §7.5).
    pub fn impersonated(&self, nick: &[u8], peer: &PeerId) -> Option<&Contact> {
        if nick.is_empty() {
            return None;
        }
        self.list.iter().find(|c| c.verified() && c.peer_id != *peer && c.nick().eq_ignore_ascii_case(nick))
    }

    /// Adds a contact, or updates its nickname and keys. `verified` only ever turns on here.
    pub fn save(&mut self, peer: PeerId, sign_pk: Option<[u8; 32]>, verified: bool, nick: &[u8], now_s: u32) -> Result<(), ContactError> {
        if let Some(c) = self.list.iter_mut().find(|c| c.peer_id == peer) {
            if !c.set_nick(nick) {
                return Err(ContactError::BadNick);
            }
            if let Some(k) = sign_pk {
                c.sign_pk = k;
                c.flags |= cflags::HAS_SIGN;
            }
            if verified {
                c.flags |= cflags::VERIFIED;
            }
            return Ok(());
        }
        if self.list.len() >= MAX_CONTACTS {
            return Err(ContactError::Full);
        }
        let mut c = Contact {
            peer_id: peer,
            flags: if verified { cflags::VERIFIED } else { 0 },
            onion_pk: [0; 32],
            sign_pk: [0; 32],
            card_secret: [0; 16],
            added_at: now_s,
            pq: None,
            nick_len: 0,
            nick: [0; MAX_NICK],
        };
        if !c.set_nick(nick) {
            return Err(ContactError::BadNick);
        }
        if let Some(k) = sign_pk {
            c.sign_pk = k;
            c.flags |= cflags::HAS_SIGN;
        }
        self.list.push(c);
        Ok(())
    }

    /// Stores the contact's onion service key (learned in a Tor chat, §28.7).
    pub fn set_onion(&mut self, peer: &PeerId, onion_pk: [u8; 32]) -> Result<(), ContactError> {
        let c = self.list.iter_mut().find(|c| c.peer_id == *peer).ok_or(ContactError::NotFound)?;
        c.onion_pk = onion_pk;
        c.flags |= cflags::HAS_ONION;
        Ok(())
    }

    /// Remembers the post-quantum key a contact proved, the first time. True if that is news.
    pub fn set_pin(&mut self, peer: &PeerId, pin: Pin) -> bool {
        match self.list.iter_mut().find(|c| c.peer_id == *peer) {
            Some(c) if c.pq.is_none() => {
                c.pq = Some(pin);
                true
            }
            _ => false,
        }
    }

    pub fn set_verified(&mut self, peer: &PeerId) -> Result<(), ContactError> {
        let c = self.list.iter_mut().find(|c| c.peer_id == *peer).ok_or(ContactError::NotFound)?;
        c.flags |= cflags::VERIFIED;
        Ok(())
    }

    /// Removes a contact and returns it (for [`Contacts::insert`], an undo).
    pub fn remove(&mut self, peer: &PeerId) -> Result<Contact, ContactError> {
        let i = self.list.iter().position(|c| c.peer_id == *peer).ok_or(ContactError::NotFound)?;
        Ok(self.list.remove(i))
    }

    /// Puts a removed contact back unchanged.
    pub fn insert(&mut self, c: Contact) -> Result<(), ContactError> {
        if self.get(&c.peer_id).is_some() {
            return Err(ContactError::Exists);
        }
        if self.list.len() >= MAX_CONTACTS {
            return Err(ContactError::Full);
        }
        self.list.push(c);
        Ok(())
    }

    /// Takes over what our other device knows (§7.7): contacts it has and we do not, if they were
    /// added after `since` (an older one was removed here), a verification, a missing Tor address
    /// or name, and the contact card that is valid for longer. Removes nothing. True if anything
    /// changed.
    pub fn merge(&mut self, other: &Self, since: u32) -> bool {
        let mut news = false;
        for o in &other.list {
            let Some(c) = self.list.iter_mut().find(|c| c.peer_id == o.peer_id) else {
                news |= o.added_at >= since && self.insert(*o).is_ok();
                continue;
            };
            let before = *c;
            c.flags |= o.flags & cflags::VERIFIED;
            if c.flags & cflags::HAS_ONION == 0 && o.flags & cflags::HAS_ONION != 0 {
                c.onion_pk = o.onion_pk;
                c.flags |= cflags::HAS_ONION;
            }
            if c.flags & cflags::HAS_SIGN == 0 && o.flags & cflags::HAS_SIGN != 0 {
                c.sign_pk = o.sign_pk;
                c.flags |= cflags::HAS_SIGN;
            }
            c.pq = c.pq.or(o.pq);
            // Connected from there: they know us, and the card's secret is used up.
            if c.flags & cflags::FROM_CARD != 0 && o.flags & cflags::FROM_CARD == 0 {
                c.flags &= !cflags::FROM_CARD;
                c.card_secret = [0; 16];
            }
            if c.nick_len == 0 {
                (c.nick, c.nick_len) = (o.nick, o.nick_len);
            }
            news |= before != *c;
        }
        if let Some(k) = other.card.filter(|k| self.card.is_none_or(|m| m.expires_at < k.expires_at)) {
            self.card = Some(k);
            news = true;
        }
        news
    }

    /// The key-file TLV area: CONTACTS and CARD (if any) followed by `others` (unknown
    /// sections, kept).
    pub fn to_tlv(&self, others: &[u8]) -> Vec<u8> {
        let mut out = Vec::new();
        if let Some(k) = self.card {
            out.push(TLV_CARD);
            out.extend_from_slice(&20u16.to_le_bytes());
            out.extend_from_slice(&k.secret);
            out.extend_from_slice(&k.expires_at.to_le_bytes());
        }
        if !self.list.is_empty() {
            let mut v = Vec::with_capacity(2 + self.list.len() * 134);
            v.extend_from_slice(&(self.list.len() as u16).to_le_bytes());
            for c in &self.list {
                c.encode(&mut v);
            }
            out.push(TLV_CONTACTS);
            out.extend_from_slice(&(v.len() as u16).to_le_bytes());
            out.extend_from_slice(&v);
        }
        let pins = self.list.iter().filter(|c| c.pq.is_some()).count();
        if pins > 0 {
            out.push(TLV_PINS);
            out.extend_from_slice(&((pins * 64) as u16).to_le_bytes());
            for c in &self.list {
                if let Some(q) = &c.pq {
                    out.extend_from_slice(&c.peer_id.0);
                    out.extend_from_slice(q);
                }
            }
        }
        out.extend_from_slice(others);
        out
    }

    /// Splits a key-file TLV area into the contacts and the other sections (kept verbatim).
    /// A malformed area is `None` (`E_KEYFILE_INVALID`).
    pub fn from_tlv(tlv: &[u8]) -> Option<(Self, Vec<u8>)> {
        let mut contacts = Self::new();
        let mut others = Vec::new();
        let mut pins: &[u8] = &[];
        let mut r = Rd::new(tlv);
        while r.remaining() > 0 {
            let t = r.u8()?;
            let len = r.u16()? as usize;
            let value = r.take(len)?;
            if t == TLV_CARD {
                let mut v = Rd::new(value);
                let card = OwnCard { secret: v.arr::<16>()?, expires_at: v.u32()? };
                if v.remaining() != 0 || contacts.card.is_some() {
                    return None;
                }
                contacts.card = Some(card);
                continue;
            }
            if t == TLV_PINS {
                if !len.is_multiple_of(64) || !pins.is_empty() {
                    return None;
                }
                pins = value;
                continue;
            }
            if t != TLV_CONTACTS {
                others.push(t);
                others.extend_from_slice(&(len as u16).to_le_bytes());
                others.extend_from_slice(value);
                continue;
            }
            let mut v = Rd::new(value);
            let n = v.u16()? as usize;
            if n > MAX_CONTACTS || !contacts.list.is_empty() {
                return None;
            }
            for _ in 0..n {
                let c = Contact::decode(&mut v)?;
                if contacts.get(&c.peer_id).is_some() {
                    return None;
                }
                contacts.list.push(c);
            }
            if v.remaining() != 0 {
                return None;
            }
        }
        // One of somebody no longer in the list (removed by an older version) is dropped.
        for p in pins.chunks_exact(64) {
            let (peer, pin) = p.split_first_chunk::<32>()?;
            contacts.set_pin(&PeerId(*peer), pin.try_into().ok()?);
        }
        Some((contacts, others))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Two devices of one person (§7.7).
    #[test]
    fn merge_from_our_other_device() {
        let key = |n: u8| PeerId([n; 32]);
        let (mut here, mut there) = (Contacts::new(), Contacts::new());
        for c in [&mut here, &mut there] {
            c.save(key(1), None, false, b"", 10).unwrap();
        }
        there.save(key(2), None, true, b"old", 20).unwrap();
        there.save(key(3), Some([9; 32]), true, b"new", 40).unwrap();
        there.save(key(1), None, true, b"Ann", 41).unwrap();
        there.set_onion(&key(1), [7; 32]).unwrap();
        assert!(here.merge(&there, 30));
        assert!(here.get(&key(2)).is_none(), "added before the last time: it was removed here");
        assert_eq!(here.get(&key(3)), there.get(&key(3)));
        let ann = here.get(&key(1)).unwrap();
        assert!(ann.verified() && ann.nick() == b"Ann" && ann.onion_pk == [7; 32]);
        assert!(!here.merge(&there, 30), "nothing new the second time");
        // What is known here is never taken back.
        there = Contacts::new();
        there.save(key(3), None, false, b"other", 40).unwrap();
        assert!(!here.merge(&there, 0) && here.get(&key(3)).unwrap().nick() == b"new");
        // The card that is valid for longer wins, so a card made on either device works on both.
        here.card = Some(OwnCard { secret: [1; 16], expires_at: 100 });
        there.card = Some(OwnCard { secret: [2; 16], expires_at: 200 });
        there.merge(&here, 0);
        assert!(here.merge(&there, 0));
        assert_eq!((here.card, there.card), (there.card, Some(OwnCard { secret: [2; 16], expires_at: 200 })));
    }

    /// Cards (§7.5): our card's secret and contacts added from cards survive the key file;
    /// a card contact loses its secret once it has connected.
    #[test]
    fn cards_in_the_key_file() {
        let mut c = Contacts::new();
        let (carol, dave) = (PeerId([7; 32]), PeerId([8; 32]));
        c.card = Some(OwnCard { secret: [5; 16], expires_at: 0 });
        c.add_from_card(carol, [9; 32], [6; 16], "Кэрол".as_bytes(), 50).unwrap();
        c.save(dave, None, true, b"Dave", 51).unwrap();
        c.add_from_card(dave, [4; 32], [3; 16], b"ignored", 52).unwrap();
        let d = *c.get(&dave).unwrap();
        assert!(d.verified() && d.nick() == b"Dave", "an existing contact keeps its state");
        assert!(d.flags & cflags::FROM_CARD != 0 && d.card_secret == [3; 16], "its next dial uses the card just added");
        assert_eq!(d.onion_pk, [4; 32], "but gains the onion key");
        let (back, kept) = Contacts::from_tlv(&c.to_tlv(&[])).unwrap();
        assert!(kept.is_empty());
        assert_eq!(back.card, c.card);
        assert_eq!(back.list(), c.list());
        let k = back.get(&carol).unwrap();
        assert!(!k.verified() && k.flags & cflags::FROM_CARD != 0 && k.card_secret == [6; 16] && k.onion_pk == [9; 32]);
        c.card_used(&carol);
        assert_eq!(c.get(&carol).unwrap().flags & cflags::FROM_CARD, 0);
        assert!(OwnCard { secret: [0; 16], expires_at: 10 }.live(10) && !OwnCard { secret: [0; 16], expires_at: 10 }.live(11));
        let mut two = c.to_tlv(&[]);
        two.extend_from_slice(&[TLV_CARD, 20, 0]);
        two.extend_from_slice(&[0; 20]);
        assert!(Contacts::from_tlv(&two).is_none(), "two cards");
    }

    #[test]
    fn save_verify_impersonation_roundtrip() {
        let mut c = Contacts::new();
        let (alice, bob, eve) = (PeerId([1; 32]), PeerId([2; 32]), PeerId([3; 32]));
        c.save(alice, Some([9; 32]), false, "Alice".as_bytes(), 100).unwrap();
        c.save(bob, None, true, b"Bob", 101).unwrap();
        assert!(!c.get(&alice).unwrap().verified());
        c.set_verified(&alice).unwrap();
        c.save(alice, None, false, b"Alice W", 200).unwrap();
        c.set_onion(&alice, [7; 32]).unwrap();
        assert_eq!(c.set_onion(&PeerId([0xee; 32]), [7; 32]), Err(ContactError::NotFound));
        let a = c.get(&alice).unwrap();
        assert!(a.verified(), "verified never turns off by a save");
        assert_eq!((a.nick(), a.sign_pk, a.added_at), (&b"Alice W"[..], [9; 32], 100));
        assert!(c.impersonated(b"bob", &eve).is_some(), "Eve calling herself Bob");
        assert!(c.impersonated(b"Bob", &bob).is_none(), "the real Bob");
        assert_eq!(c.save(eve, None, false, &[0xff], 1), Err(ContactError::BadNick));

        let others = [0x7fu8, 2, 0, 7, 7];
        let tlv = c.to_tlv(&others);
        let (back, kept) = Contacts::from_tlv(&tlv).unwrap();
        assert_eq!(back.list(), c.list());
        assert_eq!(kept, others, "unknown sections kept verbatim");
        assert!(Contacts::from_tlv(&tlv[..tlv.len() - 1]).is_none(), "truncated");
        c.remove(&bob).unwrap();
        assert_eq!(c.remove(&bob), Err(ContactError::NotFound));
    }

    #[test]
    fn sections() {
        let mut t = vec![0x7fu8, 1, 0, 9];
        assert!(set_section(&mut t, TLV_TOR_BRIDGES, b"snowflake x"));
        assert!(set_section(&mut t, TLV_FOLLOWS, b"[]"));
        assert_eq!(section(&t, TLV_TOR_BRIDGES), Some(&b"snowflake x"[..]));
        assert!(set_section(&mut t, TLV_TOR_BRIDGES, b"y"));
        assert_eq!((section(&t, TLV_TOR_BRIDGES), section(&t, 0x7f)), (Some(&b"y"[..]), Some(&[9u8][..])));
        assert!(set_section(&mut t, TLV_TOR_BRIDGES, b""));
        assert_eq!(section(&t, TLV_TOR_BRIDGES), None);
        assert_eq!(t[..4], [0x7f, 1, 0, 9], "other sections keep their order");
        assert!(!set_section(&mut t, TLV_FOLLOWS, &vec![0; 70_000]));
        let (_, kept) = Contacts::from_tlv(&Contacts::new().to_tlv(&t)).unwrap();
        assert_eq!(kept, t, "settings travel as other sections");
    }

    #[test]
    fn remove_and_undo() {
        let mut c = Contacts::new();
        let (a, b) = (PeerId([1; 32]), PeerId([2; 32]));
        c.save(a, Some([9; 32]), true, b"Alice", 7).unwrap();
        c.set_onion(&a, [5; 32]).unwrap();
        c.save(b, None, false, b"Bob", 8).unwrap();
        let before = *c.get(&a).unwrap();
        let gone = c.remove(&a).unwrap();
        assert!(gone == before && c.get(&a).is_none());
        c.insert(gone).unwrap();
        assert_eq!(c.get(&a), Some(&before), "verification, keys and dates included");
        assert_eq!(c.insert(gone), Err(ContactError::Exists));
        c.remove(&a).unwrap();
        for i in c.list().len()..MAX_CONTACTS {
            let mut id = [0xEE; 32];
            id[..2].copy_from_slice(&(i as u16).to_le_bytes());
            c.save(PeerId(id), None, false, b"x", 0).unwrap();
        }
        assert_eq!(c.insert(gone), Err(ContactError::Full));
    }

    #[test]
    fn capacity() {
        let mut c = Contacts::new();
        for i in 0..MAX_CONTACTS {
            let mut id = [0u8; 32];
            id[..2].copy_from_slice(&(i as u16).to_le_bytes());
            c.save(PeerId(id), Some([1; 32]), true, &[b'x'; 32], 0).unwrap();
        }
        assert_eq!(c.save(PeerId([0xff; 32]), None, false, b"", 0), Err(ContactError::Full));
        let tlv = c.to_tlv(&[]);
        assert!(tlv.len() <= u16::MAX as usize + 3, "fits one TLV");
        assert_eq!(Contacts::from_tlv(&tlv).unwrap().0.list().len(), MAX_CONTACTS);
    }

    /// §31: a proved key is kept across saves, stays the first one, and goes with its contact.
    #[test]
    fn pins() {
        let mut c = Contacts::new();
        let (a, b) = (PeerId([1; 32]), PeerId([2; 32]));
        for p in [a, b] {
            c.save(p, None, false, b"x", 1).unwrap();
        }
        assert!(c.set_pin(&a, [7; 32]) && !c.set_pin(&a, [8; 32]) && !c.set_pin(&PeerId([3; 32]), [7; 32]));
        let tlv = c.to_tlv(&[0x7f, 1, 0, 9]);
        let (back, others) = Contacts::from_tlv(&tlv).unwrap();
        assert_eq!((back.get(&a).unwrap().pq, back.get(&b).unwrap().pq), (Some([7; 32]), None));
        assert_eq!(others, [0x7f, 1, 0, 9]);
        c.remove(&a).unwrap();
        c.set_pin(&b, [9; 32]);
        let mut old = c.to_tlv(&[]);
        let n = old.len();
        old[n - 64] ^= 1; // a contact an older version removed
        assert_eq!(Contacts::from_tlv(&old).unwrap().0.get(&b).unwrap().pq, None);
        let mut mine = Contacts::new();
        mine.save(b, None, false, b"x", 1).unwrap();
        assert!(mine.merge(&c, 0), "from our other device");
        assert_eq!(mine.get(&b).unwrap().pq, Some([9; 32]));
    }
}
