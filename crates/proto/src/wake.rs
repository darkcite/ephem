// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright 2026 Anton (darkcite)
//! Waking a contact's sleeping device (§30): the push services a wake-up may go to. A contact
//! chooses the address we post to, so it must not be able to name any other host.

/// The longest WAKE record body: the addresses of a person's devices.
pub const MAX_WAKE: usize = 4096;

/// Who runs the push service at `host` (no port); `None`: not a push service we know.
pub fn push_service(host: &str) -> Option<&'static str> {
    // A name under `domain`, itself made of ordinary labels.
    let under = |domain: &str| {
        host.strip_suffix(domain).is_some_and(|sub| {
            sub.strip_suffix('.').is_some_and(|s| !s.is_empty() && s.split('.').all(|l| !l.is_empty() && l.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')))
        })
    };
    match host {
        "fcm.googleapis.com" => Some("Google"),
        "updates.push.services.mozilla.com" => Some("Mozilla"),
        _ if under("push.apple.com") => Some("Apple"),
        _ if under("notify.windows.com") => Some("Microsoft"),
        _ => None,
    }
}

/// Whether `path` can stand in a request line as it is.
pub fn valid_path(path: &str) -> bool {
    path.starts_with('/') && path.len() <= 1024 && path.bytes().all(|b| b.is_ascii_graphic())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_push_services() {
        for (h, who) in [
            ("fcm.googleapis.com", "Google"),
            ("updates.push.services.mozilla.com", "Mozilla"),
            ("web.push.apple.com", "Apple"),
            ("wns2-by3p.notify.windows.com", "Microsoft"),
        ] {
            assert_eq!(push_service(h), Some(who));
        }
        for h in [
            "",
            "example.org",
            "push.apple.com",
            ".push.apple.com",
            "a..push.apple.com",
            "evilpush.apple.com",
            "web.push.apple.com.evil.org",
            "evil.org/.push.apple.com",
            "user@web.push.apple.com",
            "a\r\nb.push.apple.com",
            "fcm.googleapis.com:80",
            "FCM.googleapis.com",
            "127.0.0.1",
            "xyz.onion",
        ] {
            assert_eq!(push_service(h), None, "{h}");
        }
    }

    #[test]
    fn a_path_cannot_add_headers() {
        assert!(valid_path("/fcm/send/cXy-_:APA91b"));
        for p in ["", "x", "/a b", "/a\r\nHost: x", "/\u{e9}"] {
            assert!(!valid_path(p), "{p:?}");
        }
        let long = [b'/'; 1025];
        assert!(!valid_path(core::str::from_utf8(&long).unwrap()) && valid_path(core::str::from_utf8(&long[1..]).unwrap()));
    }
}
