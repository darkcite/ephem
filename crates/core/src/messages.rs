// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright 2026 Anton (darkcite)
//! Message state of one chat (§11.3, §11.7): the pending ring, the unconfirmed edits and
//! deletes, and self-destruct timers.
//!
//! Both are fixed-capacity and allocated once per chat (setup path). Nothing here grows.

use ephem_proto::frame::{MAX_TEXT, rflags};

/// Unacknowledged CHAT records kept for resend (§11.3).
pub const PENDING_CAP: usize = 256;
/// Live self-destruct timers per direction. Overflow expires the oldest early (never late).
pub const TTL_CAP: usize = 256;
/// EDIT and DELETE records kept until the peer confirmed them (§11.3).
pub const EDITS_CAP: usize = 32;
pub const DELETES_CAP: usize = 256;
/// Allowed self-destruct values (§11.7), seconds. 0 = off.
pub const TTL_CHOICES: [u32; 7] = [0, 5, 30, 60, 300, 3_600, 86_400];

/// A message: its sender's member index (`PeerIdx`, §11.3: 0/1 in a 1:1 chat, the room index in
/// a room) and the sender's `chat_seq`. The same on every member's device.
#[derive(Copy, Clone, Debug, PartialEq, Eq)]
pub struct MsgRef {
    pub sender: u8,
    pub seq: u64,
}

impl MsgRef {
    pub const NONE: Self = Self { sender: 0, seq: 0 };
}

/// One pending CHAT: the exact record body fields, so a resend is byte-identical in meaning.
#[derive(Copy, Clone)]
pub struct Slot {
    pub seq: u64,
    pub rflags: u8,
    /// Removed before it was ever delivered: skipped on resend.
    pub deleted: bool,
    /// Transmitted at least once, so the peer may have it although no ACK came: a later edit or
    /// delete must then reach the peer too (C-3).
    pub sent: bool,
    pub ttl_s: u32,
    pub reply: MsgRef,
    pub len: u16,
    pub text: [u8; MAX_TEXT],
}

impl Slot {
    const EMPTY: Self = Self { seq: 0, rflags: 0, deleted: false, sent: false, ttl_s: 0, reply: MsgRef::NONE, len: 0, text: [0; MAX_TEXT] };

    #[inline(always)]
    pub fn text(&self) -> &[u8] {
        &self.text[..self.len as usize]
    }

    fn wipe(&mut self) {
        self.text[..self.len as usize].fill(0);
        self.seq = 0;
        self.rflags = 0;
        self.deleted = false;
        self.sent = false;
        self.ttl_s = 0;
        self.reply = MsgRef::NONE;
        self.len = 0;
    }
}

/// Ring of unacknowledged CHATs, indexed by `seq % PENDING_CAP`. Entries are the contiguous
/// range `acked+1 ..= last`, so no search is ever needed.
pub struct Pending {
    slots: Box<[Slot]>,
    acked: u64,
    last: u64,
    /// The first message this link was given: a member that joined later cannot ask for the files
    /// of earlier ones.
    first: u64,
}

impl Pending {
    pub fn new() -> Self {
        Self { slots: vec![Slot::EMPTY; PENDING_CAP].into_boxed_slice(), acked: 0, last: 0, first: 0 }
    }

    #[inline(always)]
    pub fn acked(&self) -> u64 {
        self.acked
    }

    #[inline(always)]
    pub fn last(&self) -> u64 {
        self.last
    }

    /// Whether the peer was ever sent (or is waiting for) message `seq`.
    #[inline]
    pub fn given(&self, seq: u64) -> bool {
        self.first != 0 && (self.first..=self.last).contains(&seq)
    }

    #[inline(always)]
    pub fn is_full(&self) -> bool {
        self.last - self.acked >= PENDING_CAP as u64
    }

    #[inline(always)]
    fn idx(seq: u64) -> usize {
        (seq % PENDING_CAP as u64) as usize
    }

