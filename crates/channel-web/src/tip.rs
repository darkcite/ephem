// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright 2026 Anton (darkcite)
//! Private messages to a channel's owner (§40): the owner's desk behind the channel's onion
//! service, and the writer's talk. The protocol is `ephem-tip`; here it meets Tor and the page.

use crate::{ChannelApp, FETCH_TIMEOUT_MS, PORT, err, json, list, now_s, text_check, with_timeout};
use ephem_channel::cid::Cid;
use ephem_channel::gateway;
use ephem_tip::{Desk, MAX_REQUEST, MAX_RESPONSE, POW_KIND, Refusal, Work, Writer};
use ephem_tor::web::{Circuits, Tor};
use futures::{AsyncWriteExt};
use std::cell::RefCell;
use std::fmt::Write as _;
use std::rc::Rc;
use wasm_bindgen::prelude::*;

const PATH: &str = "/tip";
const CT: &str = "application/octet-stream";

/// A desk per own channel; it outlives the channel's versions.
pub(crate) type Desks = Vec<(Cid, Rc<RefCell<Desk>>)>;

// ---- the owner's side ---------------------------------------------------------------------------

/// The length of the body, if `head` is for the desk: 0 for a GET.
pub(crate) fn wanted(head: &[u8]) -> Option<usize> {
    let head = std::str::from_utf8(head).ok()?;
    let mut lines = head.split("\r\n");
    let mut first = lines.next()?.split(' ');
    let (method, path) = (first.next()?, first.next()?);
    if path != PATH {
        return None;
    }
    match method {
        "GET" => Some(0),
        "POST" => lines.find_map(|l| l.split_once(':').filter(|(k, _)| k.eq_ignore_ascii_case("content-length"))?.1.trim().parse().ok()),
        _ => None,
    }
}

/// The whole response to a request for the desk.
pub(crate) fn respond(desk: &RefCell<Desk>, name: &Cid, body: &[u8]) -> Vec<u8> {
    let mut d = desk.borrow_mut();
    if !d.on {
        return gateway::error("404 Not Found");
    }
    if body.is_empty() {
        return gateway::response("200 OK", CT, d.offer());
    }
    match d.request(name, body, now_s()) {
        Ok(a) => gateway::response("200 OK", CT, &a),
        Err(r) => gateway::error(match r {
            Refusal::Malformed => "400 Bad Request",
            Refusal::Pow => "403 Forbidden",
            Refusal::Enough => "409 Conflict",
            Refusal::Gone => "410 Gone",
            Refusal::Busy => "503 Service Unavailable",
        }),
    }
}

fn hex(id: &[u8]) -> String {
    id.iter().fold(String::with_capacity(2 * id.len()), |mut s, b| {
        let _ = write!(s, "{b:02x}");
        s
    })
}

fn unhex(s: &str) -> Vec<u8> {
    (0..s.len() / 2).filter_map(|i| u8::from_str_radix(s.get(2 * i..2 * i + 2)?, 16).ok()).collect()
}

#[wasm_bindgen]
impl ChannelApp {
    /// Whether channel `index` takes private messages, signed into its description.
    pub fn set_tips(&self, index: u32, on: bool) -> Result<(), JsValue> {
        self.change(index, |c| {
            c.manifest.tips = on;
            Ok(())
        })
    }

    fn desk(&self, index: u32) -> Option<Rc<RefCell<Desk>>> {
        let st = self.st.borrow();
        let name = st.own.iter().find(|o| o.index == index)?.ch.name();
        st.desks.iter().find(|(n, _)| *n == name).map(|(_, d)| d.clone())
    }

    /// Counts what changed in channel `index`'s private messages.
    pub fn tip_changes(&self, index: u32) -> u32 {
        self.desk(index).map_or(0, |d| d.borrow().changes)
    }

    /// Channel `index`'s private messages, the newest talk first:
    /// `[{"id","seen","have","msgs":[{"mine","at","text"}…]}…]`.
    pub fn tips(&self, index: u32) -> String {
        let mut o = String::from("[");
        if let Some(d) = self.desk(index) {
            for t in d.borrow().talks() {
                let _ = write!(o, "{}{{\"id\":\"{}\",\"seen\":{},\"have\":{},\"msgs\":[", if o.len() > 1 { "," } else { "" }, hex(&t.id), t.seen, t.have);
                for (i, m) in t.msgs.iter().enumerate() {
                    let _ = write!(o, "{}{{\"mine\":{},\"at\":{},\"text\":", if i > 0 { "," } else { "" }, m.mine, m.at);
                    json::string(&mut o, &m.text);
                    o.push('}');
                }
                o.push_str("]}");
            }
        }
        o.push(']');
        o
    }

    /// The owner answers in talk `id`; false if the talk is full or over.
    pub fn tip_reply(&self, index: u32, id: &str, text: &str) -> Result<bool, JsValue> {
        text_check(&[], &[text])?;
        Ok(self.desk(index).is_some_and(|d| d.borrow_mut().reply(&unhex(id), text, now_s())))
    }

    /// Deletes talk `id`; its writer is told that it is over.
    pub fn tip_close(&self, index: u32, id: &str) {
        if let Some(d) = self.desk(index) {
            d.borrow_mut().close(&unhex(id));
        }
    }

