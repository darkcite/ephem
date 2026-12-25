// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright 2026 Anton (darkcite)
//! Announcements for searching (docs/P2P-CHAT.md §36): what one says is signed by the channel or
//! board it is about, for the one Nostr key it is published under. So nobody can announce somebody
//! else's channel under words of their own, or publish a copy the owner cannot take back.
//!
//! `content` = base64url(signature 64 ‖ the channel's Ed25519 key 32 ‖ text), and the text is four
//! lines: when it was written, link, title, description.

use crate::{State, err, pkarr};
use ed25519_dalek::{Signature, Signer, SigningKey, VerifyingKey};
use ephem_channel::cid::Cid;
use ephem_mail::notice as nostr;
use ephem_proto::b64url;
use wasm_bindgen::prelude::*;

const DOMAIN: &[u8] = b"ephem/notice/1";
const LINES: usize = 4;
/// A link with nine addresses is 700 bytes, a title 128, a description 200 characters.
const MAX_TEXT: usize = 2048;
const HEAD: usize = 64 + 32;
const MAX_CONTENT: usize = (HEAD + MAX_TEXT).div_ceil(3) * 4;

fn message(author: &[u8; 32], text: &str) -> Vec<u8> {
    [DOMAIN, author, text.as_bytes()].concat()
}

fn valid(text: &str) -> bool {
    // The description may hold joiners and marks, as a channel's own may: emoji and some scripts need them.
    let ok = |(i, line)| if i == LINES - 1 { ephem_proto::text::body_ok(line) } else { ephem_proto::text::line_ok(line) };
    text.len() <= MAX_TEXT && text.split('\n').count() == LINES && text.split('\n').enumerate().all(ok)
}

/// An announcement whose proof of work is being computed.
#[wasm_bindgen]
pub struct Notice(nostr::Work);

#[wasm_bindgen]
impl Notice {
    /// Tries `tries` more times; the event for the relays once it is done.
    pub fn go(&mut self, tries: u32) -> Option<String> {
        self.0.go(tries).map(|e| e.json)
    }
}

pub fn write(st: &State, name: &str, text: &str, created_at: u64) -> Result<Option<Notice>, JsValue> {
    if !valid(text) {
        return Err(err("this title or description cannot be announced"));
    }
    let Some((mut seed, ..)) = Cid::parse(name).and_then(|n| pkarr::owned(st, &n)) else { return Ok(None) };
    let work = nostr::author(&seed).and_then(|author| {
        let key = SigningKey::from_bytes(&seed);
        let mut raw = Vec::with_capacity(HEAD + text.len());
        raw.extend_from_slice(&key.sign(&message(&author, text)).to_bytes());
        raw.extend_from_slice(key.verifying_key().as_bytes());
        raw.extend_from_slice(text.as_bytes());
        let mut out = [0u8; MAX_CONTENT];
        let n = b64url::encode(&raw, &mut out).ok()?;
        nostr::Work::new(&seed, core::str::from_utf8(&out[..n]).ok()?.to_owned(), created_at)
    });
    seed.fill(0);
    Ok(work.map(Notice))
}

pub fn read(author: &str, content: &str) -> Option<String> {
    let mut key = [0u8; 32];
    if author.len() != 64 || !author.is_ascii() {
        return None;
    }
    for (i, b) in key.iter_mut().enumerate() {
        *b = u8::from_str_radix(&author[2 * i..2 * i + 2], 16).ok()?;
    }
    if content.len() > MAX_CONTENT {
        return None;
    }
    let mut raw = [0u8; MAX_CONTENT];
    let n = b64url::decode(content.as_bytes(), &mut raw).ok()?;
    let (sig, rest) = raw[..n].split_first_chunk::<64>()?;
    let (channel, text) = rest.split_first_chunk::<32>()?;
    let text = core::str::from_utf8(text).ok()?;
    if !valid(text) {
        return None;
    }
    VerifyingKey::from_bytes(channel).ok()?.verify_strict(&message(&key, text), &Signature::from_bytes(sig)).ok()?;
    Some(format!("{}\n{text}", Cid::ipns_name(channel).to_text()))
}
