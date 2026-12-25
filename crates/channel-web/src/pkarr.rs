// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright 2026 Anton (darkcite)
//! pkarr relays through Tor (docs/P2P-CHAT.md §33): each request leaves through an exit of its own
//! ([`https::request`]), so a relay cannot tie two names to one person.

use crate::{FETCH_TIMEOUT_MS, State, https, now_s, with_timeout};
use ephem_channel::pkarr;
use ephem_channel::vault::{self, Part, Vault};
use ephem_channel::{Cid, onion};
use ephem_tor::web::{Tor, sleep_ms};
use futures::StreamExt;
use futures::stream::FuturesUnordered;

const TYPE: &str = "application/pkarr.org/relays#payload";
/// After the first valid answer, how long the other relays may take to offer a newer record.
const GRACE_MS: u32 = 3_000;
/// The vault's second copy goes out again when it is this old, or when more than the leases changed.
/// Whoever reads it takes its leases to run this long (and a while) after it was written: they were
/// renewed meanwhile, only not here.
const COPY_EVERY_S: u64 = 20 * 60;
const COPY_LEASE_S: u64 = COPY_EVERY_S + 5 * 60;

/// Why there is no second copy of the vault to read.
pub enum NoCopy {
    /// The relays know none, or none is in use.
    None,
    /// No relay said whether there is one.
    Unreachable,
    /// There is one, but not all of it could be read.
    Broken,
    /// A newer app wrote it ([`vault::VaultError::Newer`]).
    Newer(u64),
}

/// The relays in use: hosts, and the lab's root.
#[derive(Clone, Default)]
pub struct Relays {
    pub hosts: Vec<String>,
    pub root: Vec<u8>,
}

impl Relays {
    /// The record of `pk` to every relay; one that takes it is enough (it passes it on to the DHT).
    async fn put(&self, tor: &Tor, pk: &[u8; 32], body: &[u8]) -> Result<(), String> {
        let path = format!("/{}", pkarr::text(pk));
        let mut tries: FuturesUnordered<_> = self.hosts.iter().map(|h| with_timeout(FETCH_TIMEOUT_MS, https::request(tor, "PUT", h, &path, TYPE, "", body, &self.root))).collect();
        let mut last = "no relay".to_owned();
        let mut taken = false;
        while let Some(r) = tries.next().await {
            match r {
                Ok((200..300, _)) => taken = true,
                Ok((status, _)) => last = format!("the relay answered {status}"),
                Err(e) => last = e,
            }
        }
        if taken { Ok(()) } else { Err(last) }
    }

    /// The newest record of `pk` that `open` takes (it gives its timestamp and what it holds), with
    /// its body. `None`: the relays know none.
    async fn get<T>(&self, tor: &Tor, pk: &[u8; 32], open: impl Fn(&[u8]) -> Option<(u64, T)>) -> Result<Option<(u64, T, Vec<u8>)>, String> {
        let path = format!("/{}", pkarr::text(pk));
        let mut tries: FuturesUnordered<_> = self.hosts.iter().map(|h| with_timeout(FETCH_TIMEOUT_MS, https::request(tor, "GET", h, &path, TYPE, "", &[], &self.root))).collect();
        let mut best: Option<(u64, T, Vec<u8>)> = None;
        let mut failed = if self.hosts.is_empty() { Some("no relay".to_owned()) } else { None };
        let mut grace = None;
        loop {
            let next = tries.next();
            let r = match grace.as_mut() {
                Some(g) => match futures::future::select(next, g).await {
                    futures::future::Either::Left((r, _)) => r,
                    futures::future::Either::Right(_) => break,
                },
                None => next.await,
            };
            match r {
                None => break,
                Some(Ok((200, body))) => match open(&body) {
                    Some((ts, t)) => {
                        if best.as_ref().is_none_or(|b| ts > b.0) {
                            best = Some((ts, t, body));
                        }
                        grace.get_or_insert_with(|| Box::pin(sleep_ms(GRACE_MS)));
                    }
                    None => failed = Some("a relay gave a record that is not valid".into()),
                },
                Some(Ok((404, _))) => {}
                Some(Ok((status, _))) => failed = Some(format!("the relay answered {status}")),
                Some(Err(e)) => failed = Some(e),
            }
        }
        match (best, failed) {
            (Some(b), _) => Ok(Some(b)),
            (None, Some(e)) => Err(e),
            (None, None) => Ok(None),
        }
    }

    /// The vault's second copy: every part of `record`.
    pub async fn put_vault(&self, tor: &Tor, sign_seed: &[u8; 32], record: &[u8]) -> Result<(), String> {
        let parts = vault::parts(sign_seed, record, now_s() * 1_000_000).ok_or("vault")?;
        futures::future::try_join_all(parts.iter().map(|(pk, body)| self.put(tor, pk, body))).await.map(|_| ())
    }

