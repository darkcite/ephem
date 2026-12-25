// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright 2026 Anton (darkcite)
//! Private messages to a channel's owner (docs/P2P-CHAT.md §40), sans-IO: anybody writes without
//! an identity, through Tor, to the onion service that serves the channel; the owner answers while
//! the writer's page is open.
//!
//! - `GET /tip` → the owner's [`Desk::offer`]: one-time keys (X25519 and ML-KEM-768) of this tab and
//!   the work a first message costs, signed with the channel's two keys. A link that names a wrong
//!   onion, or a mirror, cannot take messages in the owner's place.
//! - `POST /tip` with [`OPEN`]: the writer's half of the key exchange, a solved puzzle bound to it,
//!   and the first box. With [`GO_ON`]: the talk's id and a box. Every answer is a box, too, bound to
//!   the request's nonce.
//!
//! The writer asks, the owner's page answers: an answer carries what the owner wrote since. Both
//! keep talks in memory only. The owner's keys last as long as the tab: until then its memory could
//! open what an observer of the onion circuit recorded; nobody else ever sees the boxes.

use blake2::{Blake2s256, Digest};
use ephem_board::pow::{self, Challenge, SOLUTION_LEN};
use ephem_channel::channel::{Signer, signed_by};
use ephem_channel::cid::Cid;
use ephem_crypto::pq::{ANSWER_LEN, Fresh, OFFER_LEN, Offer, answer};
use ephem_crypto::seal::{open_with, seal_with};
use ephem_pqsig::Pin;
use std::collections::{HashSet, VecDeque};
use zeroize::Zeroizing;

/// The puzzle's kind, next to the boards' (`ephem_board::submit::kind`).
pub const POW_KIND: u8 = 0x20;
/// Bytes of one message.
pub const MAX_TEXT: usize = 4096;
/// Messages of one talk: from the writer, from the owner.
pub const MAX_FROM: usize = 50;
pub const MAX_BACK: usize = 100;
/// Talks an owner's tab keeps; more are refused.
pub const MAX_TALKS: usize = 64;
/// The work of a first message: about three board replies. It doubles with every [`CROWD`] talks the
/// owner has not answered, at most [`MAX_SHIFT`] times.
pub const EFFORT: u32 = 2000;
const CROWD: usize = 8;
const MAX_SHIFT: usize = 6;
/// The most a writer solves for: an owner's page never asks for more.
pub const MAX_EFFORT: u32 = EFFORT << MAX_SHIFT;
/// Finished talks remembered, so that a recorded first message opens none again.
const MAX_GONE: usize = 4096;
/// Bytes of the owner's messages in one answer.
const MAX_ANSWER: usize = 32 * 1024;

const OFFER_SIG: &[u8] = b"ephem-tip-offer";
const UNSIGNED: usize = OFFER_LEN + 32 + 4;
/// The largest request body.
pub const MAX_REQUEST: usize = 1 + ANSWER_LEN + 16 + SOLUTION_LEN + BOX + 8 + MAX_TEXT;
/// The largest answer: the offer with its signatures, or a box of messages.
pub const MAX_RESPONSE: usize = 64 * 1024;
const BOX: usize = ephem_crypto::seal::OVERHEAD;
const ID: usize = 16;

/// First byte of a request.
pub const OPEN: u8 = 1;
pub const GO_ON: u8 = 2;

type Key = Zeroizing<[u8; 32]>;

/// Why a request is refused: the HTTP status.
#[derive(Copy, Clone, Debug, PartialEq, Eq)]
pub enum Refusal {
    Malformed = 400,
    /// The proof of work: bad, too little, or for keys this tab no longer has.
    Pow = 403,
    /// Too many messages in this talk.
    Enough = 409,
    /// The owner closed the talk, or their tab started again.
    Gone = 410,
    /// Too many talks.
    Busy = 503,
}

fn take<'a, const N: usize>(b: &mut &'a [u8]) -> Option<&'a [u8; N]> {
    let (a, rest) = b.split_first_chunk::<N>()?;
    *b = rest;
    Some(a)
}

