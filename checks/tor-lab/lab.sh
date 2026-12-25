#!/usr/bin/env bash
# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
# Copyright 2026 Anton (darkcite)
# Ephem offline Tor lab (docs/P2P-CHAT.md Appendix C.5): a private Tor network (chutney) with a
# Snowflake bridge, plus the real Go Snowflake broker, proxy and NAT probe on localhost.
# Nothing here touches the Internet once the tools are installed.
#
#   checks/tor-lab/lab.sh up       build tools if needed, start everything, write $LAB/lab.env
#   checks/tor-lab/lab.sh down     stop everything
#   checks/tor-lab/lab.sh verify   a system `tor` client bootstraps through Snowflake and
#                                  reaches the lab onion (proof that the lab works)
#   checks/tor-lab/lab.sh relay    the REAL Tor network from a container without UDP: a local
#                                  Snowflake broker and proxies (WebRTC stays on localhost) that
#                                  relay to the Tor Project's Snowflake bridge over WebSocket/TLS
#                                  (wss://snowflake.torproject.net/, through HTTPS_PROXY); writes
#                                  $RELAY_DIR/relay.env. Tests use it with RELAY=1.
#   checks/tor-lab/lab.sh relay-verify   a system `tor` bootstraps on the real network that way
#   checks/tor-lab/lab.sh relay-down
#
# Needs: tor + tor-gencert (apt), go, python3, git.
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
BIN="$HERE/bin"
CHUTNEY="$HERE/.chutney"
# Unix socket paths must stay under 108 bytes, so the data directory is short.
LAB="${EPHEM_LAB:-/tmp/ephlab}"
SF_VERSION="v2.14.1"
SF_MOD="gitlab.torproject.org/tpo/anti-censorship/pluggable-transports/snowflake/v2"
BROKER_PORT=18080
PROBE_PORT=18443
STUN_PORT=3478
ECHO_PORT=4747
# Relay mode (the real Tor network): its own directory and ports, beside the lab.
RELAY_DIR="${EPHEM_RELAY:-/tmp/ephrelay}"
RELAY_BROKER_PORT=18081
RELAY_PROBE_PORT=18444
RELAY_STUN_PORT=3479
# The Tor Project's Snowflake bridge (Tor Browser's bridge line) and its WebSocket front.
REAL_BRIDGE_FP=2B280B23E1107BB62ABFC40DDCC8824814F80A72
REAL_RELAY_URL=wss://snowflake.torproject.net/
NET="$HERE/ephem-net"
export PATH="$BIN:$PATH" CHUTNEY_DATA_DIR="$LAB"

# chutney imports asyncore and cgitb, which Python 3.12 and 3.13 removed: an older python3 first.
if ! python3 -W ignore -c 'import asyncore, cgitb' 2>/dev/null; then
  for v in 3.11 3.10; do
    if command -v "python$v" >/dev/null; then
      mkdir -p "$BIN/py" && ln -sf "$(command -v "python$v")" "$BIN/py/python3" && export PATH="$BIN/py:$PATH"
      break
    fi
  done
fi

log() { printf '\033[1m[lab]\033[0m %s\n' "$*"; }

tools() {
  mkdir -p "$BIN"
  if [ ! -x "$BIN/sf-server" ]; then
    log "building snowflake $SF_VERSION (broker, proxy, server, client, probetest)"
    local mod; mod="$(mktemp -d)"
    ( cd "$mod" && printf 'module lab\ngo 1.24\n' > go.mod &&
      GOFLAGS=-mod=mod go get "$SF_MOD@$SF_VERSION" >/dev/null 2>&1 &&
      for c in broker proxy server client probetest; do GOFLAGS=-mod=mod go build -o "$BIN/sf-$c" "$SF_MOD/$c"; done )
    rm -rf "$mod"
  fi
  if [ ! -d "$CHUTNEY" ]; then
    log "fetching chutney"
    git clone -q --depth 1 https://github.com/torproject/chutney "$CHUTNEY"
    # Containers without IPv6: an unqualified ORPort also tries [::] and fails.
    sed -i 's/^OrPort \$orport$/OrPort $orport IPv4Only/' "$CHUTNEY/torrc_templates/relay-non-dir.tmpl"
  fi
  cp "$HERE/bridge-snowflake.tmpl" "$CHUTNEY/torrc_templates/"
  # Onion-service timing like the real network: one shared-random round (24 votes) equals one
  # time period (30 min, the minimum). With chutney's 20 s votes the rounds last 8 minutes and
  # arti finds no SRV for the time period (it then falls back to "disaster" parameters and asks
  # other HSDirs than the service used; C tor tolerates that mismatch).
  sed -i -e 's/^V3AuthVotingInterval .*/V3AuthVotingInterval 75/' "$CHUTNEY/torrc_templates/authority.i"
  grep -q '^ConsensusParams hsdir_interval=30' "$CHUTNEY/torrc_templates/authority.i" ||
    echo 'ConsensusParams hsdir_interval=30' >> "$CHUTNEY/torrc_templates/authority.i"
}

