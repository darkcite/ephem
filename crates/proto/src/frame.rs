// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright 2026 Anton (darkcite)
//! DataChannel frames (§11.1) and inner records (§11.2).
//!
//! Outer header (12 B, authenticated as AAD): `ver u8 | ftype u8 | flags u16 | seq u64`.
//! Inner records (inside the ciphertext): `rtype u8 | rflags u8 | len u16 | body`.

use crate::FRAME_VERSION;
use crate::buf::{Buf, Rd};

pub const HEADER_LEN: usize = 12;
pub const TAG_LEN: usize = 16;
/// Largest frame on the wire (cross-browser safe DataChannel message).
pub const MAX_FRAME: usize = 16 * 1024;
/// The longest WAKE or MAIL record body.
pub const MAX_NOTE: usize = 4096;
/// The longest CALL record body: a call's description, cut down to what it needs, is 3 to 5 KB.
pub const MAX_CALL: usize = 12 * 1024;
/// Largest plaintext chat body.
pub const MAX_TEXT: usize = 4096;

#[repr(u8)]
#[derive(Copy, Clone, Debug, PartialEq, Eq)]
pub enum FrameType {
    Handshake = 1,
    Transport = 2,
}

#[derive(Copy, Clone, Debug, PartialEq, Eq)]
pub struct Header {
    pub ftype: FrameType,
    pub flags: u16,
    pub seq: u64,
}

impl Header {
    pub fn write(&self, out: &mut [u8]) -> Result<(), ()> {
        let mut b = Buf::new(out.get_mut(..HEADER_LEN).ok_or(())?);
        b.u8(FRAME_VERSION)?;
        b.u8(self.ftype as u8)?;
        b.u16(self.flags)?;
        b.u64(self.seq)
    }

    /// Whether `frame` comes from another protocol version. The receiver then answers with
    /// [`Self::VERSION_NOTICE`], so that both people are told to update and not only one.
    #[inline]
    pub fn other_version(frame: &[u8]) -> bool {
        frame.len() >= HEADER_LEN && frame[0] != FRAME_VERSION
    }

    /// A handshake header of our version and nothing else: every version refuses it with
    /// `E_PROTOCOL_MISMATCH`.
    pub const VERSION_NOTICE: [u8; HEADER_LEN] = [FRAME_VERSION, FrameType::Handshake as u8, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0];

    pub fn read(src: &[u8]) -> Result<Self, crate::ErrorCode> {
        use crate::ErrorCode::ProtocolMismatch;
        let mut r = Rd::new(src.get(..HEADER_LEN).ok_or(ProtocolMismatch)?);
        if r.u8() != Some(FRAME_VERSION) {
            return Err(ProtocolMismatch);
        }
        let ftype = match r.u8() {
            Some(1) => FrameType::Handshake,
            Some(2) => FrameType::Transport,
            _ => return Err(ProtocolMismatch),
        };
        let flags = r.u16().ok_or(ProtocolMismatch)?;
        if flags != 0 {
            return Err(ProtocolMismatch);
        }
        let seq = r.u64().ok_or(ProtocolMismatch)?;
        Ok(Self { ftype, flags, seq })
    }
}

