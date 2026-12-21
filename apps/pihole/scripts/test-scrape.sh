#!/usr/bin/env bash
# Runs the pihole-dns job of deployments/production/metrics/pihole-scrape.yaml in
# vmagent with each Pi-hole's address set, unset and empty, and checks which
# targets vmagent keeps. A probe of a target without a real address fails and
# pages as a Pi-hole outage, so only a set address may be kept. Needs docker.
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
scrape="$root/../../deployments/production/metrics/pihole-scrape.yaml"
# Keep in step with the VictoriaMetrics version in deployments/base/metrics/vmsingle.yaml.
image="victoriametrics/vmagent:v1.156.0"
yq_image="mikefarah/yq:4.54.3"

work="$(mktemp -d)"
# Marks this run's vmagent containers with the random name of its temporary
# folder, so cleanup removes only them. It also finds a container whose ID docker
# create never printed because the run was stopped.
run_label="pihole-scrape-test=$(basename "$work")"
cleanup() {
  # A second signal, such as the one timeout sends to the whole process group,
  # must not stop cleanup halfway.
  trap '' INT TERM
  docker ps -aq --filter "label=$run_label" | while read -r id; do
    docker rm -fv "$id" >/dev/null 2>&1
  done || true
  rm -rf "$work"
}
trap cleanup EXIT
# mktemp -d is mode 0700; the container user must be able to read the mount.
chmod 755 "$work"

docker run --rm -i "$yq_image" \
  '{"scrape_configs": [.[] | select(.value.job_name == "pihole-dns") | .value]}' \
  <"$scrape" >"$work/scrape.yml"

# Prints the kept targets as "<pihole> <instance>" joined by ", ", or "none".
# Exits 1 until vmagent lists both of the job's targets as active or dropped,
# which it does once it has relabeled them.
kept_targets='
const { data } = JSON.parse(require("fs").readFileSync(0, "utf8"))
if (data.activeTargets.length + data.droppedTargets.length !== 2) process.exit(1)
const kept = data.activeTargets.map((t) => t.labels.pihole + " " + t.labels.instance).sort()
console.log(kept.length ? kept.join(", ") : "none")
'

failed=0
# check <pihole-1 address> <pihole-2 address> <expected kept targets>
# "unset" leaves the variable out of vmagent's environment, as a missing secret
# does; "" sets it empty.
check() {
  local env=() kept="" cid
  [ "$1" = unset ] || env+=(-e "PIHOLE_1_IP=$1")
  [ "$2" = unset ] || env+=(-e "PIHOLE_2_IP=$2")
  cid="$(docker create --label "$run_label" "${env[@]}" -v "$work:/config:ro" "$image" \
    --promscrape.config=/config/scrape.yml \
    --remoteWrite.url=http://127.0.0.1:1/api/v1/write)"
  docker start "$cid" >/dev/null
  for _ in $(seq 30); do
    if docker exec "$cid" wget -qO- http://127.0.0.1:8429/api/v1/targets >"$work/targets.json" 2>/dev/null &&
      kept="$(node -e "$kept_targets" <"$work/targets.json")"; then
      break
    fi
    kept=""
    sleep 1
  done
  if [ -z "$kept" ]; then
    echo "FAIL: vmagent did not list the pihole-dns targets in 30 seconds" >&2
    docker logs "$cid" 2>&1 | tail -20 >&2
    exit 1
  fi
  docker rm -fv "$cid" >/dev/null

  local case="pihole-1 ${1:-empty}, pihole-2 ${2:-empty}"
  if [ "$kept" = "$3" ]; then
    echo "ok   $case: $kept"
  else
    echo "FAIL $case: kept $kept, want $3"
    failed=1
  fi
}

check 192.0.2.10 192.0.2.11 "pihole-1 192.0.2.10:53, pihole-2 192.0.2.11:53"
check 192.0.2.10 unset "pihole-1 192.0.2.10:53"
check 192.0.2.10 "" "pihole-1 192.0.2.10:53"
check unset 192.0.2.11 "pihole-2 192.0.2.11:53"
check unset unset "none"
check unset "" "none"
check "" 192.0.2.11 "pihole-2 192.0.2.11:53"
check "" unset "none"
check "" "" "none"

if [ "$failed" -ne 0 ]; then exit 1; fi