    /// A room link opened mid-conversation starts at the sender's current sequence number
    /// (§14.3). Only on an empty ring.
    pub fn rebase(&mut self, seq: u64) -> bool {
        if self.last != self.acked || self.last > seq {
            return false;
        }
        self.acked = seq;
        self.last = seq;
        true
    }

    /// Appends a CHAT with an explicit `seq` > `last` (rooms: the same sequence number goes to
    /// every member's link, §14.3). Sequence numbers skipped on this link become deleted slots,
    /// never sent. `None` if the ring cannot hold it.
    ///
    /// A link that waits for nothing any more starts over at `seq`, however wide the gap is: a
    /// member that was away for more than a ring of messages could otherwise never be sent
    /// anything again (C-11).
    pub fn push_at(&mut self, seq: u64, rflags: u8, ttl_s: u32, reply: MsgRef, text: &[u8]) -> Option<&Slot> {
        if seq <= self.last {
            return None;
        }
        self.trim();
        if self.last == self.acked {
            self.rebase(seq - 1);
        }
        if seq - self.acked > PENDING_CAP as u64 {
            return None;
        }
        while self.last + 1 < seq {
            self.last += 1;
            let s = &mut self.slots[Self::idx(self.last)];
            s.wipe();
            s.seq = self.last;
            s.deleted = true;
        }
        Some(self.push(rflags, ttl_s, reply, text))
    }

    /// Our member index became `me` (it was the other one of 0 and 1): replies to our own messages
    /// name us by it. Only before the first connection, when no other message exists.
    pub fn renumber(&mut self, me: u8) {
        for seq in self.acked + 1..=self.last {
            let s = &mut self.slots[Self::idx(seq)];
            if s.reply != MsgRef::NONE {
                s.reply.sender = me;
            }
        }
    }

    /// Frees the deleted slots at the head: they are never sent, so nothing is ever acknowledged
    /// for them alone.
    pub fn trim(&mut self) {
        while self.acked < self.last && self.slots[Self::idx(self.acked + 1)].deleted {
            self.acked += 1;
            self.slots[Self::idx(self.acked)].wipe();
        }
    }

    /// Appends the next CHAT (seq = last + 1). The caller checked `is_full`.
    pub fn push(&mut self, rflags: u8, ttl_s: u32, reply: MsgRef, text: &[u8]) -> &Slot {
        debug_assert!(!self.is_full() && text.len() <= MAX_TEXT);
        self.last += 1;
        if self.first == 0 {
            self.first = self.last;
        }
        let s = &mut self.slots[Self::idx(self.last)];
        s.seq = self.last;
        s.rflags = rflags;
        s.deleted = false;
        s.sent = false;
        s.ttl_s = ttl_s;
        s.reply = reply;
        s.len = text.len() as u16;
        s.text[..text.len()].copy_from_slice(text);
        s
    }

    /// A pending slot, if `seq` is still unacknowledged.
    pub fn get_mut(&mut self, seq: u64) -> Option<&mut Slot> {
        (seq > self.acked && seq <= self.last).then(|| &mut self.slots[Self::idx(seq)])
    }

    pub fn get(&self, seq: u64) -> Option<&Slot> {
        (seq > self.acked && seq <= self.last).then(|| &self.slots[Self::idx(seq)])
    }

    /// Whether a file is waiting.
    pub fn has_files(&self) -> bool {
        (self.acked + 1..=self.last).any(|seq| {
            let s = &self.slots[Self::idx(seq)];
            !s.deleted && s.rflags & rflags::FILE != 0
        })
    }

    /// Cumulative ACK: frees and wipes every slot up to `seq`. Returns false for a bogus ACK.
    pub fn ack(&mut self, seq: u64) -> bool {
        if seq > self.last {
            return false;
        }
        while self.acked < seq {
            self.acked += 1;
            self.slots[Self::idx(self.acked)].wipe();
        }
        true
    }

    /// Wipes everything (chat closed).
    pub fn clear(&mut self) {
        for s in self.slots.iter_mut() {
            s.wipe();
        }
        self.acked = self.last;
    }
}

