// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright 2026 Anton (darkcite)
//! The owner-state block (G.5.1 `own`, B-M6): what the owner's moderation needs and nobody else
//! may read, carried inside the board so a reopen (or, in BD-7, another device) keeps every ban
//! and switch. Encrypted with the owner-state key (`HKDF(seed, "p2pchat/board-own/" ‖ index)`)
//! and padded to 4 KiB steps; others see only its padded size.
//!
//! `own = nonce(24) ‖ XChaCha20-Poly1305(key, AAD = "ephem-board-own-v1" ‖ board pk,
//!        u32 len ‖ dag-cbor {v, bans, approved, known, held, sw, efforts, filters, hold, helpers,
//!        reports} ‖ zero padding)`,
//! the nonce random for each seal (BC-13).
//!
//! **Known trips (BC-5):** a trip counts for trips-only once it has posted in two different
//! hours, so a burst of fresh keys does not qualify; when the list is full, keys that never
//! qualified go first, then qualified ones younger than a day, and regulars (a day or older)
//! last.

use crate::limits;
use crate::note;
use crate::pipeline::Efforts;
use crate::post::Signed;
use chacha20poly1305::aead::{AeadInPlace, KeyInit};
use chacha20poly1305::{Tag, XChaCha20Poly1305, XNonce};
use ephem_channel::cbor::{self, Value};
use ephem_pqsig::Pin;

pub const NONCE: usize = 24;
const TAG: usize = 16;
const STEP: usize = 4096;
const AAD: &[u8] = b"ephem-board-own-v1";
/// Banned keys and owner-approved trips.
pub const BANS: usize = 256;
pub const APPROVED: usize = 256;
/// Trip keys with an accepted post (the trips-only switch admits the qualified ones).
pub const KNOWN: usize = 512;
/// Distinct hours with a post before a trip qualifies, and the age of a regular.
pub const QUALIFY_HOURS: u8 = 2;
pub const REGULAR_H: u32 = 24;
/// Posts held for approval (pre-moderation).
pub const HELD: usize = 8;
/// Helpers: trips that may delete, lock and ban (BD-5b).
pub const HELPERS: usize = 8;
pub const HELPER_NAME: usize = 32;
/// Reported posts.
pub const REPORTS: usize = 64;

/// A reported post: how often, when last, and the last reason given.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Report {
    pub no: u64,
    pub count: u32,
    pub at: u64,
    pub why: String,
}

/// A trip the owner trusts to moderate, with the owner's name for it.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Helper {
    pub k: [u8; 32],
    pub name: String,
}

/// A post held for the owner's approval.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Held {
    pub s: Signed,
    pub sig: [u8; 64],
    /// When it arrived (Unix seconds).
    pub at: u64,
    /// The effort it paid (a full queue keeps the highest, BC-6).
    pub effort: u32,
}

/// A trip key the board saw post: first and last hour (Unix hours) and in how many hours.
#[derive(Copy, Clone, Debug, PartialEq, Eq)]
pub struct Known {
    pub k: [u8; 32],
    pub first: u32,
    pub last: u32,
    pub hours: u8,
    /// The post-quantum key that first proved it holds this trip (§31): from then on no other may
    /// use it.
    pub q: Option<Pin>,
}

impl Known {
    fn qualified(&self) -> bool {
        self.hours >= QUALIFY_HOURS
    }
}