bg() { # name, command...
  local name="$1"; shift
  nohup "$@" >"$LAB/$name.log" 2>&1 &
  echo $! > "$LAB/$name.pid"
}

node_dir() { ls -d "$LAB"/nodes/*"$1" | head -1; }

up() {
  tools
  down >/dev/null 2>&1 || true
  rm -rf "$LAB"; mkdir -p "$LAB"
  bg echo python3 "$HERE/echo_server.py" "$ECHO_PORT"
  bg stun python3 "$HERE/stun_server.py" "$STUN_PORT"
  log "configuring and starting the Tor network (chutney)"
  ( cd "$CHUTNEY" && ./chutney configure "$NET" >"$LAB/chutney.log" 2>&1 && ./chutney start "$NET" >>"$LAB/chutney.log" 2>&1 )
  # A fresh test network needs a few voting rounds; chutney's own wait gives up early.
  local ok=0
  for _ in 1 2 3 4; do
    if ( cd "$CHUTNEY" && CHUTNEY_START_TIME=300 timeout 150 ./chutney wait_for_bootstrap "$NET" >>"$LAB/chutney.log" 2>&1 ); then ok=1; break; fi
    # The bridge authority lists bridges in a file it writes every 30 minutes only: one that came
    # up a moment too late is "missing" until then. Nobody here reads that list (clients get the
    # bridge's fingerprint), so the network is up if every other node is known everywhere.
    if ! awk '/^Node status:/ {bad=0} /^test/ && !/: +100,/ && !($1 ~ /br$/ && /Not in dir file/) {bad=1} END {exit bad}' "$LAB/chutney.log"; then continue; fi
    ok=1; break
  done
  (( ok )) || { log "bootstrap failed, see $LAB/chutney.log"; exit 1; }

  local br hs fp num ptport onion
  br="$(node_dir br)"; hs="$(node_dir h)"
  fp="$(awk '{print $2}' "$br/fingerprint")"
  num="$(basename "$br" | sed 's/^0*\([0-9]*\).*/\1/')"; num="${num:-0}"
  ptport=$((9900 + num))
  onion="$(cat "$hs/hidden_service/hostname")"

  printf '{"displayName":"lab","webSocketAddress":"ws://127.0.0.1:%s/","fingerprint":"%s"}\n' "$ptport" "$fp" > "$LAB/bridges.json"
  bg probe "$BIN/sf-probetest" -disable-tls -addr "127.0.0.1:$PROBE_PORT" -stun "stun:127.0.0.1:$STUN_PORT" -unsafe-logging
  bg broker "$BIN/sf-broker" -disable-tls -disable-geoip -addr "127.0.0.1:$BROKER_PORT" -bridge-list-path "$LAB/bridges.json" -allowed-relay-pattern "^127.0.0.1$" -unsafe-logging
  sleep 1
  # Several proxies: arti opens a few bridge connections at once, and each proxy takes a new
  # client only when it next polls the broker (every 20 s). Twelve: test suites run side by side.
  for i in 1 2 3 4 5 6 7 8 9 10 11 12; do
  bg "proxy$i" "$BIN/sf-proxy" -broker "http://127.0.0.1:$BROKER_PORT/" -relay "ws://127.0.0.1:$ptport/" -allow-non-tls-relay \
    -allow-proxying-to-private-addresses -keep-local-addresses -allowed-relay-hostname-pattern "^127.0.0.1$" \
    -nat-probe-server "http://127.0.0.1:$PROBE_PORT/probe" -stun "stun:127.0.0.1:$STUN_PORT" -capacity 0 -verbose -unsafe-logging
  done
  # -capacity 0 (unlimited): v2.14.1's runSession can return a capacity token twice (its
  # deferred check races with the session goroutine), which blocks a bounded proxy forever.

  # The lab client's configuration (authorities, testing options) minus its own paths and
  # ports: the base of every extra lab client (tor for `verify`; arti gets the authorities).
  grep -vE '^(RunAsDaemon|Sandbox|DataDirectory|SocksPort|ControlPort|ControlSocket|PidFile|Log |Nickname|CookieAuthentication|#|$)' "$(node_dir c)/torrc" > "$LAB/client-base.torrc"
  # The lab network for arti 0.46 clients (chutney writes an older authorities format).
  python3 - "$LAB/nodes/arti.toml" > "$LAB/arti-net.toml" <<'PY'
import re
import sys
text = open(sys.argv[1]).read()
net = text[text.index("[path_rules]"):]
idents = re.findall(r'v3ident = "([0-9A-F]{40})"', net)
net = re.sub(r"authorities = \[.*?\](\n|$)", "", net, flags=re.S)
print(net.rstrip())
print()
print("[tor_network.authorities]")
print("v3idents = [" + ", ".join('"%s"' % i for i in idents) + "]")
PY
  cat > "$LAB/lab.env" <<EOF
LAB=$LAB
BRIDGE_FP=$fp
BRIDGE_PTPORT=$ptport
BROKER_URL=http://127.0.0.1:$BROKER_PORT/
STUN_URL=stun:127.0.0.1:$STUN_PORT
ONION=$onion
ONION_PORT=5858
ECHO_PORT=$ECHO_PORT
EOF
  log "up: $(tr '\n' ' ' < "$LAB/lab.env")"
}