    /// The vault from its second copy, its leases as they are by now.
    pub async fn get_vault(&self, tor: &Tor, sign_seed: &[u8; 32], key: &[u8; 32]) -> Result<(Vault, u64), NoCopy> {
        if self.hosts.is_empty() {
            return Err(NoCopy::None);
        }
        let part = |i: usize| async move { self.get(tor, &vault::part_name(sign_seed, i), |b| vault::part(sign_seed, i, b).map(|p| (p.timestamp_us, p))).await };
        let fail = |e: String, why: NoCopy| {
            tracing::info!("vault copy: {e}");
            why
        };
        let (ts, first, _) = part(0).await.map_err(|e| fail(e, NoCopy::Unreachable))?.ok_or(NoCopy::None)?;
        let rest = futures::future::try_join_all((1..first.count).map(part)).await.map_err(|e| fail(e, NoCopy::Broken))?;
        let mut parts: Vec<Part> = Vec::with_capacity(first.count);
        parts.push(first);
        parts.extend(rest.into_iter().flatten().map(|(_, p, _)| p));
        let (mut v, seq) = vault::join(key, &parts).map_err(|e| match e {
            vault::VaultError::Newer(seq) => NoCopy::Newer(seq),
            e => fail(format!("{e:?}"), NoCopy::Broken),
        })?;
        let until = ts / 1_000_000 + COPY_LEASE_S;
        v.lease.until = v.lease.until.max(until);
        v.boards.iter_mut().for_each(|b| b.lease.until = b.lease.until.max(until));
        Ok((v, seq))
    }
}

/// The last second copy sent: when, and what (its times left out).
#[derive(Default)]
pub struct Copied {
    at: u64,
    what: Vault,
}

impl Copied {
    /// Whether `v` is due to go out again.
    pub fn due(&self, v: &Vault) -> bool {
        now_s() >= self.at + COPY_EVERY_S || self.what != timeless(v)
    }

    pub fn sent(&mut self, v: &Vault) {
        *self = Copied { at: now_s(), what: timeless(v) };
    }
}

fn timeless(v: &Vault) -> Vault {
    let mut v = v.clone();
    v.lease.until = 0;
    for b in &mut v.boards {
        (b.lease.until, b.updated) = (0, 0);
    }
    v
}

/// The owners' records seen here (`(name, body)`), for mirrors to send again: they expire within
/// hours, and only the owner can sign one.
pub type Seen = Vec<(Cid, Vec<u8>)>;

/// The record that says where `name` is: a new one if it is hosted here (`back`: one that takes the
/// earlier ones back), the owner's last if it is mirrored here.
pub fn announcement(st: &State, name: &Cid, back: bool) -> Option<Vec<u8>> {
    let sign = |mut seed: [u8; 32], host: String, mirrors: &[String]| {
        let key = ed25519_dalek::SigningKey::from_bytes(&seed);
        seed.fill(0);
        let mut onions = Vec::with_capacity(1 + mirrors.len());
        if !back {
            onions.push(host);
            onions.extend_from_slice(mirrors);
        }
        pkarr::sign_where(&key, now_s() * 1_000_000, &onions)
    };
    if let Some((seed, host, mirrors)) = owned(st, name) {
        return sign(seed, host, &mirrors);
    }
    st.seen.iter().find(|(n, _)| n == name).map(|(_, b)| b.clone())
}

/// Keeps the owner's record `body` of `name` if it is the newest seen; its addresses, and when
/// they were signed (Unix ms).
pub fn keep(st: &mut State, name: &Cid, body: &[u8]) -> Option<(u64, Vec<String>)> {
    let pk = name.ed25519_key()?;
    let (ts, onions) = pkarr::open_where(&pk, body)?;
    match st.seen.iter_mut().find(|(n, _)| n == name) {
        Some((_, b)) if pkarr::open_where(&pk, b).is_some_and(|(t, _)| t >= ts) => {}
        Some((_, b)) => *b = body.to_vec(),
        None => st.seen.push((name.clone(), body.to_vec())),
    }
    Some((ts / 1000, onions))
}

/// The signing seed, address and mirrors of channel or board `name`, if it is hosted here.
pub fn owned(st: &State, name: &Cid) -> Option<([u8; 32], String, Vec<String>)> {
    let id = st.id.as_ref()?;
    if let Some(o) = st.own.iter().find(|o| o.hosted.borrow().name == *name) {
        let (seed, mut host) = id.channel_seeds(o.index);
        let address = onion::address(&ephem_crypto::Identity::onion_pk_of(&host));
        host.fill(0);
        return Some((seed, address, o.ch.manifest.mirrors.clone()));
    }
    let (index, host, mirrors) = st.boards.whereabouts(name)?;
    let mut seeds = id.board_seeds(index);
    let seed = seeds[0];
    seeds.iter_mut().for_each(|s| s.fill(0));
    Some((seed, host, mirrors))
}

/// Whether record `body` of `name` takes the earlier ones back: nobody sends that one again.
pub fn is_back(name: &Cid, body: &[u8]) -> bool {
    name.ed25519_key().and_then(|pk| pkarr::open_where(&pk, body)).is_some_and(|(_, o)| o.is_empty())
}

/// Asks the relays where `name` is.
pub async fn find(relays: &Relays, tor: &Tor, name: &Cid) -> Result<Option<Vec<u8>>, String> {
    let pk = name.ed25519_key().ok_or("not a channel name")?;
    Ok(relays.get(tor, &pk, |b| pkarr::open_where(&pk, b)).await?.map(|(_, _, body)| body))
}

/// Tells the relays where `name` is.
pub async fn tell(relays: &Relays, tor: &Tor, name: &Cid, body: &[u8]) -> Result<(), String> {
    relays.put(tor, &name.ed25519_key().ok_or("not a channel name")?, body).await
}
