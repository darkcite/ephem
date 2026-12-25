// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright 2026 Anton (darkcite)
//! Boards in the browser (docs/BOARDS.md, BD-3): the owner's host, posters and readers, over the
//! tab's Tor client. `BoardApp` shares [`ChannelApp`]'s state: the same identity (board keys
//! are derived from it, G.4), the same Tor client and onion nicknames; a new identity closes
//! the boards with the channels (M-1). Hosted in the main app tab (R6).
//!
//! - **Host:** [`ephem_board::host::Host`] behind the board's own onion. Each stream gets one of
//!   [`SLOTS`] preallocated buffers (head and submit body; busy = closed at once); a publish
//!   loop signs at most once a second and tells the page (`set_listener`), which moves the
//!   [`Delta`](ephem_board::host::Delta) into its block store (app/store-worker.js).
//! - **Poster:** `draft` fetches `/pow` and draws a fresh poster key; the page's Workers solve
//!   (app/pow-worker.js); `post` signs and submits on a new Tor isolation group (A-M9); `resend`
//!   repeats the same bytes (the host answers a retry with the original number, B-m9).
//! - **Reader:** the index (record and blocks in one response), then the threads asked for,
//!   each checked by CID and signature (`ephem_board::verify`).
//!
//! Copies (G.14.2): stream bytes are read into the slot (one copy); blocks cross to JS once,
//! for the store (`delta`), and once back at a reopen (`open`).
//!
//! **Slots (BW-1):** a stream's whole request (head, submit header and body) must arrive within
//! [`READ_MS`] of its accept, a response must drain at [`DRAIN`] bytes/s, one rendezvous
//! circuit holds at most [`PER_CIRCUIT`] slots and sends at most one submit per
//! [`SUBMIT_EVERY_MS`]: taking every slot needs many circuits, which the introduction rate
//! limits (G.18.4).
//!
//! **Copies of a board from elsewhere (BW-2, BW-4):** a takeover and a mirror read every source
//! at once and keep the newest **complete** version (every catalog and archived thread with all
//! its chunks, and the `own` block); a takeover refuses anything older than the vault says.

use crate::{ChannelApp, NEWEST_GRACE_MS, PORT, State, err, json, now_s, text_check, with_timeout};
use ephem_board::board::{Board, Entry};
use std::collections::{HashMap, HashSet};
use ephem_board::gateway::{self, Answer, Route, SHORT, Served};
use ephem_board::host::{Delta, Host};
use ephem_board::own::Switches;
use ephem_board::note::Note;
use ephem_board::pipeline::{Efforts, Intake, Next, PowInfo, Refusal, note_submission, report_effort, submission};
use ephem_board::post::{Signed, trip_text};
use ephem_board::submit::{HEADER_LEN, MAX_SUBMIT, kind};
use ephem_board::verify::{self, View};
use ephem_channel::car::Block;
use ephem_channel::cid::Cid;
use ephem_channel::ipns;
use ephem_tor::web::{Circuits, DataStream, Service, Tor, is_onion, list, sleep_ms};
use futures::{AsyncReadExt, AsyncWriteExt};
use std::cell::RefCell;
use std::fmt::Write as _;
use std::rc::{Rc, Weak};
use wasm_bindgen::prelude::*;

/// Boards per identity (G.4).
pub const MAX_BOARDS: u32 = 4;
/// Streams served at once per board; each holds one slot.
const SLOTS: usize = 16;
const SLOT: usize = gateway::MAX_HEAD + MAX_SUBMIT;
/// A request must arrive whole within this of its accept: head, submit header and body together
/// (G.6.2 step 1, BW-1).
const READ_MS: u32 = 10_000;
/// A response must drain at least this fast (bytes/s), after 5 s of grace.
const DRAIN: u64 = 16 * 1024;
/// Slots one rendezvous circuit may hold at once, and how often it may submit (G.18.3).
const PER_CIRCUIT: u8 = 2;
const SUBMIT_EVERY_MS: f64 = 10_000.0;
/// One source's answer to a fencing read.
const FENCE_FETCH_MS: u32 = 20_000;
/// The same for a host's own onion, whose silence means something ([`fence_loop`]).
const OWN_FETCH_MS: u32 = 45_000;
/// Rounds without an answer from its own onion before a host publishes it again; doubled each
/// time it did not help, up to `MAX_SILENT_ROUNDS`. One round is enough in the first
/// `CONTESTED_MS` after the board moved here (a lease: the device it left has stopped by then),
/// checked every `CONTESTED_CHECK_MS`.
const SILENT_ROUNDS: u32 = 4;
const MAX_SILENT_ROUNDS: u32 = 32;
const CONTESTED_MS: f64 = 900_000.0;
const CONTESTED_CHECK_MS: u32 = 15_000;
/// How often a board that moved here is published above a newer version of the device it left.
/// Bounded: when it moves on to a third device within `CONTESTED_MS`, both would outbid; the one
/// that took over later has the last word.
const OUTBIDS: u32 = 3;
/// Bytes one pull may fetch (BW-5): twice the board's own budget.
const PULL_BYTES: usize = 2 * ephem_board::limits::BYTES as usize;
/// A submitter waits this long for the publish that answers it.
const ANSWER_MS: u32 = 20_000;
/// The whole of one request, write included.
const SERVE_MS: u32 = 60_000;
const FETCH_MS: u32 = 90_000;
/// A mirror's question for a newer version: one asked while the host's tab was reloading hangs on
/// the old introduction points for minutes; the next round finds the new ones.
const PULL_INDEX_MS: u32 = 60_000;
/// `/pow` on the reads' circuit, before a retry on a fresh one.
const POW_MS: u32 = 30_000;
const READ_ROUNDS: u32 = 4;
/// The publish loop's period; `Host::due` decides.
const TICK_MS: u32 = 250;

fn now_ms() -> u64 {
    js_sys::Date::now() as u64
}

/// A board this tab hosts.
pub(crate) struct Hosted {
    index: u32,
    host: Rc<RefCell<Host>>,
    onion: String,
    svc: Option<Rc<Service>>,
}

/// Per board name, the deletion-list hashes a reader has seen.
type KnownDels = Vec<(Cid, Vec<[u8; 32]>)>;

#[derive(Default)]
pub(crate) struct Boards {
    pub(crate) hosted: Vec<Hosted>,
    listener: Option<js_sys::Function>,
    /// Per board read here: the deletion-list hashes seen (G.5.1), applied to any older root a
    /// stale mirror serves later.
    known_dels: Rc<RefCell<KnownDels>>,
    /// Boards this tab mirrors (G.10).
    mirrors: Vec<Mirrored>,
}

impl Boards {
    /// Another identity takes the tab (BW-9): mirrors go down, the deletions read are forgotten.
    pub(crate) fn forget(&mut self) {
        self.mirrors.clear();
        self.known_dels.borrow_mut().clear();
    }

    /// Index, address and mirrors of board `name`, if it is hosted here.
    pub(crate) fn whereabouts(&self, name: &Cid) -> Option<(u32, String, Vec<String>)> {
        self.hosted.iter().find_map(|b| {
            let h = b.host.borrow();
            (h.served.name == *name).then(|| (b.index, b.onion.clone(), h.board.manifest.mirrors.clone()))
        })
    }

    /// The vault entries of the boards hosted here, with this device's lease (G.13).
    pub(crate) fn vault_entries(&self, lease: ephem_channel::vault::Lease, now_s: u64) -> Vec<ephem_channel::vault::BoardEntry> {
        self.hosted
            .iter()
            .map(|b| {
                let h = b.host.borrow();
                ephem_channel::vault::BoardEntry {
                    index: b.index,
                    title: h.board.manifest.title.clone(),
                    root: Some(h.served.root.clone()),
                    next_no: h.board.next_no,
                    seq: h.board.seq,
                    updated: now_s,
                    mirrors: h.board.manifest.mirrors.clone(),
                    lease: lease.clone(),
                    pq: true,
                }
            })
            .collect()
    }
}

/// What a mirror serves: the last verified version, and what its store (OPFS `bmirrors/`) has
/// not written yet.
pub(crate) struct Mirror {
    served: Served,
    seq: u64,
    delta: Delta,
}

/// The store's changes from `prev` (none: everything) to `next`, after the `pending` ones the
/// page has not taken yet.
fn mirror_delta(pending: Delta, prev: Option<&Served>, next: &Served) -> Delta {
    let had: HashSet<&Cid> = prev.map(|p| p.blocks().map(|(c, _)| c).collect()).unwrap_or_default();
    let now: HashSet<&Cid> = next.blocks().map(|(c, _)| c).collect();
    let mut d = pending;
    d.added.retain(|(c, _)| now.contains(c));
    d.added.extend(next.blocks().filter(|(c, _)| !had.contains(c)).map(|(c, b)| (c.clone(), b.to_vec())));
    d.removed.retain(|c| !now.contains(c));
    d.removed.extend(had.iter().filter(|c| !now.contains(*c)).map(|c| (*c).clone()));
    d.record = next.record.clone();
    d
}

/// Starts serving mirror `m` of board `name` on the onion of `seed` and keeps it current.
fn launch_mirror(st: &Rc<RefCell<State>>, tor: Rc<Tor>, name: Cid, m: Mirror, seed: &[u8; 32], sources: Vec<String>) -> Result<String, JsValue> {
    let m = Rc::new(RefCell::new(m));
    let nick = {
        let mut s = st.borrow_mut();
        s.launched += 1;
        format!("bmirror{}", s.launched)
    };
    let svc = Rc::new(tor.launch(&nick, seed, true).map_err(err)?);
    let onion = svc.onion().to_owned();
    wasm_bindgen_futures::spawn_local(serve_loop(Rc::downgrade(&svc), Target::Mirror(Rc::downgrade(&m))));
    wasm_bindgen_futures::spawn_local(pull_loop(Rc::downgrade(&m), Rc::downgrade(st), tor, name.clone(), sources));
    st.borrow_mut().boards.mirrors.push(Mirrored { name, onion: onion.clone(), m, _svc: svc });
    Ok(onion)
}

pub(crate) struct Mirrored {
    name: Cid,
    onion: String,
    m: Rc<RefCell<Mirror>>,
    _svc: Rc<Service>,
}

#[wasm_bindgen]
pub struct BoardApp {
    st: Rc<RefCell<State>>,
}

#[wasm_bindgen]
impl BoardApp {
    /// Boards of the page's channels engine (same identity and Tor client).
    #[wasm_bindgen(constructor)]
    pub fn new(ch: &ChannelApp) -> BoardApp {
        BoardApp { st: ch.st.clone() }
    }

    fn tor(&self) -> Result<Rc<Tor>, JsValue> {
        self.st.borrow().tor.borrow().clone().ok_or_else(|| err("Tor is not started"))
    }

    fn seeds(&self, index: u32) -> Result<[[u8; 32]; 4], JsValue> {
        if index >= MAX_BOARDS {
            return Err(err("at most 4 boards per identity"));
        }
        Ok(self.st.borrow().id.as_ref().ok_or_else(|| err("sign in first"))?.board_seeds(index))
    }

    fn host(&self, index: u32) -> Result<Rc<RefCell<Host>>, JsValue> {
        self.st.borrow().boards.hosted.iter().find(|b| b.index == index).map(|b| b.host.clone()).ok_or_else(|| err("that board is not open"))
    }

    /// The board and its host's onion, checked, with the Tor client that reaches them.
    fn to_host(&self, name: &str, onion: &str) -> Result<(Rc<Tor>, Cid), JsValue> {
        let name = Cid::parse(name).filter(|c| c.ed25519_key().is_some()).ok_or_else(|| err("not a board name"))?;
        if !is_onion(onion) {
            return Err(err("not an onion address"));
        }
        Ok((self.tor()?, name))
    }