/// Inner record types (§11.2).
pub mod rtype {
    pub const HELLO: u8 = 0x01;
    pub const CHAT: u8 = 0x02;
    pub const ACK: u8 = 0x03;
    pub const PING: u8 = 0x04;
    pub const PONG: u8 = 0x05;
    pub const GOODBYE: u8 = 0x06;
    /// Ratchet (§10.1), from the path's offerer: X25519 key ‖ ML-KEM-768 key.
    pub const REKEY: u8 = 0x07;
    pub const TYPING: u8 = 0x08;
    pub const READ: u8 = 0x09;
    pub const EDIT: u8 = 0x0A;
    pub const DELETE: u8 = 0x0B;
    pub const REACT: u8 = 0x0C;
    /// Padding (§11.1): zeros, always IGNORABLE, written by [`super::pad`]. Never acted on.
    pub const PAD: u8 = 0x0D;
    /// The sender changed its receipt or typing setting during the chat: `caps u32` as in HELLO.
    pub const CAPS: u8 = 0x0E;
    /// Answer to REKEY: X25519 key ‖ ciphertext. The sender's next frame has its new key.
    pub const REKEY_ANSWER: u8 = 0x0F;
    /// The offerer has the answer; its next frame has its new key. Empty body.
    pub const REKEY_DONE: u8 = 0x12;
    /// The sender's onion service key, 32 bytes (§7.5): sent in a direct 1:1 chat to a saved
    /// contact, who can then call through Tor without a code. IGNORABLE.
    pub const ONION: u8 = 0x13;
    /// Where the sender's devices can be woken (§30): opaque bytes of the page, at most
    /// `MAX_NOTE`; empty: nowhere any more. Only between saved contacts, 1:1. IGNORABLE.
    pub const WAKE: u8 = 0x14;
    /// Right after HELLO, in the same frame: the sender's ML-DSA-65 key ‖ signature over the
    /// connection (§31). IGNORABLE.
    pub const PROOF: u8 = 0x15;
    /// Voice and video calls (§32): opaque bytes of the page, at most `MAX_CALL`. Only in a 1:1 chat
    /// that runs directly. IGNORABLE.
    pub const CALL: u8 = 0x16;
    /// Letters for someone who is away (§34): opaque bytes of the page, at most `MAX_NOTE`. Only
    /// between saved contacts, 1:1. IGNORABLE.
    pub const MAIL: u8 = 0x17;
    /// The key for calls without a code (§35): JSON, see `app/chains.js`.
    pub const RING: u8 = 0x18;
    /// Introducing two contacts (§37): JSON of the page, at most `MAX_NOTE`. Only in a 1:1 chat, to
    /// versions that know it. IGNORABLE.
    pub const INTRO: u8 = 0x19;
    /// In-band ICE restart (§13 T1): `n_cand u8` + IceParams body.
    pub const SIGNAL_OFFER: u8 = 0x10;
    pub const SIGNAL_ANSWER: u8 = 0x11;
    /// Identity transfer (§7.6): `idx u16, total u16, ≤ 12 KiB` of the encrypted key file.
    pub const IDENTITY_CHUNK: u8 = 0x40;
    /// Identity transfer: the receiving device's user confirmed the SAS. Empty body.
    pub const IDENTITY_READY: u8 = 0x41;
    /// Files (§11.8), all about a CHAT with the FILE flag, named by its sender's `chat_seq u64`.
    /// Receiver → sender: send `len u32` bytes from `off u32`; `len` 0 = I have
    /// all of it.
    pub const FILE_GET: u8 = 0x50;
    /// Sender → receiver: `off u32`, then content.
    pub const FILE_DATA: u8 = 0x51;
    /// Sender → receiver: not available any more.
    pub const FILE_GONE: u8 = 0x52;
    /// Between two devices of one person (§7.7): opaque bytes of the page. Only on a device link.
    pub const DEVICE: u8 = 0x60;
    /// Rooms (§14): owner-signed room state (owner → member).
    pub const ROOM_STATE: u8 = 0x30;
    /// Rooms: `from u8, to u8, sealed box`, forwarded by the owner (§14.4).
    pub const ROOM_SIGNAL: u8 = 0x31;
    /// Rooms: a member leaves (member → owner, a proposal). Empty body.
    pub const ROOM_LEAVE: u8 = 0x32;
}

/// Record flags.
pub mod rflags {
    /// Receiver may ignore this record if it does not know the type.
    pub const IGNORABLE: u8 = 1 << 0;
    /// CHAT carries a `ttl_s u32` (self-destruct).
    pub const TTL: u8 = 1 << 1;
    /// CHAT carries `reply_sender u8, reply_seq u64`.
    pub const REPLY: u8 = 1 << 2;
    /// CHAT is a chat-setting notice.
    pub const SETTING: u8 = 1 << 3;
    /// CHAT announces a file: its body is a `FileMeta` instead of text (§11.8).
    pub const FILE: u8 = 1 << 4;
}

#[derive(Copy, Clone, Debug, PartialEq, Eq)]
pub struct Record<'a> {
    pub rtype: u8,
    pub rflags: u8,
    pub body: &'a [u8],
}

pub fn write_record(b: &mut Buf<'_>, rtype: u8, rflags: u8, body: &[u8]) -> Result<(), ()> {
    if body.len() > u16::MAX as usize {
        return Err(());
    }
    b.u8(rtype)?;
    b.u8(rflags)?;
    b.u16(body.len() as u16)?;
    b.put(body)
}

/// Length a plaintext of `n` bytes is padded to (§11.1): the smallest bucket that holds it and
/// the PAD record's own header, so the frame length on the wire tells a bucket and not the length
/// of a message. `n` itself if not even that header fits below `max`.
pub fn padded_len(n: usize, max: usize) -> usize {
    let least = n + RECORD_HEADER_LEN;
    let bucket = match least {
        0..=64 => 64,
        65..=4096 => least.next_power_of_two(),
        _ => least.div_ceil(1024) * 1024,
    };
    if least > max { n } else { bucket.min(max) }
}

/// `rtype u8 | rflags u8 | len u16`.
pub const RECORD_HEADER_LEN: usize = 4;

