#!/usr/bin/env bash
# A throwaway lab for the home guard rule. Run it as
#   unshare -Urn bash lab.sh <mode> <rules file>
# The shell is root in its own user and network namespace, so nothing on the machine changes.
#
# Topology: this namespace is the node, with eth0 10.1.0.2/24 (the home network),
# enp6s19 192.168.20.2/29 (the storage network) and vethab12 10.244.0.1/24 (a pod).
# A device sits on each.
#
# mode reach  Loads the rules file ("none" loads nothing), has each device send one
#             packet to each destination it is meant to try, and prints one line per
#             path: "<interface> <destination> <tcp|udp port> <packets that got past
#             the guard>", counted by a table of the test's own at the forward and
#             input hooks, which run after the guard's hook.
# mode start  Runs start.sh with a stand-in registry on the home network and prints
#             what it did.
set -euo pipefail
mode=$1 rules=$2
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
pids=()
trap 'kill "${pids[@]}" 2>/dev/null || true' EXIT

ip link set lo up
# A namespace with no process of its own to enter: the pid of a sleep is its handle.
newns() {
  # Detached from stdout: a holder of the pipe would keep the caller waiting after the lab ends.
  unshare -n --kill-child=SIGKILL sleep 600 >/dev/null 2>&1 </dev/null & pids+=($!)
  sleep 0.3
  ns=$(pgrep -P $!)  # --kill-child forks: the sleep, not unshare, is the one in the new namespace
  pids+=("$ns")
}
inns() { local p=$1; shift; nsenter -t "$p" -n "$@"; }

wire() { # <node ifname> <device pid> <node cidr> <device cidr>
  ip link add "$1" type veth peer name dev0
  ip link set dev0 netns "$2"
  ip addr add "$3" dev "$1"; ip link set "$1" up
  inns "$2" ip link set lo up
  inns "$2" ip addr add "$4" dev dev0; inns "$2" ip link set dev0 up
}

newns; home=$ns;  wire eth0 "$home" 10.1.0.2/24 10.1.0.50/24
newns; store=$ns; wire enp6s19 "$store" 192.168.20.2/29 192.168.20.3/29
newns; pod=$ns;   wire vethab12 "$pod" 10.244.0.1/24 10.244.0.9/24

if [ "$mode" = stop-during-check ]; then
  # The registry address does not answer, so the first check takes its whole 5 seconds.
  export RULES_FILE=$rules REGISTRY_HOST=10.1.0.99 REGISTRY_PORT=8443 READY_FILE=$OUT/ready
  sh "$here/../start.sh" >/dev/null 2>&1 </dev/null & sp=$!
  sleep 1
  begin=$(date +%s%N)
  kill -TERM $sp; wait $sp && rc=0 || rc=$?
  end=$(date +%s%N)
  echo "stopped exit=$rc within-2s=$(( end - begin < 2000000000 )) table=$(nft list tables | grep -c home_guard || true)"
  exit 0
fi

if [ "$mode" = start ]; then
  inns "$home" python3 -I -c '
import socket
s=socket.socket(); s.setsockopt(socket.SOL_SOCKET,socket.SO_REUSEADDR,1)
s.bind(("10.1.0.50",8443)); s.listen(8)
while True: s.accept()[0].close()' >/dev/null 2>&1 </dev/null & pids+=($!)
  sleep 0.5
  export RULES_FILE=$rules REGISTRY_HOST=10.1.0.50 REGISTRY_PORT=8443
  sh "$here/../start.sh" >"$OUT/start.out" 2>"$OUT/start.err" & sp=$!
  for _ in $(seq 40); do
    grep -q "rule loaded" "$OUT/start.out" 2>/dev/null && break
    kill -0 $sp 2>/dev/null || break
    sleep 0.25
  done
  tables() { nft list tables | grep -c home_guard || true; }
  if kill -0 $sp 2>/dev/null; then
    echo "running table=$(tables)"
    kill -TERM $sp; wait $sp && rc=0 || rc=$?
    echo "stopped exit=$rc table=$(tables)"
  else
    wait $sp && rc=0 || rc=$?
    echo "exited exit=$rc table=$(tables)"
  fi
  sed 's/^/log: /' "$OUT/start.out" "$OUT/start.err"
  exit 0