    /// This identity's trip key on board `name` under label `trip` with the post-quantum key
    /// beside it (§31), or a fresh key without one.
    fn poster_key(&self, name: &Cid, trip: &str) -> Result<Poster, JsValue> {
        let mut seed = [0u8; 32];
        if trip.is_empty() {
            ephem_crypto::random(&mut seed);
        } else {
            seed = self.st.borrow().id.as_ref().ok_or_else(|| err("a trip needs a signed-in identity"))?.trip_seed(&name.to_text(), trip);
        }
        let key = ed25519_dalek::SigningKey::from_bytes(&seed);
        let pq = (!trip.is_empty()).then(|| ephem_pqsig::Key::beside(&seed));
        seed.fill(0);
        Ok(Poster { key, pq })
    }

    /// Submits a note that needs no work (a helper's action, an own deletion) in the host's epoch.
    #[allow(clippy::too_many_arguments, reason = "the note's fields")]
    fn key_note(&self, tor: Rc<Tor>, name: Cid, onion: &str, no: u64, k: u8, act: u8, why: &str, by: Poster) -> js_sys::Promise {
        let circuits = self.st.borrow().circuits;
        let (onion, why) = (onion.to_owned(), why.to_owned());
        wasm_bindgen_futures::future_to_promise(async move {
            let info = pow_info(&tor, &onion, circuits).await?;
            takes_notes(&info)?;
            let mut n = [0u8; 16];
            ephem_crypto::random(&mut n);
            let note = Note { b: name.to_text(), no, act, why, k: by.key.verifying_key().to_bytes(), n, e: info.epoch };
            let bytes = note_submission(&note, k, &by.key, by.proof(&info), 0, [0; ephem_board::pow::SOLUTION_LEN]).map_err(err)?;
            let req = gateway::submit_request(&onion, &bytes);
            wasm_bindgen_futures::JsFuture::from(submit(tor, onion, req)).await
        })
    }

    // ---- owner ----

    /// Board `index`'s IPNS name (`k51…`), the same on every device of the identity.
    pub fn name(&self, index: u32) -> Result<String, JsValue> {
        let mut s = self.seeds(index)?;
        let pk = ed25519_dalek::SigningKey::from_bytes(&s[0]).verifying_key().to_bytes();
        s.iter_mut().for_each(|x| x.fill(0));
        Ok(Cid::ipns_name(&pk).to_text())
    }

    /// A new board `index` (the page refuses when its store already holds one).
    pub fn create(&self, index: u32, title: &str, about: &str, rules: &str) -> Result<(), JsValue> {
        text_check(&[title], &[about, rules])?;
        let mut s = self.seeds(index)?;
        let board = Board::new(&s[0], &onion_of(&s[1]), title, about, rules, now_s());
        let r = board.map(|b| self.start(index, b, &s[2], s[3]));
        s.iter_mut().for_each(|x| x.fill(0));
        r.map_err(err)
    }

    /// Reopens board `index` from its store: the last record and its blocks (`[[cid, bytes]…]`).
    pub fn open(&self, index: u32, record: &[u8], blocks: js_sys::Array) -> Result<(), JsValue> {
        let mut held: Vec<Block> = Vec::with_capacity(blocks.length() as usize);
        for pair in blocks.iter() {
            let pair = js_sys::Array::from(&pair);
            let cid = pair.get(0).as_string().and_then(|c| Cid::parse(&c)).ok_or_else(|| err("store: a block name"))?;
            let bytes = js_sys::Uint8Array::new(&pair.get(1)).to_vec();
            if !cid.verifies(&bytes) {
                return Err(err("store: a block does not match its name"));
            }
            held.push((cid, bytes));
        }
        let mut s = self.seeds(index)?;
        let r = (|| {
            let key = ed25519_dalek::SigningKey::from_bytes(&s[0]);
            let name = Cid::ipns_name(&key.verifying_key().to_bytes());
            let rec = ipns::verify(&name, record, 0, None).map_err(|e| format!("record: {e:?}"))?;
            let root = rec.value.strip_prefix("/ipfs/").and_then(Cid::parse).ok_or("record value")?;
            let mut view = verify::read(&key.verifying_key(), &name, &root, &held, &[]).map_err(|e| e.to_string())?;
            view.sequence = rec.sequence;
            let board = Board::load(&s[0], view, held).map_err(|e| e.to_string())?;
            self.start(index, board, &s[2], s[3]);
            Ok::<(), String>(())
        })();
        s.iter_mut().for_each(|x| x.fill(0));
        r.map_err(err)
    }

    fn start(&self, index: u32, board: Board, pow_secret: &[u8; 32], own_key: [u8; 32]) {
        start_host(&self.st, index, board, pow_secret, own_key, false);
    }

    /// Indices of the boards open here.
    pub fn open_boards(&self) -> Vec<u32> {
        self.st.borrow().boards.hosted.iter().map(|b| b.index).collect()
    }

    /// Serves board `index` on its own onion (G.4: unlinked from the chat onion and channels);
    /// returns `<56 chars>.onion`.
    pub fn serve(&self, index: u32) -> Result<String, JsValue> {
        let tor = self.tor()?;
        let host = self.host(index)?;
        if let Some(b) = self.st.borrow().boards.hosted.iter().find(|b| b.index == index && b.svc.is_some()) {
            return Ok(b.onion.clone());
        }
        let mut s = self.seeds(index)?;
        let onion = launch_host(&self.st, &tor, &host, index, &s[1]);
        s.iter_mut().for_each(|x| x.fill(0));
        onion.map_err(err)
    }

    /// Whether readers can reach board `index`'s onion yet (as channels' `reach`).
    pub fn reach(&self, index: u32) -> String {
        self.st.borrow().boards.hosted.iter().find(|b| b.index == index).and_then(|b| b.svc.as_ref().map(|s| s.reach().to_owned())).unwrap_or_default()
    }

    /// The keys banned on board `index`, as `[{k: hex, trip}]`: what `unban` takes and how the
    /// owner knows them.
    pub fn bans(&self, index: u32) -> Result<String, JsValue> {
        let h = self.host(index)?;
        let h = h.borrow();
        let mut o = String::from("[");
        for (i, k) in h.own.bans.iter().enumerate() {
            let _ = write!(o, "{}{{\"k\":\"{}\",\"trip\":\"{}\"}}", if i > 0 { "," } else { "" }, hex(k), ephem_board::post::trip_text(k));
        }
        o.push(']');
        Ok(o)
    }

    /// The owner posts (capcode, no proof of work): a new thread (`thread` 0) or a reply.
    pub fn post(&self, index: u32, thread: f64, sub: &str, body: &str, sage: bool) -> Result<f64, JsValue> {
        text_check(&[sub], &[body])?;
        let host = self.host(index)?;
        let no = host.borrow_mut().post_owner(thread as u64, sub, body, sage, now_s());
        no.map(|n| n as f64).map_err(err)
    }

    // ---- moderation (G.9.1, BD-5) ----

    /// The owner deletes post `no` (an OP takes its thread), published after the 5 s undo
    /// window (`undo`).
    pub fn delete(&self, index: u32, no: f64) -> Result<(), JsValue> {
        self.host(index)?.borrow_mut().delete(no as u64, now_ms()).map_err(err)
    }

    /// Mass delete: every post since `since_s` (Unix seconds). Returns how many.
    pub fn delete_since(&self, index: u32, since_s: f64) -> Result<u32, JsValue> {
        Ok(self.host(index)?.borrow_mut().delete_since(since_s as u64, now_ms()) as u32)
    }

    /// Mass delete: every post from No. `no` on.
    pub fn delete_from(&self, index: u32, no: f64) -> Result<u32, JsValue> {
        Ok(self.host(index)?.borrow_mut().delete_from(no as u64, now_ms()) as u32)
    }

    /// Mass delete: every post signed with the key of post `no` (a trip, or an IDs-on key).
    pub fn delete_by_key_of(&self, index: u32, no: f64) -> Result<u32, JsValue> {
        let h = self.host(index)?;
        let k = post_key(&h.borrow(), no as u64)?;
        Ok(h.borrow_mut().delete_by_key(&k, now_ms()) as u32)
    }

    /// Undoes a pending delete (`no` 0: all of them). Returns how many.
    pub fn undo(&self, index: u32, no: f64) -> Result<u32, JsValue> {
        Ok(self.host(index)?.borrow_mut().undo(no as u64) as u32)
    }

    pub fn set_locked(&self, index: u32, no: f64, on: bool) -> Result<(), JsValue> {
        self.host(index)?.borrow_mut().set_locked(no as u64, on, now_s()).map_err(err)
    }

    pub fn set_sticky(&self, index: u32, no: f64, on: bool) -> Result<(), JsValue> {
        self.host(index)?.borrow_mut().set_sticky(no as u64, on, now_s()).map_err(err)
    }

    pub fn prune(&self, index: u32, no: f64) -> Result<(), JsValue> {
        self.host(index)?.borrow_mut().prune(no as u64, now_s()).map_err(err)
    }

    /// Bans the key of post `no`; returns the key (64 hex digits) for `unban`.
    pub fn ban(&self, index: u32, no: f64, why: &str) -> Result<String, JsValue> {
        let k = self.host(index)?.borrow_mut().ban(no as u64, why, now_s()).map_err(err)?;
        Ok(hex(&k))
    }

    pub fn unban(&self, index: u32, key_hex: &str) -> Result<(), JsValue> {
        let k = unhex32(key_hex).ok_or_else(|| err("key: 64 hex digits"))?;
        self.host(index)?.borrow_mut().unban(&k);
        Ok(())
    }

    /// Approves (or withdraws) the trip of post `no` for the approved-trips switch.
    pub fn approve_trip_of(&self, index: u32, no: f64, on: bool) -> Result<(), JsValue> {
        let h = self.host(index)?;
        let k = post_key(&h.borrow(), no as u64)?;
        h.borrow_mut().approve_trip(&k, on);
        Ok(())
    }

    /// The switches as JSON `{paused, threads_closed, trips_only, approved_only, premod,
    /// panic_trips}`.
    pub fn switches(&self, index: u32) -> Result<String, JsValue> {
        let sw = self.host(index)?.borrow().switches();
        Ok(format!(
            "{{\"paused\":{},\"threads_closed\":{},\"trips_only\":{},\"approved_only\":{},\"premod\":{},\"panic_trips\":{}}}",
            sw.paused, sw.threads_closed, sw.trips_only, sw.approved_only, sw.premod, sw.panic_trips
        ))
    }

    #[allow(clippy::too_many_arguments, reason = "one flag per switch, as the owner view shows them")]
    pub fn set_switches(&self, index: u32, paused: bool, threads_closed: bool, trips_only: bool, approved_only: bool, premod: bool, panic_trips: bool) -> Result<(), JsValue> {
        self.host(index)?.borrow_mut().set_switches(Switches { paused, threads_closed, trips_only, approved_only, premod, panic_trips });
        Ok(())
    }

    /// The posts held for approval: `[{i, at, t, sub, body, trip}]`.
    pub fn held(&self, index: u32) -> Result<String, JsValue> {
        let h = self.host(index)?;
        let h = h.borrow();
        let mut o = String::from("[");
        for (i, x) in h.own.held.iter().enumerate() {
            if i > 0 {
                o.push(',');
            }
            let _ = write!(o, "{{\"i\":{i},\"at\":{},\"t\":{},\"sub\":", x.at, x.s.t);
            json::string(&mut o, &x.s.sub);
            o.push_str(",\"body\":");
            json::string(&mut o, &x.s.body);
            o.push_str(",\"trip\":");
            json::string(&mut o, &if x.s.trip { trip_text(&x.s.k) } else { String::new() });
            o.push('}');
        }
        o.push(']');
        Ok(o)
    }

    /// Approves held post `i`: it is numbered and published. Returns its number.
    pub fn approve(&self, index: u32, i: u32) -> Result<f64, JsValue> {
        self.host(index)?.borrow_mut().approve(i as usize, now_s()).map(|n| n as f64).map_err(err)
    }

    pub fn reject(&self, index: u32, i: u32) -> Result<(), JsValue> {
        self.host(index)?.borrow_mut().reject(i as usize).map_err(err)
    }

