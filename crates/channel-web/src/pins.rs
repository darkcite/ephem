// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright 2026 Anton (darkcite)
//! The owners' post-quantum keys this tab knows (§31), by channel or board name. Every read,
//! mirror and takeover asks this one table. The page fills it from the followed channels, the
//! mirrored boards and the links it opens; the vault fills in the owner's own; and the first
//! verified record fills in the rest, as long as the tab lives.

use ephem_channel::Cid;
use ephem_channel::cid::{base32, unbase32};
use ephem_pqsig::Pin;

struct Known {
    name: Cid,
    pin: Pin,
    /// A record signed with it was seen, or the owner is this identity. Until then it is only what
    /// a link says, and another link may say otherwise.
    proved: bool,
}

#[derive(Default)]
pub(crate) struct Pins(Vec<Known>);

impl Pins {
    pub fn get(&self, name: &Cid) -> Option<Pin> {
        self.0.iter().find(|k| k.name == *name).map(|k| k.pin)
    }

    /// `name` is known by `pin`. False: it is proved to have another one.
    pub fn set(&mut self, name: &Cid, pin: Pin, proved: bool) -> bool {
        match self.0.iter_mut().find(|k| k.name == *name) {
            Some(k) if k.proved => k.pin == pin,
            Some(k) => {
                (k.pin, k.proved) = (pin, proved);
                true
            }
            None => {
                self.0.push(Known { name: name.clone(), pin, proved });
                true
            }
        }
    }

    /// A verified record of `name` was signed with `pq` (none: an older app's).
    pub fn saw(&mut self, name: &Cid, pq: Option<Pin>) {
        if let Some(pq) = pq {
            self.set(name, pq, true);
        }
    }
}

/// A pin as links and the page have it: 52 characters of base32, or "" for none.
pub(crate) fn text(pin: Option<Pin>) -> String {
    pin.map(|p| base32(&p)).unwrap_or_default()
}

pub(crate) fn parse(s: &str) -> Option<Pin> {
    unbase32(s)?.try_into().ok()
}
