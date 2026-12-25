// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright 2026 Anton (darkcite)
//! What a received voice message really is (§11.8), read from its first bytes before the browser
//! may play it: one of the three containers browsers record into. Nothing else is played.

#[derive(Copy, Clone, Debug, PartialEq, Eq)]
pub enum Container {
    /// Chromium, Firefox, newer Safari.
    WebM = 1,
    /// Safari.
    Mp4 = 2,
    /// Older Firefox.
    Ogg = 3,
}

/// `None` if `head` starts none of them.
pub fn sniff(head: &[u8]) -> Option<Container> {
    match head {
        // EBML: its header names the document type within the first few dozen bytes. Browsers write
        // the lengths around it differently.
        [0x1A, 0x45, 0xDF, 0xA3, rest @ ..] => rest[..rest.len().min(60)].windows(4).any(|w| w == b"webm").then_some(Container::WebM),
        [_, _, _, _, b'f', b't', b'y', b'p', ..] => Some(Container::Mp4),
        [b'O', b'g', b'g', b'S', 0, rest @ ..] => rest[..rest.len().min(40)].windows(8).any(|w| w == b"OpusHead").then_some(Container::Ogg),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const WEBM: &[u8] = b"\x1A\x45\xDF\xA3\x9F\x42\x86\x81\x01\x42\xF7\x81\x01\x42\xF2\x81\x04\x42\xF3\x81\x08\x42\x82\x84webm\x42\x87\x81\x04";
    const OGG: &[u8] = b"OggS\0\x02\0\0\0\0\0\0\0\0\x01\x02\x03\x04\0\0\0\0\x05\x06\x07\x08\x01\x13OpusHead\x01\x01";

    #[test]
    fn the_three_containers() {
        assert_eq!(sniff(WEBM), Some(Container::WebM));
        let wide = [&WEBM[..4], b"\x01\0\0\0\0\0\0\x1F", &WEBM[5..21], b"\x42\x82\x40\x04webm"].concat();
        assert_eq!(sniff(&wide), Some(Container::WebM), "longer length fields");
        assert_eq!(sniff(b"\0\0\0\x1cftypiso5"), Some(Container::Mp4));
        assert_eq!(sniff(OGG), Some(Container::Ogg));
    }

    #[test]
    fn everything_else() {
        let matroska = [&WEBM[..21], b"\x42\x82\x88matroska"].concat();
        for bad in [&b""[..], b"<html>", b"ID3\x04", b"RIFF\0\0\0\0WAVE", b"\xFF\xD8\xFF\xE0", b"OggS\0", &WEBM[..20], &matroska, b"\0\0\0\x1cfty"] {
            assert_eq!(sniff(bad), None, "{bad:?}");
        }
        for n in 0..WEBM.len() {
            sniff(&WEBM[..n]);
        }
    }
}