    /// The reported posts, most reported first: `[{no, count, at, why, sub, body, trip, t}]`.
    pub fn reports(&self, index: u32) -> Result<String, JsValue> {
        let h = self.host(index)?;
        let h = h.borrow();
        let mut list: Vec<_> = h.own.reports.iter().filter_map(|r| Some((r, h.board.find(r.no)?))).collect();
        list.sort_by_key(|(r, _)| std::cmp::Reverse((r.count, r.at)));
        let mut o = String::from("[");
        for (i, (r, p)) in list.iter().enumerate() {
            let _ = write!(o, "{}{{\"no\":{},\"count\":{},\"at\":{},\"t\":{},\"why\":", if i > 0 { "," } else { "" }, r.no, r.count, r.at, p.s.t);
            json::string(&mut o, &r.why);
            o.push_str(",\"sub\":");
            json::string(&mut o, &p.s.sub);
            o.push_str(",\"body\":");
            json::string(&mut o, &p.s.body);
            let _ = write!(o, ",\"trip\":\"{}\"}}", if p.s.trip { trip_text(&p.s.k) } else { String::new() });
        }
        o.push(']');
        Ok(o)
    }

    /// The reports of post `no` are dealt with.
    pub fn dismiss_report(&self, index: u32, no: f64) -> Result<(), JsValue> {
        self.host(index)?.borrow_mut().dismiss_report(no as u64);
        Ok(())
    }

    /// The board's helpers: `[{k: hex, trip, name}]`.
    pub fn helpers(&self, index: u32) -> Result<String, JsValue> {
        let h = self.host(index)?;
        let h = h.borrow();
        let mut o = String::from("[");
        for (i, x) in h.own.helpers.iter().enumerate() {
            let _ = write!(o, "{}{{\"k\":\"{}\",\"trip\":\"{}\",\"name\":", if i > 0 { "," } else { "" }, hex(&x.k), trip_text(&x.k));
            json::string(&mut o, &x.name);
            o.push('}');
        }
        o.push(']');
        Ok(o)
    }

    /// The trip of post `no` may delete, lock and ban from now on (G.9).
    pub fn add_helper(&self, index: u32, no: f64, name: &str) -> Result<(), JsValue> {
        text_check(&[name], &[])?;
        self.host(index)?.borrow_mut().add_helper(no as u64, name).map_err(err)
    }

    pub fn remove_helper(&self, index: u32, key_hex: &str) -> Result<(), JsValue> {
        self.host(index)?.borrow_mut().remove_helper(&unhex32(key_hex).ok_or_else(|| err("a key: 64 hex digits"))?);
        Ok(())
    }

    /// The word filters, one a line.
    pub fn filters(&self, index: u32) -> Result<String, JsValue> {
        Ok(self.host(index)?.borrow().own.filters.join("\n"))
    }

    /// Whether a match waits for approval (instead of being refused).
    pub fn filters_hold(&self, index: u32) -> Result<bool, JsValue> {
        Ok(self.host(index)?.borrow().own.hold)
    }

    pub fn set_filters(&self, index: u32, lines: &str, hold: bool) -> Result<(), JsValue> {
        self.host(index)?.borrow_mut().set_filters(lines, hold).map_err(err)
    }

    /// The owner's base efforts (G.8; the adaptive multiplier applies on top). At least 1.
    pub fn set_efforts(&self, index: u32, reply: u32, thread: u32) -> Result<(), JsValue> {
        self.host(index)?.borrow_mut().set_efforts(Efforts { reply: reply.max(1), thread: thread.max(1) });
        Ok(())
    }

    /// Called with the board's index after each publish (the page then takes the `delta`).
    pub fn set_listener(&self, f: js_sys::Function) {
        self.st.borrow_mut().boards.listener = Some(f);
    }

    /// What the store must write and delete since the last call: `{record, added: [[cid,
    /// bytes]…], removed: [cid…]}` (each block copied into JS once).
    pub fn delta(&self, index: u32) -> Result<js_sys::Object, JsValue> {
        delta_js(self.host(index)?.borrow_mut().take_delta())
    }

    /// The owner's view of board `index`: `{name, onion, seq, threads, next_no, paused,
    /// threads_closed, closed_notice, effort_reply, effort_thread, blocks, held, pending_deletes, bans, base_reply, base_thread, reports}`.
    pub fn status(&self, index: u32) -> String {
        let st = self.st.borrow();
        let Some(b) = st.boards.hosted.iter().find(|b| b.index == index) else { return String::new() };
        let mut h = b.host.borrow_mut();
        let info = h.intake.pow_info(now_s());
        let mut o = String::with_capacity(256);
        o.push_str("{\"name\":");
        json::string(&mut o, h.served.name_text());
        o.push_str(",\"onion\":");
        json::string(&mut o, &b.onion);
        let _ = write!(
            o,
            ",\"seq\":{},\"threads\":{},\"next_no\":{},\"paused\":{},\"threads_closed\":{},\"closed_notice\":{},\"effort_reply\":{},\"effort_thread\":{},\"blocks\":{},\"held\":{},\"pending_deletes\":{},\"bans\":{},\"base_reply\":{},\"base_thread\":{},\"reports\":{}}}",
            h.board.seq,
            h.board.threads.len(),
            h.board.next_no,
            h.intake.paused,
            h.intake.threads_closed,
            h.intake.closed_notice,
            info.effort_reply,
            info.effort_thread,
            h.served.blocks().count(),
            h.own.held.len(),
            h.pending_deletes().len(),
            h.own.bans.len(),
            h.intake.base.reply,
            h.intake.base.thread,
            h.own.reports.len()
        );
        o
    }

    /// The owner's own board as readers see it (JSON as `read`), from what this tab serves: the
    /// index and the `threads` asked for, verified locally (no Tor round trip).
    pub fn owner_view(&self, index: u32, threads: Vec<f64>) -> Result<String, JsValue> {
        let h = self.host(index)?;
        let h = h.borrow();
        let body_of = |r: Route| -> Option<Vec<u8>> { ephem_channel::gateway::parse_response(&h.served.respond(&r)).ok().map(<[u8]>::to_vec) };
        let (record, _, mut blocks) = body_of(Route::Index).as_deref().and_then(gateway::parse_index).ok_or_else(|| err("index"))?;
        let index_view = verify::verify(&h.served.name, &record, &blocks, now_ms(), 0, &[], None).map_err(err)?;
        for no in threads {
            if let Some(c) = index_view.catalog.iter().find(|c| c.no == no as u64)
                && let Some((_, b)) = body_of(Route::Car(c.thread.clone())).as_deref().and_then(ephem_channel::car::read)
            {
                blocks.extend(b);
            }
        }
        let v = verify::verify(&h.served.name, &record, &blocks, now_ms(), 0, &[], None).map_err(err)?;
        Ok(view_json(&v))
    }

    /// Closes board `index` here (its onion goes down; the store keeps it).
    pub fn close(&self, index: u32) {
        self.st.borrow_mut().boards.hosted.retain(|b| b.index != index);
    }

    /// Signs the mirror list (comma-separated onion addresses, ≤ 8) into board `index`'s
    /// manifest (G.10): readers try them when the owner's onion does not answer.
    pub fn set_mirrors(&self, index: u32, csv: &str) -> Result<(), JsValue> {
        let h = self.host(index)?;
        h.borrow_mut().board.set_mirrors(list(csv)).map_err(err)?;
        h.borrow_mut().touch();
        Ok(())
    }

    /// Signs "see also" links into board `index`'s manifest (comma-separated `<name>@<onion>`).
    pub fn set_see_also(&self, index: u32, csv: &str) -> Result<(), JsValue> {
        let h = self.host(index)?;
        h.borrow_mut().board.set_see_also(list(csv)).map_err(err)?;
        h.borrow_mut().touch();
        Ok(())
    }

    /// Publishes board `name`'s current record to the IPFS routing network (G.5.3, optional):
    /// `PUT https://<host>/routing/v1/ipns/<name>` through a Tor exit, as channels do. The owner's
    /// own record, or a mirror's copy while it is unexpired (mirrors cannot extend validity). The
    /// page calls it at most every 10 minutes.
    pub fn publish_ipfs(&self, name: &str, host: &str, extra_root: &[u8]) -> Result<js_sys::Promise, JsValue> {
        let tor = self.tor()?;
        let record = {
            let st = self.st.borrow();
            let hosted = st.boards.hosted.iter().find(|b| b.host.borrow().served.name_text() == name).map(|b| b.host.borrow().served.record.clone());
            let mirrored = || st.boards.mirrors.iter().find(|m| m.name.to_text() == name).map(|m| m.m.borrow().served.record.clone());
            hosted.or_else(mirrored).ok_or_else(|| err("that board is neither hosted nor mirrored here"))?
        };
        let cid = Cid::parse(name).ok_or_else(|| err("not a board name"))?;
        ipns::verify(&cid, &record, now_s(), None).map_err(|_| err("the record has expired: a mirror cannot republish it"))?;
        let (host, root, path) = (host.to_owned(), extra_root.to_vec(), format!("/routing/v1/ipns/{name}"));
        Ok(wasm_bindgen_futures::future_to_promise(async move {
            let status = with_timeout(FETCH_MS, crate::https::request(&tor, "PUT", &host, &path, gateway::CT_RECORD, "", &record, &root)).await.map_err(err)?.0;
            if (200..300).contains(&status) { Ok(JsValue::from(status)) } else { Err(err(format!("the routing service answered {status}"))) }
        }))
    }

    // ---- several devices (G.13) ----

    /// "Host this board here": board `index` is read in full (index, every thread, the
    /// archive and the encrypted `own` block) from `onions` (its own address, served by the
    /// other device, then its mirrors), all at once, verified, and the newest complete version
    /// is hosted here; nothing older than the vault's `floor_seq` (BW-2), `root` preferred on a
    /// tie. Numbers continue from at least `next_no_floor` (G.13.6, computed by the page from
    /// the vault).
    pub fn take_over(&self, index: u32, onions: &str, next_no_floor: f64, floor_seq: f64, root: &str) -> Result<js_sys::Promise, JsValue> {
        let tor = self.tor()?;
        let mut s = self.seeds(index)?;
        let key = ed25519_dalek::SigningKey::from_bytes(&s[0]);
        let name = Cid::ipns_name(&key.verifying_key().to_bytes());
        let mut sources: Vec<String> = Vec::with_capacity(1 + ephem_board::limits::MIRRORS);
        sources.push(onion_of(&s[1]));
        for o in list(onions) {
            if is_onion(&o) && !sources.contains(&o) {
                sources.push(o);
            }
        }
        let seeds = s;
        s.iter_mut().for_each(|x| x.fill(0));
        let st = self.st.clone();
        let (generation, pin) = {
            let st = st.borrow();
            (st.generation, st.pins.borrow().get(&name))
        };
        let prefer = Cid::parse(root);
        Ok(wasm_bindgen_futures::future_to_promise(async move {
            let mut seeds = seeds;
            let r = async {
                let mut last = String::from("no source");
                for round in 0..READ_ROUNDS {
                    match newest(&tor, &name, &sources, floor_seq as u64, prefer.as_ref(), pin).await {
                        Ok(p) => {
                            if st.borrow().generation != generation {
                                return Err("the identity changed meanwhile".to_owned());
                            }
                            let mut view = verify::read(&key.verifying_key(), &name, &p.root, &p.blocks, &[]).map_err(|e| e.to_string())?;
                            view.sequence = p.seq;
                            let mut board = Board::load(&seeds[0], view, p.blocks).map_err(|e| e.to_string())?;
                            board.next_no = board.next_no.max(next_no_floor as u64);
                            start_host(&st, index, board, &seeds[2], seeds[3], true);
                            return Ok(());
                        }
                        Err(e) => last = e,
                    }
                    sleep_ms(2_000 << round).await;
                }
                Err(last)
            }
            .await;
            seeds.iter_mut().for_each(|x| x.fill(0));
            r.map_err(err)?;
            Ok(JsValue::UNDEFINED)
        }))
    }

