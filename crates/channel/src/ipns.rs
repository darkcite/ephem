// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright 2026 Anton (darkcite)
//! IPNS records (the IPNS Record specification, V2 with V1 compatibility fields).
//!
//! Protobuf `IpnsEntry`: 1 `value`, 2 `signatureV1`, 3 `validityType` (0 = EOL), 4 `validity`
//! (RFC 3339), 5 `sequence`, 6 `ttl` (ns), 8 `signatureV2`, 9 `data`. `data` is dag-cbor
//! `{TTL, Value, Sequence, Validity, ValidityType}`; `signatureV2` is Ed25519 over
//! `"ipns-signature:" ‖ data`. Verification uses only V2 and requires any V1 field present to
//! match `data` (so a reader never acts on an unsigned field). The Ed25519 key is the one the
//! name inlines, so records carry no `pubKey`.
//!
//! **Hybrid (§31).** Channel and board records are signed a second time with ML-DSA-65: `data` also
//! holds `_pqk` (that public key) and `_pqs` (its signature over the name's key and `data` without
//! these two), and the Ed25519 signature covers both. The record names its root by hash, so the one
//! pair of signatures covers every post below it. A reader remembers the key by its [`Pin`] and from
//! then on refuses a record without it. IPNS reserves names with `_` for such additions; software
//! that does not know them ignores them.

use crate::cbor::{self, Value};
use crate::cid::Cid;
use crate::time;
use crate::varint;
use ed25519_dalek::{Signer, SigningKey, Verifier, VerifyingKey};
use ephem_pqsig::{PK_LEN, Pin, SIG_LEN};

/// Largest record accepted (the specification's limit).
pub const MAX_RECORD: usize = 10 * 1024;
const SIG_V2_PREFIX: &[u8] = b"ipns-signature:";
const PQ_CONTEXT: &[u8] = b"ephem-ipns-v1";
const PQ_KEY: &str = "_pqk";
const PQ_SIG: &str = "_pqs";

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Record {
    /// e.g. `/ipfs/bafy…`
    pub value: String,
    pub sequence: u64,
    /// End of validity, Unix seconds.
    pub validity: u64,
    pub ttl_ns: u64,
    /// The post-quantum key that signed it too ([`verify`] fills it in; creating ignores it).
    pub pq: Option<Pin>,
}

fn data_map(r: &Record, validity_text: &str) -> Value {
    cbor::map(vec![
        ("TTL", Value::Uint(r.ttl_ns)),
        ("Value", Value::Bytes(r.value.as_bytes().to_vec())),
        ("Sequence", Value::Uint(r.sequence)),
        ("Validity", Value::Bytes(validity_text.as_bytes().to_vec())),
        ("ValidityType", Value::Uint(0)),
    ])
}

/// What the post-quantum key signs: the name's key, then `data` without the additions.
fn pq_message(pk: &[u8; 32], plain: &Value) -> Vec<u8> {
    let mut m = pk.to_vec();
    m.extend_from_slice(&plain.encode());
    m
}

/// `data`, signed by `pq` as well.
fn data_hybrid(key: &SigningKey, pq: &ephem_pqsig::Key, r: &Record, validity_text: &str) -> Vec<u8> {
    let plain = data_map(r, validity_text);
    let sig = pq.sign(PQ_CONTEXT, &pq_message(key.verifying_key().as_bytes(), &plain));
    let Value::Map(m) = plain else { unreachable!("a map") };
    let mut all: Vec<(&str, Value)> = m.iter().map(|(k, v)| (k.as_str(), v.clone())).collect();
    all.push((PQ_KEY, Value::Bytes(pq.public().to_vec())));
    all.push((PQ_SIG, Value::Bytes(sig.to_vec())));
    cbor::map(all).encode()
}