fn id_of(answer: &[u8; ANSWER_LEN]) -> [u8; ID] {
    pow_key(answer)[..ID].try_into().expect("16 of 32 bytes")
}

/// What the puzzle is bound to: the writer's half of the key exchange.
fn pow_key(answer: &[u8; ANSWER_LEN]) -> [u8; 32] {
    let mut h = Blake2s256::new();
    h.update(b"ephem-tip-talk");
    h.update(answer);
    h.finalize().into()
}

/// The nonce a box starts with: its answer is bound to it.
fn nonce_of(sealed: &[u8]) -> &[u8] {
    &sealed[..12]
}

// ---- the owner ----------------------------------------------------------------------------------

pub struct Msg {
    pub mine: bool,
    pub text: String,
    /// Unix seconds.
    pub at: u64,
}

pub struct Talk {
    pub id: [u8; ID],
    pub msgs: Vec<Msg>,
    /// When the writer's page asked last.
    pub seen: u64,
    /// How many of our messages it has.
    pub have: u32,
    up: Key,
    down: Key,
}

impl Talk {
    fn count(&self, mine: bool) -> usize {
        self.msgs.iter().filter(|m| m.mine == mine).count()
    }
}

/// An owner's private messages for one channel.
pub struct Desk {
    /// Whether the owner takes messages (the channel's signed description says the same).
    pub on: bool,
    signer: Signer,
    offer: Offer,
    seed: [u8; 32],
    /// The signed offer for an effort, made once.
    signed: Option<(u32, Vec<u8>)>,
    talks: Vec<Talk>,
    gone: HashSet<[u8; ID]>,
    /// Counts every change the owner's page shows.
    pub changes: u32,
}

impl Desk {
    pub fn new(signer: Signer) -> Self {
        let mut seed = [0; 32];
        ephem_crypto::random(&mut seed);
        Self { on: false, signer, offer: Offer::random(), seed, signed: None, talks: Vec::new(), gone: HashSet::new(), changes: 0 }
    }

    /// New talks first.
    pub fn talks(&self) -> impl Iterator<Item = &Talk> {
        self.talks.iter().rev()
    }

    fn effort(&self) -> u32 {
        let waiting = self.talks.iter().filter(|t| t.count(true) == 0).count();
        EFFORT << (waiting / CROWD).min(MAX_SHIFT)
    }

    /// The body of `GET /tip`.
    pub fn offer(&mut self) -> &[u8] {
        let effort = self.effort();
        if self.signed.as_ref().is_none_or(|(e, _)| *e != effort) {
            let mut b = Vec::with_capacity(UNSIGNED + ephem_channel::channel::SIGNED_BY);
            b.extend_from_slice(self.offer.bytes());
            b.extend_from_slice(&self.seed);
            b.extend_from_slice(&effort.to_be_bytes());
            let sig = self.signer.sign(OFFER_SIG, &b);
            b.extend_from_slice(&sig);
            self.signed = Some((effort, b));
        }
        &self.signed.as_ref().expect("made above").1
    }

    /// The body of a `POST /tip`: the answer's body.
    pub fn request(&mut self, name: &Cid, body: &[u8], now_s: u64) -> Result<Vec<u8>, Refusal> {
        let mut b = body;
        let (i, sealed) = match take::<1>(&mut b).ok_or(Refusal::Malformed)?[0] {
            OPEN => {
                let answer = take::<ANSWER_LEN>(&mut b).ok_or(Refusal::Malformed)?;
                let n = take::<16>(&mut b).ok_or(Refusal::Malformed)?;
                let solution = take::<SOLUTION_LEN>(&mut b).ok_or(Refusal::Malformed)?;
                let effort = u32::from_be_bytes(*take(&mut b).ok_or(Refusal::Malformed)?);
                let i = match self.find(&id_of(answer)) {
                    Ok(i) => i, // the same first message again: its answer got lost
                    Err(Refusal::Gone) if !self.gone.contains(&id_of(answer)) => self.open(name, answer, n, solution, effort, b, now_s)?,
                    Err(e) => return Err(e),
                };
                (i, b)
            }
            GO_ON => (self.find(take(&mut b).ok_or(Refusal::Malformed)?)?, b),
            _ => return Err(Refusal::Malformed),
        };
        self.hear(i, sealed, now_s)
    }

