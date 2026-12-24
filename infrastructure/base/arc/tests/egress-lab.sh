#!/usr/bin/env bash
# A throwaway lab for the runner pods' egress rules. Run it as
#   bash egress-lab.sh <mode> <rules file>
# inside a container with no network and its own process tree (see
# resources/k8s/src/__tests__/arc-runner-egress.test.ts), where the shell is root
# in a network namespace of its own: nothing on the host changes, and every
# process the lab starts goes with the container.
#
# Topology: this namespace is the node, with veth0 10.244.0.1/24 and
# fd00:244::1/64 toward a pod, and the Kubernetes API's Service address
# 10.96.0.1, which answers on port 443. The pod is a namespace of its own with
# eth0 10.244.0.9/24 and fd00:244::9/64, routed through the node, and the
# nameserver 10.96.0.10 in its resolv.conf, standing in for cluster DNS.
#
# mode reach  Loads the rules file into the pod through runner-egress.sh ("none"
#             loads nothing), sends one packet from the pod to each path in
#             $IN/paths ("<address> <tcp|udp> <port>" per line) and prints one
#             line per path: "<address> <proto> <port> <packets that got past
#             the rules>", counted by a table of the lab's own at a later
#             priority of the same output hook.
# mode start  Runs runner-egress.sh in the pod and prints its exit code, whether
#             the table is loaded and what it printed. $IN/resolv.conf, when
#             present, replaces the pod's resolv.conf.
# mode refuse Loads the rules, then times one TCP connection from the pod to a
#             refused address and prints how it ended.
# $IN is the caller's read-only directory.
set -euo pipefail
mode=$1 rules=$2
OUT=$(mktemp -d)
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
pids=()
trap 'kill "${pids[@]}" 2>/dev/null || true' EXIT

ip link set lo up
# A namespace with no process of its own to enter: the pid of a sleep is its handle.
# Detached from stdout: a holder of the pipe would keep the caller waiting after the lab ends.
unshare -n sleep 600 >/dev/null 2>&1 </dev/null &
pod=$!
pids+=("$pod")
sleep 0.3
inpod() { nsenter -t "$pod" -n "$@"; }

ip link add veth0 type veth peer name eth0
ip link set eth0 netns "$pod"
ip addr add 10.244.0.1/24 dev veth0
ip -6 addr add fd00:244::1/64 dev veth0 nodad
ip link set veth0 up
inpod ip link set lo up
inpod ip addr add 10.244.0.9/24 dev eth0
inpod ip -6 addr add fd00:244::9/64 dev eth0 nodad
inpod ip link set eth0 up
inpod ip route add default via 10.244.0.1
inpod ip -6 route add default via fd00:244::1
inpod ip route add 224.0.0.0/4 dev eth0

# The API Service address answers, so runner-egress.sh's own check has
# something to be refused.
ip link add api type dummy
ip addr add 10.96.0.1/32 dev api
ip link set api up
nc -lk -p 443 -s 10.96.0.1 -e true >/dev/null 2>&1 </dev/null &
pids+=($!)

if [ -e "$IN/resolv.conf" ]; then
  cp "$IN/resolv.conf" "$OUT/resolv.conf"
else
  printf 'search arc-runners.svc.cluster.local svc.cluster.local cluster.local\nnameserver 10.96.0.10\noptions ndots:5\n' >"$OUT/resolv.conf"
fi
load() { # <rules file>: runs runner-egress.sh in the pod as the init container would
  inpod env RULES_FILE="$1" RESOLV_CONF="$OUT/resolv.conf" \
    KUBERNETES_SERVICE_HOST=10.96.0.1 KUBERNETES_SERVICE_PORT=443 \
    sh "$here/../runner-egress.sh"
}
tables() { inpod nft list tables | grep -c runner_egress || true; }
sleep 0.3

if [ "$mode" = start ]; then
  load "$rules" >"$OUT/start.out" 2>&1 && rc=0 || rc=$?
  echo "exit=$rc table=$(tables)"
  sed 's/^/log: /' "$OUT/start.out"
  exit 0
fi

if [ "$mode" = refuse ]; then
  load "$rules" >/dev/null
  begin=$(date +%s%N)
  inpod timeout 5 bash -c 'echo > /dev/tcp/192.168.1.10/8123' 2>"$OUT/err" && rc=0 || rc=$?
  end=$(date +%s%N)
  echo "exit=$rc within-1s=$(( end - begin < 1000000000 ))"
  sed 's/^/log: /' "$OUT/err"
  exit 0
fi

[ "$rules" = none ] || load "$rules" >/dev/null

{
  echo "table inet seen {"
  echo "chain output { type filter hook output priority 10; policy accept;"
  while read -r address proto port; do
    [ -n "$address" ] || continue
    case $address in *:*) family=ip6 ;; *) family=ip ;; esac
    echo "$family daddr $address $proto dport $port counter comment \"$address $proto $port\""
  done <"$IN/paths"
  echo "}"
  echo "}"
} | inpod nft -f -

# All at once, from one shell in the pod. Each TCP attempt ends under the 1 s
# initial retransmit timeout, so an unanswered SYN is counted once.
# shellcheck disable=SC2016 # expanded by the shell in the pod
inpod bash -c '
while read -r address proto port; do
  [ -n "$address" ] || continue
  if [ "$proto" = tcp ]; then
    timeout 0.5 bash -c "echo > /dev/tcp/$address/$port" 2>/dev/null &
  else
    bash -c "echo x > /dev/udp/$address/$port" 2>/dev/null &
  fi
done
wait' <"$IN/paths" || true

inpod nft list table inet seen | awk '
/counter packets/ {
  for (i = 1; i <= NF; i++) { if ($i == "packets") n = $(i + 1); if ($i == "comment") c = $(i + 1) " " $(i + 2) " " $(i + 3) }
  gsub(/"/, "", c); print c, n
}' | sort