    /// Continues board `index` without its blocks (G.13.9, no source answered): an empty
    /// catalog under the same name and onion, numbers from `next_no` on, records above `seq`.
    pub fn continue_board(&self, index: u32, title: &str, next_no: f64, seq: f64, mirrors: &str) -> Result<(), JsValue> {
        let mut s = self.seeds(index)?;
        let r = Board::new(&s[0], &onion_of(&s[1]), title, "", "", now_s()).map(|mut b| {
            b.next_no = (next_no as u64).max(1);
            b.seq = seq as u64;
            let _ = b.set_mirrors(list(mirrors));
            start_host(&self.st, index, b, &s[2], s[3], true);
        });
        s.iter_mut().for_each(|x| x.fill(0));
        r.map_err(err)
    }

    /// Board `index`'s own onion address (the same on every device of the identity).
    pub fn board_onion(&self, index: u32) -> Result<String, JsValue> {
        let mut s = self.seeds(index)?;
        let o = onion_of(&s[1]);
        s.iter_mut().for_each(|x| x.fill(0));
        Ok(o)
    }

    /// Publishes the vault with this device's lease on the boards it hosts (G.13.2); the
    /// channels' lease and entries stay as last read. As `ChannelApp.vault_publish`.
    pub fn vault_publish(&self, host: &str, extra_root: &[u8], device: &str, until: f64) -> Result<js_sys::Promise, JsValue> {
        crate::publish_vault(&self.st, host, extra_root, device, until, false)
    }

    // ---- mirrors (G.10: read-only in v1) ----

    /// Mirrors board `name` on this tab's onion for it (`seed`, 32 bytes, kept by the page, so
    /// the address is stable and the owner can sign it in). Pulls from `onions` (the owner's,
    /// then other mirrors) now and every [`PULL_MS`], fetching only threads that changed and
    /// verifying them; serves read-only (`/pow` and `/submit` answer `E_BOARD_OFFLINE`).
    /// Resolves to `<56 chars>.onion`.
    pub fn mirror(&self, name: &str, onions: &str, seed: &[u8]) -> Result<js_sys::Promise, JsValue> {
        let tor = self.tor()?;
        let name = Cid::parse(name).filter(|c| c.ed25519_key().is_some()).ok_or_else(|| err("not a board name"))?;
        let seed: [u8; 32] = seed.try_into().map_err(|_| err("mirror seed must be 32 bytes"))?;
        let sources: Vec<String> = list(onions).into_iter().filter(|o| is_onion(o)).take(1 + ephem_board::limits::MIRRORS).collect();
        if sources.is_empty() {
            return Err(err("no onion address to mirror from"));
        }
        if let Some(m) = self.st.borrow().boards.mirrors.iter().find(|m| m.name == name) {
            return Ok(js_sys::Promise::resolve(&JsValue::from_str(&m.onion)));
        }
        let st = self.st.clone();
        let (generation, pins) = {
            let st = st.borrow();
            (st.generation, st.pins.clone())
        };
        Ok(wasm_bindgen_futures::future_to_promise(async move {
            let mut first = None;
            let mut last = String::new();
            for round in 0..READ_ROUNDS {
                let pin = pins.borrow().get(&name);
                match newest(&tor, &name, &sources, 0, None, pin).await {
                    Ok(p) => {
                        pins.borrow_mut().saw(&name, p.pq);
                        first = p.into_mirror(&name, None);
                        break;
                    }
                    Err(e) => last = e,
                }
                sleep_ms(2_000 << round).await;
            }
            if st.borrow().generation != generation {
                return Err(err("the identity changed meanwhile"));
            }
            if let Some(m) = st.borrow().boards.mirrors.iter().find(|m| m.name == name) {
                return Ok(JsValue::from_str(&m.onion)); // opened from the store meanwhile
            }
            let onion = launch_mirror(&st, tor, name, first.ok_or_else(|| err(last))?, &seed, sources)?;
            Ok(JsValue::from_str(&onion))
        }))
    }

    /// Serves board `name`'s mirror at once from this tab's store (`record`, `[[cid, bytes]…]`),
    /// owner online or not, then keeps it current from `onions` as `mirror` does. The copy must
    /// verify (an expired record is served, readers mark it stale) and be complete. Returns
    /// the mirror's onion.
    pub fn mirror_open(&self, name: &str, onions: &str, seed: &[u8], record: &[u8], blocks: js_sys::Array) -> Result<String, JsValue> {
        let tor = self.tor()?;
        let name = Cid::parse(name).filter(|c| c.ed25519_key().is_some()).ok_or_else(|| err("not a board name"))?;
        let seed: [u8; 32] = seed.try_into().map_err(|_| err("mirror seed must be 32 bytes"))?;
        if let Some(m) = self.st.borrow().boards.mirrors.iter().find(|m| m.name == name) {
            return Ok(m.onion.clone());
        }
        let sources: Vec<String> = list(onions).into_iter().filter(|o| is_onion(o)).take(1 + ephem_board::limits::MIRRORS).collect();
        let mut held: Vec<Block> = Vec::with_capacity(blocks.length() as usize);
        for pair in blocks.iter() {
            let pair = js_sys::Array::from(&pair);
            let cid = pair.get(0).as_string().and_then(|c| Cid::parse(&c)).ok_or_else(|| err("store: a block name"))?;
            let bytes = js_sys::Uint8Array::new(&pair.get(1)).to_vec();
            if cid.verifies(&bytes) {
                held.push((cid, bytes));
            }
        }
        let pins = self.st.borrow().pins.clone();
        let pin = pins.borrow().get(&name);
        let v = verify::verify_stale(&name, record, &held, now_ms(), 0, &[], pin.as_ref()).map_err(|e| err(format!("the stored copy: {e}")))?;
        pins.borrow_mut().saw(&name, v.pq);
        let own = held.iter().find(|(c, _)| *c == v.root).and_then(|(_, b)| ephem_channel::cbor::Value::decode(b)).and_then(|r| r.get("own").and_then(ephem_channel::cbor::Value::link).cloned());
        let need: Vec<Cid> = v.catalog.iter().map(|c| c.thread.clone()).chain(v.archive.iter().map(|a| a.thread.clone())).chain(own).collect();
        let by: HashMap<&Cid, &[u8]> = held.iter().map(|(c, b)| (c, b.as_slice())).collect();
        if !complete(&by, &need) {
            return Err(err("the stored copy is incomplete"));
        }
        let served = Served::new(name.clone(), v.root.clone(), record.to_vec(), held, ephem_board::page::Served::Mirror).ok_or_else(|| err("the stored copy is not a board"))?;
        launch_mirror(&self.st, tor, name, Mirror { served, seq: v.sequence, delta: Delta::default() }, &seed, sources)
    }

    /// What mirror `name`'s store must write and delete since the last call (as `delta`).
    pub fn mirror_delta(&self, name: &str) -> Result<js_sys::Object, JsValue> {
        let st = self.st.borrow();
        let m = st.boards.mirrors.iter().find(|m| m.name.to_text() == name).ok_or_else(|| err("not mirrored here"))?;
        let d = std::mem::take(&mut m.m.borrow_mut().delta);
        delta_js(d)
    }

    /// The onion seed of this identity's mirror of board `name` (stable across visits, BF-5);
    /// the page passes it to `mirror`. Needs a signed-in identity.
    pub fn mirror_seed(&self, name: &str) -> Result<Vec<u8>, JsValue> {
        let name = Cid::parse(name).filter(|c| c.ed25519_key().is_some()).ok_or_else(|| err("not a board name"))?;
        Ok(self.st.borrow().id.as_ref().ok_or_else(|| err("sign in first"))?.board_mirror_seed(&name.to_text()).to_vec())
    }

    /// The sequence a mirrored board is at (0: not mirrored here).
    pub fn mirror_seq(&self, name: &str) -> f64 {
        let st = self.st.borrow();
        st.boards.mirrors.iter().find(|m| m.name.to_text() == name).map_or(0.0, |m| m.m.borrow().seq as f64)
    }

    /// Stops mirroring board `name` (its mirror onion goes down).
    pub fn unmirror(&self, name: &str) {
        self.st.borrow_mut().boards.mirrors.retain(|m| m.name.to_text() != name);
    }

    // ---- poster ----

    /// Opens a reply box (G.6.1 step 1): `GET /pow` from the board's onion, and the poster key:
    /// a fresh one per post, or with `trip` (a label, signed in) the identity's trip key for
    /// this board and label (G.4). `thread` 0 = a new thread. `report`: `thread` is a post to
    /// report ([`BoardApp::report`]), under a fresh key.
    pub fn draft(&self, name: &str, onion: &str, thread: f64, trip: &str, report: bool) -> Result<js_sys::Promise, JsValue> {
        let (tor, name) = self.to_host(name, onion)?;
        let by = self.poster_key(&name, trip)?;
        let is_trip = !trip.is_empty();
        let circuits = self.st.borrow().circuits;
        let onion = onion.to_owned();
        Ok(wasm_bindgen_futures::future_to_promise(async move {
            let info = pow_info(&tor, &onion, circuits).await?;
            if report {
                takes_notes(&info)?;
            }
            Ok(Draft { name, onion, thread: thread as u64, info, by, trip: is_trip, report, sent: RefCell::new(Vec::new()) }.into())
        }))
    }

    /// The trip this identity has on board `name` under `label` (what posts show).
    pub fn trip_of(&self, name: &str, label: &str) -> Result<String, JsValue> {
        let name = Cid::parse(name).ok_or_else(|| err("not a board name"))?;
        Ok(trip_text(&self.poster_key(&name, label)?.key.verifying_key().to_bytes()))
    }

    /// Reports the post `draft` was opened for, with its proof of work done.
    pub fn report(&self, draft: &Draft, why: &str, n: &[u8], solution: &[u8]) -> Result<js_sys::Promise, JsValue> {
        text_check(&[why], &[])?;
        let n: [u8; 16] = n.try_into().map_err(|_| err("nonce: 16 bytes"))?;
        let solution = solution.try_into().map_err(|_| err("solution: 16 bytes"))?;
        let note = Note { b: draft.name.to_text(), no: draft.thread, act: ephem_board::note::act::NONE, why: why.into(), k: draft.by.key.verifying_key().to_bytes(), n, e: draft.info.epoch };
        let bytes = note_submission(&note, kind::REPORT, &draft.by.key, None, draft.effort(), solution).map_err(err)?;
        Ok(submit(self.tor()?, draft.onion.clone(), gateway::submit_request(&draft.onion, &bytes)))
    }

    /// A helper's action (`act`: 1 delete, 2 lock, 3 unlock, 4 ban) on post `no`, signed with the
    /// trip key of `label`.
    #[allow(clippy::too_many_arguments, reason = "the note's fields, as the page has them")]
    pub fn help(&self, name: &str, onion: &str, no: f64, label: &str, act: u8, why: &str) -> Result<js_sys::Promise, JsValue> {
        text_check(&[why], &[])?;
        let (tor, name) = self.to_host(name, onion)?;
        let by = self.poster_key(&name, label)?;
        Ok(self.key_note(tor, name, onion, no as u64, kind::ACTION, act, why, by))
    }

    /// The poster deletes post `no`: `draft` made it in this tab.
    pub fn delete_mine(&self, draft: &Draft, no: f64) -> Result<js_sys::Promise, JsValue> {
        Ok(self.key_note(self.tor()?, draft.name.clone(), &draft.onion, no as u64, kind::SELF_DELETE, 0, "", draft.by.clone()))
    }

    /// The same for a post under this identity's trip `label` (made anywhere).
    pub fn delete_mine_trip(&self, name: &str, onion: &str, no: f64, label: &str) -> Result<js_sys::Promise, JsValue> {
        let (tor, name) = self.to_host(name, onion)?;
        let by = self.poster_key(&name, label)?;
        Ok(self.key_note(tor, name, onion, no as u64, kind::SELF_DELETE, 0, "", by))
    }

    /// Whether a post's text can be published at all: asked before its proof of work is spent.
    pub fn check_post(&self, sub: &str, body: &str) -> Result<(), JsValue> {
        text_check(&[sub], &[body])?;
        if sub.len() > ephem_board::limits::SUBJECT || body.len() > ephem_board::limits::BODY {
            return Err(err(ephem_board::BoardError::TooLong));
        }
        Ok(())
    }

