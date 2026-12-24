#!/bin/sh
# Loads runner-egress.nft into the runner pod's network namespace and checks it
# is in force. It is the pod's first init container: the runner starts only when
# this exits 0, so a failure here fails the pod and no runner starts without the
# rules. Variables are for the tests.
set -eu
rules=${RULES_FILE:-/egress/runner-egress.nft}
resolv=${RESOLV_CONF:-/etc/resolv.conf}

nameservers=$(awk '$1 == "nameserver" && $2 ~ /^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$/ { printf "%s%s", sep, $2; sep = " " }' "$resolv")
if [ -z "$nameservers" ]; then
  echo "no IPv4 nameserver in $resolv: refusing to start the runner" >&2
  exit 1
fi

# One load, so either the whole rule set with its nameservers is in force or
# none of it is.
ruleset=$(cat "$rules")
for nameserver in $nameservers; do
  ruleset="$ruleset
add element inet runner_egress nameservers { $nameserver }"
done
printf '%s\n' "$ruleset" | nft -f -

# Every pod is told the Kubernetes API's Service address, which is in a refused
# range, so a connection to it that succeeds means the rules are not in force.
host=${KUBERNETES_SERVICE_HOST:-}
port=${KUBERNETES_SERVICE_PORT:-443}
if [ -n "$host" ] && nc -z -w 3 "$host" "$port" 2>/dev/null; then
  echo "$host:$port still answers with the rules loaded: refusing to start the runner" >&2
  exit 1
fi
echo "egress rules loaded, nameservers: $nameservers"
