<!-- SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 -->
<!-- Copyright 2026 Anton (darkcite) -->
# I2P next to Tor: finding (2026-12-24)

**Result: not possible with the user's own I2P router and only our WebAssembly.** A web page cannot talk to an I2P router on the same computer. Nothing was built. This was the condition the owner set: own router only, no relay; if that does not work, stop and write down why.

## Why Tor works in the page and I2P does not

A web page can open HTTPS, WebSocket and WebRTC connections, and nothing else. It cannot open plain TCP or UDP, and it cannot accept incoming connections.

| | Tor | I2P |
|---|---|---|
| What its routers speak | TLS over TCP | NTCP2 over TCP, SSU2 over UDP |
| Way in for a web page | **Snowflake:** volunteers accept WebRTC and carry the traffic to a Tor bridge | None found |
| Result | The Tor client runs inside our page | An I2P router inside our page would have nobody to connect to |

So the remaining idea was a normal I2P router, installed by the user, with Ephem as its client.

## The test

i2pd 2.49.0 and Java I2P 2.12.0 (the current installer from i2p.net), with every client interface switched on that they offer, in a network with nothing but loopback. A page in Chromium tried each port. The page came from `127.0.0.1` itself, so none of the extra rules for a public HTTPS page applied. The control is an ordinary TCP program on the same port.

| Interface | Ordinary program | Web page |
|---|---|---|
| **SAM**, the interface for apps (both routers) | Works: `HELLO REPLY RESULT=OK` | Every request fails; WebSocket refused |
| I2CP (both), BOB, I2PControl, SOCKS (i2pd) | Port open (BOB greets) | Every request fails; WebSocket refused |
| HTTP proxy (i2pd), router console (both), site server (Java) | Port open | A request can be sent, but the browser hides the answer; WebSocket refused |
| Raw TCP from the page (`TCPSocket`) | – | Does not exist for web pages |

SAM is the one that matters: it is how an app makes an address, dials and accepts streams. It speaks its own text protocol over TCP, not HTTP or WebSocket, so a browser never hands the connection to the page.

**Not tested:** Java I2P's HTTP and HTTPS proxies (they did not open without the I2P network), Firefox and Safari. They would not change the result, see the next section.

Repeat it with `node checks/i2p_probe.mjs` while a router runs. If a line says PASS, this document is out of date.

## Detours that do not help

- **Setting the browser's proxy to the router.** Pages can then open I2P websites, but only outwards. Two people in two browser tabs still have nothing to connect to, because neither tab can accept a connection. It would need a site in between that stores and forwards messages: a relay.
- **Tunnels set up by hand in the router.** They forward to a TCP port on the computer, and a page cannot listen on one.
- **Hosting Ephem's files on the router's own site server.** The page then comes from the router, but the interfaces above stay closed to it.

## What would make it possible

| Way | Who does it | Conflict with our rules |
|---|---|---|
| **SAM over WebSocket in the I2P routers**, with a permission per web site | The I2P projects. We can propose it to them; no such interface or proposal was found | None: then this can be built as the owner asked |
| A relay that accepts WebSocket or WebRTC and speaks to I2P, with a router in WebAssembly ([emissary](https://lib.rs/crates/emissary-core) is an embeddable Rust router, still young) | Somebody has to run it | "No relay, only our WASM" |
| A small program or browser extension with a native helper beside the page | Every user installs it | "No companion programs" |

Even with SAM over WebSocket, only people who run a router could use it, on a computer rather than a phone browser, and Chrome (since version 142) asks for permission before a public page may reach the local computer.

**Recommendation:** leave I2P out, keep Tor as the anonymous mode, and look again when a router offers a WebSocket interface.
