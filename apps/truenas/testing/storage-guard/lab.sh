#!/bin/sh
# Namespaces: probe - main bridge - nas - storage cable - node, and app, a
# container on the NAS with a port of its own, which the NAS publishes. The NAS ports carry the names they
# have on the NAS. 192.0.2.0/24 stands for the main network.
set -e
for n in sw probe nas node app; do ip netns add $n; ip -n $n link set lo up; done
ip -n sw link add br0 type bridge
ip -n sw link set br0 up
main() {
  ip link add "$2" netns "$1" type veth peer name "p$1" netns sw
  ip -n sw link set "p$1" master br0 up
  ip -n "$1" link set "$2" up
  ip -n "$1" addr add "$3" dev "$2"
}
main probe eth0 192.0.2.5/24
main nas enp3s0f1np1 192.0.2.1/24
main node eth0 192.0.2.2/24
# A forwarded IPv6 packet needs a source that is more than link-local.
ip -n probe addr add 2001:db8:40::5/64 dev eth0 nodad
ip -n nas addr add 2001:db8:40::1/64 dev enp3s0f1np1 nodad
ip link add enp3s0f0np0 netns nas type veth peer name st0 netns node
ip -n nas link set enp3s0f0np0 up
ip -n node link set st0 up
ip -n nas addr add 192.168.20.1/29 dev enp3s0f0np0
ip -n node addr add 192.168.20.2/29 dev st0
ip -n nas addr add 2001:db8:20::1/64 dev enp3s0f0np0 nodad
ip -n node addr add 2001:db8:20::2/64 dev st0 nodad
ip link add veth-app netns nas type veth peer name eth0 netns app
ip -n nas link set veth-app up
ip -n app link set eth0 up
ip -n nas addr add 198.51.100.1/24 dev veth-app
ip -n app addr add 198.51.100.2/24 dev eth0
ip -n nas addr add 2001:db8:30::1/64 dev veth-app nodad
ip -n app addr add 2001:db8:30::2/64 dev eth0 nodad

# Each sender reaches each NAS address straight through its own cable, with the
# hardware address of the NAS port at the other end written by hand, so it never
# has to ask which port holds the address.
by_hand() {
  mac=$(ip netns exec nas cat "/sys/class/net/$3/address")
  for address in 192.168.20.1 2001:db8:20::1 192.0.2.1; do
    ip -n "$1" route replace "$address" dev "$2"
    ip -n "$1" neigh replace "$address" lladdr "$mac" dev "$2" nud permanent
  done
}
by_hand probe eth0 enp3s0f1np1
by_hand node st0 enp3s0f0np0
by_hand app eth0 veth-app

# The pool dataset that the deploy puts the start-up script on.
mkdir -p /mnt/tank

# The middleware's client is on the PATH of every user on the NAS.
ln -s /truenas/testing/storage-guard/midclt /usr/bin/midclt

# Port 8080 of the NAS is published to the app container's port 3260, by
# translating the destination in prerouting, as Docker publishes a port.
ip -n app route add default via 198.51.100.1
ip -n app -6 route add default via 2001:db8:30::1
ip netns exec nas sh -c 'echo 1 >/proc/sys/net/ipv4/ip_forward; echo 1 >/proc/sys/net/ipv6/conf/all/forwarding'
ip netns exec nas nft '
table inet publish {
  chain prerouting {
    type nat hook prerouting priority dstnat;
    tcp dport 8080 dnat ip to 198.51.100.2:3260
    tcp dport 8080 dnat ip6 to [2001:db8:30::2]:3260
  }
}'

# A new IPv6 address cannot be used until the kernel has seen that no other port
# holds it. A probe sent before that goes unanswered whatever the guard does.
for n in probe nas node app; do
  while ip -n $n -6 addr show tentative | grep -q .; do sleep 0.1; done
done
