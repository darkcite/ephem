<!-- SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 -->
<!-- Copyright 2026 Anton (darkcite) -->
# Direct mode when both people are behind a NAT

Status: 1 and 3 chosen by the owner on 2026-12-25; 2 and 4 are not built. Measured in `checks/nat-lab/`: two homes with a router each (Linux NAT, openings close after 30 s without an answer), two STUN servers, the published app (`e9ebf5f`) in Chromium 159, codes carried by hand.

## What happens today

| Routers | Answer applied after | Result |
|---|---|---|
| Ordinary / ordinary | 2, 10, 20, 40 s | Connected in 0.2 s |
| Ordinary / ordinary | 60 s | **No path** |
| Ordinary / strict, strict / ordinary | 2 s | **No path** |
| Strict / strict | 2 s | **No path** |

*Ordinary*: one public port per socket, lets in only who was sent to (most home routers). *Strict*: another public port for every destination (many mobile networks, company networks, VPNs such as WARP).

### Problem 1: the answer takes longer than 45 seconds (a bug of ours)

Whoever answers starts to knock at the other's router at once. Chromium stops after 15 s; about 30 s later the answerer's own router closes the opening. When the inviter applies the answer after that, its packets are dropped, for good. The comment at `Session::awaits_offerer` assumes that the path "still comes up once the other side starts": true without a NAT at the answerer, false behind one. `checks/e2e_late_answer.mjs` has no such router, so it passed.

### Problem 2: a strict NAT on one side

The public port STUN reports is not the one the peer sees, so the codes hold an address that does not work. Two such NATs, or one and an ordinary one, cannot be connected without somebody in between. Guessing ports would need thousands of tries for a small chance; a page cannot do that well.

### Problem 3: no UDP at all

Some company and hotel networks. Only something over TCP helps: Tor, or a relay on port 443.

## Proposal

| # | Fix | Helps with | Cost | Rule it touches |
|---|---|---|---|---|
| 1 | **Keep knocking** until the invite expires: every 15 s the answerer gives the browser the inviter's addresses again under a new label (the same label is ignored; measured) | Problem 1. With it, 60 and 90 s connect in 0.2 s | Small | None |
| 2 | **Say it early and go on through Tor:** two public ports for one address mean a strict NAT. Ephem sees that before the code is sent, and in the other's code. It then offers "Continue through Tor" at once, not after 45 s | 2, 3 (chat, files, voice messages; no calls) | Small | None: still a tap by each person (P8) |
| 3 | **Your own relay server (TURN):** a field in Settings, empty by default. One of the two having one is enough | 2, 3, also calls. The server sees both addresses, times and amounts, never content | Medium | P8 and §9.2 ("never TURN"), for those who enter one |
| 4 | **A contact, or your other device, passes it on:** somebody both can reach forwards the encrypted packets | 2, if a common contact is online on an ordinary NAT. That person sees both addresses and when you talk | Large | P8 ("no silent relay, server or peer") |

Not proposed: public TURN servers (they need accounts, or somebody pays), port guessing, chat over Nostr relays (they would see every message's time and size).

To check on a real phone: Chromium may stop refreshing an invite's own opening after two minutes on mobile data. If so, an old invite made there fails even with fix 1, and Ephem should make a new one.
