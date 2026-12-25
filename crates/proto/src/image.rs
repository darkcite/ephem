// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright 2026 Anton (darkcite)
//! What a received photo really is (§11.8), read from its first bytes before the browser may
//! decode it: JPEG or PNG, the two formats our page sends, with sides of at most [`MAX_SIDE`].
//! A tiny file can otherwise unpack to gigabytes of pixels, and other formats (SVG above all) are
//! never shown in the chat.

use crate::buf::Rd;

pub const MAX_SIDE: u32 = 4096;

#[derive(Copy, Clone, Debug, PartialEq, Eq)]
pub enum Format {
    Jpeg = 1,
    Png = 2,
}

/// Format, width and height; `None` if it is no JPEG or PNG, too large, or `head` ends too early.
pub fn sniff(head: &[u8]) -> Option<(Format, u32, u32)> {
    let mut r = Rd::new(head);
    let (f, w, h) = match r.arr::<2>()? {
        [0xFF, 0xD8] => jpeg(&mut r).map(|(w, h)| (Format::Jpeg, w, h))?,
        [0x89, b'P'] => png(&mut r).map(|(w, h)| (Format::Png, w, h))?,
        _ => return None,
    };
    ((1..=MAX_SIDE).contains(&w) && (1..=MAX_SIDE).contains(&h)).then_some((f, w, h))
}

/// After the first two bytes: the rest of the signature, then IHDR, always the first chunk.
fn png(r: &mut Rd<'_>) -> Option<(u32, u32)> {
    if r.take(6)? != b"NG\r\n\x1a\n" || r.take(8)? != b"\0\0\0\x0dIHDR" {
        return None;
    }
    Some((u32::from_be_bytes(r.arr()?), u32::from_be_bytes(r.arr()?)))
}

/// After SOI: walks the segments to the frame header (SOF).
fn jpeg(r: &mut Rd<'_>) -> Option<(u32, u32)> {
    loop {
        if r.u8()? != 0xFF {
            return None;
        }
        let mut marker = r.u8()?;
        while marker == 0xFF {
            marker = r.u8()?; // fill bytes
        }
        let len = u16::from_be_bytes(r.arr()?) as usize;
        match marker {
            // Every SOF; C4, C8 and CC are something else.
            0xC0..=0xCF if !matches!(marker, 0xC4 | 0xC8 | 0xCC) => {
                r.u8()?; // bits per sample
                let h = u16::from_be_bytes(r.arr()?);
                let w = u16::from_be_bytes(r.arr()?);
                return Some((w as u32, h as u32));
            }
            // Tables, APPn and comments come before it; image data or an end does not.
            0xC4 | 0xCC | 0xDB | 0xDD | 0xE0..=0xEF | 0xFE => {
                r.take(len.checked_sub(2)?)?;
            }
            _ => return None,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const JPEG: &[u8] = b"\xFF\xD8\xFF\xE0\x00\x04ab\xFF\xFF\xDB\x00\x03x\xFF\xC2\x00\x0B\x08\x01\xE0\x02\x80";
    const PNG: &[u8] = b"\x89PNG\r\n\x1a\n\0\0\0\x0dIHDR\0\0\x02\x80\0\0\x01\xE0";

    #[test]
    fn jpeg_and_png() {
        assert_eq!(sniff(JPEG), Some((Format::Jpeg, 640, 480)));
        assert_eq!(sniff(PNG), Some((Format::Png, 640, 480)));
        for img in [JPEG, PNG] {
            for cut in 0..img.len() {
                assert_eq!(sniff(&img[..cut]), None, "cut at {cut}");
            }
        }
    }

    #[test]
    fn everything_else_is_refused() {
        for bad in [&b"<svg xmlns='http://www.w3.org/2000/svg'>"[..], b"GIF89a\x01\0\x01\0", b"<!doctype html>", b"RIFF\0\0\0\0WEBPVP8 ", b"%PDF-1.7", b"\xFF\xD8\xFF\xDA\x00\x08", b"\xFF\xD8\xFF\xE0\x00\x01"] {
            assert_eq!(sniff(bad), None);
        }
        let mut huge = PNG.to_vec();
        huge[16] = 1;
        assert_eq!(sniff(&huge), None, "a side of more than 4096 pixels");
        huge = PNG.to_vec();
        huge[18..20].fill(0);
        assert_eq!(sniff(&huge), None, "a side of none");
    }

    /// Whatever is changed in a header, the answer is a size within the limits or none.
    #[test]
    fn damaged_headers() {
        let mut x = 0x9E37_79B9_7F4A_7C15_u64;
        for i in 0..200_000 {
            let mut img = if i % 2 == 0 { JPEG } else { PNG }.to_vec();
            for _ in 0..1 + i % 4 {
                x ^= x << 13;
                x ^= x >> 7;
                x ^= x << 17;
                let at = x as usize % img.len();
                img[at] = (x >> 32) as u8;
            }
            if let Some((_, w, h)) = sniff(&img) {
                assert!((1..=MAX_SIDE).contains(&w) && (1..=MAX_SIDE).contains(&h));
            }
        }
    }
}