    /// Signs and submits the post solved for `draft` (`n`, `solution` from a Worker), on a new
    /// Tor isolation group. Resolves to `{no, seq}` as JSON; a refusal rejects with its reason.
    pub fn post_draft(&self, draft: &Draft, sub: &str, body: &str, sage: bool, n: &[u8], solution: &[u8]) -> Result<js_sys::Promise, JsValue> {
        text_check(&[sub], &[body])?;
        let tor = self.tor()?;
        let n: [u8; 16] = n.try_into().map_err(|_| err("nonce: 16 bytes"))?;
        let solution = solution.try_into().map_err(|_| err("solution: 16 bytes"))?;
        let s = Signed { b: draft.name.to_text(), t: draft.thread, k: draft.by.key.verifying_key().to_bytes(), n, sub: sub.into(), body: body.into(), sage, e: draft.info.epoch, trip: draft.trip };
        let bytes = submission(&s, &draft.by.key, draft.by.proof(&draft.info), draft.effort(), solution).map_err(err)?;
        let req = gateway::submit_request(&draft.onion, &bytes);
        *draft.sent.borrow_mut() = req.clone();
        Ok(submit(tor, draft.onion.clone(), req))
    }

    /// Sends the same submit again (a dropped stream): the host answers with the original
    /// `{no, seq}` if it was published.
    pub fn resend(&self, draft: &Draft) -> Result<js_sys::Promise, JsValue> {
        let req = draft.sent.borrow().clone();
        if req.is_empty() {
            return Err(err("nothing was sent yet"));
        }
        Ok(submit(self.tor()?, draft.onion.clone(), req))
    }

    // ---- reader ----

    /// Reads board `name` from the first onion (comma-separated: owner, mirrors) that serves a
    /// valid state, with the `threads` asked for (numbers). Resolves to the JSON view
    /// ([`view_json`]).
    /// `fresh`: every request on new circuits from the first round, so the onion's descriptor is
    /// fetched again (a reader whose Tor client kept the descriptor of a device that no longer
    /// hosts the board, G.13: "Try again on a fresh connection").
    pub fn read(&self, name: &str, onions: &str, min_seq: f64, threads: Vec<f64>, fresh: bool) -> Result<js_sys::Promise, JsValue> {
        let tor = self.tor()?;
        let name = Cid::parse(name).filter(|c| c.ed25519_key().is_some()).ok_or_else(|| err("not a board name"))?;
        let mut ok: Vec<String> = Vec::with_capacity(1 + ephem_board::limits::MIRRORS);
        for o in list(onions) {
            if is_onion(&o) && !ok.contains(&o) && ok.len() <= ephem_board::limits::MIRRORS {
                ok.push(o);
            }
        }
        if ok.is_empty() {
            return Err(err("no onion address to read from"));
        }
        let threads: Vec<u64> = threads.into_iter().map(|t| t as u64).collect();
        let (dels, circuits, pins) = {
            let st = self.st.borrow();
            (st.boards.known_dels.clone(), st.circuits, st.pins.clone())
        };
        Ok(wasm_bindgen_futures::future_to_promise(async move {
            let mut last = String::new();
            let pin = pins.borrow().get(&name);
            let known: Vec<[u8; 32]> = dels.borrow().iter().find(|(n, _)| *n == name).map(|(_, d)| d.clone()).unwrap_or_default();
            for round in 0..READ_ROUNDS {
                let c = if fresh || round > 0 { Circuits::fresh() } else { circuits };
                // Every address at once (the owner may be offline and a mirror up); the newest
                // valid version wins, the others get NEWEST_GRACE_MS after the first (as channels,
                // security audit M-3).
                let mut tries: futures::stream::FuturesUnordered<_> = ok
                    .iter()
                    .map(|onion| {
                        let (tor, name, threads, known) = (tor.clone(), name.clone(), threads.clone(), known.clone());
                        Box::pin(async move { with_timeout(FETCH_MS, read_from(&tor, &name, onion, min_seq as u64, &threads, c, &known, pin.as_ref())).await.map_err(|e| format!("{onion}: {e}")) })
                    })
                    .collect();
                let mut best: Option<View> = None;
                let mut grace = None;
                loop {
                    let next = futures::StreamExt::next(&mut tries);
                    let r = match grace.as_mut() {
                        Some(g) => match futures::future::select(next, g).await {
                            futures::future::Either::Left((r, _)) => r,
                            futures::future::Either::Right(_) => break,
                        },
                        None => next.await,
                    };
                    match r {
                        None => break,
                        Some(Ok(v)) => {
                            if best.as_ref().is_none_or(|b| v.sequence > b.sequence) {
                                best = Some(v);
                            }
                            grace.get_or_insert_with(|| Box::pin(sleep_ms(NEWEST_GRACE_MS)));
                        }
                        Some(Err(e)) => last = e,
                    }
                }
                if let Some(v) = best {
                    pins.borrow_mut().saw(&name, v.pq);
                    remember_dels(&mut dels.borrow_mut(), &name, &v.dels);
                    return Ok(JsValue::from_str(&view_json(&v)));
                }
                sleep_ms(2_000 << round).await;
            }
            Err(err(last))
        }))
    }
}

/// `GET /pow`: the reads' circuit first; if it fails (it may lead to a host instance that is
/// gone, after the owner reloaded), once more on a fresh one.
async fn pow_info(tor: &Tor, onion: &str, circuits: Circuits) -> Result<PowInfo, JsValue> {
    let req = ephem_channel::gateway::get(onion, "/pow");
    let (resp, _) = match with_timeout(POW_MS, fetch(tor, onion, &req, circuits, 1024)).await {
        Ok(r) => r,
        Err(_) => with_timeout(FETCH_MS, fetch(tor, onion, &req, Circuits::fresh(), 1024)).await.map_err(|e| err(format!("E_BOARD_OFFLINE: the board's host does not answer ({e})")))?,
    };
    if let Some(Answer::Refused { code, .. }) = gateway::parse_answer(&resp).filter(|a| matches!(a, Answer::Refused { .. })) {
        return Err(err(format!("refused: {}", refusal_name(code))));
    }
    let body = ephem_channel::gateway::parse_response(&resp).map_err(|e| err(format!("/pow: {e:?}")))?;
    Ok(PowInfo::read(body.try_into().map_err(|_| err("/pow: wrong length"))?))
}

/// A host older than reports, helpers and own deletions says so in its `/pow`.
fn takes_notes(info: &PowInfo) -> Result<(), JsValue> {
    if info.notes { Ok(()) } else { Err(err("E_BOARD_OLD: the board's host runs an older version")) }
}

/// Who posts: a trip, or a key for this post only.
#[derive(Clone)]
struct Poster {
    key: ed25519_dalek::SigningKey,
    /// A trip's post-quantum key.
    pq: Option<ephem_pqsig::Key>,
}

impl Poster {
    /// What proves the trip to the host that answered `info`: an older one takes no proofs.
    fn proof(&self, info: &PowInfo) -> Option<&ephem_pqsig::Key> {
        self.pq.as_ref().filter(|_| info.proofs)
    }
}

/// An open reply box: the board, its `/pow` answer and a fresh poster key (RAM only).
#[wasm_bindgen]
pub struct Draft {
    name: Cid,
    onion: String,
    thread: u64,
    info: PowInfo,
    by: Poster,
    /// `by` is a trip.
    trip: bool,
    /// Opened to report post `thread`.
    report: bool,
    /// The submit as sent (for `resend`).
    sent: RefCell<Vec<u8>>,
}

#[wasm_bindgen]
impl Draft {
    fn kind(&self) -> u8 {
        if self.report { kind::REPORT } else if self.thread == 0 { kind::THREAD } else { kind::REPLY }
    }

    fn effort(&self) -> u32 {
        match self.kind() {
            kind::THREAD => self.info.effort_thread,
            kind::REPORT => report_effort(self.info.effort_reply),
            _ => self.info.effort_reply,
        }
    }

    /// What a Worker solves: `{name, seed, thread, k, kind, effort}` (the page adds a random
    /// starting nonce per Worker).
    pub fn params(&self) -> Result<js_sys::Object, JsValue> {
        pow_params(&self.name, &self.info.seed, self.thread, &self.by.key.verifying_key().to_bytes(), self.kind(), self.effort())
    }

    #[wasm_bindgen(getter)]
    pub fn effort_now(&self) -> u32 {
        self.effort()
    }

    #[wasm_bindgen(getter)]
    pub fn paused(&self) -> bool {
        self.info.paused
    }

    #[wasm_bindgen(getter)]
    pub fn threads_open(&self) -> bool {
        self.info.threads_open
    }

    /// The board's switches as `/pow` said: `{trips_only, approved_only, premod}` (JSON).
    #[wasm_bindgen(getter)]
    pub fn switches(&self) -> String {
        format!("{{\"trips_only\":{},\"approved_only\":{},\"premod\":{}}}", self.info.trips_only, self.info.approved_only, self.info.premod)
    }

    /// The trip this draft posts under (`!` + 16 characters), or "".
    #[wasm_bindgen(getter)]
    pub fn trip(&self) -> String {
        if self.trip { trip_text(&self.by.key.verifying_key().to_bytes()) } else { String::new() }
    }
}

/// A store delta for the page: `{record, added: [[cid, bytes]…], removed: [cid…]}` (each block
/// copied into JS once).
fn delta_js(d: Delta) -> Result<js_sys::Object, JsValue> {
    let added = js_sys::Array::new_with_length(d.added.len() as u32);
    for (i, (c, b)) in d.added.iter().enumerate() {
        added.set(i as u32, js_sys::Array::of2(&JsValue::from_str(&c.to_text()), &js_sys::Uint8Array::from(b.as_slice())).into());
    }
    let removed: js_sys::Array = d.removed.iter().map(|c| JsValue::from_str(&c.to_text())).collect();
    let o = js_sys::Object::new();
    js_sys::Reflect::set(&o, &"record".into(), &js_sys::Uint8Array::from(d.record.as_slice()))?;
    js_sys::Reflect::set(&o, &"added".into(), &added)?;
    js_sys::Reflect::set(&o, &"removed".into(), &removed)?;
    Ok(o)
}

fn onion_of(seed: &[u8; 32]) -> String {
    ephem_tor::web::onion_address(&ed25519_dalek::SigningKey::from_bytes(seed).verifying_key().to_bytes())
}

fn post_key(h: &Host, no: u64) -> Result<[u8; 32], JsValue> {
    h.board.find(no).map(|p| p.s.k).ok_or_else(|| err("no such post"))
}

fn hex(b: &[u8]) -> String {
    let mut o = String::with_capacity(b.len() * 2);
    for x in b {
        let _ = write!(o, "{x:02x}");
    }
    o
}

fn unhex32(s: &str) -> Option<[u8; 32]> {
    let mut out = [0u8; 32];
    if s.len() != 64 {
        return None;
    }
    for (i, b) in out.iter_mut().enumerate() {
        *b = u8::from_str_radix(s.get(2 * i..2 * i + 2)?, 16).ok()?;
    }
    Some(out)
}

/// A puzzle as `pow-worker.js` takes it.
pub(crate) fn pow_params(name: &Cid, seed: &[u8; 32], thread: u64, k: &[u8; 32], kind: u8, effort: u32) -> Result<js_sys::Object, JsValue> {
    let o = js_sys::Object::new();
    let set = |k: &str, v: JsValue| js_sys::Reflect::set(&o, &k.into(), &v);
    set("name", js_sys::Uint8Array::from(name.to_bytes().as_slice()).into())?;
    set("seed", js_sys::Uint8Array::from(&seed[..]).into())?;
    set("thread", JsValue::from(thread as f64))?;
    set("k", js_sys::Uint8Array::from(&k[..]).into())?;
    set("kind", JsValue::from(kind))?;
    set("effort", JsValue::from(effort))?;
    Ok(o)
}