/// The post-quantum key that signed `d`: `Ok(None)` if none claims to.
fn pq_signer(pk: &[u8; 32], d: &Value) -> Result<Option<Pin>, RecordError> {
    let (k, s) = match (d.get(PQ_KEY), d.get(PQ_SIG)) {
        (None, None) => return Ok(None),
        (Some(Value::Bytes(k)), Some(Value::Bytes(s))) => (k, s),
        _ => return Err(RecordError::Malformed),
    };
    let k: &[u8; PK_LEN] = k.as_slice().try_into().map_err(|_| RecordError::Malformed)?;
    let s: &[u8; SIG_LEN] = s.as_slice().try_into().map_err(|_| RecordError::Malformed)?;
    let Value::Map(m) = d else { return Err(RecordError::Malformed) };
    let plain = Value::Map(m.iter().filter(|(k, _)| k != PQ_KEY && k != PQ_SIG).cloned().collect());
    if !ephem_pqsig::verify(k, PQ_CONTEXT, &pq_message(pk, &plain), s) {
        return Err(RecordError::BadSignature);
    }
    Ok(Some(ephem_pqsig::pin(k)))
}

fn field_bytes(out: &mut Vec<u8>, n: u64, b: &[u8]) {
    varint::put(out, n << 3 | 2);
    varint::put(out, b.len() as u64);
    out.extend_from_slice(b);
}

fn field_uint(out: &mut Vec<u8>, n: u64, v: u64) {
    varint::put(out, n << 3);
    varint::put(out, v);
}

/// A signed record (protobuf bytes) for `r` with the channel key and the post-quantum key beside it.
pub fn create(key: &SigningKey, pq: &ephem_pqsig::Key, r: &Record) -> Vec<u8> {
    let validity = time::rfc3339(r.validity);
    let data = data_hybrid(key, pq, r, &validity);
    let mut v1 = Vec::with_capacity(r.value.len() + validity.len() + 3);
    v1.extend_from_slice(r.value.as_bytes());
    v1.extend_from_slice(validity.as_bytes());
    v1.extend_from_slice(b"EOL");
    let mut v2 = SIG_V2_PREFIX.to_vec();
    v2.extend_from_slice(&data);
    let mut out = Vec::with_capacity(512 + data.len());
    field_bytes(&mut out, 1, r.value.as_bytes());
    field_bytes(&mut out, 2, &key.sign(&v1).to_bytes());
    field_uint(&mut out, 3, 0);
    field_bytes(&mut out, 4, validity.as_bytes());
    field_uint(&mut out, 5, r.sequence);
    field_uint(&mut out, 6, r.ttl_ns);
    field_bytes(&mut out, 8, &key.sign(&v2).to_bytes());
    field_bytes(&mut out, 9, &data);
    out
}

/// A signed **V2-only** record: `signatureV2` and `data`, no V1 fields (which would repeat the
/// value; the vault needs the room, §D.11.2) and no post-quantum signature: what the vault holds is
/// encrypted and authenticated with a symmetric key, which a quantum computer does not break.
pub fn create_v2(key: &SigningKey, r: &Record) -> Vec<u8> {
    let data = data_map(r, &time::rfc3339(r.validity)).encode();
    let mut v2 = Vec::with_capacity(SIG_V2_PREFIX.len() + data.len());
    v2.extend_from_slice(SIG_V2_PREFIX);
    v2.extend_from_slice(&data);
    let mut out = Vec::with_capacity(data.len() + 80);
    field_bytes(&mut out, 8, &key.sign(&v2).to_bytes());
    field_bytes(&mut out, 9, &data);
    out
}

#[derive(Copy, Clone, Debug, PartialEq, Eq)]
pub enum RecordError {
    Malformed,
    BadSignature,
    /// The record's key is not the name's.
    WrongKey,
    Expired,
    /// Not signed by the post-quantum key the reader knows for this name.
    NotPinned,
}

