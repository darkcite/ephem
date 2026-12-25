<!-- SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 -->
<!-- Copyright 2026 Anton (darkcite) -->
# Plan: post-quantum protection, reachability and discovery (2026-12-24)

Status: **PQ-1 and PQ-2 are built** (2026-12-24, frame version 3; specification: [P2P-CHAT §10.1](P2P-CHAT.md)), and **PQ-3** (2026-12-25, §31). Of part 3, D-1 and D-2 are built (§27.1–27.3). Everything else here is a proposal. The defects found in the same review are fixed separately ([review](security/REVIEW-2026-12-24.md)). Each part ends with the decision it needs from the owner.

## 1. Post-quantum: where it matters

"Quantum cryptography" (quantum key distribution) needs special hardware. What a messenger can use is **post-quantum cryptography**: ordinary software algorithms that a quantum computer is not known to break. The standard one for key exchange is **ML-KEM-768** (FIPS 203), always used *together* with X25519, so an attacker must break both.

The threat that counts today is **record now, decrypt later**: somebody stores our traffic and opens it when a large quantum computer exists. That threatens key exchange. Signatures are different: a forged signature is only useful once such a computer exists, so they can wait, if the upgrade path is prepared.

| Where | Today | Record-now risk | Verdict |
|---|---|---|---|
| Chats and rooms, Tor mode | Noise IK/KK with X25519, inside Tor | **High.** One recording at the entry (the Snowflake volunteer, the bridge) holds *every* layer, and every layer is X25519: Tor's TLS in arti, each circuit hop, the onion handshake, and our Noise | **Done (PQ-1)** |
| Chats and rooms, direct mode | Noise KK, inside WebRTC's DTLS | Lower. **Measured:** Chromium 159 already picks `X25519MLKEM768` (group `0x11EC`) in the DTLS handshake between two tabs. Safari and Firefox: not measured. We neither control nor see it | Covered by PQ-1 as well |
| Identity transfer between devices | Same channel; the key file inside is also encrypted with the passphrase | High value: the whole identity | Covered by PQ-1 |
| Long chats | One key exchange per connection. The 10-minute rekey is a one-way hash: it protects the past, not the future | A stolen key opens everything until the next reconnect | **PQ-2** |
| Sealed signalling in rooms | Static X25519, no forward secrecy | Readable only by the owner, who carries it, once the links have PQ-1 | Covered by PQ-1 |
| Key file, vault, owner state of boards | XChaCha20-Poly1305 with 256-bit keys, Argon2id | None known: symmetric keys this long are fine | No change |
| Proof of work, hashes, content ids | BLAKE2, SHA-2, Equi-X | None that matters | No change |
| Channel, board, room and trip signatures | Ed25519 | None today; forgeable later | **Done (PQ-3)**: Ed25519 and ML-DSA-65 together |
| Onion addresses | Ed25519 and X25519, by the Tor protocol | Tor's to solve. Its TLS layer has the hybrid since 0.4.8.17; circuits and onion services have only an informational proposal (355) that does not cover onion services | Follow upstream |

### PQ-1: a hybrid key exchange inside the chat handshake (built)

Built differently from the proposal in two points, both for the better:

- **No extra round trip.** The ML-KEM public key travels inside Noise message 1 and the ciphertext with message 2, so the traffic keys are hybrid from the first frame.
- **Not negotiated, required.** Frame version 3 always has it, so there is nothing to switch off and no chat without it. Older versions are told to update.

1. The initiator sends a fresh ML-KEM-768 public key (1,184 bytes) in the encrypted payload of message 1.
2. The responder answers with the ciphertext (1,088 bytes) and a key confirmation after message 2.
3. Both replace the traffic keys: `k' = HKDF(k ‖ kem_secret, transcript)`.

- **An invite or QR code does not grow.** Putting the ML-KEM key into the invite would take the QR code from version 13 (69×69 modules) to version 36 (161×161): not scannable from a phone.
- An active attacker is kept out by today's authentication and safety code. A recorder who breaks X25519 later sees the ML-KEM exchange and is still stopped.
- **Measured cost** (ML-KEM-768 compiled to our WebAssembly target): 18 KB gzipped; 0.12 ms to make a key, 0.21 ms to encapsulate, 0.34 ms to decapsulate.
- The ciphertext is kept out of the hash behind the safety code: the responder picks it last and could otherwise try values until two codes match.
- Library: RustCrypto `ml-kem` 0.3 (FIPS 203). Its own documentation says it has **never been independently audited**. Because the scheme is hybrid, a flaw in it leaves us where we are today, not worse. `libcrux-ml-kem` is formally verified in parts but is pre-release; both can be checked against the NIST test vectors in our tests.

