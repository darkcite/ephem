// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright 2026 Anton (darkcite)
//! What two contacts leave for each other at public relays, for the page: letters (§34) and calls
//! without a code (§35). Every chain key comes in a buffer of the page's, which is wiped.

use crate::App;
use ephem_mail as mail;
use wasm_bindgen::prelude::*;

/// `[id, event, k of the next one]`; `undefined` for a bad key or a text that is too long.
fn written(k: &mail::Chain, e: Option<mail::Event>) -> Option<js_sys::Array> {
    let e = e?;
    Some(js_sys::Array::of3(&e.id.into(), &e.json.into(), &js_sys::Uint8Array::from(&mail::advance(k, 1)[..]).into()))
}

fn nonce() -> [u8; mail::NONCE] {
    let mut n = [0; mail::NONCE];
    ephem_crypto::random(&mut n);
    n
}

#[wasm_bindgen]
impl App {
    /// Seals `text` as the letter at chain key `k`. `replaces`: the number of the first letter of
    /// the same message, or -1. `created_at`: what relays see.
    pub fn mail_write(&self, k: &mut [u8], text: &str, at: u32, replaces: i32, created_at: f64) -> Option<js_sys::Array> {
        let k = mail::take(k, 0)?;
        let letter = mail::Letter { at, replaces: u32::try_from(replaces).ok(), text: text.to_owned() };
        written(&k, mail::write(&k, &letter, created_at as u64, &nonce()))
    }

    /// Seals `text` as the call (or the answer to one) at chain key `k`.
    pub fn ring_write(&self, k: &mut [u8], text: &str, created_at: f64) -> Option<js_sys::Array> {
        let k = mail::take(k, 0)?;
        written(&k, mail::ring(&k, text, created_at as u64, &nonce()))
    }

    /// The key the answer to the call at chain key `k` is sealed with.
    pub fn ring_reply(&self, k: &mut [u8]) -> Option<Vec<u8>> {
        Some(mail::reply(&*mail::take(k, 0)?).to_vec())
    }

    /// The names (hex keys, comma-separated) under which the next `count` events from chain key `k`
    /// are published.
    pub fn mail_names(&self, k: &mut [u8], count: u32) -> Option<String> {
        let mut k = mail::take(k, 0)?;
        let mut names = Vec::with_capacity(count as usize);
        for _ in 0..count {
            names.push(mail::name(&k)?);
            k = mail::advance(&k, 1);
        }
        Some(names.join(","))
    }

    /// Opens what was sealed `steps` after chain key `k`: `[at, replaces or -1, text]`, or
    /// `undefined` if `content` is not that.
    pub fn mail_open(&self, k: &mut [u8], steps: u32, content: &str) -> Option<js_sys::Array> {
        let l = mail::open(&*mail::take(k, steps)?, content)?;
        Some(js_sys::Array::of3(&l.at.into(), &l.replaces.map_or(-1.0, f64::from).into(), &l.text.into()))
    }

    /// The chain key `steps` after `k`.
    pub fn mail_advance(&self, k: &mut [u8], steps: u32) -> Option<Vec<u8>> {
        Some(mail::take(k, steps)?.to_vec())
    }

    /// The event that has relays delete letter `id`, `steps` after chain key `k`.
    pub fn mail_delete(&self, k: &mut [u8], steps: u32, id: &str, created_at: f64) -> Option<String> {
        mail::delete(&*mail::take(k, steps)?, id, created_at as u64).map(|e| e.json)
    }
}
