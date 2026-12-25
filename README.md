<!-- SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 -->
<!-- Copyright 2026 Anton (darkcite) -->
# Ephem

Ephemeral, serverless, end-to-end encrypted chat that runs entirely in the browser (Rust → WebAssembly). No account, no server, no history.

- **Chats and rooms** (up to 16 people), up to 16 of them open at once in one tab: replies, edits, deletes, reactions, read receipts, self-destructing messages, photos (without their location and camera data), voice messages and files, straight from tab to tab.
- **Direct mode** (`app/`): WebRTC DataChannel between the browsers, Noise KK with ML-KEM-768 (post-quantum hybrid); two codes, one each way, by QR or link; a relay server only if one of the two entered their own (TURN). Without a direct path the same chat goes on through Tor, if both people ask for it.
- **Tor mode** (`app/tor.html`): the Tor client (arti) runs inside the page and reaches Tor through Snowflake; chats go onion service to onion service with Noise IK and ML-KEM-768, so nobody sees anyone's IP address. One code, no answer; saved contacts reconnect without a code. Optional Snowflake **bridge lines** for networks where the defaults are blocked.
- **Contacts** can be called through Tor without a code, the list shows who is online, and messages to someone away wait in the open tab or, if both people turn it on, encrypted at public Nostr relays (reached through Tor, one-time keys). In direct mode, two contacts who both allow it call each other without sending codes. Somebody who chats with two people can **introduce** them to each other inside the chats.
- **A second device of yours** (Tor mode) can take calls and messages while your phone sleeps, and the phone picks the chats up there. **Erase Ephem from this device** removes everything it stored, with one button. An **app lock** covers the screen after some idle minutes, and a **panic passphrase**, typed instead of the real one, erases everything and opens an empty identity.
- **Five languages:** English, German, Spanish, French and Russian (`app/lang/`, checked by `tools/strings.py --check`).
- **Contacts and contact cards** are kept only in an encrypted key file (Argon2id); several saved identities per device; identity transfer between devices (direct mode).
- **Public channels**: the owner posts, anyone with the link reads, through Tor. A channel is IPFS data (CIDv1, DAG-CBOR, CAR, IPNS records) served on an onion service from the owner's tab, verified by every reader; followers can mirror it. In the app's **Following** and **My channels** tabs. A channel can recommend other channels and boards: that is how they are found, there is no directory. An owner can have the current addresses kept in BitTorrent's public directory (pkarr), so that old links go on working.
- **Boards** (`docs/BOARDS.md`): 4chan-like, text only. Anyone with the link posts anonymously after a small proof of work (Equi-X, solved in Web Workers while typing); threads bump and fall off. The owner's tab hosts the board on its own onion and moderates (deletes with undo, mass delete, lock, sticky, bans of trips, trips-only, pre-moderation, blocked words, readers' reports), alone or with helpers it trusts; readers verify every post; mirrors keep it readable while the owner is away; Tor Browser reads plain pages. Marked ▦ in **Following** and **My channels**.

- **Try it:** `https://darkcite.github.io/ephem/` (landing) → `/app/` (direct) or `/app/tor.html` (Tor)
- **User guide:** [`guide.html`](guide.html) (`https://darkcite.github.io/ephem/guide.html`), also in German, Spanish, French and Russian (`guide.<lang>.html`, checked by `tools/guides.py`): how to use every part, and what each one protects
- **Design, spec, plan and checkpoint results:** [`docs/P2P-CHAT.md`](docs/P2P-CHAT.md)

## Layout