fi

ip link add tailscale0 type dummy; ip addr add 100.64.0.1/32 dev tailscale0; ip link set tailscale0 up
# What kube-proxy does after the guard: a Service address (10.96.0.10:80) and a node
# port (node address:30080) both become a pod address, on different pod ports.
nft -f - <<'N'
table ip nat {
  chain pre { type nat hook prerouting priority dstnat; policy accept;
    ip daddr 10.96.0.10 tcp dport 80 dnat to 10.244.0.5:8081
    ip daddr 10.1.0.2 tcp dport 30080 dnat to 10.244.0.5:8080
  }
}
N
ip route add 100.122.209.125/32 dev tailscale0    # the tailnet gateway
sysctl -qw net.ipv4.ip_forward=1 net.ipv4.conf.all.rp_filter=0 net.ipv4.conf.default.rp_filter=0

[ "$rules" = none ] || nft -f "$rules"

# <interface> <destination> <proto> <port> <destination seen after the guard> <port seen>.
# A Service or node port path is counted at the pod address it is translated to.
paths='
eth0 10.1.0.2 tcp 9999 10.1.0.2 9999
eth0 10.1.0.2 tcp 30080 10.244.0.5 8080
eth0 192.168.20.2 tcp 9999 192.168.20.2 9999
eth0 10.244.0.5 tcp 9999 10.244.0.5 9999
eth0 10.96.0.10 tcp 80 10.244.0.5 8081
eth0 100.122.209.125 tcp 9999 100.122.209.125 9999
eth0 10.1.0.77 tcp 9999 10.1.0.77 9999
eth0 192.168.20.1 tcp 9999 192.168.20.1 9999
eth0 10.1.0.2 udp 8472 10.1.0.2 8472
eth0 10.1.0.255 udp 9999 10.1.0.255 9999
enp6s19 192.168.20.2 tcp 9999 192.168.20.2 9999
enp6s19 10.244.0.5 tcp 9999 10.244.0.5 9999
enp6s19 192.168.20.1 tcp 9999 192.168.20.1 9999
vethab12 10.96.0.10 tcp 80 10.244.0.5 8081
vethab12 100.122.209.125 tcp 9999 100.122.209.125 9999
vethab12 10.1.0.2 tcp 9999 10.1.0.2 9999
'
{
  echo "table ip seen {"
  for hook in "forward" "input"; do
    echo "chain $hook { type filter hook $hook priority filter; policy accept;"
    while read -r i d p n sd sn; do
      [ -n "$i" ] && echo "iifname \"$i\" ip daddr $sd $p dport $sn counter comment \"$i $d $p $n\""
    done <<<"$paths"
    echo "}"
  done
  echo "}"
} | nft -f -

send() { # <namespace pid> <via> <dest> <proto> <port>
  inns "$1" ip route replace "$3/32" via "$2" 2>/dev/null || true
  inns "$1" python3 -I -c '
import socket,sys
d,p,n=sys.argv[1:4]
if p=="tcp":
    s=socket.socket(); s.settimeout(0.4)
    try: s.connect((d,int(n)))
    except OSError: pass
else:
    s=socket.socket(socket.AF_INET,socket.SOCK_DGRAM); s.setsockopt(socket.SOL_SOCKET,socket.SO_BROADCAST,1)
    try: s.sendto(b"x",(d,int(n)))
    except OSError: pass' "$3" "$4" "$5"
}
while read -r i d p n _; do
  [ -z "$i" ] && continue
  case $i in
    eth0) send "$home" 10.1.0.2 "$d" "$p" "$n" ;;
    enp6s19) send "$store" 192.168.20.2 "$d" "$p" "$n" ;;
    vethab12) send "$pod" 10.244.0.1 "$d" "$p" "$n" ;;
  esac
done <<<"$paths"

nft -a list table ip seen | awk '
  /counter packets/ {
    for (i = 1; i <= NF; i++) { if ($i == "packets") n = $(i + 1); if ($i == "comment") { c = $(i + 1) " " $(i + 2) " " $(i + 3) " " $(i + 4) } }
    gsub(/"/, "", c); sum[c] += n
  }
  END { for (c in sum) print c, sum[c] }' | sort