    /// Starts a private talk with the owner of channel `name`: asks the addresses in `onions` (comma-
    /// separated) for the owner's page. On circuits of its own: nothing links it to the reading of
    /// the channel. Resolves to a [`TipTalk`].
    pub fn tip_begin(&self, name: &str, onions: &str) -> Result<js_sys::Promise, JsValue> {
        let tor = self.tor()?;
        let name = Cid::parse(name).filter(|c| c.ed25519_key().is_some()).ok_or_else(|| err("not a channel name"))?;
        let onions: Vec<String> = list(onions).into_iter().filter(|o| ephem_channel::onion::valid(o)).take(1 + ephem_channel::channel::MAX_MIRRORS).collect();
        let pins = self.st.borrow().pins.clone();
        Ok(wasm_bindgen_futures::future_to_promise(async move {
            let mut why = err("no address");
            for onion in onions {
                match exchange(&tor, &onion, gateway::get(&onion, PATH), Circuits::fresh()).await {
                    Ok((offer, circuits)) => {
                        let pin = pins.borrow().get(&name);
                        let Some((writer, work)) = Writer::new(&name, &offer, pin.as_ref()) else {
                            why = err("E_TIP_FORGED"); // a link may name wrong addresses, too
                            continue;
                        };
                        return Ok(TipTalk { name, onion, tor, work, t: Rc::new(RefCell::new((writer, circuits))) }.into());
                    }
                    // A mirror cannot take messages for the owner: the next address may be theirs.
                    Err(e) => why = err(e),
                }
            }
            Err(why)
        }))
    }
}

/// One request on its own stream; the body of a 200 response, or why not.
async fn exchange(tor: &Tor, onion: &str, req: Vec<u8>, circuits: Circuits) -> Result<(Vec<u8>, Circuits), String> {
    with_timeout(FETCH_TIMEOUT_MS, async {
        let (s, circuits) = tor.dial(onion, PORT, circuits).await?;
        let (mut r, mut w) = s.split();
        w.write_all(&req).await.map_err(|e| e.to_string())?;
        w.flush().await.map_err(|e| e.to_string())?;
        let mut resp = Vec::with_capacity(8 * 1024);
        crate::read_response(&mut r, &mut resp, MAX_RESPONSE).await?;
        match gateway::parse_response(&resp) {
            Ok(b) => Ok((b.to_vec(), circuits)),
            Err(gateway::HttpError::Status(s)) => Err(match s {
                404 | 405 => "E_TIP_NONE".into(),
                403 => "E_TIP_POW".into(),
                409 => "E_TIP_ENOUGH".into(),
                410 => "E_TIP_OVER".into(),
                503 => "E_TIP_BUSY".into(),
                _ => format!("E_TIP_REFUSED {s}"),
            }),
            Err(e) => Err(format!("{e:?}")),
        }
    })
    .await
}

/// A talk with a channel's owner, by somebody who stays anonymous to them.
#[wasm_bindgen]
pub struct TipTalk {
    name: Cid,
    onion: String,
    tor: Rc<Tor>,
    work: Work,
    /// The talk and the circuits it uses.
    t: Rc<RefCell<(Writer, Circuits)>>,
}

#[wasm_bindgen]
impl TipTalk {
    /// What a Worker needs for the first message's proof of work.
    pub fn params(&self) -> Result<js_sys::Object, JsValue> {
        crate::boards::pow_params(&self.name, &self.work.seed, 0, &self.work.k, POW_KIND, self.work.effort)
    }

    pub fn solved(&self, n: &[u8], solution: &[u8]) -> Result<(), JsValue> {
        let n = n.try_into().map_err(|_| err("nonce: 16 bytes"))?;
        let solution = solution.try_into().map_err(|_| err("solution: 16 bytes"))?;
        self.t.borrow_mut().0.solved(n, solution, self.work.effort);
        Ok(())
    }

    /// How many of our messages the owner's page has.
    #[wasm_bindgen(getter)]
    pub fn arrived(&self) -> u32 {
        self.t.borrow().0.got()
    }

    /// Sends `text`, or only asks for what the owner wrote (empty). Resolves to the owner's new
    /// messages. One at a time; after a failure the same text again arrives once.
    pub fn send(&self, text: &str) -> Result<js_sys::Promise, JsValue> {
        text_check(&[], &[text])?;
        if text.len() > ephem_tip::MAX_TEXT {
            return Err(err("E_TIP_LONG"));
        }
        let body = self.t.borrow_mut().0.request(text);
        debug_assert!(body.len() <= MAX_REQUEST);
        let mut req = format!("POST {PATH} HTTP/1.1\r\nHost: {}\r\nContent-Type: {CT}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n", self.onion, body.len()).into_bytes();
        req.extend_from_slice(&body);
        let (tor, onion, t) = (self.tor.clone(), self.onion.clone(), self.t.clone());
        Ok(wasm_bindgen_futures::future_to_promise(async move {
            let circuits = t.borrow().1;
            let (answer, circuits) = exchange(&tor, &onion, req, circuits).await.map_err(err)?;
            let mut t = t.borrow_mut();
            t.1 = circuits;
            let texts = t.0.hear(&answer).ok_or_else(|| err("E_TIP_FORGED"))?;
            Ok(texts.iter().map(|s| JsValue::from_str(s)).collect::<js_sys::Array>().into())
        }))
    }
}
