#!/usr/bin/env bash
# A throwaway lab for the home guard rule. Run it as
#   bash lab.sh <mode> <rules file>
# inside a container with no network and its own process tree (see home-guard.test.ts),
# where the shell is root in a network namespace of its own: nothing on the host
# changes, and every process the lab starts goes with the container.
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
# mode stop-during-check         TERM while the first registry check waits for an address
#             that does not answer.
# mode start-retained            Like start, but a drop-everything table is already loaded, as after a forced exit.
# mode start-retained-healthy    Like start, but the guard's own rule is already loaded, as after a forced exit.
# mode cleanup-fails             A rollback whose removal fails (nft is wrapped to fail the removal step)
#             must say so and leave the table.
# mode stop-during-second-check  TERM while the second check waits, with the rule loaded.
#
# $IN is the caller's read-only directory: a readiness marker there is copied into the lab's own scratch
# directory $OUT, so nothing in the container writes to the host.
set -euo pipefail
mode=$1 rules=$2
OUT=$(mktemp -d)
[ ! -e "$IN/ready" ] || cp "$IN/ready" "$OUT/ready"
export READY_FILE=$OUT/ready
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
pids=()
trap 'kill "${pids[@]}" 2>/dev/null || true' EXIT

ip link set lo up
# A namespace with no process of its own to enter: the pid of a sleep is its handle.
newns() {
  # Detached from stdout: a holder of the pipe would keep the caller waiting after the lab ends.
  unshare -n sleep 600 >/dev/null 2>&1 </dev/null & ns=$!; pids+=($ns)
  sleep 0.3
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

elapsed_stop() { # <pid>: TERM it and print its exit code and whether it took under 2 seconds
  local begin end rc
  begin=$(date +%s%N); kill -TERM "$1"; wait "$1" && rc=0 || rc=$?
  end=$(date +%s%N)
  echo "stopped exit=$rc within-2s=$(( end - begin < 2000000000 )) table=$(nft list tables | grep -c home_guard || true)"
}
if [ "$mode" = stop-during-check ]; then
  # The registry host drops the connection request, so the first check takes its whole 5 seconds.
  inns "$home" nft -f - <<'N'
table ip blackhole {
  chain i {
    type filter hook input priority 0; policy accept;
    tcp dport 8443 drop
  }
}
N
  export RULES_FILE=$rules REGISTRY_HOST=10.1.0.50 REGISTRY_PORT=8443
  sh "$here/../start.sh" >/dev/null 2>&1 </dev/null & sp=$!
  sleep 1
  echo "during-check ready=$([ -e "$READY_FILE" ] && echo 1 || echo 0)"
  elapsed_stop $sp
  exit 0
fi

if [ "$mode" = stop-during-second-check ]; then
  # The registry answers the first check; the rule (drop everything) then swallows its replies, so the second check waits.
  inns "$home" nc -ll -p 8443 -s 10.1.0.50 -e true >/dev/null 2>&1 </dev/null & pids+=($!)
  sleep 0.5
  export RULES_FILE=$rules REGISTRY_HOST=10.1.0.50 REGISTRY_PORT=8443
  sh "$here/../start.sh" >/dev/null 2>&1 </dev/null & sp=$!
  for _ in $(seq 40); do nft list tables | grep -q home_guard && break; sleep 0.1; done
  sleep 1
  echo "loaded table=$(nft list tables | grep -c home_guard || true)"
  elapsed_stop $sp
  exit 0
fi

if [ "$mode" = cleanup-fails ]; then
  # Fault injection: the real nft, except that the atomic removal (nft -f -) fails.
  mkdir -p "$OUT/shim"
  real=$(command -v nft)
  cat >"$OUT/shim/nft" <<SHIM
#!/bin/sh
[ "\$1 \$2" = "-f -" ] && { echo "injected failure" >&2; exit 1; }
exec $real "\$@"
SHIM
  chmod +x "$OUT/shim/nft"
  inns "$home" nc -ll -p 8443 -s 10.1.0.50 -e true >/dev/null 2>&1 </dev/null & pids+=($!)
  sleep 0.5
  export RULES_FILE=$rules REGISTRY_HOST=10.1.0.50 REGISTRY_PORT=8443
  PATH="$OUT/shim:$PATH" sh "$here/../start.sh" >"$OUT/start.out" 2>"$OUT/start.err" </dev/null & sp=$!
  wait $sp && rc=0 || rc=$?
  echo "exited exit=$rc table=$(nft list tables | grep -c home_guard || true)"
  sed 's/^/log: /' "$OUT/start.err"
  exit 0
fi

# A table an earlier container left behind (killed with no TERM) that now blocks the registry.
if [ "$mode" = start-retained ]; then
  nft -f "$here/drop-everything.nft"
  mode=start
fi
# The same, but the table left behind is the guard's own rule and the registry answers through it.
if [ "$mode" = start-retained-healthy ]; then
  nft -f "$rules"
  mode=start
fi

if [ "$mode" = start ]; then
  inns "$home" nc -ll -p 8443 -s 10.1.0.50 -e true >/dev/null 2>&1 </dev/null & pids+=($!)
  sleep 0.5
  export RULES_FILE=$rules REGISTRY_HOST=10.1.0.50 REGISTRY_PORT=8443
  # start.sh's nc is wrapped to record whether the table is loaded at the moment of each registry check.
  mkdir -p "$OUT/bin"
  real_nc=$(command -v nc)
  printf '%s\n' '#!/bin/sh' \
    'if nft list table ip home_guard >/dev/null 2>&1; then echo 1; else echo 0; fi >>"$OUT/checks"' \
    "exec $real_nc \"\$@\"" >"$OUT/bin/nc"
  chmod +x "$OUT/bin/nc"
  export OUT
  PATH="$OUT/bin:$PATH" sh "$here/../start.sh" >"$OUT/start.out" 2>"$OUT/start.err" & sp=$!
  for _ in $(seq 40); do
    grep -q "rule loaded" "$OUT/start.out" 2>/dev/null && break
    kill -0 $sp 2>/dev/null || break
    sleep 0.25
  done
  tables() { nft list tables | grep -c home_guard || true; }
  if kill -0 $sp 2>/dev/null; then
    echo "running table=$(tables) ready=$([ -e "$READY_FILE" ] && echo 1 || echo 0)"
    kill -TERM $sp; wait $sp && rc=0 || rc=$?
    echo "stopped exit=$rc table=$(tables) ready=$([ -e "$READY_FILE" ] && echo 1 || echo 0)"
  else
    wait $sp && rc=0 || rc=$?
    echo "exited exit=$rc table=$(tables) ready=$([ -e "$READY_FILE" ] && echo 1 || echo 0)"
  fi
  echo "table at each registry check: $(tr '\n' ' ' <"$OUT/checks")"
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
# Forwarding and rp_filter=0 are set by the container's --sysctl flags: /proc/sys is read-only inside it.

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
eth0 224.0.0.251 udp 9999 224.0.0.251 9999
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
      case $d in 224.*) continue ;; esac
      [ -n "$i" ] && echo "iifname \"$i\" ip daddr $sd $p dport $sn counter comment \"$i $d $p $n\""
    done <<<"$paths"
    echo "}"
  done
  # A multicast packet is neither forwarded nor delivered to a node that has not joined the
  # group, so it is counted right after the guard's hook (raw, -300) instead.
  echo "chain early { type filter hook prerouting priority -299; policy accept;"
  while read -r i d p n sd sn; do
    case $d in 224.*) echo "iifname \"$i\" ip daddr $sd $p dport $sn counter comment \"$i $d $p $n\"" ;; esac
  done <<<"$paths"
  echo "}"
  echo "}"
} | nft -f -

