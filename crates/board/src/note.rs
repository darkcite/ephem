// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright 2026 Anton (darkcite)
//! What is submitted about a post that exists (G.9): a reader's report, a helper's action, the
//! poster's own deletion. The body of kinds 3–5, `{b, no, act, why, k, n, e}` in dag-cbor, signed
//! under the prefix of its kind, so that none passes for another or for a post.
//!
//! And the owner's word filters, which look at posts before they are published.

use crate::BoardError;
use crate::post::{ACT, REPORT, SELF_DELETE, domain};
use crate::submit::kind;
use ed25519_dalek::{Signature, Signer, SigningKey, Verifier, VerifyingKey};
use ephem_channel::cbor::{self, Value};

/// The longest reason (bytes).
pub const WHY: usize = 200;
/// Word filters: how many, and how long (bytes).
pub const FILTERS: usize = 32;
pub const FILTER_LEN: usize = 48;

/// What a helper may do (`Note::act`); reports and own deletions carry [`NONE`].
pub mod act {
    pub const NONE: u8 = 0;
    pub const DELETE: u8 = 1;
    pub const LOCK: u8 = 2;
    pub const UNLOCK: u8 = 3;
    pub const BAN: u8 = 4;
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Note {
    /// The board's name.
    pub b: String,
    /// The post it is about.
    pub no: u64,
    pub act: u8,
    pub why: String,
    /// Who signs: a fresh key (report), a helper's trip key, or the post's own key.
    pub k: [u8; 32],
    pub n: [u8; 16],
    pub e: u32,
}

/// The signing prefix of `k`; `None` for the kinds that are posts.
fn prefix(k: u8) -> Option<&'static [u8]> {
    match k {
        kind::SELF_DELETE => Some(SELF_DELETE),
        kind::REPORT => Some(REPORT),
        kind::ACTION => Some(ACT),
        _ => None,
    }
}

impl Note {
    pub fn to_value(&self) -> Value {
        cbor::map(vec![
            ("b", Value::Text(self.b.clone())),
            ("no", Value::Uint(self.no)),
            ("act", Value::Uint(u64::from(self.act))),
            ("why", Value::Text(self.why.clone())),
            ("k", Value::Bytes(self.k.to_vec())),
            ("n", Value::Bytes(self.n.to_vec())),
            ("e", Value::Uint(u64::from(self.e))),
        ])
    }

    /// Strict, as a post's: every field with its type, the limits kept, nothing else.
    pub fn from_value(v: &Value) -> Option<Self> {
        let Value::Map(m) = v else { return None };
        if m.len() != 7 {
            return None;
        }
        let n = Note {
            b: v.get("b")?.text()?.to_owned(),
            no: v.get("no")?.uint()?,
            act: u8::try_from(v.get("act")?.uint()?).ok().filter(|a| *a <= act::BAN)?,
            why: v.get("why")?.text()?.to_owned(),
            k: v.get("k")?.bytes()?.try_into().ok()?,
            n: v.get("n")?.bytes()?.try_into().ok()?,
            e: u32::try_from(v.get("e")?.uint()?).ok()?,
        };
        n.check().ok().map(|()| n)
    }

    pub fn check(&self) -> Result<(), BoardError> {
        if self.why.len() > WHY {
            return Err(BoardError::TooLong);
        }
        if ephem_proto::text::line_ok(&self.why) { Ok(()) } else { Err(BoardError::Invalid) }
    }

    /// Signs as submission kind `k`.
    pub fn sign(&self, k: u8, key: &SigningKey) -> Result<[u8; 64], BoardError> {
        Ok(key.sign(&domain(prefix(k).ok_or(BoardError::Invalid)?, &self.to_value())).to_bytes())
    }

    pub fn verify(&self, k: u8, sig: &[u8; 64]) -> bool {
        let Some(p) = prefix(k) else { return false };
        VerifyingKey::from_bytes(&self.k).is_ok_and(|key| key.verify(&domain(p, &self.to_value()), &Signature::from_bytes(sig)).is_ok())
    }
}

/// `s` as filters compare it, appended to `out`: lower case, every run of white space one space.
fn fold(s: &str, out: &mut String) {
    for c in s.chars() {
        if c.is_whitespace() {
            if !out.is_empty() && !out.ends_with(' ') {
                out.push(' ');
            }
        } else {
            out.extend(c.to_lowercase());
        }
    }
}

/// The owner's list as it is kept: folded, without empty lines and repetitions.
pub fn filters(lines: &str) -> Result<Vec<String>, BoardError> {
    let mut out: Vec<String> = Vec::new();
    for l in lines.lines() {
        let mut f = String::new();
        fold(l.trim(), &mut f);
        if f.is_empty() || out.contains(&f) {
            continue;
        }
        if f.len() > FILTER_LEN || out.len() == FILTERS {
            return Err(BoardError::TooLong);
        }
        out.push(f);
    }
    Ok(out)
}

/// Whether a post with this subject and body holds one of `filters`. `buf` is reused.
pub fn filtered(filters: &[String], sub: &str, body: &str, buf: &mut String) -> bool {
    if filters.is_empty() {
        return false;
    }
    buf.clear();
    fold(sub, buf);
    fold(" ", buf);
    fold(body, buf);
    filters.iter().any(|f| buf.contains(f.as_str()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_note_counts_for_its_kind_only() {
        let key = SigningKey::from_bytes(&[3; 32]);
        let n = Note { b: "k51x".into(), no: 7, act: act::DELETE, why: "spam".into(), k: key.verifying_key().to_bytes(), n: [1; 16], e: 9 };
        let sig = n.sign(kind::ACTION, &key).unwrap();
        assert!(n.verify(kind::ACTION, &sig));
        assert!(!n.verify(kind::REPORT, &sig) && !n.verify(kind::SELF_DELETE, &sig));
        assert!(n.sign(kind::REPLY, &key).is_err());
        assert!(!Note { no: 8, ..n.clone() }.verify(kind::ACTION, &sig));
        assert_eq!(Note::from_value(&n.to_value()), Some(n.clone()));
        assert_eq!(Note::from_value(&Note { why: "x".repeat(WHY + 1), ..n.clone() }.to_value()), None);
        assert_eq!(Note::from_value(&Note { why: "a\u{202e}b".into(), ..n.clone() }.to_value()), None, "a reason that reads backwards");
        assert_eq!(Note::from_value(&Note { act: 5, ..n }.to_value()), None);
    }

    #[test]
    fn filters_ignore_case_and_line_breaks() {
        let f = filters("Buy  Now\n\n  casino \nbuy now\nПривет").unwrap();
        assert_eq!(f, ["buy now", "casino", "привет"]);
        let mut b = String::new();
        assert!(filtered(&f, "", "Please BUY\nNOW!", &mut b));
        assert!(filtered(&f, "Casino", "", &mut b));
        assert!(filtered(&f, "", "ПРИВЕТ", &mut b));
        assert!(filtered(&f, "buy", "now", &mut b), "subject and body are one text");
        assert!(!filtered(&f, "", "goodbye nowhere", &mut b));
        assert!(!filtered(&[], "", "casino", &mut b));
        assert!(filters(&"x".repeat(FILTER_LEN + 1)).is_err());
        assert!(filters(&(0..=FILTERS).map(|i| format!("word{i}\n")).collect::<String>()).is_err());
    }
}
