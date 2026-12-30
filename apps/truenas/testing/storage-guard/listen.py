"""Answers TCP and UDP on every address, IPv4 and IPv6, as TrueNAS's iSCSI service
listens. Ping is answered by the kernel."""

import socket
import sys
import threading

port = int(sys.argv[1])
tcp = socket.create_server(("::", port), family=socket.AF_INET6, dualstack_ipv6=True)
udp = socket.socket(socket.AF_INET6, socket.SOCK_DGRAM)
udp.setsockopt(socket.IPPROTO_IPV6, socket.IPV6_V6ONLY, 0)
udp.bind(("::", port))


def echo():
    while True:
        data, sender = udp.recvfrom(100)
        udp.sendto(data, sender)


threading.Thread(target=echo, daemon=True).start()
while True:
    tcp.accept()[0].close()