/// The owner's switches (G.8, G.9.1).
#[derive(Copy, Clone, Debug, Default, PartialEq, Eq)]
pub struct Switches {
    pub paused: bool,
    pub threads_closed: bool,
    /// Only trip keys the board knows (or approved trips) may post.
    pub trips_only: bool,
    /// Only owner-approved trips may post.
    pub approved_only: bool,
    /// Every post is held until the owner approves it.
    pub premod: bool,
    /// The automatic panic mode switches to trips-only instead of closing new threads (R8).
    pub panic_trips: bool,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Own {
    pub bans: Vec<[u8; 32]>,
    pub approved: Vec<[u8; 32]>,
    pub known: Vec<Known>,
    pub held: Vec<Held>,
    pub sw: Switches,
    pub efforts: Efforts,
    /// Word filters, folded ([`crate::note::filters`]); `hold`: a match waits for approval
    /// instead of being refused.
    pub filters: Vec<String>,
    pub hold: bool,
    pub helpers: Vec<Helper>,
    pub reports: Vec<Report>,
}

impl Default for Own {
    fn default() -> Self {
        Own { bans: Vec::new(), approved: Vec::new(), known: Vec::new(), held: Vec::new(), sw: Switches::default(), efforts: Efforts::DEFAULT, filters: Vec::new(), hold: false, helpers: Vec::new(), reports: Vec::new() }
    }
}

fn keys(v: &[[u8; 32]]) -> Value {
    Value::Array(v.iter().map(|k| Value::Bytes(k.to_vec())).collect())
}

fn read_keys(v: &Value, k: &str, max: usize) -> Option<Vec<[u8; 32]>> {
    let a = v.get(k)?.array()?;
    if a.len() > max {
        return None;
    }
    a.iter().map(|x| x.bytes().and_then(|b| b.try_into().ok())).collect()
}

impl Own {
    /// Whether trip key `k` may post under trips-only.
    pub fn trip_ok(&self, k: &[u8; 32]) -> bool {
        self.approved.contains(k) || self.known.iter().any(|x| x.k == *k && x.qualified())
    }

    /// Whether the board has seen trip `k` post (qualified or not).
    pub fn knows(&self, k: &[u8; 32]) -> bool {
        self.known.iter().any(|x| x.k == *k)
    }

    /// Whether a request signed by trip `k`, and proved by `q`, is its owner's: the first proof
    /// binds the trip to that key.
    pub fn is_owner(&self, k: &[u8; 32], q: Option<&Pin>) -> bool {
        self.known.iter().find(|x| x.k == *k).and_then(|x| x.q.as_ref()).is_none_or(|bound| q == Some(bound))
    }

    /// Remembers a trip key that posted at `now_s`, and the post-quantum key that proved it.
    pub fn saw_trip(&mut self, k: &[u8; 32], q: Option<Pin>, now_s: u64) {
        let hour = (now_s / 3600) as u32;
        if let Some(x) = self.known.iter_mut().find(|x| x.k == *k) {
            x.q = x.q.or(q);
            if x.last != hour {
                (x.last, x.hours) = (hour, x.hours.saturating_add(1));
            }
            return;
        }
        if self.known.len() == KNOWN {
            // Never qualified, then young, then regulars; the least recently seen of the first
            // group that has one. A helper's or approved trip goes last of all: with it would go
            // the key it is bound to.
            let trusted = |x: &Known| self.is_helper(&x.k) || self.approved.contains(&x.k);
            let rank = |x: &Known| (trusted(x), u8::from(x.qualified()) + u8::from(x.qualified() && hour.saturating_sub(x.first) >= REGULAR_H), x.last);
            let (i, _) = self.known.iter().enumerate().min_by_key(|(_, x)| rank(x)).expect("a full list");
            self.known.swap_remove(i);
        }
        self.known.push(Known { k: *k, first: hour, last: hour, hours: 1, q });
    }

    /// Notes a report of post `no`. A full list drops the post reported least, then longest ago.
    pub fn report(&mut self, no: u64, why: &str, now_s: u64) {
        if let Some(r) = self.reports.iter_mut().find(|r| r.no == no) {
            (r.count, r.at) = (r.count.saturating_add(1), now_s);
            if !why.is_empty() {
                why.clone_into(&mut r.why);
            }
            return;
        }
        if self.reports.len() == REPORTS {
            let (i, _) = self.reports.iter().enumerate().min_by_key(|(_, r)| (r.count, r.at)).expect("a full list");
            self.reports.remove(i);
        }
        self.reports.push(Report { no, count: 1, at: now_s, why: why.to_owned() });
    }

    pub fn is_helper(&self, k: &[u8; 32]) -> bool {
        self.helpers.iter().any(|h| h.k == *k)
    }

    pub fn encode(&self) -> Vec<u8> {
        self.encode_with(self.reports.len())
    }