| Path | What |
|---|---|
| `index.html`, `guide*.html`, `site.css` | Landing page and user guide |
| `app/` | The web app: `index.html` (direct) and `tor.html` (Tor, generated), `app.js` (chats, shell), `channels.js` (Following, My channels), `boards.js` with `pow-worker.js` and `store-worker.js` (boards), `sites.js` (names from websites), `suggested.js` (what a newcomer is shown; empty until the owner picks), `where.js` (addresses in the public directory), `mail.js` (messages left at relays), `wake.js` (Web Push), `call.js` with `call-worker.js` (calls), `intro.js` (introducing two contacts), `lock.js` (app lock, panic passphrase), `tips.js` (private messages to a channel's owner), `bridges.js`, `slots.js`, `ui.js`; `app/pkg/` is the built WASM (committed so GitHub Pages can serve it) |
| `crates/proto` | `no_std`, allocation-free wire formats: codes, cards, SDP template, frames |
| `crates/crypto` | Identity, Noise KK/IK with ML-KEM-768, ratchet, in-place transport cipher, SAS, key file, contacts |
| `crates/pqsig` | ML-DSA-65 beside every Ed25519 signing key (`no_std`) |
| `crates/tip` | Private messages to a channel's owner: key exchange, proof of work, boxes; no I/O |
| `crates/mail` | What goes through Nostr relays: the key chain, sealed letters and calls, announcements with proof of work |
| `crates/core` | Sans-IO session and room state machines (natively tested) |
| `crates/snowflake` | Snowflake client (Turbotunnel, KCP, smux), sans-IO |
| `crates/tor` | arti in the page over Snowflake, onion services, bridge lines |
| `crates/channel` | Public channels: CID, strict DAG-CBOR, CAR, IPNS V2, signed manifest and posts, the onion gateway (sans-IO) |
| `crates/channel-web` | Channels in the browser (owner, reader, mirrors); part of the Tor build |
| `crates/board` | Boards: the model, blocks and reader verification, the submit format, the host's intake and proof of work, the onion's gateway and plain pages, the encrypted owner state (sans-IO) |
| `crates/pow` | The boards' proof-of-work solver for Web Workers (`app/pkg/ephem_pow.wasm`, 60 KB, no imports) |
| `crates/wasm` | The browser adapter: WebRTC, Tor streams, several chats per tab, QR encode/scan. Two builds: direct (`pkg/ephem*`, 232 KB gzip) and Tor (`pkg/ephem_tor*`, 2.2 MB gzip; the direct page loads it only for its channel tabs) |
| `vendor/` | arti 0.46 with four small wasm patches (see `vendor/README.md`) |
| `tools/` | `stamp.py` (integrity hashes, CSPs, `tor.html`, service-worker version; run by `build.sh`), `make_icons.py` |
| `checks/` | Checkpoint suite (`checks/run_all.sh`), end-to-end tests, and the offline Tor lab (`checks/tor-lab/`) |

## Build and test

```sh
rustup target add wasm32-unknown-unknown
cargo install wasm-bindgen-cli --version 0.2.129
brew install llvm                  # macOS only: a clang that can build C for wasm32 (Apple's cannot)
./build.sh                         # → app/pkg/, then stamps app/index.html, app/tor.html and app/sw.js
cargo test --workspace             # native unit tests
cd checks && npm install && cd ..  # once
./checks/run_all.sh                # the whole suite; ONLY=app or ONLY=tor for a part
```

Serve the repository root with any static server (for example `python3 -m http.server`) and open `/app/` or `/app/tor.html`.

The Tor tests run in an offline lab (a private Tor network with the Go Snowflake broker, proxy and server; `checks/tor-lab/lab.sh up`) and, unless `NET=0`, on the real Tor network: `ONLY=tor ./checks/run_all.sh`.

After editing `app/*.js` or `app/*.css`, run `python3 tools/stamp.py` (or `./build.sh`): the pages pin their hashes, so unstamped edits are refused by the browser.

## Check the live app

The live app is built from this repository, and anyone can check that:

```sh
git clone https://github.com/darkcite/ephem && cd ephem
python3 tools/verify.py            # the live site = this checkout, file by file (needs only Python)
python3 tools/verify.py --build    # app/pkg = what this source builds (needs the toolchain above)
```

The first line it prints is the live build id: it is also at the bottom of **Settings** in the app. Exact compiler versions are in `tools/toolchain.txt`; other versions, or another operating system, may give different bytes. The check covers what the site serves to your computer.

## License

[PolyForm Noncommercial 1.0.0](LICENSE): free for any noncommercial purpose; commercial use needs a separate license from the copyright holder. Third-party code in `vendor/` keeps its own license (see [NOTICE](NOTICE)).

Every source file starts with an SPDX header (`SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0` and the copyright line). New files get it before each commit:

```sh
git config core.hooksPath .githooks   # once per clone: runs tools/spdx.py --staged before every commit
python3 tools/spdx.py --check         # lists files without the header
```

Claude Code agents get the same through `.claude/settings.json` (a hook before `git commit`) and the `spdx-stamper` agent.
