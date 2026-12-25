# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
# Copyright 2026 Anton (darkcite)
"""The least STUN server that browsers accept: tells each sender its address. Usage: ADDR PORT"""
import socket
import struct
import sys

MAGIC = 0x2112A442
s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
s.bind((sys.argv[1], int(sys.argv[2])))
while True:
    data, (addr, port) = s.recvfrom(2048)
    if len(data) < 20 or struct.unpack("!H", data[:2])[0] != 1:
        continue
    ip = struct.unpack("!I", socket.inet_aton(addr))[0] ^ MAGIC
    body = struct.pack("!HHBBHI", 0x0020, 8, 0, 1, port ^ (MAGIC >> 16), ip)
    s.sendto(struct.pack("!HHI", 0x0101, len(body), MAGIC) + data[8:20] + body, (addr, port))