fn submit(tor: Rc<Tor>, onion: String, req: Vec<u8>) -> js_sys::Promise {
    wasm_bindgen_futures::future_to_promise(async move {
        // A new isolation group per submit (A-M9): posts do not share a circuit.
        let (resp, _) = with_timeout(FETCH_MS, fetch(&tor, &onion, &req, Circuits::fresh(), 1024)).await.map_err(|e| err(format!("E_BOARD_SILENT: no answer from the board's host ({e})")))?;
        match gateway::parse_answer(&resp) {
            Some(Answer::Posted { no, seq }) => Ok(JsValue::from_str(&format!("{{\"no\":{no},\"seq\":{seq}}}"))),
            Some(Answer::Refused { status, code }) => Err(err(format!("refused: {status} {}", refusal_name(code)))),
            None => Err(err("the board answered something else")),
        }
    })
}

/// The stable names of the submit refusals (G.6.3).
fn refusal_name(code: u16) -> &'static str {
    [Refusal::Pow, Refusal::Busy, Refusal::Refused, Refusal::Paused, Refusal::Offline].into_iter().find(|r| r.code() == code).map_or("E_BOARD", |r| match r {
        Refusal::Pow => "E_BOARD_POW",
        Refusal::Busy => "E_BOARD_BUSY",
        Refusal::Refused => "E_BOARD_REFUSED",
        Refusal::Paused => "E_BOARD_PAUSED",
        Refusal::Offline => "E_BOARD_OFFLINE",
    })
}

/// One request on a new stream to `onion`; the whole response (≤ `cap` body bytes) and the
/// circuits that worked (see `Tor::dial`), for the next request.
async fn fetch(tor: &Tor, onion: &str, req: &[u8], circuits: Circuits, cap: usize) -> Result<(Vec<u8>, Circuits), String> {
    let (s, circuits) = tor.dial(onion, PORT, circuits).await?;
    let (mut r, mut w) = s.split();
    w.write_all(req).await.map_err(|e| e.to_string())?;
    w.flush().await.map_err(|e| e.to_string())?;
    let mut resp = Vec::with_capacity(4096);
    let mut buf = [0u8; 16 * 1024];
    while !ephem_channel::gateway::complete(&resp) {
        let n = match r.read(&mut buf).await {
            Ok(0) => break,
            Ok(n) => n,
            Err(_) if ephem_channel::gateway::complete(&resp) => break,
            Err(e) => return Err(e.to_string()),
        };
        if resp.len() + n > cap + gateway::MAX_HEAD {
            return Err("response too large".into());
        }
        resp.extend_from_slice(&buf[..n]);
    }
    Ok((resp, circuits))
}

#[allow(clippy::too_many_arguments, reason = "what a reader knows, one by one")]
async fn read_from(tor: &Tor, name: &Cid, onion: &str, min_seq: u64, threads: &[u64], circuits: Circuits, known: &[[u8; 32]], pin: Option<&ephem_pqsig::Pin>) -> Result<View, String> {
    let path = format!("/ipns/{}?format=ephem-board", name.to_text());
    let (resp, mut circuits) = fetch(tor, onion, &ephem_channel::gateway::get(onion, &path), circuits, 2 + gateway::MAX_RECORD + gateway::MAX_CAR).await?;
    let body = ephem_channel::gateway::parse_response(&resp).map_err(|e| format!("index: {e:?}"))?;
    let (record, _, mut blocks) = gateway::parse_index(body).ok_or("index: malformed")?;
    let index = verify::verify_stale(name, &record, &blocks, now_ms(), min_seq, known, pin).map_err(|e| e.to_string())?;
    if threads.is_empty() {
        return Ok(index);
    }
    for no in threads {
        let Some(c) = index.catalog.iter().find(|c| c.no == *no) else { continue }; // pruned or deleted
        // On the index's circuit: one rendezvous for the whole read.
        let resp;
        (resp, circuits) = fetch(tor, onion, &ephem_channel::gateway::get(onion, &format!("/ipfs/{}?format=car", c.thread.to_text())), circuits, gateway::MAX_CAR).await?;
        let body = ephem_channel::gateway::parse_response(&resp).map_err(|e| format!("thread {no}: {e:?}"))?;
        let (_, b) = ephem_channel::car::read(body).ok_or("thread: not a valid CAR")?;
        blocks.extend(b);
    }
    verify::verify_stale(name, &record, &blocks, now_ms(), min_seq, known, pin).map_err(|e| e.to_string())
}

/// Adds a verified view's deletion list to what this tab knows of board `name` (at most
/// `limits::DELS` per board, newest kept; boards beyond `limits::MIRRORS * 8` drop the oldest).
fn remember_dels(all: &mut KnownDels, name: &Cid, dels: &[([u8; 32], u64)]) {
    let i = match all.iter().position(|(n, _)| n == name) {
        Some(i) => i,
        None => {
            if all.len() >= ephem_board::limits::MIRRORS * 8 {
                all.remove(0);
            }
            all.push((name.clone(), Vec::new()));
            all.len() - 1
        }
    };
    let known = &mut all[i].1;
    for (h, _) in dels {
        if !known.contains(h) {
            known.push(*h);
        }
    }
    let over = known.len().saturating_sub(ephem_board::limits::DELS);
    known.drain(..over);
}

/// `{"name","root","sequence","stale","q","host","mirrors":[…],"see_also":[…],"title","about","rules","next_no","updated","catalog":[{"no",
/// "sub","ex","r","bump","st","lk"}…],"threads":[{"no","sub","posts":[{"no","ts","sub","body",
/// "sage","cap","del","trip"}…]}…],"archive":[{"no","sub","ex","pruned"}…],"modlog":[{"ts","act","no",
/// "why"}…]}` (`del`: 0, or who deleted; `trip`: `!` + 16 characters, or "").
pub fn view_json(v: &View) -> String {
    let mut o = String::with_capacity(512 + v.threads.iter().map(|t| t.entries.len() * 160).sum::<usize>() + v.catalog.len() * 200);
    o.push_str("{\"name\":");
    json::string(&mut o, &v.name.to_text());
    o.push_str(",\"root\":");
    json::string(&mut o, &v.root.to_text());
    let _ = write!(o, ",\"sequence\":{},\"next_no\":{},\"updated\":{},\"stale\":{}", v.sequence, v.next_no, v.updated, v.stale);
    o.push_str(",\"q\":");
    json::string(&mut o, &crate::pins::text(v.pq));
    // Where posts go: the onion the board key signed (BF-1), not a link's.
    o.push_str(",\"host\":");
    json::string(&mut o, &v.manifest.host);
    o.push_str(",\"mirrors\":[");
    for (i, m) in v.manifest.mirrors.iter().enumerate() {
        if i > 0 {
            o.push(',');
        }
        json::string(&mut o, m);
    }
    o.push_str("],\"see_also\":[");
    for (i, m) in v.manifest.see_also.iter().enumerate() {
        if i > 0 {
            o.push(',');
        }
        json::string(&mut o, m);
    }
    o.push(']');
    for (k, s) in [("title", &v.manifest.title), ("about", &v.manifest.about), ("rules", &v.manifest.rules)] {
        let _ = write!(o, ",\"{k}\":");
        json::string(&mut o, s);
    }
    o.push_str(",\"catalog\":[");
    for (i, c) in v.catalog.iter().enumerate() {
        if i > 0 {
            o.push(',');
        }
        let _ = write!(o, "{{\"no\":{},\"r\":{},\"bump\":{},\"st\":{},\"lk\":{},\"sub\":", c.no, c.replies, c.bump, c.sticky, c.locked);
        json::string(&mut o, &c.sub);
        o.push_str(",\"ex\":");
        json::string(&mut o, &c.ex);
        o.push('}');
    }
    o.push_str("],\"threads\":[");
    for (i, t) in v.threads.iter().enumerate() {
        if i > 0 {
            o.push(',');
        }
        let _ = write!(o, "{{\"no\":{},\"sub\":", t.no);
        json::string(&mut o, &t.sub);
        o.push_str(",\"posts\":[");
        for (j, e) in t.entries.iter().enumerate() {
            if j > 0 {
                o.push(',');
            }
            match e {
                Entry::Post(p) => {
                    let _ = write!(o, "{{\"no\":{},\"ts\":{},\"sage\":{},\"cap\":{},\"del\":0,\"sub\":", p.no, p.ts, p.s.sage, p.cap);
                    json::string(&mut o, &p.s.sub);
                    o.push_str(",\"body\":");
                    json::string(&mut o, &p.s.body);
                    o.push_str(",\"trip\":");
                    json::string(&mut o, &if p.s.trip { trip_text(&p.s.k) } else { String::new() });
                    o.push('}');
                }
                Entry::Tomb { no, ts, del, .. } => {
                    let _ = write!(o, "{{\"no\":{no},\"ts\":{ts},\"sage\":false,\"cap\":0,\"del\":{del},\"sub\":\"\",\"body\":\"\",\"trip\":\"\"}}");
                }
            }
        }
        o.push_str("]}");
    }
    o.push_str("],\"archive\":[");
    for (i, a) in v.archive.iter().enumerate() {
        if i > 0 {
            o.push(',');
        }
        let _ = write!(o, "{{\"no\":{},\"pruned\":{},\"sub\":", a.no, a.pruned);
        json::string(&mut o, &a.sub);
        o.push_str(",\"ex\":");
        json::string(&mut o, &a.ex);
        o.push('}');
    }
    o.push_str("],\"modlog\":[");
    for (i, m) in v.modlog.iter().enumerate() {
        if i > 0 {
            o.push(',');
        }
        let _ = write!(o, "{{\"ts\":{},\"no\":{},\"act\":", m.ts, m.no);
        json::string(&mut o, &m.act);
        o.push_str(",\"why\":");
        json::string(&mut o, &m.why);
        o.push('}');
    }
    o.push_str("]}");
    o
}

/// `moved`: another device of the owner hosted the board until now ([`fence_loop`]).
fn start_host(st_rc: &Rc<RefCell<State>>, index: u32, board: Board, pow_secret: &[u8; 32], mut own_key: [u8; 32], moved: bool) {
    let intake = Intake::new(board.name(), *pow_secret, Efforts::DEFAULT, now_s());
    let host = Rc::new(RefCell::new(Host::new(board, intake, own_key, now_ms())));
    own_key.fill(0);
    let mut st = st_rc.borrow_mut();
    st.boards.hosted.retain(|b| b.index != index);
    st.boards.hosted.push(Hosted { index, host: host.clone(), onion: String::new(), svc: None });
    drop(st);
    wasm_bindgen_futures::spawn_local(publish_loop(Rc::downgrade(&host), Rc::downgrade(st_rc), index));
    wasm_bindgen_futures::spawn_local(fence_loop(Rc::downgrade(&host), Rc::downgrade(st_rc), index, moved));
}

/// Puts board `index` on its onion (key `seed`), in place of the service it had: new
/// introduction points and a new descriptor.
fn launch_host(st_rc: &Rc<RefCell<State>>, tor: &Tor, host: &Rc<RefCell<Host>>, index: u32, seed: &[u8; 32]) -> Result<String, String> {
    let nick = {
        let mut st = st_rc.borrow_mut();
        st.launched += 1;
        format!("board{}", st.launched)
    };
    let svc = Rc::new(tor.launch(&nick, seed, true)?);
    let onion = svc.onion().to_owned();
    wasm_bindgen_futures::spawn_local(serve_loop(Rc::downgrade(&svc), Target::Host(Rc::downgrade(host))));
    let mut st = st_rc.borrow_mut();
    if let Some(b) = st.boards.hosted.iter_mut().find(|b| b.index == index) {
        (b.onion, b.svc) = (onion.clone(), Some(svc));
    }
    Ok(onion)
}

/// How often a host checks that no other device of its owner published the board (G.13.5).
pub const FENCE_MS: u32 = 30_000;