    /// With the last `reports` reports only.
    fn encode_with(&self, reports: usize) -> Vec<u8> {
        let sw = &self.sw;
        cbor::map(vec![
            ("v", Value::Uint(1)),
            ("bans", keys(&self.bans)),
            ("approved", keys(&self.approved)),
            ("known", Value::Array(self.known.iter().map(|x| Value::Array(vec![Value::Bytes(x.k.to_vec()), Value::Uint(u64::from(x.first)), Value::Uint(u64::from(x.last)), Value::Uint(u64::from(x.hours)), x.q.map_or(Value::Null, |q| Value::Bytes(q.to_vec()))])).collect())),
            (
                "held",
                Value::Array(
                    self.held
                        .iter()
                        .map(|h| cbor::map(vec![("s", h.s.to_value()), ("sig", Value::Bytes(h.sig.to_vec())), ("at", Value::Uint(h.at)), ("effort", Value::Uint(u64::from(h.effort)))]))
                        .collect(),
                ),
            ),
            (
                "sw",
                cbor::map(vec![
                    ("paused", Value::Bool(sw.paused)),
                    ("threads_closed", Value::Bool(sw.threads_closed)),
                    ("trips_only", Value::Bool(sw.trips_only)),
                    ("approved_only", Value::Bool(sw.approved_only)),
                    ("premod", Value::Bool(sw.premod)),
                    ("panic_trips", Value::Bool(sw.panic_trips)),
                ]),
            ),
            ("efforts", cbor::map(vec![("reply", Value::Uint(u64::from(self.efforts.reply))), ("thread", Value::Uint(u64::from(self.efforts.thread)))])),
            ("filters", Value::Array(self.filters.iter().map(|f| Value::Text(f.clone())).collect())),
            ("hold", Value::Bool(self.hold)),
            ("helpers", Value::Array(self.helpers.iter().map(|h| Value::Array(vec![Value::Bytes(h.k.to_vec()), Value::Text(h.name.clone())])).collect())),
            (
                "reports",
                Value::Array(
                    self.reports[self.reports.len() - reports..].iter().map(|r| Value::Array(vec![Value::Uint(r.no), Value::Uint(u64::from(r.count)), Value::Uint(r.at), Value::Text(r.why.clone())])).collect(),
                ),
            ),
        ])
        .encode()
    }

    pub fn decode(b: &[u8]) -> Option<Self> {
        let v = Value::decode(b)?;
        if v.get("v")?.uint()? != 1 {
            return None;
        }
        let known_v = v.get("known")?.array()?;
        if known_v.len() > KNOWN {
            return None;
        }
        let u32_of = |x: &Value| x.uint().and_then(|n| u32::try_from(n).ok());
        let known = known_v
            .iter()
            .map(|x| match x {
                // Before BC-5: a bare key, kept as a qualified regular.
                Value::Bytes(b) => Some(Known { k: b.as_slice().try_into().ok()?, first: 0, last: 0, hours: QUALIFY_HOURS, q: None }),
                // Four fields before §31.
                Value::Array(a) if a.len() == 4 || a.len() == 5 => {
                    let q = match a.get(4) {
                        None | Some(Value::Null) => None,
                        Some(q) => Some(q.bytes()?.try_into().ok()?),
                    };
                    Some(Known { k: a[0].bytes()?.try_into().ok()?, first: u32_of(&a[1])?, last: u32_of(&a[2])?, hours: u8::try_from(a[3].uint()?).ok()?, q })
                }
                _ => None,
            })
            .collect::<Option<Vec<_>>>()?;
        let held_v = v.get("held")?.array()?;
        if held_v.len() > HELD {
            return None;
        }
        let held = held_v
            .iter()
            .map(|h| {
                let s = Signed::from_value(h.get("s")?).ok()?;
                let effort = h.get("effort").map_or(Some(0), |e| e.uint().and_then(|e| u32::try_from(e).ok()))?;
                Some(Held { s, sig: h.get("sig")?.bytes()?.try_into().ok()?, at: h.get("at")?.uint()?, effort })
            })
            .collect::<Option<Vec<_>>>()?;
        let sw = v.get("sw")?;
        let f = |k: &str| sw.get(k).and_then(Value::boolean);
        let e = v.get("efforts")?;
        let u = |k: &str| e.get(k).and_then(Value::uint).and_then(|x| u32::try_from(x).ok()).filter(|x| *x > 0);
        // Since BD-5b; absent in older blocks.
        let list = |k: &str, max: usize| v.get(k).map_or(Some(&[][..]), |a| a.array().filter(|a| a.len() <= max));
        let filters = list("filters", note::FILTERS)?.iter().map(|f| f.text().filter(|t| t.len() <= note::FILTER_LEN).map(str::to_owned)).collect::<Option<_>>()?;
        let helpers = list("helpers", HELPERS)?
            .iter()
            .map(|h| match h.array()? {
                [k, name] => Some(Helper { k: k.bytes()?.try_into().ok()?, name: name.text().filter(|t| t.len() <= HELPER_NAME)?.to_owned() }),
                _ => None,
            })
            .collect::<Option<_>>()?;
        let reports = list("reports", REPORTS)?
            .iter()
            .map(|r| match r.array()? {
                [no, count, at, why] => Some(Report { no: no.uint()?, count: u32_of(count)?, at: at.uint()?, why: why.text().filter(|t| t.len() <= note::WHY)?.to_owned() }),
                _ => None,
            })
            .collect::<Option<_>>()?;
        Some(Own {
            filters,
            hold: v.get("hold").and_then(Value::boolean).unwrap_or(false),
            helpers,
            reports,
            bans: read_keys(&v, "bans", BANS)?,
            approved: read_keys(&v, "approved", APPROVED)?,
            known,
            held,
            sw: Switches { paused: f("paused")?, threads_closed: f("threads_closed")?, trips_only: f("trips_only")?, approved_only: f("approved_only")?, premod: f("premod")?, panic_trips: f("panic_trips")? },
            efforts: Efforts { reply: u("reply")?, thread: u("thread")? },
        })
    }