    fn find(&self, id: &[u8; ID]) -> Result<usize, Refusal> {
        self.talks.iter().position(|t| t.id == *id).ok_or(Refusal::Gone)
    }

    #[allow(clippy::too_many_arguments, reason = "the fields of one request")]
    fn open(&mut self, name: &Cid, answer: &[u8; ANSWER_LEN], n: &[u8; 16], solution: &[u8; SOLUTION_LEN], effort: u32, sealed: &[u8], now_s: u64) -> Result<usize, Refusal> {
        if self.talks.len() >= MAX_TALKS {
            return Err(Refusal::Busy);
        }
        // Half is enough: the price may have doubled while the writer solved.
        if effort < self.effort() / 2 || effort > MAX_EFFORT {
            return Err(Refusal::Pow);
        }
        let c = Challenge::new(&name.to_bytes(), &self.seed, POW_KIND, 0, &pow_key(answer), n, effort).ok_or(Refusal::Malformed)?;
        if !pow::verify(&c, solution, effort) {
            return Err(Refusal::Pow);
        }
        let [up, down] = self.offer.accept(answer).map_err(|_| Refusal::Malformed)?.keys();
        let id = id_of(answer);
        // Keys that do not open the box are not worth a place.
        open_with(&up, &id, sealed).ok_or(Refusal::Malformed)?;
        self.talks.push(Talk { id, msgs: Vec::new(), seen: now_s, have: 0, up, down });
        Ok(self.talks.len() - 1)
    }

    fn hear(&mut self, i: usize, sealed: &[u8], now_s: u64) -> Result<Vec<u8>, Refusal> {
        let t = &mut self.talks[i];
        let plain = open_with(&t.up, &t.id, sealed).ok_or(Refusal::Malformed)?;
        let mut b = plain.as_slice();
        let seq = u32::from_be_bytes(*take(&mut b).ok_or(Refusal::Malformed)?) as usize;
        let have = u32::from_be_bytes(*take(&mut b).ok_or(Refusal::Malformed)?);
        let got = t.count(false);
        // `seq` 0 only asks; one we have was sent again, because its answer got lost.
        if seq == got + 1 {
            let text = std::str::from_utf8(b).ok().filter(|s| text_ok(s)).ok_or(Refusal::Malformed)?;
            if got >= MAX_FROM {
                return Err(Refusal::Enough);
            }
            t.msgs.push(Msg { mine: false, text: text.to_owned(), at: now_s });
            self.changes += 1;
        } else if seq > got {
            return Err(Refusal::Malformed);
        }
        if have > t.have {
            t.have = have;
            self.changes += 1;
        }
        t.seen = now_s;
        let mut out = Vec::with_capacity(256);
        out.extend_from_slice(&(t.count(false) as u32).to_be_bytes());
        for m in t.msgs.iter().filter(|m| m.mine).skip(have as usize) {
            if out.len() + m.text.len() > MAX_ANSWER {
                break; // the rest with the next answer
            }
            out.extend_from_slice(&(m.text.len() as u16).to_be_bytes());
            out.extend_from_slice(m.text.as_bytes());
        }
        Ok(seal_with(&t.down, nonce_of(sealed), &out))
    }

    /// The owner writes in talk `id`; false if it cannot be sent.
    pub fn reply(&mut self, id: &[u8], text: &str, now_s: u64) -> bool {
        let Some(t) = self.talks.iter_mut().find(|t| t.id == id) else { return false };
        if !text_ok(text) || t.count(true) >= MAX_BACK {
            return false;
        }
        t.msgs.push(Msg { mine: true, text: text.to_owned(), at: now_s });
        self.changes += 1;
        true
    }