/// Fencing (G.13.5): while the board is hosted here, its record is read from its mirrors and
/// from its own onion (on a fresh circuit, which may reach another device serving the same
/// address); a newer record signed by the board key means another device of the owner writes
/// it now: this tab stops hosting at once and tells the page (`"fenced"`).
///
/// The same fetches show whether anyone can reach the board at all: after [`SILENT_ROUNDS`]
/// rounds (one, if the board just moved here: `moved`) without an answer from its own onion it goes on that onion again ([`launch_host`]).
/// Two devices of an owner publish under one address and the later upload wins, so a device
/// that uploads once more just before it stops leaves a descriptor whose introduction points
/// are dead, and this device would not upload again for an hour.
async fn fence_loop(host: Weak<RefCell<Host>>, st: Weak<RefCell<State>>, index: u32, moved: bool) {
    let started = js_sys::Date::now();
    let (mut silent, mut patience) = (0, SILENT_ROUNDS);
    let mut outbids = OUTBIDS;
    loop {
        let contested = moved && js_sys::Date::now() - started < CONTESTED_MS;
        sleep_ms(if contested { CONTESTED_CHECK_MS } else { FENCE_MS }).await;
        let Some(h) = host.upgrade() else { return };
        let Some(state) = st.upgrade() else { return };
        let Some(tor) = state.borrow().tor.borrow().clone() else { continue };
        let (name, pin, mut sources) = {
            let h = h.borrow();
            (h.served.name.clone(), h.board.pin(), h.board.manifest.mirrors.clone())
        };
        // Its silence counts only once its descriptor should be up.
        let (own, up) = state.borrow().boards.hosted.iter().find(|b| b.index == index).map_or((String::new(), false), |b| (b.onion.clone(), b.svc.as_ref().is_some_and(|s| s.settled())));
        if !own.is_empty() {
            sources.push(own.clone());
        }
        drop(h);
        drop(state);
        let path = format!("/ipns/{}?format=ipns-record", name.to_text());
        // Every source at once, each bounded (BW-7: one stalling mirror must not hold the fence).
        let mut tries: futures::stream::FuturesUnordered<_> = sources
            .iter()
            .map(|o| {
                let (tor, path, own) = (tor.clone(), path.clone(), *o == own);
                let ms = if own { OWN_FETCH_MS } else { FENCE_FETCH_MS };
                Box::pin(async move { (own, with_timeout(ms, fetch(&tor, o, &ephem_channel::gateway::get(o, &path), Circuits::fresh(), gateway::MAX_RECORD)).await) })
            })
            .collect();
        let mut answered = !up;
        while let Some((from_own, r)) = futures::StreamExt::next(&mut tries).await {
            let Ok((resp, _)) = r else { continue };
            answered |= from_own;
            let Ok(body) = ephem_channel::gateway::parse_response(&resp) else { continue };
            let Ok(rec) = ipns::verify(&name, body, now_s(), Some(&pin)) else { continue };
            // This tab's own sequence now, not before the fetch: a publish here meanwhile is
            // not another device.
            let Some(mine) = host.upgrade().map(|h| h.borrow().board.seq) else { return };
            if rec.sequence > mine {
                // The device it left published once more (a post that came in) before it saw this
                // one: the owner's choice stands, and the next version here makes that one stop.
                if contested && outbids > 0 {
                    outbids -= 1;
                    tracing::info!("board {index}: the device it left published after the move: publishing above it");
                    if let Some(h) = host.upgrade() {
                        let mut h = h.borrow_mut();
                        h.board.seq = rec.sequence;
                        h.touch();
                    }
                    continue;
                }
                tracing::info!("board {index}: a newer record (sequence {} > {mine}) from another device: not hosting here any more", rec.sequence);
                let Some(state) = st.upgrade() else { return };
                state.borrow_mut().boards.hosted.retain(|b| b.index != index);
                let f = state.borrow().boards.listener.clone();
                if let Some(f) = f {
                    let _ = f.call2(&JsValue::NULL, &JsValue::from(index), &JsValue::from_str("fenced"));
                }
                return;
            }
        }
        if answered {
            (silent, patience) = (0, SILENT_ROUNDS);
            continue;
        }
        silent += 1;
        if !contested && silent < patience {
            continue;
        }
        // A tab without a working connection fails too: ever rarer, until it answers again.
        if !contested {
            patience = (patience * 2).min(MAX_SILENT_ROUNDS);
        }
        silent = 0;
        let (Some(h), Some(state)) = (host.upgrade(), st.upgrade()) else { return };
        let Some(mut seeds) = state.borrow().id.as_ref().map(|id| id.board_seeds(index)) else { return };
        tracing::info!("board {index}: its own onion does not answer: publishing it again");
        let r = launch_host(&state, &tor, &h, index, &seeds[1]);
        seeds.iter_mut().for_each(|x| x.fill(0));
        if let Err(e) = r {
            tracing::info!("board {index}: {e}");
        }
    }
}

/// How often a mirror pulls (G.10: at most every 10 s; 8 mirrors polling each second would
/// exceed the writer's link, A-B2).
pub const PULL_MS: u32 = 10_000;

/// One pull for a mirror: the index, then the threads (live and archived) whose block it does
/// not hold yet, each verified. `prev`: the sequence and CIDs held (`None` the first time).
/// Returns the record, the root and the new blocks; `Ok(None)`: nothing newer.
async fn pull(tor: &Tor, name: &Cid, onion: &str, prev: Option<(u64, &std::collections::HashSet<Cid>)>, pin: Option<&ephem_pqsig::Pin>, circuits: Circuits) -> Result<Option<Pulled>, String> {
    let path = format!("/ipns/{}?format=ephem-board", name.to_text());
    let req = ephem_channel::gateway::get(onion, &path);
    let (resp, mut circuits) = with_timeout(PULL_INDEX_MS, fetch(tor, onion, &req, circuits, 2 + gateway::MAX_RECORD + gateway::MAX_CAR)).await?;
    let body = ephem_channel::gateway::parse_response(&resp).map_err(|e| format!("index: {e:?}"))?;
    let (record, root, mut blocks) = gateway::parse_index(body).ok_or("index: malformed")?;
    let min = prev.map_or(0, |(seq, _)| seq + 1);
    let index = match verify::verify(name, &record, &blocks, now_ms(), min, &[], pin) {
        Ok(v) => v,
        Err(ephem_board::BoardError::Record) if prev.is_some() => return Ok(None), // not newer
        Err(e) => return Err(format!("{e:?}")),
    };
    let held = |c: &Cid| prev.is_some_and(|(_, h)| h.contains(c));
    let threads: Vec<Cid> = index.catalog.iter().map(|c| c.thread.clone()).chain(index.archive.iter().map(|a| a.thread.clone())).collect();
    let mut bytes = body.len();
    for c in threads.iter().filter(|c| !held(c)) {
        let resp;
        (resp, circuits) = fetch(tor, onion, &ephem_channel::gateway::get(onion, &format!("/ipfs/{}?format=car", c.to_text())), circuits, gateway::MAX_CAR).await?;
        let body = ephem_channel::gateway::parse_response(&resp).map_err(|e| format!("thread: {e:?}"))?;
        bytes += body.len();
        if bytes > PULL_BYTES {
            return Err("more data than any board holds".into());
        }
        let (roots, b) = ephem_channel::car::read(body).ok_or("thread: not a valid CAR")?;
        if roots.as_slice() != std::slice::from_ref(c) {
            return Err("thread: a CAR of something else".into());
        }
        // Only what the thread reaches (BW-5: no junk rides along).
        blocks.extend(ephem_channel::gateway::reachable(c, b));
    }
    // The owner-state block (encrypted, opaque here): kept so another device of the owner can
    // take the board over with its bans and switches (G.13.8). A copy without it is incomplete.
    let own = blocks.iter().find(|(c, _)| *c == root).and_then(|(_, b)| ephem_channel::cbor::Value::decode(b)).and_then(|r| r.get("own").and_then(ephem_channel::cbor::Value::link).cloned());
    if let Some(own) = own.clone().filter(|c| !held(c))
        && let Ok((resp, _)) = fetch(tor, onion, &ephem_channel::gateway::get(onion, &format!("/ipfs/{}?format=raw", own.to_text())), circuits, ephem_board::limits::OWN + 1024).await
        && let Ok(b) = ephem_channel::gateway::parse_response(&resp)
        && own.verifies(b)
    {
        blocks.push((own, b.to_vec()));
    }
    // The new threads' posts are checked here; unchanged threads (same CID) were before.
    let v = verify::verify(name, &record, &blocks, now_ms(), min, &[], pin).map_err(|e| e.to_string())?;
    let need = threads.into_iter().chain(own).collect();
    Ok(Some(Pulled { record, root, blocks, seq: v.sequence, pq: v.pq, need }))
}

struct Pulled {
    record: Vec<u8>,
    root: Cid,
    blocks: Vec<Block>,
    seq: u64,
    /// The post-quantum key that signed it (§31).
    pq: Option<ephem_pqsig::Pin>,
    /// Every thread (live and archived) and the `own` block: a complete copy holds all their DAGs.
    need: Vec<Cid>,
}

/// Whether `blocks` hold every DAG of `need` whole (BW-2, BW-4).
fn complete(blocks: &HashMap<&Cid, &[u8]>, need: &[Cid]) -> bool {
    let mut todo: Vec<Cid> = need.to_vec();
    let mut seen: HashSet<Cid> = HashSet::new();
    while let Some(c) = todo.pop() {
        let Some(b) = blocks.get(&c) else { return false };
        if seen.insert(c) && let Some(v) = ephem_channel::cbor::Value::decode(b) {
            ephem_channel::gateway::links(&v, &mut todo);
        }
    }
    true
}

impl Pulled {
    fn whole(&self, also: Option<&Mirror>) -> bool {
        let mut by: HashMap<&Cid, &[u8]> = self.blocks.iter().map(|(c, b)| (c, b.as_slice())).collect();
        if let Some(m) = also {
            for (c, b) in m.served.blocks() {
                by.entry(c).or_insert(b);
            }
        }
        complete(&by, &self.need)
    }

    /// The mirror's next state: the pulled blocks plus the unchanged ones it held (only what the
    /// new root reaches is kept, `Served::new`); `None` if the copy is not complete.
    fn into_mirror(mut self, name: &Cid, prev: Option<&Mirror>) -> Option<Mirror> {
        if !self.whole(prev) {
            return None;
        }
        if let Some(p) = prev {
            let have: HashSet<Cid> = self.blocks.iter().map(|(c, _)| c.clone()).collect();
            let old: Vec<Block> = p.served.blocks().filter(|(c, _)| !have.contains(*c)).map(|(c, b)| (c.clone(), b.to_vec())).collect();
            self.blocks.extend(old);
        }
        let served = Served::new(name.clone(), self.root, self.record, self.blocks, ephem_board::page::Served::Mirror)?;
        let delta = mirror_delta(Delta::default(), prev.map(|p| &p.served), &served);
        Some(Mirror { served, seq: self.seq, delta })
    }
}

/// Every source at once (BW-2, BW-4): the newest complete version at or above `floor`, `prefer`
/// winning a tie.
async fn newest(tor: &Rc<Tor>, name: &Cid, sources: &[String], floor: u64, prefer: Option<&Cid>, pin: Option<ephem_pqsig::Pin>) -> Result<Pulled, String> {
    let circuits = Circuits::fresh();
    let mut tries: futures::stream::FuturesUnordered<_> = sources
        .iter()
        .map(|o| {
            let (tor, name) = (tor.clone(), name.clone());
            Box::pin(async move { (o, with_timeout(FETCH_MS * 2, pull(&tor, &name, o, None, pin.as_ref(), circuits)).await) })
        })
        .collect();
    let mut best: Option<Pulled> = None;
    let mut last = String::from("no source answered");
    while let Some((o, r)) = futures::StreamExt::next(&mut tries).await {
        match r {
            Ok(Some(p)) if !p.whole(None) => last = format!("{o}: an incomplete copy"),
            Ok(Some(p)) if p.seq < floor => last = format!("{o}: an older version ({} < {floor})", p.seq),
            Ok(Some(p)) => {
                let better = best.as_ref().is_none_or(|b| p.seq > b.seq || (p.seq == b.seq && prefer == Some(&p.root)));
                if better {
                    best = Some(p);
                }
            }
            Ok(None) => {}
            Err(e) => last = format!("{o}: {e}"),
        }
    }
    best.ok_or(last)
}

