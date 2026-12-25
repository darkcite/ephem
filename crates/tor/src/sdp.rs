// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright 2026 Anton (darkcite)
//! The offer a Snowflake proxy gets, without the addresses of the user's local network
//! (docs/P2P-CHAT.md §28.3). Browsers hide them behind mDNS names, but Chromium and Safari stop
//! doing so once the page was allowed to use the camera or the microphone (spike S4). The proxy is
//! a stranger: it learns the public address by connecting, and needs no other. Tor's own
//! Snowflake client strips them too.
//!
//! Runs once per proxy, before any traffic; the returned string is its only allocation of size.

use std::net::IpAddr;

/// An address that means something only inside the user's own network or device.
fn is_local(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(a) => {
            let shared = a.octets()[0] == 100 && a.octets()[1] & 0xC0 == 64; // carrier NAT, 100.64/10
            a.is_private() || a.is_loopback() || a.is_link_local() || a.is_unspecified() || shared
        }
        IpAddr::V6(a) => match a.to_ipv4_mapped() {
            Some(v4) => is_local(IpAddr::V4(v4)),
            None => a.is_loopback() || a.is_unspecified() || a.segments()[0] & 0xFE00 == 0xFC00 || a.segments()[0] & 0xFFC0 == 0xFE80,
        },
    }
}

fn local(text: &str) -> bool {
    text.trim_matches(['[', ']']).parse().is_ok_and(is_local)
}

/// Whether STUN server `url` is itself on the local network: then so is everything else (the
/// offline lab, a private Tor network), and the local addresses are the ones that work.
pub fn is_local_server(url: &str) -> bool {
    let host = url.split_once(':').map_or(url, |(_, rest)| rest);
    let host = host.split('?').next().unwrap_or(host);
    local(if host.starts_with('[') { host.split_inclusive(']').next() } else { host.split(':').next() }.unwrap_or(host))
}

/// `sdp` without host candidates of the local network, and without the local address that a
/// public candidate (`raddr`) or the connection line (`c=`) mentions.
pub fn strip_local(sdp: &str) -> String {
    let mut out = String::with_capacity(sdp.len());
    for line in sdp.split_inclusive('\n') {
        let body = line.trim_end();
        if body.starts_with("a=candidate:") {
            let mut f = body.split(' ');
            let addr = f.nth(4).unwrap_or("");
            if local(addr) && f.nth(2) == Some("host") {
                continue;
            }
            if let Some((head, tail)) = body.split_once(" raddr ")
                && let Some((related, rest)) = tail.split_once(' ')
                && local(related)
            {
                let mut rest = rest.split(' ').skip(2); // "rport", its value
                out.push_str(head);
                out.push_str(if related.contains(':') { " raddr :: rport 0" } else { " raddr 0.0.0.0 rport 0" });
                rest.by_ref().for_each(|w| {
                    out.push(' ');
                    out.push_str(w);
                });
                out.push_str(&line[body.len()..]);
                continue;
            }
        } else if let Some(addr) = body.strip_prefix("c=IN IP4 ").or_else(|| body.strip_prefix("c=IN IP6 "))
            && local(addr)
        {
            out.push_str(if addr.contains(':') { "c=IN IP6 ::" } else { "c=IN IP4 0.0.0.0" });
            out.push_str(&line[body.len()..]);
            continue;
        }
        out.push_str(line);
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    /// What Chromium writes after the microphone was allowed.
    const OFFER: &str = "v=0\r\no=- 46 2 IN IP4 127.0.0.1\r\ns=-\r\nm=application 50000 UDP/DTLS/SCTP webrtc-datachannel\r\n\
        c=IN IP4 192.168.1.23\r\n\
        a=candidate:1 1 udp 2122260223 192.168.1.23 50000 typ host generation 0 network-id 1\r\n\
        a=candidate:2 1 udp 2122197247 fd00::23 50001 typ host generation 0\r\n\
        a=candidate:3 1 udp 2122197247 fe80::1 50001 typ host generation 0\r\n\
        a=candidate:4 1 tcp 1518280447 100.96.0.1 9 typ host tcptype active generation 0\r\n\
        a=candidate:5 1 udp 1686052607 203.0.113.9 50000 typ srflx raddr 192.168.1.23 rport 50000 generation 0 network-id 1\r\n\
        a=candidate:6 1 udp 1686052607 2001:db8::9 50001 typ srflx raddr fd00::23 rport 50001\r\n\
        a=ice-ufrag:abcd\r\na=setup:actpass\r\n";

    #[test]
    fn nothing_of_the_local_network_is_left() {
        let s = strip_local(OFFER);
        for gone in ["192.168.", "fd00", "fe80", "100.96", "rport 5000"] {
            assert!(!s.contains(gone), "{gone} in {s}");
        }
        for kept in [
            "c=IN IP4 0.0.0.0\r\n",
            "a=candidate:5 1 udp 1686052607 203.0.113.9 50000 typ srflx raddr 0.0.0.0 rport 0 generation 0 network-id 1\r\n",
            "a=candidate:6 1 udp 1686052607 2001:db8::9 50001 typ srflx raddr :: rport 0\r\n",
            "a=ice-ufrag:abcd\r\na=setup:actpass\r\n",
            "o=- 46 2 IN IP4 127.0.0.1\r\n",
        ] {
            assert!(s.contains(kept), "{kept} not in {s}");
        }
        assert_eq!(s.lines().count(), OFFER.lines().count() - 4);
    }

    #[test]
    fn an_offer_that_hides_them_already_is_unchanged() {
        let s = "c=IN IP4 0.0.0.0\r\na=candidate:1 1 udp 1 5a1f0c3e-0000-4000-8000-000000000001.local 5 typ host\r\n\
            a=candidate:2 1 udp 1 203.0.113.9 5 typ srflx raddr 0.0.0.0 rport 0\r\na=candidate:3 1 udp 1 203.0.113.9 5 typ host\r\na=candidate:broken\r\n";
        assert_eq!(strip_local(s), s);
    }

    #[test]
    fn local_stun_servers() {
        for u in ["stun:127.0.0.1:3478", "stun:192.168.0.2", "stun:[::1]:3478", "stun:10.0.0.1:1?transport=udp"] {
            assert!(is_local_server(u), "{u}");
        }
        for u in ["stun:stun.l.google.com:19302", "stun:203.0.113.1:3478", "stun:[2001:db8::1]:3478", "stun:", ""] {
            assert!(!is_local_server(u), "{u}");
        }
    }
}