    /// The owner deletes talk `id`: the writer's page is told that it is over.
    pub fn close(&mut self, id: &[u8]) {
        let Some(i) = self.talks.iter().position(|t| t.id == id) else { return };
        let t = self.talks.remove(i);
        if self.gone.len() >= MAX_GONE {
            // New keys and a new puzzle: what was recorded for the old ones opens nothing.
            self.gone.clear();
            self.offer = Offer::random();
            ephem_crypto::random(&mut self.seed);
            self.signed = None;
        }
        self.gone.insert(t.id);
        self.changes += 1;
    }
}

/// Whether `text` can be a message: not empty, short enough, nothing in it that disguises it.
pub fn text_ok(text: &str) -> bool {
    !text.is_empty() && text.len() <= MAX_TEXT && ephem_proto::text::body_ok(text)
}

// ---- the writer ---------------------------------------------------------------------------------

/// What the first message has to solve.
pub struct Work {
    pub seed: [u8; 32],
    pub k: [u8; 32],
    pub effort: u32,
}

/// The writer's side of one talk.
pub struct Writer {
    answer: Box<[u8; ANSWER_LEN]>,
    id: [u8; ID],
    up: Key,
    down: Key,
    /// The solved puzzle, until the owner's page answered once.
    solved: Option<([u8; 16], [u8; SOLUTION_LEN], u32)>,
    /// Our messages the owner has; the owner's we have.
    got: u32,
    have: u32,
    /// Nonces of the requests under way: an answer belongs to one of them.
    asked: VecDeque<[u8; 12]>,
}

impl Writer {
    /// A talk with the owner of channel `name`, from their page's `offer`. `None`: not theirs.
    pub fn new(name: &Cid, offer: &[u8], pin: Option<&Pin>) -> Option<(Self, Work)> {
        let (body, sig) = offer.split_at_checked(UNSIGNED)?;
        signed_by(name, OFFER_SIG, body, sig, pin)?;
        let mut b = body;
        let keys = take::<OFFER_LEN>(&mut b)?;
        let seed = *take::<32>(&mut b)?;
        let effort = u32::from_be_bytes(*take(&mut b)?);
        if effort > MAX_EFFORT {
            return None;
        }
        let mut a = Box::new([0; ANSWER_LEN]);
        let fresh: Fresh = answer(keys, &mut a).ok()?;
        let [up, down] = fresh.keys();
        let work = Work { seed, k: pow_key(&a), effort };
        Some((Self { id: id_of(&a), answer: a, up, down, solved: None, got: 0, have: 0, asked: VecDeque::with_capacity(4) }, work))
    }

    pub fn solved(&mut self, n: [u8; 16], solution: [u8; SOLUTION_LEN], effort: u32) {
        self.solved = Some((n, solution, effort));
    }

    /// How many of our messages the owner's page has.
    pub fn got(&self) -> u32 {
        self.got
    }

    /// A request body: with `text`, or an empty one to ask what the owner wrote. The same text again
    /// after a lost answer arrives once.
    pub fn request(&mut self, text: &str) -> Vec<u8> {
        let mut out = Vec::with_capacity(MAX_REQUEST - MAX_TEXT + text.len());
        match &self.solved {
            Some((n, solution, effort)) => {
                out.push(OPEN);
                out.extend_from_slice(&*self.answer);
                out.extend_from_slice(n);
                out.extend_from_slice(solution);
                out.extend_from_slice(&effort.to_be_bytes());
            }
            None => {
                out.push(GO_ON);
                out.extend_from_slice(&self.id);
            }
        }
        let mut plain = Zeroizing::new(Vec::with_capacity(8 + text.len()));
        plain.extend_from_slice(&if text.is_empty() { 0 } else { self.got + 1 }.to_be_bytes());
        plain.extend_from_slice(&self.have.to_be_bytes());
        plain.extend_from_slice(text.as_bytes());
        let sealed = seal_with(&self.up, &self.id, &plain);
        if self.asked.len() == 4 {
            self.asked.pop_front();
        }
        self.asked.push_back(nonce_of(&sealed).try_into().expect("12 bytes"));
        out.extend_from_slice(&sealed);
        out
    }