impl Default for Pending {
    fn default() -> Self {
        Self::new()
    }
}

/// `frame` of an operation not transmitted on the current path.
const UNSENT: u64 = u64::MAX;

#[derive(Copy, Clone)]
struct Edit {
    seq: u64,
    frame: u64,
    len: u16,
    text: [u8; MAX_TEXT],
}

#[derive(Copy, Clone)]
struct Delete {
    msg: MsgRef,
    frame: u64,
}

/// EDIT and DELETE records the peer has not confirmed (C-3). They carry no `chat_seq` of their
/// own, so before this a record in flight when the path died was gone, and so was an edit or a
/// delete of a message whose ACK got lost: the peer kept showing the old text.
///
/// `frame` is the transport frame that carried the record on the current path. The peer's ACK
/// names how many frames it opened (§11.3), which confirms the operation. After a new handshake
/// every operation left is sent again; applying one twice changes nothing.
///
/// Fixed capacity, allocated with the chat. An edit replaces an earlier one of the same message,
/// a delete drops the message's edit.
pub struct Ops {
    edits: Box<[Edit]>,
    n_edits: usize,
    deletes: Box<[Delete]>,
    n_deletes: usize,
}

impl Ops {
    pub fn new() -> Self {
        Self {
            edits: vec![Edit { seq: 0, frame: UNSENT, len: 0, text: [0; MAX_TEXT] }; EDITS_CAP].into_boxed_slice(),
            n_edits: 0,
            deletes: vec![Delete { msg: MsgRef::NONE, frame: UNSENT }; DELETES_CAP].into_boxed_slice(),
            n_deletes: 0,
        }
    }

    #[inline(always)]
    pub fn edits(&self) -> usize {
        self.n_edits
    }

    #[inline(always)]
    pub fn deletes(&self) -> usize {
        self.n_deletes
    }

    /// Queues the new text of our message `seq`; its position, or `None` if full.
    pub fn edit(&mut self, seq: u64, text: &[u8]) -> Option<usize> {
        debug_assert!(text.len() <= MAX_TEXT);
        let i = match self.edits[..self.n_edits].iter().position(|e| e.seq == seq) {
            Some(i) => i,
            None if self.n_edits == EDITS_CAP => return None,
            None => {
                self.n_edits += 1;
                self.n_edits - 1
            }
        };
        let e = &mut self.edits[i];
        e.text[..e.len as usize].fill(0);
        e.text[..text.len()].copy_from_slice(text);
        (e.seq, e.len, e.frame) = (seq, text.len() as u16, UNSENT);
        Some(i)
    }

    /// Queues a delete; its position, or `None` if full. `own`: a message of ours, whose waiting
    /// edit is dropped.
    pub fn delete(&mut self, msg: MsgRef, own: bool) -> Option<usize> {
        let i = match self.deletes[..self.n_deletes].iter().position(|d| d.msg == msg) {
            Some(i) => i,
            None if self.n_deletes == DELETES_CAP => return None,
            None => {
                self.n_deletes += 1;
                self.n_deletes - 1
            }
        };
        self.deletes[i] = Delete { msg, frame: UNSENT };
        if own && let Some(e) = self.edits[..self.n_edits].iter().position(|e| e.seq == msg.seq) {
            self.drop_edit(e);
        }
        Some(i)
    }

    /// Whether a delete of `msg` is waiting.
    pub fn deleting(&self, msg: MsgRef) -> bool {
        self.deletes[..self.n_deletes].iter().any(|d| d.msg == msg)
    }

    /// Edit `i` for transmission in frame `frame`.
    pub fn send_edit(&mut self, i: usize, frame: u64) -> (u64, &[u8]) {
        let e = &mut self.edits[i];
        e.frame = frame;
        (e.seq, &e.text[..e.len as usize])
    }