down() {
  [ -d "$CHUTNEY" ] && ( cd "$CHUTNEY" && ./chutney stop "$NET" >/dev/null 2>&1 || true )
  for p in "$LAB"/*.pid; do [ -f "$p" ] && kill "$(cat "$p")" 2>/dev/null || true; rm -f "$p"; done
  local t; t="$(pgrep -x tor || true)"; [ -n "$t" ] && kill $t 2>/dev/null || true
  log "down"
}

verify() {
  # shellcheck disable=SC1091
  . "$LAB/lab.env"
  local d="$LAB/verify-client"; rm -rf "$d"; mkdir -p "$d"
  cat "$LAB/client-base.torrc" > "$d/torrc"
  cat >> "$d/torrc" <<EOF
DataDirectory $d
SocksPort 127.0.0.1:19050
UseBridges 1
Sandbox 0
Bridge snowflake 192.0.2.3:80 $BRIDGE_FP fingerprint=$BRIDGE_FP
ClientTransportPlugin snowflake exec $BIN/sf-client -url $BROKER_URL -ice $STUN_URL -keep-local-addresses -log $d/sf-client.log -unsafe-logging
EOF
  tor -f "$d/torrc" >"$d/tor.log" 2>&1 &
  local pid=$! t0=$SECONDS
  until grep -q "Bootstrapped 100%" "$d/tor.log"; do
    if (( SECONDS - t0 > 240 )); then log "verify: no bootstrap in 240 s"; tail -5 "$d/tor.log"; kill $pid; exit 1; fi
    sleep 2
  done
  log "verify: bootstrapped through Snowflake in $((SECONDS - t0)) s"
  local got
  got="$(python3 - "$ONION" <<'PY'
import socket
import struct
import sys
s = socket.create_connection(("127.0.0.1", 19050), timeout=120)
s.sendall(b"\x05\x01\x00")
s.recv(2)
host = sys.argv[1].encode()
s.sendall(b"\x05\x01\x00\x03" + bytes([len(host)]) + host + struct.pack("!H", 5858))
rep = s.recv(10)
if rep[1] != 0:
    print("socks error", rep[1])
    sys.exit(0)
s.sendall(b"ephem-lab")
print(s.recv(64).decode())
PY
)"
  kill $pid
  [ "$got" = "ephem-lab" ] && log "verify: onion echo OK" || { log "verify: onion echo failed: $got"; exit 1; }
}

relay_bg() { # name, command...  (as bg, in the relay directory)
  local name="$1"; shift
  nohup "$@" >"$RELAY_DIR/$name.log" 2>&1 &
  echo $! > "$RELAY_DIR/$name.pid"
}

relay_down() {
  for p in "$RELAY_DIR"/*.pid; do [ -f "$p" ] && kill "$(cat "$p")" 2>/dev/null || true; rm -f "$p"; done
  log "relay: down"
}

relay() {
  tools
  relay_down >/dev/null 2>&1 || true
  rm -rf "$RELAY_DIR"; mkdir -p "$RELAY_DIR"
  printf '{"displayName":"flakey","webSocketAddress":"%s","fingerprint":"%s"}\n' "$REAL_RELAY_URL" "$REAL_BRIDGE_FP" > "$RELAY_DIR/bridges.json"
  relay_bg stun python3 "$HERE/stun_server.py" "$RELAY_STUN_PORT"
  relay_bg probe "$BIN/sf-probetest" -disable-tls -addr "127.0.0.1:$RELAY_PROBE_PORT" -stun "stun:127.0.0.1:$RELAY_STUN_PORT" -unsafe-logging
  relay_bg broker "$BIN/sf-broker" -disable-tls -disable-geoip -addr "127.0.0.1:$RELAY_BROKER_PORT" -bridge-list-path "$RELAY_DIR/bridges.json" -allowed-relay-pattern "snowflake.torproject.net$" -unsafe-logging
  sleep 1
  # The WebSocket to the bridge honours HTTPS_PROXY (gorilla/websocket's default dialer), so it
  # leaves through the container's proxy; the proxy's CA is in the system store Go reads.
  for i in 1 2 3 4; do
  relay_bg "proxy$i" "$BIN/sf-proxy" -broker "http://127.0.0.1:$RELAY_BROKER_PORT/" -relay "$REAL_RELAY_URL" \
    -keep-local-addresses -allowed-relay-hostname-pattern "snowflake.torproject.net$" \
    -nat-probe-server "http://127.0.0.1:$RELAY_PROBE_PORT/probe" -stun "stun:127.0.0.1:$RELAY_STUN_PORT" -capacity 0 -verbose -unsafe-logging
  done
  cat > "$RELAY_DIR/relay.env" <<EOF
RELAY_DIR=$RELAY_DIR
BRIDGE_FP=$REAL_BRIDGE_FP
BROKER_URL=http://127.0.0.1:$RELAY_BROKER_PORT/
STUN_URL=stun:127.0.0.1:$RELAY_STUN_PORT
EOF
  log "relay: up: $(tr '\n' ' ' < "$RELAY_DIR/relay.env")"
}

relay_verify() {
  # shellcheck disable=SC1091
  . "$RELAY_DIR/relay.env"
  local d="$RELAY_DIR/verify-client"; rm -rf "$d"; mkdir -p "$d"
  cat > "$d/torrc" <<EOF
DataDirectory $d
SocksPort 127.0.0.1:19051
UseBridges 1
Sandbox 0
Bridge snowflake 192.0.2.3:80 $BRIDGE_FP fingerprint=$BRIDGE_FP
ClientTransportPlugin snowflake exec $BIN/sf-client -url $BROKER_URL -ice $STUN_URL -keep-local-addresses -log $d/sf-client.log -unsafe-logging
EOF
  tor -f "$d/torrc" >"$d/tor.log" 2>&1 &
  local pid=$! t0=$SECONDS
  until grep -q "Bootstrapped 100%" "$d/tor.log"; do
    if (( SECONDS - t0 > 300 )); then log "relay-verify: no bootstrap in 300 s"; tail -5 "$d/tor.log"; kill $pid; exit 1; fi
    sleep 3
  done
  log "relay-verify: bootstrapped on the real Tor network in $((SECONDS - t0)) s"
  local ip
  ip="$(curl -sS -m 90 --socks5-hostname 127.0.0.1:19051 https://check.torproject.org/api/ip || echo failed)"
  kill $pid
  log "relay-verify: check.torproject.org through Tor says: $ip"
}

case "${1:-}" in
  up) up ;;
  down) down ;;
  verify) verify ;;
  relay) relay ;;
  relay-verify) relay_verify ;;
  relay-down) relay_down ;;
  *) echo "usage: $0 up|down|verify|relay|relay-verify|relay-down"; exit 2 ;;
esac
