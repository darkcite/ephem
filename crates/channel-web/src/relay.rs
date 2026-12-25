// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright 2026 Anton (darkcite)
//! One conversation with a Nostr relay through a Tor exit (docs/P2P-CHAT.md §34): a WebSocket
//! (RFC 6455) over TLS, on a circuit of its own. What we have to say goes out at once; the relay's
//! messages are collected until it has answered all of it.
//!
//! Copies: client frames must be masked, so each message is copied once into the send buffer.
//! Received text is cut out of the one receive buffer into the strings the page gets (setup path).

use crate::https;
use ephem_proto::b64url;
use ephem_tor::web::{Tor, sleep_ms};
use futures::{AsyncReadExt, AsyncWriteExt, FutureExt};

/// All a relay may send us in one conversation.
const MAX_RECEIVED: usize = 1024 * 1024;
/// The longest message we send: a question about 256 names is 17 KiB.
const MAX_SENT: usize = 32 * 1024;
/// A relay that has not answered everything by then: what it did say counts.
const ANSWER_MS: u32 = 30_000;

mod op {
    pub const MORE: u8 = 0;
    pub const TEXT: u8 = 1;
    pub const CLOSE: u8 = 8;
    pub const PING: u8 = 9;
    pub const PONG: u8 = 10;
}

/// Sends `messages` to the relay `host` and returns what it says, until each has its answer
/// (`OK` for an event, `EOSE` or `CLOSED` for a question), the relay hangs up, or time is over.
pub async fn talk(tor: &Tor, host: &str, messages: &[String], extra_root: &[u8]) -> Result<Vec<String>, String> {
    if messages.iter().any(|m| m.len() > MAX_SENT) {
        return Err("too long for a relay".into());
    }
    let mut tls = https::connect(tor, host, extra_root).await?;
    let mut raw = [0u8; 16];
    ephem_crypto::random(&mut raw);
    let mut key = [0u8; 22];
    b64url::encode(&raw, &mut key).map_err(|()| "key")?;
    // Standard base64 there; its padding is always `==` for 16 bytes.
    let key: String = key.iter().map(|c| match c { b'-' => '+', b'_' => '/', c => *c as char }).collect();
    let head = format!("GET / HTTP/1.1\r\nHost: {host}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: {key}==\r\nSec-WebSocket-Version: 13\r\n\r\n");
    tls.write_all(head.as_bytes()).await.map_err(|e| e.to_string())?;
    tls.flush().await.map_err(|e| e.to_string())?;

    let mut buf: Vec<u8> = Vec::with_capacity(16 * 1024);
    let mut chunk = [0u8; 4096];
    let mut total = 0;
    // The answer's head. (Its Sec-WebSocket-Accept guards against confused proxies; there is none
    // inside TLS.)
    let body = loop {
        if let Some(i) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
            break i + 4;
        }
        let n = tls.read(&mut chunk).await.map_err(|e| e.to_string())?;
        if n == 0 || buf.len() > 16 * 1024 {
            return Err("no answer".into());
        }
        buf.extend_from_slice(&chunk[..n]);
    };
    if !buf.starts_with(b"HTTP/1.1 101") {
        return Err(String::from_utf8_lossy(&buf[..buf.iter().position(|b| *b == b'\r').unwrap_or(0).min(80)]).into_owned());
    }
    buf.drain(..body);

    let mut out = Vec::new();
    for m in messages {
        frame(&mut out, op::TEXT, m.as_bytes());
    }
    tls.write_all(&out).await.map_err(|e| e.to_string())?;
    tls.flush().await.map_err(|e| e.to_string())?;

    let mut said = Vec::new();
    let mut open = messages.len();
    let mut text: Vec<u8> = Vec::new(); // a message in several frames
    let mut late = Box::pin(sleep_ms(ANSWER_MS).fuse());
    'talk: while open > 0 {
        while let Some((code, last, from, to)) = parse(&buf)? {
            match code {
                op::TEXT | op::MORE => {
                    text.extend_from_slice(&buf[from..to]);
                    if last {
                        let m = String::from_utf8(core::mem::take(&mut text)).map_err(|_| "not text")?;
                        open -= usize::from(["[\"OK\"", "[\"EOSE\"", "[\"CLOSED\""].iter().any(|a| m.starts_with(a))).min(open);
                        said.push(m);
                    }
                }
                op::PING => {
                    out.clear();
                    frame(&mut out, op::PONG, &buf[from..to]);
                    tls.write_all(&out).await.map_err(|e| e.to_string())?;
                    tls.flush().await.map_err(|e| e.to_string())?;
                }
                op::CLOSE => break 'talk,
                _ => {}
            }
            buf.drain(..to);
        }
        if open == 0 {
            break;
        }
        let n = futures::select_biased! {
            r = tls.read(&mut chunk).fuse() => r.unwrap_or(0),
            _ = late => 0,
        };
        total += n;
        if n == 0 || total > MAX_RECEIVED {
            break;
        }
        buf.extend_from_slice(&chunk[..n]);
    }
    out.clear();
    frame(&mut out, op::CLOSE, &1000u16.to_be_bytes());
    let _ = tls.write_all(&out).await;
    let _ = tls.flush().await;
    Ok(said)
}

/// Appends one frame, masked as a client's must be.
fn frame(out: &mut Vec<u8>, code: u8, body: &[u8]) {
    out.push(0x80 | code);
    match body.len() {
        n @ 0..=125 => out.push(0x80 | n as u8),
        n @ 126..=0xffff => {
            out.push(0x80 | 126);
            out.extend_from_slice(&(n as u16).to_be_bytes());
        }
        n => {
            out.push(0x80 | 127);
            out.extend_from_slice(&(n as u64).to_be_bytes());
        }
    }
    let mut mask = [0u8; 4];
    ephem_crypto::random(&mut mask);
    out.extend_from_slice(&mask);
    out.extend(body.iter().enumerate().map(|(i, b)| b ^ mask[i & 3]));
}

/// The first frame in `b`: its kind, whether it ends a message, and where its body is. `None`: not
/// all here yet.
#[allow(clippy::type_complexity)]
fn parse(b: &[u8]) -> Result<Option<(u8, bool, usize, usize)>, String> {
    let [a, l, ..] = *b else { return Ok(None) };
    if l & 0x80 != 0 || a & 0x70 != 0 {
        return Err("a frame no relay may send".into());
    }
    let (len, from) = match l {
        126 if b.len() >= 4 => (u16::from_be_bytes([b[2], b[3]]) as usize, 4),
        127 if b.len() >= 10 => (u64::from_be_bytes([b[2], b[3], b[4], b[5], b[6], b[7], b[8], b[9]]).min(u32::MAX as u64) as usize, 10),
        126 | 127 => return Ok(None),
        n => (n as usize, 2),
    };
    if len > MAX_RECEIVED {
        return Err("too long a message".into());
    }
    let to = from + len;
    Ok((b.len() >= to).then_some((a & 15, a & 0x80 != 0, from, to)))
}