send() { # <namespace pid> <via> <dest> <proto> <port>
  case $3 in
    224.*) inns "$1" ip route replace 224.0.0.0/4 dev dev0 2>/dev/null || true ;;
    *) inns "$1" ip route replace "$3/32" via "$2" 2>/dev/null || true ;;
  esac
  if [ "$4" = tcp ]; then
    # Under the 1 s initial retransmit timeout, so an unanswered SYN is counted once.
    inns "$1" timeout 0.5 bash -c "echo > /dev/tcp/$3/$5" 2>/dev/null || true
  else
    inns "$1" bash -c "echo x > /dev/udp/$3/$5" 2>/dev/null || true
  fi
}
while read -r i d p n _; do
  [ -z "$i" ] && continue
  case $i in
    eth0) send "$home" 10.1.0.2 "$d" "$p" "$n" ;;
    enp6s19) send "$store" 192.168.20.2 "$d" "$p" "$n" ;;
    vethab12) send "$pod" 10.244.0.1 "$d" "$p" "$n" ;;
  esac
done <<<"$paths"

# A datagram sent before its neighbour lookup finishes is queued and leaves after the sender
# has exited, so read the counters only once two readings 0.3 s apart agree.
tally() {
  nft -a list table ip seen | awk '
  /counter packets/ {
    for (i = 1; i <= NF; i++) { if ($i == "packets") n = $(i + 1); if ($i == "comment") { c = $(i + 1) " " $(i + 2) " " $(i + 3) " " $(i + 4) } }
    gsub(/"/, "", c); sum[c] += n
  }
  END { for (c in sum) print c, sum[c] }' | sort
}
prev=$(tally)
for _ in $(seq 20); do
  sleep 0.3
  cur=$(tally)
  [ "$cur" = "$prev" ] && break
  prev=$cur
done
echo "$cur"