    /// Delete `i` for transmission in frame `frame`.
    pub fn send_delete(&mut self, i: usize, frame: u64) -> MsgRef {
        self.deletes[i].frame = frame;
        self.deletes[i].msg
    }

    /// The peer opened the first `frames` frames of this path.
    pub fn confirm(&mut self, frames: u64) {
        self.retain_edits(|e| e.frame >= frames);
        self.retain_deletes(|d| d.frame >= frames);
    }

    /// A new path: nothing on it has carried any of these yet.
    pub fn unsend(&mut self) {
        self.edits[..self.n_edits].iter_mut().for_each(|e| e.frame = UNSENT);
        self.deletes[..self.n_deletes].iter_mut().for_each(|d| d.frame = UNSENT);
    }

    /// The peer restarted (C-4): it no longer has our messages up to `acked`.
    pub fn forget_upto(&mut self, me: u8, acked: u64) {
        self.retain_deletes(|d| d.msg.sender != me || d.msg.seq > acked);
        self.retain_edits(|e| e.seq > acked);
    }

    /// Wipes everything (chat closed).
    pub fn clear(&mut self) {
        self.n_deletes = 0;
        while self.n_edits > 0 {
            self.drop_edit(self.n_edits - 1);
        }
    }

    fn retain_edits(&mut self, keep: impl Fn(&Edit) -> bool) {
        let mut i = 0;
        while i < self.n_edits {
            if keep(&self.edits[i]) { i += 1 } else { self.drop_edit(i) }
        }
    }

    fn retain_deletes(&mut self, keep: impl Fn(&Delete) -> bool) {
        let mut n = 0;
        for i in 0..self.n_deletes {
            let d = self.deletes[i];
            if keep(&d) {
                self.deletes[n] = d;
                n += 1;
            }
        }
        self.n_deletes = n;
    }

    fn drop_edit(&mut self, i: usize) {
        self.n_edits -= 1;
        self.edits.swap(i, self.n_edits);
        let e = &mut self.edits[self.n_edits];
        e.text[..e.len as usize].fill(0);
        e.len = 0;
    }
}

impl Default for Ops {
    fn default() -> Self {
        Self::new()
    }
}

/// After the peer restarted (C-4) its earlier messages are known by `seq + RESTART_SHIFT`, here
/// and in the UI, so its new numbering (from 1 again) never names an old message. Sums stay exact
/// in a JS number for hundreds of restarts of one chat.
pub const RESTART_SHIFT: u64 = 1 << 44;

/// A self-destruct countdown.
#[derive(Copy, Clone, Debug, PartialEq, Eq)]
pub struct Timer {
    pub msg: MsgRef,
    pub ttl_ms: u64,
    /// 0 = not started.
    pub deadline_ms: u64,
    /// A file whose content has not been shown yet: its countdown allows [`HOLD_MS`] more, until
    /// [`Timers::release`].
    pub held: bool,
}

/// Time to load a file with a self-destruct timer, after it was announced on screen (§11.8).
pub const HOLD_MS: u64 = 600_000;

impl Timer {
    /// Starts the countdown, once.
    #[inline]
    pub fn start(&mut self, now_ms: u64) {
        if self.deadline_ms == 0 {
            self.deadline_ms = now_ms.saturating_add(self.ttl_ms + if self.held { HOLD_MS } else { 0 });
        }
    }

    /// See [`Timers::release`].
    #[inline]
    pub fn release(&mut self, now_ms: u64) {
        (self.held, self.deadline_ms) = (false, 0);
        self.start(now_ms);
    }
}

/// Self-destruct timers for one direction.
pub struct Timers {
    t: [Timer; TTL_CAP],
    n: usize,
}

impl Timers {
    pub const fn new() -> Self {
        Self { t: [Timer { msg: MsgRef::NONE, ttl_ms: 0, deadline_ms: 0, held: false }; TTL_CAP], n: 0 }
    }

