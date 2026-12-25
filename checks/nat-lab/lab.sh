#!/bin/bash
# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
# Copyright 2026 Anton (darkcite)
# Two homes behind a router each, and a public network with two STUN servers and a relay server
# (TURN, name `me`, password `secret`), in network namespaces. Needs root, iproute2, nftables,
# conntrack and coturn; nothing leaves this machine.
#
#   lab.sh up | down
#   lab.sh nat a|b cone|strict    what the router of home a or b does
#   lab.sh blocked a|b on|off     that home's router lets no UDP out
#   LAB=1 lab.sh …                one of several labs at once
#
# cone:   one public port for everything the same socket sends; lets in only who was sent to
#         ("port-restricted", what most home routers do)
# strict: another public port for each destination ("symmetric": many mobile networks and VPNs)
set -e
cd "$(dirname "$0")"
RUN=/tmp/ephem-nat-lab$LAB
pub=203.0.113
home() { [ "$1" = a ] && echo 1 || echo 2; }

nat() {
  local n; n=$(home "$1")
  local how=masquerade
  [ "$2" = strict ] && how="masquerade fully-random"
  ip netns exec "nl$LAB-r$1" nft -f - <<NFT
flush ruleset
table ip t {
  chain outward { type nat hook postrouting priority 100; oifname "wan" $how; }
  chain inward { type filter hook input priority 0; iifname "wan" drop; }
  chain through { type filter hook forward priority 0; iifname "wan" ct state new drop; }
}
NFT
  ip netns exec "nl$LAB-r$1" conntrack -F 2>/dev/null || true
  echo "home $1 (10.$n.0.2): $2"
}

case "$1" in
up)
  mkdir -p $RUN
  ip netns add nl$LAB-pub
  ip netns exec nl$LAB-pub ip link add br0 type bridge
  ip netns exec nl$LAB-pub ip link set br0 up
  ip netns exec nl$LAB-pub ip addr add $pub.10/24 dev br0
  ip netns exec nl$LAB-pub ip addr add $pub.11/24 dev br0
  ip netns exec nl$LAB-pub ip link set lo up
  for h in a b; do
    n=$(home $h)
    ip netns add nl$LAB-r$h
    ip netns add nl$LAB-h$h
    ip link add wan netns nl$LAB-r$h type veth peer name p$h netns nl$LAB-pub
    ip link add lan netns nl$LAB-r$h type veth peer name eth0 netns nl$LAB-h$h
    ip netns exec nl$LAB-pub ip link set p$h master br0
    ip netns exec nl$LAB-pub ip link set p$h up
    ip netns exec nl$LAB-r$h ip addr add $pub.$n/24 dev wan
    ip netns exec nl$LAB-r$h ip addr add 10.$n.0.1/24 dev lan
    ip netns exec nl$LAB-h$h ip addr add 10.$n.0.2/24 dev eth0
    for l in wan lan lo; do ip netns exec nl$LAB-r$h ip link set $l up; done
    for l in eth0 lo; do ip netns exec nl$LAB-h$h ip link set $l up; done
    ip netns exec nl$LAB-h$h ip route add default via 10.$n.0.1
    nat $h cone
    # Common values of home routers.
    ip netns exec nl$LAB-r$h sysctl -qw net.ipv4.ip_forward=1 net.netfilter.nf_conntrack_udp_timeout=30 net.netfilter.nf_conntrack_udp_timeout_stream=120
  done
  for i in 10 11; do
    ip netns exec nl$LAB-pub setsid python3 stun_server.py $pub.$i 3478 > $RUN/stun$i.log 2>&1 < /dev/null &
    echo $! > $RUN/stun$i.pid
  done
  ip netns exec nl$LAB-pub setsid turnserver -n --no-tls --no-dtls --no-cli --lt-cred-mech -u me:secret -r lab \
    --listening-ip $pub.10 --listening-port 3479 --relay-ip $pub.10 --pidfile $RUN/turnserver.own --db $RUN/turn.db \
    --log-file stdout > $RUN/turn.log 2>&1 < /dev/null &
  echo $! > $RUN/turn.pid
  sleep 1
  ;;
down)
  for f in $RUN/*.pid; do [ -f "$f" ] && kill "$(cat "$f")" 2>/dev/null; rm -f "$f"; done || true
  for n in nl$LAB-ha nl$LAB-hb nl$LAB-ra nl$LAB-rb nl$LAB-pub; do ip netns del $n 2>/dev/null || true; done
  ;;
nat) nat "$2" "$3" ;;
blocked)
  ip netns exec "nl$LAB-r$2" nft delete table ip nou 2>/dev/null || true
  [ "$3" = on ] && ip netns exec "nl$LAB-r$2" nft -f - <<'NFT'
table ip nou {
  chain f { type filter hook forward priority -10; meta l4proto udp drop; }
}
NFT
  true
  ;;
*) sed -n '4,17p' "$0"; exit 1 ;;
esac