    /// The sealed block for board key `pk`, with a fresh `nonce`; `None` if it would exceed
    /// [`limits::OWN`]. The caps above keep it under; only when every list is full, the oldest
    /// reports are left out.
    pub fn seal(&self, key: &[u8; 32], pk: &[u8; 32], nonce: &[u8; NONCE]) -> Option<Vec<u8>> {
        let size = |body: &[u8]| (NONCE + TAG + 4 + body.len()).div_ceil(STEP) * STEP;
        let mut reports = self.reports.len();
        let mut body = self.encode();
        while size(&body) > limits::OWN {
            if reports == 0 {
                return None;
            }
            reports /= 2;
            body = self.encode_with(reports);
        }
        let total = size(&body);
        let mut out = Vec::with_capacity(total);
        out.extend_from_slice(nonce);
        out.extend_from_slice(&(body.len() as u32).to_le_bytes());
        out.extend_from_slice(&body);
        out.resize(total - TAG, 0);
        let mut aad = [0u8; AAD.len() + 32];
        aad[..AAD.len()].copy_from_slice(AAD);
        aad[AAD.len()..].copy_from_slice(pk);
        let tag = XChaCha20Poly1305::new(key.into()).encrypt_in_place_detached(XNonce::from_slice(nonce), &aad, &mut out[NONCE..]).ok()?;
        out.extend_from_slice(&tag);
        Some(out)
    }