    /// Registers a message with a TTL (countdown not started). If full, the oldest entry is
    /// returned so the caller expires it now.
    pub fn add(&mut self, msg: MsgRef, ttl_s: u32, held: bool) -> Option<MsgRef> {
        let mut evicted = None;
        if self.n == TTL_CAP {
            evicted = Some(self.t[0].msg);
            self.t.copy_within(1.., 0);
            self.n -= 1;
        }
        self.t[self.n] = Timer { msg, ttl_ms: ttl_s as u64 * 1000, deadline_ms: 0, held };
        self.n += 1;
        evicted
    }

    /// Starts countdowns of every registered message with `seq <= upto`.
    pub fn start_upto(&mut self, upto: u64, now_ms: u64) {
        for t in self.t[..self.n].iter_mut() {
            if t.msg.seq <= upto {
                t.start(now_ms);
            }
        }
    }

    /// Starts the countdown of message `seq` alone.
    pub fn start(&mut self, seq: u64, now_ms: u64) {
        if let Some(t) = self.t[..self.n].iter_mut().find(|t| t.msg.seq == seq) {
            t.start(now_ms);
        }
    }

    /// The content of file `seq` is on screen (or will never come): its countdown starts now.
    pub fn release(&mut self, seq: u64, now_ms: u64) {
        if let Some(t) = self.t[..self.n].iter_mut().find(|t| t.msg.seq == seq && t.held) {
            t.release(now_ms);
        }
    }

    /// The registered timers.
    pub fn as_slice(&self) -> &[Timer] {
        &self.t[..self.n]
    }

    /// The peer restarted: its messages are renumbered ([`RESTART_SHIFT`]), countdowns go on.
    pub fn shift(&mut self) {
        for t in self.t[..self.n].iter_mut() {
            t.msg.seq = t.msg.seq.saturating_add(RESTART_SHIFT);
        }
    }

    /// Our member index became `me` ([`Pending::renumber`]).
    pub fn renumber(&mut self, me: u8) {
        for t in self.t[..self.n].iter_mut() {
            t.msg.sender = me;
        }
    }

    /// Forgets a message (deleted before expiry).
    pub fn remove(&mut self, seq: u64) {
        if let Some(i) = self.t[..self.n].iter().position(|t| t.msg.seq == seq) {
            self.t.copy_within(i + 1..self.n, i);
            self.n -= 1;
        }
    }

    /// Removes and reports every expired message.
    pub fn expire(&mut self, now_ms: u64, mut f: impl FnMut(MsgRef)) {
        let mut i = 0;
        while i < self.n {
            let t = self.t[i];
            if t.deadline_ms != 0 && t.deadline_ms <= now_ms {
                f(t.msg);
                self.t.copy_within(i + 1..self.n, i);
                self.n -= 1;
            } else {
                i += 1;
            }
        }
    }
}