/// Keeps a mirror current while it lives: the first source with a newer complete version wins
/// (one stale or hostile source does not end the round, BW-4).
async fn pull_loop(m: Weak<RefCell<Mirror>>, st: Weak<RefCell<State>>, tor: Rc<Tor>, name: Cid, sources: Vec<String>) {
    let circuits = Circuits::fresh();
    loop {
        sleep_ms(PULL_MS).await;
        let Some(mirror) = m.upgrade() else { return };
        let (seq, held): (u64, HashSet<Cid>) = {
            let cur = mirror.borrow();
            (cur.seq, cur.served.blocks().map(|(c, _)| c.clone()).collect())
        };
        let Some(pins) = st.upgrade().map(|s| s.borrow().pins.clone()) else { return };
        for o in &sources {
            let pin = pins.borrow().get(&name);
            match with_timeout(FETCH_MS * 2, pull(&tor, &name, o, Some((seq, &held)), pin.as_ref(), circuits)).await {
                Ok(Some(p)) => {
                    pins.borrow_mut().saw(&name, p.pq);
                    let next = p.into_mirror(&name, Some(&mirror.borrow()));
                    if let Some(mut n) = next {
                        // What the store has not taken yet stays owed.
                        let pending = std::mem::take(&mut mirror.borrow_mut().delta);
                        n.delta = mirror_delta(pending, Some(&mirror.borrow().served), &n.served);
                        *mirror.borrow_mut() = n;
                        // The page writes it to the store (`mirror_delta`).
                        let f = st.upgrade().and_then(|s| s.borrow().boards.listener.clone());
                        if let Some(f) = f {
                            let _ = f.call2(&JsValue::NULL, &JsValue::from_str(&name.to_text()), &JsValue::from_str("mirror"));
                        }
                        break;
                    }
                    tracing::info!("board mirror: {o}: an incomplete copy");
                }
                Ok(None) => {}
                Err(e) => tracing::info!("board mirror: {o}: {e}"),
            }
        }
    }
}

/// Publishes when due and tells the page; stops when the board is closed here.
async fn publish_loop(host: Weak<RefCell<Host>>, st: Weak<RefCell<State>>, index: u32) {
    let mut minute = now_s() / 60;
    loop {
        sleep_ms(TICK_MS).await;
        let Some(h) = host.upgrade() else { return };
        let now = now_ms();
        if now / 60_000 != minute {
            minute = now / 60_000;
            h.borrow_mut().intake.tick(now / 1000);
        }
        if !h.borrow().due(now) {
            continue;
        }
        h.borrow_mut().publish(now);
        drop(h);
        let f = st.upgrade().and_then(|s| s.borrow().boards.listener.clone());
        if let Some(f) = f {
            let _ = f.call1(&JsValue::NULL, &JsValue::from(index));
        }
    }
}

/// Accepts streams while the service lives, each with a slot from a fixed pool.
/// What an onion serves: the owner's host (reads, `/pow`, `/submit`) or a mirror (reads only).
#[derive(Clone)]
enum Target {
    Host(Weak<RefCell<Host>>),
    Mirror(Weak<RefCell<Mirror>>),
}

/// Per rendezvous circuit: slots held and the last submit (ms). At most `SLOTS` circuits
/// hold a slot; entries go when they hold none and their submit window has passed.
type PerCircuit = Rc<RefCell<Vec<(u32, u8, f64)>>>;

async fn serve_loop(svc: Weak<Service>, target: Target) {
    let pool: Rc<RefCell<Vec<Box<[u8; SLOT]>>>> = Rc::new(RefCell::new((0..SLOTS).map(|_| Box::new([0u8; SLOT])).collect()));
    let circuits: PerCircuit = Rc::new(RefCell::new(Vec::with_capacity(2 * SLOTS)));
    while let Some(s) = svc.upgrade() {
        let Some((circuit, stream)) = s.try_accept_from() else {
            drop(s);
            sleep_ms(50).await;
            continue;
        };
        {
            let now = js_sys::Date::now();
            let mut c = circuits.borrow_mut();
            c.retain(|(_, slots, at)| *slots > 0 || now - at < SUBMIT_EVERY_MS);
            let i = match c.iter().position(|x| x.0 == circuit) {
                Some(i) => i,
                None => {
                    c.push((circuit, 0, 0.0));
                    c.len() - 1
                }
            };
            if c[i].1 >= PER_CIRCUIT {
                drop(stream); // one circuit may not hold every slot (BW-1)
                continue;
            }
            c[i].1 += 1;
        }
        let release = move |circuits: &PerCircuit| {
            if let Some(x) = circuits.borrow_mut().iter_mut().find(|x| x.0 == circuit) {
                x.1 -= 1;
            }
        };
        let Some(slot) = pool.borrow_mut().pop() else {
            release(&circuits);
            drop(stream); // busy: closed at once (G.6.2 step 0)
            continue;
        };
        let (target, pool, circuits) = (target.clone(), pool.clone(), circuits.clone());
        wasm_bindgen_futures::spawn_local(async move {
            let mut slot = slot;
            if with_timeout(SERVE_MS, serve_one(stream, &target, &mut slot, &circuits, circuit)).await.is_err() {
                tracing::info!("board: a request took too long; dropped");
            }
            release(&circuits);
            pool.borrow_mut().push(slot);
        });
    }
}

/// Milliseconds left until `deadline` (ms since the epoch), at least 1.
fn left(deadline: f64) -> u32 {
    (deadline - js_sys::Date::now()).clamp(1.0, f64::from(READ_MS)) as u32
}

async fn serve_one(s: DataStream, target: &Target, slot: &mut [u8; SLOT], circuits: &PerCircuit, circuit: u32) -> Result<(), String> {
    let (mut r, mut w) = s.split();
    let mut short = [0u8; SHORT];
    // One deadline for everything the client sends (BW-1).
    let deadline = js_sys::Date::now() + f64::from(READ_MS);
    // The head (and, for a submit, the body after it) into the slot.
    let mut have = 0usize;
    let head_end = with_timeout(left(deadline), async {
        loop {
            if let Some(p) = slot[..have].windows(4).position(|x| x == b"\r\n\r\n") {
                return Ok(p + 4);
            }
            if have >= gateway::MAX_HEAD {
                return Err("head too large".to_owned());
            }
            let n = r.read(&mut slot[have..gateway::MAX_HEAD]).await.map_err(|e| e.to_string())?;
            if n == 0 {
                return Err("closed".to_owned());
            }
            have += n;
        }
    })
    .await;
    let resp: Out = 'resp: {
        let head_end = match head_end {
            Ok(e) => e,
            Err(e) if e == "head too large" => break 'resp Out::Short(gateway::status(431, &mut short)),
            Err(_) => return Ok(()),
        };
        let host = match target {
            Target::Host(h) => h,
            Target::Mirror(m) => {
                // A mirror serves reads; posting needs the owner's onion (G.10, until BD-8).
                let Some(m) = m.upgrade() else { return Ok(()) };
                let m = m.borrow();
                break 'resp match gateway::route(&slot[..head_end], m.served.name_text()) {
                    Err(code) => Out::Short(gateway::status(code, &mut short)),
                    Ok(Route::Pow | Route::Submit(_)) => Out::Short(gateway::refusal(Refusal::Offline, &mut short)),
                    Ok(route) => Out::Shared(m.served.respond(&route)),
                };
            }
        };
        let Some(h) = host.upgrade() else { return Ok(()) };
        let route = gateway::route(&slot[..head_end], h.borrow().served.name_text());
        match route {
            Err(code) => Out::Short(gateway::status(code, &mut short)),
            Ok(Route::Pow) => {
                let info = h.borrow_mut().intake.pow_info(now_s());
                Out::Short(gateway::pow(&info, &mut short))
            }
            Ok(Route::Submit(len)) => {
                drop(h);
                // One submit per circuit per window (G.18.3): a new one takes a new circuit.
                let now = js_sys::Date::now();
                let early = circuits.borrow_mut().iter_mut().find(|x| x.0 == circuit).is_some_and(|x| {
                    let early = x.2 > 0.0 && now - x.2 < SUBMIT_EVERY_MS;
                    if !early {
                        x.2 = now;
                    }
                    early
                });
                if early {
                    break 'resp Out::Short(gateway::refusal(Refusal::Busy, &mut short));
                }
                Out::Short(match submit_one(&mut r, host, slot, head_end, have, len, deadline).await {
                    Ok(Ok((no, seq))) => gateway::answer(no, seq, &mut short),
                    Ok(Err(refusal)) => gateway::refusal(refusal, &mut short),
                    Err(code) => gateway::status(code, &mut short),
                })
            }
            Ok(route) => Out::Shared(h.borrow().served.respond(&route)),
        }
    };
    let bytes = match &resp {
        Out::Short(n) => &short[..*n],
        Out::Shared(b) => &b[..],
    };
    // A reader that does not drain does not keep the slot (BW-1): 5 s, then DRAIN bytes/s.
    let write_ms = (5_000 + bytes.len() as u64 * 1000 / DRAIN).min(u64::from(SERVE_MS)) as u32;
    let _ = with_timeout(write_ms, async {
        w.write_all(bytes).await.map_err(|e| e.to_string())?;
        w.flush().await.map_err(|e| e.to_string())?;
        w.close().await.map_err(|e| e.to_string())
    })
    .await;
    Ok(())
}

/// A response: short ones from the stack buffer (refusals, answers, `/pow`: no allocation),
/// the rest shared with the served state.
enum Out {
    Short(usize),
    Shared(Rc<[u8]>),
}

async fn read_to<R: futures::AsyncRead + Unpin>(r: &mut R, slot: &mut [u8; SLOT], have: &mut usize, want: usize) -> Result<(), String> {
    while *have < want {
        let n = r.read(&mut slot[*have..want]).await.map_err(|e| e.to_string())?;
        if n == 0 {
            return Err("closed".into());
        }
        *have += n;
    }
    Ok(())
}

/// G.6.2 steps 1–9 for one submit: the header (checked before any body byte is read), the
/// body, then the wait for the publish. `Err(status)`: the request itself was bad or slow.
async fn submit_one<R: futures::AsyncRead + Unpin>(r: &mut R, host: &Weak<RefCell<Host>>, slot: &mut [u8; SLOT], body_at: usize, mut have: usize, len: usize, deadline: f64) -> Result<Result<(u64, u64), Refusal>, u16> {
    let end = body_at + len;
    if len < HEADER_LEN || have > end {
        return Err(400);
    }
    with_timeout(left(deadline), read_to(r, slot, &mut have, body_at + HEADER_LEN)).await.map_err(|_| 408u16)?;
    let head: &[u8; HEADER_LEN] = slot[body_at..body_at + HEADER_LEN].try_into().expect("188 bytes");
    let now = now_s();
    let h = host.upgrade().ok_or(503u16)?;
    let (hd, next) = match h.borrow_mut().submit_header(head, len, now) {
        Ok(x) => x,
        Err(refusal) => return Ok(Err(refusal)),
    };
    drop(h);
    let replay_slot = match next {
        Next::Done { no, seq } => return Ok(Ok((no, seq))),
        Next::ReadBody(s) => s,
    };
    with_timeout(left(deadline), read_to(r, slot, &mut have, end)).await.map_err(|_| 408u16)?;
    let h = host.upgrade().ok_or(503u16)?;
    let id = match h.borrow_mut().submit_body(&hd, replay_slot, &slot[body_at + HEADER_LEN..end], now_s()) {
        Ok(id) => id,
        Err(refusal) => return Ok(Err(refusal)),
    };
    drop(h);
    let mut waited = 0;
    while waited < ANSWER_MS {
        sleep_ms(100).await;
        waited += 100;
        let h = host.upgrade().ok_or(503u16)?;
        if let Some(o) = h.borrow_mut().answer(id) {
            return Ok(o);
        }
    }
    Ok(Err(Refusal::Busy))
}