    pub fn open(key: &[u8; 32], pk: &[u8; 32], sealed: &[u8]) -> Option<Self> {
        if sealed.len() < NONCE + TAG + 4 || sealed.len() > limits::OWN || !sealed.len().is_multiple_of(STEP) {
            return None;
        }
        let (nonce, rest) = sealed.split_at(NONCE);
        let (ct, tag) = rest.split_at(rest.len() - TAG);
        let mut buf = ct.to_vec();
        let mut aad = [0u8; AAD.len() + 32];
        aad[..AAD.len()].copy_from_slice(AAD);
        aad[AAD.len()..].copy_from_slice(pk);
        XChaCha20Poly1305::new(key.into()).decrypt_in_place_detached(XNonce::from_slice(nonce), &aad, &mut buf, Tag::from_slice(tag)).ok()?;
        let len = u32::from_le_bytes(buf[..4].try_into().ok()?) as usize;
        Self::decode(buf.get(4..4 + len)?)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// BC-5: a burst of fresh trips neither qualifies nor pushes the regulars out.
    #[test]
    fn trips_qualify_slowly_and_regulars_stay() {
        let mut o = Own::default();
        let t0 = 1_790_000_000;
        let regular = [7u8; 32];
        o.saw_trip(&regular, None, t0);
        assert!(!o.trip_ok(&regular), "one hour is not enough");
        o.saw_trip(&regular, None, t0 + 3600);
        assert!(o.trip_ok(&regular));
        let later = t0 + 2 * 24 * 3600;
        for i in 0..KNOWN as u32 + 100 {
            let mut k = [0u8; 32];
            k[..4].copy_from_slice(&i.to_le_bytes());
            o.saw_trip(&k, None, later);
            assert!(!o.trip_ok(&k), "a burst of new trips");
        }
        assert!(o.trip_ok(&regular), "the regular is still known");
    }

    /// The first proof binds a trip; a helper's binding survives a flood of new trips.
    #[test]
    fn a_trip_belongs_to_the_first_key_that_proves_it() {
        let mut o = Own::default();
        let (k, t0) = ([7u8; 32], 1_790_000_000);
        assert!(o.is_owner(&k, None) && o.is_owner(&k, Some(&[1; 32])), "unknown");
        o.saw_trip(&k, None, t0);
        assert!(o.is_owner(&k, None), "never proved: an app before the proofs");
        o.saw_trip(&k, Some([1; 32]), t0);
        o.saw_trip(&k, Some([2; 32]), t0);
        assert!(o.is_owner(&k, Some(&[1; 32])));
        assert!(!o.is_owner(&k, Some(&[2; 32])) && !o.is_owner(&k, None));
        o.helpers.push(Helper { k, name: String::new() });
        for i in 0..KNOWN as u32 + 100 {
            let mut x = [0u8; 32];
            x[..4].copy_from_slice(&i.to_le_bytes());
            o.saw_trip(&x, None, t0 + 48 * 3600);
        }
        assert!(!o.is_owner(&k, None), "still bound");
    }

    fn sample() -> Own {
        let mut o = Own::default();
        o.bans.push([1; 32]);
        o.approved.push([2; 32]);
        o.saw_trip(&[3; 32], Some([13; 32]), 1_790_000_000);
        o.sw.premod = true;
        o.efforts = Efforts { reply: 9, thread: 99 };
        let s = Signed { b: "k51x".into(), t: 4, k: [5; 32], n: [6; 16], sub: String::new(), body: "held".into(), sage: false, e: 7, trip: true };
        o.held.push(Held { s, sig: [8; 64], at: 1_790_000_000, effort: 700 });
        o
    }

    #[test]
    fn seal_and_open() {
        let o = sample();
        let sealed = o.seal(&[9; 32], &[10; 32], &[11; NONCE]).unwrap();
        assert_eq!(sealed.len() % STEP, 0, "padded to 4 KiB steps");
        assert_eq!(Own::open(&[9; 32], &[10; 32], &sealed), Some(o));
        assert_eq!(Own::open(&[8; 32], &[10; 32], &sealed), None, "another key");
        assert_eq!(Own::open(&[9; 32], &[12; 32], &sealed), None, "another board");
        assert_eq!(Own::default().seal(&[9; 32], &[10; 32], &[0; NONCE]).unwrap().len(), sealed.len(), "the size says nothing about a small state");
    }

    #[test]
    fn full_state_fits() {
        let mut o = sample();
        o.bans = vec![[1; 32]; BANS];
        o.approved = vec![[2; 32]; APPROVED];
        for i in 0..KNOWN + 10 {
            o.saw_trip(&[(i % 251) as u8, (i / 251) as u8, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0], Some([9; 32]), u64::MAX / 2);
        }
        assert_eq!(o.known.len(), KNOWN);
        let h = o.held[0].clone();
        o.held = vec![Held { s: Signed { body: "x".repeat(limits::BODY), ..h.s }, ..h }; HELD];
        o.filters = vec!["f".repeat(note::FILTER_LEN); note::FILTERS];
        o.helpers = vec![Helper { k: [4; 32], name: "n".repeat(HELPER_NAME) }; HELPERS];
        for no in 0..REPORTS as u64 + 5 {
            o.report(no, &"w".repeat(note::WHY), 1_790_000_000 + no);
        }
        assert_eq!(o.reports.len(), REPORTS);
        let sealed = o.seal(&[9; 32], &[10; 32], &[11; NONCE]).expect("within the cap");
        let back = Own::open(&[9; 32], &[10; 32], &sealed).unwrap();
        assert!(o.reports.ends_with(&back.reports), "the newest reports that fit");
        assert_eq!(Own { reports: o.reports.clone(), ..back }, o);
    }
}