/// Verifies a record for IPNS name `name` at `now_s` and returns its content. With a `pin`, the
/// post-quantum key it stands for must have signed the record too.
pub fn verify(name: &Cid, bytes: &[u8], now_s: u64, pin: Option<&Pin>) -> Result<Record, RecordError> {
    use RecordError::*;
    let pk = name.ed25519_key().ok_or(WrongKey)?;
    if bytes.len() > MAX_RECORD {
        return Err(Malformed);
    }
    let (mut value, mut vtype, mut validity, mut seq, mut ttl, mut pubkey, mut sig2, mut data) = (None, None, None, None, None, None, None, None);
    let mut pos = 0;
    while pos < bytes.len() {
        let (tag, n) = varint::get(&bytes[pos..]).ok_or(Malformed)?;
        pos += n;
        match tag & 7 {
            0 => {
                let (v, n) = varint::get(&bytes[pos..]).ok_or(Malformed)?;
                pos += n;
                match tag >> 3 {
                    3 => vtype = Some(v),
                    5 => seq = Some(v),
                    6 => ttl = Some(v),
                    _ => {}
                }
            }
            2 => {
                let (len, n) = varint::get(&bytes[pos..]).ok_or(Malformed)?;
                pos += n;
                let end = pos.checked_add(usize::try_from(len).map_err(|_| Malformed)?).ok_or(Malformed)?;
                let b = bytes.get(pos..end).ok_or(Malformed)?;
                pos = end;
                match tag >> 3 {
                    1 => value = Some(b),
                    4 => validity = Some(b),
                    7 => pubkey = Some(b),
                    8 => sig2 = Some(b),
                    9 => data = Some(b),
                    _ => {} // signatureV1 and unknown fields: not trusted, not needed
                }
            }
            _ => return Err(Malformed),
        }
    }
    if let Some(pkb) = pubkey
        && pkb != crate::cid::pubkey_protobuf(&pk)
    {
        return Err(WrongKey);
    }
    let (sig2, data) = (sig2.ok_or(Malformed)?, data.ok_or(Malformed)?);
    let key = VerifyingKey::from_bytes(&pk).map_err(|_| WrongKey)?;
    let sig = ed25519_dalek::Signature::from_slice(sig2).map_err(|_| BadSignature)?;
    let mut signed = SIG_V2_PREFIX.to_vec();
    signed.extend_from_slice(data);
    key.verify(&signed, &sig).map_err(|_| BadSignature)?;
    // Only the signed `data` counts; V1 fields, if present, must agree with it.
    let d = Value::decode(data).ok_or(Malformed)?;
    let dv = d.get("Value").and_then(Value::bytes).ok_or(Malformed)?;
    let dvalidity = d.get("Validity").and_then(Value::bytes).ok_or(Malformed)?;
    let dtype = d.get("ValidityType").and_then(Value::uint).ok_or(Malformed)?;
    let dseq = d.get("Sequence").and_then(Value::uint).ok_or(Malformed)?;
    let dttl = d.get("TTL").and_then(Value::uint).ok_or(Malformed)?;
    let agrees = value.is_none_or(|v| v == dv)
        && validity.is_none_or(|v| v == dvalidity)
        && vtype.is_none_or(|v| v == dtype)
        && seq.is_none_or(|v| v == dseq)
        && ttl.is_none_or(|v| v == dttl);
    if !agrees || dtype != 0 {
        return Err(Malformed);
    }
    let pq = pq_signer(&pk, &d)?;
    if pin.is_some() && pq.as_ref() != pin {
        return Err(NotPinned);
    }
    let text = std::str::from_utf8(dvalidity).map_err(|_| Malformed)?;
    let until = time::parse_rfc3339(text).ok_or(Malformed)?;
    if now_s > until {
        return Err(Expired);
    }
    Ok(Record { value: String::from_utf8(dv.to_vec()).map_err(|_| Malformed)?, sequence: dseq, validity: until, ttl_ns: dttl, pq })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn create_and_verify() {
        let key = SigningKey::from_bytes(&[9; 32]);
        let pq = ephem_pqsig::Key::beside(&[9; 32]);
        let name = Cid::ipns_name(&key.verifying_key().to_bytes());
        let r = Record { value: "/ipfs/bafyreigbtj4x7ip5legnfznufuopl4sg4knzc2cof6duas4b3q2fy6swua".into(), sequence: 3, validity: 1_800_000_000, ttl_ns: 60_000_000_000, pq: Some(pq.pin()) };
        let rec = create(&key, &pq, &r);
        assert_eq!(verify(&name, &rec, 1_790_000_000, None), Ok(r.clone()));
        assert_eq!(verify(&name, &rec, 1_800_000_001, None), Err(RecordError::Expired));
        let other = Cid::ipns_name(&SigningKey::from_bytes(&[8; 32]).verifying_key().to_bytes());
        assert_eq!(verify(&other, &rec, 1_790_000_000, None), Err(RecordError::BadSignature));
        // Changing the unsigned V1 value field is caught.
        let mut bad = rec.clone();
        let i = bad.windows(6).position(|w| w == b"/ipfs/").unwrap();
        bad[i + 7] ^= 1;
        assert_eq!(verify(&name, &bad, 1_790_000_000, None), Err(RecordError::Malformed));
        // Changing the signed data breaks the signature.
        let mut bad = rec;
        let n = bad.len();
        bad[n - 3] ^= 1;
        assert!(verify(&name, &bad, 1_790_000_000, None).is_err());
    }

    /// Who has only the Ed25519 key (a future quantum computer) cannot pass for the owner to a
    /// reader who knows the post-quantum key, nor strip or swap that signature unnoticed.
    #[test]
    fn pinned_readers_need_both_signatures() {
        const NOW: u64 = 1_790_000_000;
        let key = SigningKey::from_bytes(&[9; 32]);
        let pq = ephem_pqsig::Key::beside(&[9; 32]);
        let name = Cid::ipns_name(&key.verifying_key().to_bytes());
        let r = Record { value: "/ipfs/bafy".into(), sequence: 3, validity: NOW + 10, ttl_ns: 1, pq: None };
        let rec = create(&key, &pq, &r);
        assert!(rec.len() < MAX_RECORD, "{}", rec.len());
        assert_eq!(verify(&name, &rec, NOW, Some(&pq.pin())).unwrap().pq, Some(pq.pin()));
        // Classical only: fine for a new reader, refused by one who pinned the key.
        let classical = create_v2(&key, &r);
        assert_eq!(verify(&name, &classical, NOW, None).unwrap().pq, None);
        assert_eq!(verify(&name, &classical, NOW, Some(&pq.pin())), Err(RecordError::NotPinned));
        // The forger's own post-quantum key.
        let other = create(&key, &ephem_pqsig::Key::beside(&[1; 32]), &r);
        assert_eq!(verify(&name, &other, NOW, Some(&pq.pin())), Err(RecordError::NotPinned));
        // The owner's old signature under a new value, re-signed with the Ed25519 key.
        let v = "/ipfs/evil";
        let plain = data_map(&Record { value: v.into(), ..r.clone() }, &time::rfc3339(r.validity));
        let old = pq.sign(PQ_CONTEXT, &pq_message(key.verifying_key().as_bytes(), &data_map(&r, &time::rfc3339(r.validity))));
        let Value::Map(m) = plain else { unreachable!() };
        let mut all: Vec<(&str, Value)> = m.iter().map(|(k, v)| (k.as_str(), v.clone())).collect();
        all.push((PQ_KEY, Value::Bytes(pq.public().to_vec())));
        all.push((PQ_SIG, Value::Bytes(old.to_vec())));
        let data = cbor::map(all).encode();
        let mut out = Vec::new();
        field_bytes(&mut out, 8, &key.sign(&[SIG_V2_PREFIX, data.as_slice()].concat()).to_bytes());
        field_bytes(&mut out, 9, &data);
        assert_eq!(verify(&name, &out, NOW, None), Err(RecordError::BadSignature));
    }
}
