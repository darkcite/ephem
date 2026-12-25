// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright 2026 Anton (darkcite)
//! Ephem wire formats (docs/P2P-CHAT.md §8, §11, Appendix A).
//!
//! `no_std`, no allocation: every encoder writes into a caller-provided buffer and every
//! decoder borrows the input. Parsing is in place.
#![no_std]
// Overflow of a caller buffer is the only failure of the encoders: a zero-size error is enough.
#![allow(clippy::result_unit_err)]

pub mod b64url;
pub mod audio;
pub mod buf;
pub mod candidate;
pub mod card;
pub mod code;
pub mod error;
pub mod file;
pub mod frame;
pub mod image;
pub mod sdp;
pub mod text;
pub mod wake;

pub use error::ErrorCode;

/// Version of a contact card.
pub const VERSION: u8 = 1;
/// Version of the chat protocol, in every frame and in HELLO. 2 (2026-12-24): commitment in the
/// contact handshake, session ids in HELLO, confirmed edits and deletes, padding. 3 (2026-12-24):
/// ML-KEM-768 in the handshake and in the ratchet that replaces the hash rekey. The versions
/// cannot talk to each other; both sides say so (`E_PROTOCOL_MISMATCH`).
pub const FRAME_VERSION: u8 = 3;