    /// The owner's new messages in an answer; `None`: not an answer to what we asked.
    pub fn hear(&mut self, sealed: &[u8]) -> Option<Vec<String>> {
        let (at, plain) = self.asked.iter().enumerate().find_map(|(i, n)| Some((i, open_with(&self.down, n, sealed)?)))?;
        self.asked.remove(at);
        let mut b = plain.as_slice();
        let got = u32::from_be_bytes(*take(&mut b)?);
        let mut texts = Vec::new();
        while !b.is_empty() {
            let n = u16::from_be_bytes(*take(&mut b)?) as usize;
            let (t, rest) = b.split_at_checked(n)?;
            texts.push(std::str::from_utf8(t).ok().filter(|s| text_ok(s))?.to_owned());
            b = rest;
        }
        self.solved = None;
        self.got = self.got.max(got);
        self.have += texts.len() as u32;
        Some(texts)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use ephem_channel::channel::Channel;
    use equix::SolverMemory;

    fn channel(seed: u8) -> Channel {
        Channel::new(&[seed; 32], "t", "", 1).unwrap()
    }

    /// Solves with effort 1 instead of what the desk asks for.
    fn solve(name: &Cid, w: &Work) -> ([u8; 16], [u8; SOLUTION_LEN]) {
        let mut n = [0; 16];
        let mut c = Challenge::new(&name.to_bytes(), &w.seed, POW_KIND, 0, &w.k, &n, w.effort).unwrap();
        let s = pow::solve(&mut c, &mut n, w.effort, &mut SolverMemory::new(), u32::MAX).unwrap();
        (n, s)
    }

    /// A writer whose puzzle is already accepted: the tests of the talk do not spend minutes on it.
    fn writer(desk: &mut Desk, name: &Cid, text: &str) -> (Writer, Result<Vec<u8>, Refusal>) {
        let (mut w, _) = Writer::new(name, desk.offer(), None).unwrap();
        let [up, down] = desk.offer.accept(&w.answer).unwrap().keys();
        desk.talks.push(Talk { id: w.id, msgs: Vec::new(), seen: 0, have: 0, up, down });
        let r = w.request(text);
        let a = desk.request(name, &r, 5);
        (w, a)
    }

    #[test]
    fn a_talk_with_lost_answers() {
        let ch = channel(1);
        let name = ch.name();
        let mut d = Desk::new(ch.signer());
        let (mut w, a) = writer(&mut d, &name, "hello");
        assert_eq!(w.hear(&a.unwrap()).unwrap(), Vec::<String>::new());
        let id = w.id;
        assert!(d.reply(&id, "who is this?", 6));
        // The answer to the next message gets lost; it is sent again and arrives once.
        let lost = w.request("someone");
        d.request(&name, &lost, 7).unwrap();
        let again = w.request("someone");
        assert_eq!(w.hear(&d.request(&name, &again, 8).unwrap()).unwrap(), ["who is this?"]);
        let ask = w.request("");
        assert!(w.hear(&d.request(&name, &ask, 9).unwrap()).unwrap().is_empty(), "a message arrives once");
        let t = d.talks().next().unwrap();
        let said: Vec<_> = t.msgs.iter().map(|m| (m.mine, m.text.as_str())).collect();
        assert_eq!(said, [(false, "hello"), (true, "who is this?"), (false, "someone")]);
        assert_eq!((t.seen, t.have), (9, 1));
        // An old answer does not count for a new question.
        let ask = w.request("");
        let old = d.request(&name, &ask, 10).unwrap();
        w.hear(&old).unwrap();
        w.request("");
        assert!(w.hear(&old).is_none());
        d.close(&id);
        assert_eq!(d.request(&name, &w.request(""), 11), Err(Refusal::Gone));
    }

    #[test]
    fn a_first_message_costs_work_once() {
        let ch = channel(2);
        let name = ch.name();
        let mut d = Desk::new(ch.signer());
        let (mut w, work) = Writer::new(&name, d.offer(), Some(&ch.pin())).unwrap();
        assert_eq!(work.effort, EFFORT);
        w.solved([1; 16], [2; SOLUTION_LEN], work.effort);
        assert_eq!(d.request(&name, &w.request("hi"), 1), Err(Refusal::Pow), "not solved");
        let cheap = Work { effort: 1, ..work };
        let (n, s) = solve(&name, &cheap);
        w.solved(n, s, 1);
        assert_eq!(d.request(&name, &w.request("hi"), 1), Err(Refusal::Pow), "too little");
        assert_eq!(d.talks.len(), 0);
        assert_eq!(d.request(&name, &[OPEN, 1, 2], 1), Err(Refusal::Malformed));
        assert_eq!(d.request(&name, &[], 1), Err(Refusal::Malformed));
    }

    #[test]
    #[ignore = "solves a real puzzle: cargo test --release -p ephem-tip -- --ignored"]
    fn a_solved_first_message_opens_a_talk_and_a_recording_of_it_none() {
        let ch = channel(3);
        let name = ch.name();
        let mut d = Desk::new(ch.signer());
        let (mut w, work) = Writer::new(&name, d.offer(), Some(&ch.pin())).unwrap();
        let (n, s) = solve(&name, &work);
        w.solved(n, s, work.effort);
        let first = w.request("hi");
        w.hear(&d.request(&name, &first, 1).unwrap()).unwrap();
        d.request(&name, &first, 2).unwrap();
        assert_eq!(d.talks().next().unwrap().msgs.len(), 1, "sent twice, there once");
        d.close(&w.id);
        assert_eq!(d.request(&name, &first, 3), Err(Refusal::Gone));
        assert_eq!(d.talks.len(), 0);
    }

    #[test]
    fn an_offer_is_the_owners() {
        let (ch, other) = (channel(4), channel(5));
        let mut d = Desk::new(ch.signer());
        let mut o = d.offer().to_vec();
        assert!(Writer::new(&ch.name(), &o, Some(&ch.pin())).is_some());
        assert!(Writer::new(&other.name(), &o, None).is_none(), "somebody else's channel");
        assert!(Writer::new(&ch.name(), &o, Some(&other.pin())).is_none(), "another second key");
        o[7] ^= 1;
        assert!(Writer::new(&ch.name(), &o, None).is_none(), "altered");
        assert!(Writer::new(&ch.name(), &o[..40], None).is_none());
    }

    #[test]
    fn a_crowd_makes_it_dearer_and_limits_hold() {
        let ch = channel(6);
        let name = ch.name();
        let mut d = Desk::new(ch.signer());
        let mut first = None;
        for i in 0..MAX_TALKS {
            assert_eq!(d.effort(), EFFORT << (i / CROWD).min(MAX_SHIFT));
            let (w, a) = writer(&mut d, &name, "x");
            a.unwrap();
            first.get_or_insert(w);
        }
        let mut w = first.unwrap();
        for _ in 0..3 {
            let r = w.request("more");
            let a = d.request(&name, &r, 2);
            w.hear(&a.unwrap());
        }
        w.got = MAX_FROM as u32;
        let t = d.talks.iter_mut().find(|t| t.id == w.id).unwrap();
        while t.count(false) < MAX_FROM {
            t.msgs.push(Msg { mine: false, text: "x".into(), at: 0 });
        }
        assert_eq!(d.request(&name, &w.request("one too many"), 3), Err(Refusal::Enough));
        assert!(!d.reply(&w.id, "", 1) && !d.reply(&w.id, &"x".repeat(MAX_TEXT + 1), 1) && !d.reply(&w.id, "a\u{202e}b", 1));
        let mut n = Writer::new(&name, d.offer(), None).unwrap().0;
        n.solved([0; 16], [0; SOLUTION_LEN], MAX_EFFORT);
        assert_eq!(d.request(&name, &n.request("x"), 4), Err(Refusal::Busy));
        // A long answer comes in parts.
        let id = w.id;
        for _ in 0..20 {
            assert!(d.reply(&id, &"y".repeat(MAX_TEXT), 1));
        }
        let mut all = 0;
        for _ in 0..4 {
            let r = w.request("");
            let a = d.request(&name, &r, 5).unwrap();
            assert!(a.len() < MAX_RESPONSE);
            all += w.hear(&a).unwrap().len();
        }
        assert_eq!(all, 20);
    }
}