impl Default for Timers {
    fn default() -> Self {
        Self::new()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const NONE: MsgRef = MsgRef::NONE;

    #[test]
    fn pending_ring() {
        let mut p = Pending::new();
        for i in 0..PENDING_CAP {
            assert!(!p.is_full());
            assert_eq!(p.push(0, 0, NONE, &[i as u8]).seq, i as u64 + 1);
        }
        assert!(p.is_full());
        assert!(!p.ack(PENDING_CAP as u64 + 1), "ack beyond last");
        assert!(p.ack(10));
        assert!(p.get(10).is_none() && p.get(11).is_some());
        assert_eq!(p.push(0, 0, NONE, b"x").seq, PENDING_CAP as u64 + 1);
        assert_eq!(p.get(PENDING_CAP as u64 + 1).unwrap().text(), b"x");
        assert_eq!(p.get(11).unwrap().text(), &[10]);
        p.clear();
        assert!(p.get(12).is_none());

        let mut p = Pending::new();
        assert!(p.push_at(5, 0, 0, NONE, b"a").is_some(), "room link joined at seq 5");
        assert_eq!(p.acked(), 4, "an empty ring starts at the first message");
        assert!(p.push_at(8, 0, 0, NONE, b"a").is_some());
        assert!(p.get(7).unwrap().deleted, "skipped seq never sent");
        assert!(p.push_at(8, 0, 0, NONE, b"b").is_none(), "not increasing");
        assert!(p.push_at(5 + PENDING_CAP as u64, 0, 0, NONE, b"c").is_none(), "beyond the ring");
        let mut p = Pending::new();
        assert!(p.rebase(1000) && p.push_at(1001, 0, 0, NONE, b"x").is_some(), "joined late, no gap");
        assert!(!p.rebase(5), "not on a non-empty ring");
    }

    /// C-11: a gap wider than the ring is refused only while something is waiting.
    #[test]
    fn ring_starts_over_after_a_long_absence() {
        let mut p = Pending::new();
        for s in 1..=PENDING_CAP as u64 {
            assert!(p.push_at(s, 0, 0, NONE, b"m").is_some());
        }
        assert!(p.push_at(600, 0, 0, NONE, b"m").is_none(), "full");
        assert!(p.ack(PENDING_CAP as u64));
        assert_eq!(p.push_at(601, 0, 0, NONE, b"m").unwrap().seq, 601);
        assert_eq!((p.acked(), p.last()), (600, 601), "no filler slots");
        // Deleted messages alone do not count as waiting: nothing will ever be acknowledged for them.
        p.get_mut(601).unwrap().deleted = true;
        assert!(p.push_at(2000, 0, 0, NONE, b"m").is_some());
    }

    #[test]
    fn ops_confirm_replay_and_limits() {
        let mut o = Ops::new();
        let m = |seq| MsgRef { sender: 1, seq };
        assert_eq!((o.edit(1, b"a"), o.edit(2, b"b"), o.edit(1, b"cc")), (Some(0), Some(1), Some(0)));
        assert_eq!(o.send_edit(0, 7), (1, &b"cc"[..]));
        assert_eq!(o.delete(m(2), true), Some(0));
        assert_eq!(o.edits(), 1, "the delete replaces the edit");
        assert_eq!(o.send_delete(0, 8), m(2));
        o.confirm(8);
        assert_eq!((o.edits(), o.deletes()), (0, 1), "frames 0..=7 arrived");
        o.unsend();
        o.confirm(100);
        assert_eq!(o.deletes(), 1, "not sent on this path");
        o.forget_upto(1, 2);
        assert_eq!(o.deletes(), 0);
        for i in 0..EDITS_CAP as u64 {
            assert!(o.edit(i, b"x").is_some());
        }
        assert!(o.edit(999, b"x").is_none() && o.edit(3, b"y").is_some(), "bounded; a queued one can change");
        for i in 0..DELETES_CAP as u64 {
            assert!(o.delete(m(i), false).is_some());
        }
        assert!(o.delete(m(999), false).is_none());
        o.clear();
        assert_eq!((o.edits(), o.deletes()), (0, 0));
    }

    #[test]
    fn timers() {
        let mut t = Timers::new();
        t.add(MsgRef { sender: 0, seq: 1 }, 5, false);
        t.add(MsgRef { sender: 0, seq: 2 }, 30, false);
        t.start_upto(1, 1000);
        let mut out = [0u64; 4];
        let mut n = 0;
        t.expire(5999, |m| {
            out[n] = m.seq;
            n += 1
        });
        assert_eq!(n, 0);
        t.expire(6000, |m| {
            out[n] = m.seq;
            n += 1
        });
        assert_eq!((n, out[0]), (1, 1));
        t.expire(u64::MAX, |_| n += 1);
        assert_eq!(n, 1, "seq 2 never started");
        for s in 0..TTL_CAP as u64 {
            assert!(t.add(MsgRef { sender: 1, seq: 10 + s }, 5, false).is_none() || s == TTL_CAP as u64 - 1);
        }
        assert_eq!(t.add(MsgRef { sender: 1, seq: 999 }, 5, false), Some(MsgRef { sender: 1, seq: 10 }));
    }
}