/// Pads the plaintext `plain[..n]` in place up to [`padded_len`]; returns the new length.
pub fn pad(plain: &mut [u8], n: usize) -> usize {
    let end = padded_len(n, plain.len());
    if end > n {
        let body = end - n - RECORD_HEADER_LEN;
        plain[n] = rtype::PAD;
        plain[n + 1] = rflags::IGNORABLE;
        plain[n + 2..n + 4].copy_from_slice(&(body as u16).to_le_bytes());
        plain[n + 4..end].fill(0);
    }
    end
}

/// Iterates records in a decrypted plaintext. Yields `Err` once on malformed input, then stops.
pub struct Records<'a> {
    r: Rd<'a>,
    failed: bool,
}

impl<'a> Records<'a> {
    pub fn new(plain: &'a [u8]) -> Self {
        Self { r: Rd::new(plain), failed: false }
    }
}

impl<'a> Iterator for Records<'a> {
    type Item = Result<Record<'a>, crate::ErrorCode>;

    fn next(&mut self) -> Option<Self::Item> {
        if self.failed || self.r.remaining() == 0 {
            return None;
        }
        let rec = (|| {
            let rtype = self.r.u8()?;
            let rflags = self.r.u8()?;
            let len = self.r.u16()? as usize;
            let body = self.r.take(len)?;
            Some(Record { rtype, rflags, body })
        })();
        match rec {
            Some(r) => Some(Ok(r)),
            None => {
                self.failed = true;
                Some(Err(crate::ErrorCode::ProtocolMismatch))
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn header_roundtrip() {
        let h = Header { ftype: FrameType::Transport, flags: 0, seq: 77 };
        let mut out = [0u8; HEADER_LEN];
        h.write(&mut out).unwrap();
        assert_eq!(Header::read(&out).unwrap(), h);
        out[2] = 1;
        assert!(Header::read(&out).is_err(), "reserved flags must be zero");
    }

    /// Every length lands on a bucket (or stays, just below the maximum), the result parses as
    /// the original records plus one PAD, and nothing exceeds the buffer.
    #[test]
    fn padding_buckets() {
        const MAX: usize = MAX_FRAME - HEADER_LEN - TAG_LEN;
        let mut buf = [0xEEu8; MAX];
        let mut last = 0;
        for n in 4..=MAX {
            let p = padded_len(n, MAX);
            assert!(p >= last || n > MAX - RECORD_HEADER_LEN, "never shrinks");
            last = p;
            assert!(p >= n && p <= MAX, "{n} -> {p}");
            let on_bucket = matches!(p, 64 | 128 | 256 | 512 | 1024 | 2048 | 4096) || (p > 4096 && p.is_multiple_of(1024)) || p == MAX;
            assert!(on_bucket || (p == n && n > MAX - RECORD_HEADER_LEN), "{n} -> {p}");
        }
        for n in [4usize, 20, 60, 61, 63, 64, 65, 125, 4096, 4097, 5000, MAX - 5, MAX - 4, MAX - 3, MAX] {
            buf.fill(0xEE);
            let mut b = Buf::new(&mut buf);
            b.u8(rtype::CHAT).unwrap();
            b.u8(0).unwrap();
            b.u16((n - 4) as u16).unwrap();
            let p = pad(&mut buf, n);
            assert_eq!(p, padded_len(n, MAX));
            let mut recs = Records::new(&buf[..p]);
            let first = recs.next().unwrap().unwrap();
            assert_eq!((first.rtype, first.body.len()), (rtype::CHAT, n - 4));
            let second = recs.next().map(|r| r.unwrap());
            assert!(second.is_some() == (p > n) && recs.next().is_none());
            if let Some(pad) = second {
                assert!(pad.rtype == rtype::PAD && pad.rflags == rflags::IGNORABLE && pad.body.iter().all(|b| *b == 0));
            }
        }
    }

    #[test]
    fn records_roundtrip() {
        let mut out = [0u8; 64];
        let mut b = Buf::new(&mut out);
        write_record(&mut b, rtype::CHAT, 0, b"hi").unwrap();
        write_record(&mut b, rtype::ACK, 0, &5u64.to_le_bytes()).unwrap();
        let n = b.len();
        let recs: [Record; 2] = {
            let mut it = Records::new(&out[..n]);
            [it.next().unwrap().unwrap(), it.next().unwrap().unwrap()]
        };
        assert_eq!(recs[0].body, b"hi");
        assert_eq!(recs[1].rtype, rtype::ACK);
        let mut bad = Records::new(&out[..n - 1]);
        bad.next();
        assert!(bad.next().unwrap().is_err());
        assert!(bad.next().is_none());
    }
}
