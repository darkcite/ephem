// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright 2026 Anton (darkcite)
//! What a CHAT record with the FILE flag announces (§11.8): a photo, a voice message or a file
//! its sender holds.
//! The content is not in the message: the receiver asks for it piece by piece.
//!
//! `size u32 | kind u8 | width u16 | height u16 | name_len u8 | name`.

use crate::buf::{Buf, Rd};
use crate::text;

/// The largest file, in a direct chat; the page allows less through Tor.
pub const MAX_FILE: u32 = 100 * 1024 * 1024;
/// Longest name, bytes.
pub const MAX_NAME: usize = 160;
/// Longest encoded [`FileMeta`].
pub const MAX_META: usize = 4 + 1 + 2 + 2 + 1 + MAX_NAME;
/// Content bytes in one FILE_DATA record: with its headers just below the largest plaintext.
pub const FILE_CHUNK: usize = 16_000;

#[repr(u8)]
#[derive(Copy, Clone, Debug, PartialEq, Eq)]
pub enum FileKind {
    File = 0,
    /// Shown in the chat. Its sender's page has encoded it anew, without camera or location data.
    Photo = 1,
    /// Played in the chat; `width` is its length in seconds.
    Voice = 2,
}

#[derive(Copy, Clone, Debug, PartialEq, Eq)]
pub struct FileMeta<'a> {
    pub size: u32,
    pub kind: FileKind,
    /// Of a photo, in pixels: the page reserves its place before it is loaded. See [`FileKind`].
    pub width: u16,
    pub height: u16,
    pub name: &'a str,
}

impl<'a> FileMeta<'a> {
    /// A name is one line, shows what it contains (`text::line_ok`) and is no path.
    fn valid(&self) -> bool {
        let n = self.name;
        (1..=MAX_FILE).contains(&self.size) && !n.is_empty() && n.len() <= MAX_NAME && text::line_ok(n) && !n.contains(['/', '\\'])
    }

    /// The same content as a plain file, for a peer that does not know its kind.
    pub fn plain(self) -> Self {
        Self { kind: FileKind::File, width: 0, height: 0, ..self }
    }

    pub fn encode(&self, b: &mut Buf<'_>) -> Result<(), ()> {
        if !self.valid() {
            return Err(());
        }
        b.u32(self.size)?;
        b.u8(self.kind as u8)?;
        b.u16(self.width)?;
        b.u16(self.height)?;
        b.u8(self.name.len() as u8)?;
        b.put(self.name.as_bytes())
    }

    /// Strict: every field valid and nothing after the name.
    pub fn decode(body: &'a [u8]) -> Option<Self> {
        let mut r = Rd::new(body);
        let size = r.u32()?;
        let kind = match r.u8()? {
            0 => FileKind::File,
            1 => FileKind::Photo,
            2 => FileKind::Voice,
            // A kind of a later version: its content can still be saved.
            _ => FileKind::File,
        };
        let (width, height) = (r.u16()?, r.u16()?);
        let n = r.u8()? as usize;
        let name = core::str::from_utf8(r.take(n)?).ok()?;
        let m = Self { size, kind, width, height, name };
        (r.remaining() == 0 && m.valid()).then_some(m)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn roundtrip_and_refusals() {
        let m = FileMeta { size: 1234, kind: FileKind::Photo, width: 640, height: 480, name: "Ελλάδα 1.jpg" };
        let mut buf = [0u8; MAX_META];
        let mut b = Buf::new(&mut buf);
        m.encode(&mut b).unwrap();
        let n = b.len();
        assert_eq!(FileMeta::decode(&buf[..n]), Some(m));
        for cut in 0..n {
            assert_eq!(FileMeta::decode(&buf[..cut]), None, "cut at {cut}");
        }
        let mut long = buf[..n].to_vec();
        long.push(0);
        assert_eq!(FileMeta::decode(&long), None, "bytes after the name");
        long.pop();
        long[4] = 2;
        assert_eq!(FileMeta::decode(&long), Some(FileMeta { kind: FileKind::Voice, ..m }));
        long[4] = 77;
        assert_eq!(FileMeta::decode(&long), Some(FileMeta { kind: FileKind::File, ..m }), "a kind of a later version");
        assert_eq!(m.plain(), FileMeta { kind: FileKind::File, width: 0, height: 0, ..m });
        let bad = |size, name| FileMeta { size, name, ..m }.encode(&mut Buf::new(&mut [0u8; 400])).is_err();
        assert!(bad(0, "a") && bad(MAX_FILE + 1, "a"), "size");
        assert!(bad(1, "") && bad(1, "a/b") && bad(1, "a\\b") && bad(1, "a\nb") && bad(1, "photo\u{202E}gpj.exe"), "name");
        assert!(!bad(MAX_FILE, "a") && bad(1, core::str::from_utf8(&[b'x'; MAX_NAME + 1]).unwrap()));
    }
}