### PQ-2: a real ratchet instead of the hash rekey (built)

Every 10 minutes (or 2²⁰ frames) the two sides run a fresh X25519 + ML-KEM exchange inside the channel and mix it in, as in PQ-1. About 2.3 KB per link. A stolen key then opens at most 10 minutes. This is Signal's idea (its Triple Ratchet, 2025) in a simpler form: both sides are always online here, so no message ever has to be readable out of order.

### PQ-3: signatures (built)

**Built as a full switch, not only prepared** ([P2P-CHAT §31](P2P-CHAT.md)). The cost that spoke against it below does not arise: one signature per *record* covers every post by hash, so posts did not grow, and the extra fields in the record are ones IPNS reserves for additions. The proposal was:

Put the hash of an **ML-DSA-65** public key, derived from the same identity seed, into the contact data (HELLO, contact card) and into channel and board manifests: 32 bytes each, unused for now. When the time comes, clients that pinned the hash can accept the new key without trusting anyone. Signing with it today would cost 3.3 KB per post and break IPFS compatibility.

### PQ-4: Tor's outer layer

The TLS library in our Tor client has no post-quantum key exchange (its newest version marks our provider deprecated for exactly this reason; the provider that has it is C code that does not build for the browser). The same `ml-kem` code can supply the missing key-exchange group. It helps only when the Snowflake bridge accepts it, which has to be measured. Do it after PQ-1.

**Order:** PQ-1 to PQ-3 are done. PQ-4 starts with a spike: does the bridge accept the hybrid?

## 2. Reaching people

What stops people from reaching each other today, in order of how often it bites:

1. Both have to be online at the same time, and nothing can wake the other side.
2. A phone app stops when it leaves the screen.
3. Direct mode needs two codes back and forth for every chat, even with a saved contact.
4. Strict networks and VPNs have no direct path.
5. A channel or board can only be found through its full link.

### Without any new protocol

| Id | Change | Effect |
|---|---|---|
| R-1 | ✅ **Built (2026-12-24).** Saved contacts tell each other their onion key in a direct chat (not in the handshake: only contacts get it) | Contacts made in direct mode become callable in Tor mode, with no code (`P2P-CHAT.md` §28.7) |
| R-2 | ✅ **Built (2026-12-24).** When no direct path is found or it is lost, offer "Continue through Tor" in the same chat (asked, never automatic) | Ends the "No direct path" dead end (§13.5) |
| R-3 | ✅ **Built (2026-12-24), with an off switch.** Show in the contact list who is reachable now (the probe that followed channels already have) | You see whether calling makes sense (§28.7) |
| R-5 | ✅ **Built (2026-12-24).** Write to a contact who is away: messages wait in the open tab and go out once both are online | No server and nothing stored; both tabs must be open at the same time at some point (§13.6) |
| R-4 | ✅ **Built (2026-12-25).** Your own second device answers for you: a desktop tab signed in as you takes messages while the phone sleeps, and hands them over | An offline mailbox that is your own computer (`P2P-CHAT.md` §7.7) |

### New protocols, ranked

| Rank | Protocol | What it would do here | What it costs in trust | State |
|---|---|---|---|---|
| **1** | **Web Push** (RFC 8030/8291) | **Wakes a sleeping phone or closed browser**: "Alice wants to talk". The *contact's own browser* sends it through a Tor exit, so we need no server. The spec rejects push because "it needs a server"; since the Tor build can open HTTPS connections, that is no longer true | Apple, Google or Mozilla see that your device gets a ping and when; not from whom (it comes from a Tor exit) and not what (encrypted) | ✅ **Built 2026-12-25** (`P2P-CHAT.md` §30), off by default. **Open:** whether they accept Tor exits; Settings → **Send a test** shows it. iPhone: only when added to the Home Screen, and every push must show a notification |
| **2** | **Nostr relays** (WebSocket; many independent operators, some on onion addresses) | One protocol for three gaps: (a) **messages for someone offline**, (b) **reconnecting saved contacts in direct mode without codes**, (c) a **directory** where channels and boards announce themselves | Relays see random-looking mailbox names (derived per contact pair and day), sizes and times, through Tor. They can drop messages, so use several | ✅ **(a) built 2026-12-25** (`P2P-CHAT.md` §34), off by default. (b) and (c) are not built. **Open:** whether the relays accept Tor exits; Settings shows how many answered |
| **3** | **pkarr** (signed records in the BitTorrent DHT, through HTTP relays) | A second, independent way to find the newest version of a channel, board or vault, next to `delegated-ipfs.dev`, today's single point of failure | Public relays; records are signed, ≤ 1,000 bytes, and expire within hours unless republished | ✅ **Built 2026-12-25** (`P2P-CHAT.md` §33): the own list automatically, channels and boards if their owner wants it. **Open:** whether the relays accept Tor exits |
| 4 | **iroh relays** | A fallback path when direct mode fails | A relay sees both IP addresses: breaks principle P8. Browsers can only use iroh through relays; the public ones are meant for development | Not recommended; R-2 solves the same problem through Tor |
| – | libp2p, Matrix, SimpleX | – | libp2p in a browser needs relays; Matrix needs accounts on servers; for SimpleX I found no browser client | Rejected |

**Recommendation:** R-1, R-2, R-3 and R-5 first (done), then Web Push, then Nostr for offline messages. Together they remove points 1–4.

## 3. Being found

| Id | Change | Notes |
|---|---|---|
| D-1 | **Directory channels**: a channel whose posts are links to channels and boards, shown as a list with Follow buttons. Anyone can run one; Ephem opens with a few suggested ones | ✅ **Built** (§27.1, §27.2). Uses only what exists. No central list: users choose whose directory they trust. The suggestions are empty until the owner picks them |
| D-2 | **Names from your own website**: `ephem:example.com` reads `https://example.com/.well-known/ephem.json` through Tor | ✅ **Built** (§27.3). A static file, no server code. The website's owner vouches for the link |
| D-3 | **Announcements on Nostr relays**, opt-in per channel or board | ✅ **Built** (P2P-CHAT §36). What a followed channel recommends comes first; the rest needs proof of work and is behind a button |

## 4. Decisions needed

1. **PQ-1 and PQ-2:** build them now? Recommended: yes. They change the chat protocol, and there are few users to upgrade today.
2. ✅ **Web Push** (approved and built 2026-12-25): may Apple, Google or Mozilla learn that and when a device is pinged, if the user turns this on? This relaxes principle P1. Recommended: yes, off by default.
3. ✅ **Nostr relays for offline messages** (approved and built 2026-12-25): relaxes §4.3 ("no chat relay, no mailbox"): sealed messages would wait on third-party servers. Recommended: yes, off by default, after Web Push.
4. **Suggested directories at first start (D-1):** choosing them is an editorial act. Whose? Built; the list is empty until the owner of the project picks its entries (`app/suggested.js`).

## Sources

Tor's hybrid TLS and arti's status: [Tor forum](https://forum.torproject.org/t/tor-relays-post-quantum-cryptography-in-tors-tls-layer-help-needed/21288). Proposal 355: [spec.torproject.org](https://spec.torproject.org/proposals/355-revisiting-pq.html). `ml-kem` audit statement: [docs.rs](https://docs.rs/ml-kem/latest/ml_kem/). libcrux status: [repository](https://github.com/celabshq/libcrux). Triple Ratchet: [Quarkslab](https://blog.quarkslab.com/triple-threat-signals-ratchet-goes-post-quantum.html). iroh in browsers: [iroh docs](https://docs.iroh.computer/languages/wasm-browser). pkarr: [repository](https://github.com/pubky/pkarr). Web Push on iPhone: [Progressive Web Apps](https://progressivewebapps.com/background/ios-web-push/). Nostr private messages: [NIP-17](https://nips.nostr.com/17).

Measured in this review (2026-12-24, container, Chromium 159): the DTLS group (packet capture of the hello messages), ML-KEM size and speed (Node 22), QR versions (error correction M), and which services answer. Push, pkarr and Nostr were reached directly, **not** through Tor.
