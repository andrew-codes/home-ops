#!/usr/bin/env bash
# Runs the pihole-host and pihole-dns jobs of
# deployments/production/metrics/pihole-scrape.yaml in vmagent with each Pi-hole's
# address set, unset and empty, and checks which targets vmagent keeps. A scrape
# or probe of a target without a real address fails and pages as a Pi-hole
# outage (PiholeHostDown, PiholeDnsNotAnswering), so only a set address may be
# kept. Needs docker.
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
  '{"scrape_configs": [.[] | select(.value.job_name == "pihole-host" or .value.job_name == "pihole-dns") | .value]}' \
  <"$scrape" >"$work/scrape.yml"

# Prints one line per job, "<job>: " and its kept targets as "<pihole> <instance>"
# joined by ", ", or "none". Until vmagent lists both of each job's targets as
# active or dropped, which it does once it has relabeled them, it also names the
# jobs still short and exits 1. A target vmagent rejects instead, such as one
# whose scrape URL does not parse, is listed in neither, so its case fails: the
# job's own rules must drop it.
kept_targets='
const { data } = JSON.parse(require("fs").readFileSync(0, "utf8"))
const jobs = ["pihole-host", "pihole-dns"]
const listed = data.activeTargets.map((t) => t.labels.job).concat(data.droppedTargets.map((t) => t.discoveredLabels.job))
for (const job of jobs) {
  const kept = data.activeTargets.filter((t) => t.labels.job === job).map((t) => t.labels.pihole + " " + t.labels.instance).sort()
  console.log(job + ": " + (kept.length ? kept.join(", ") : "none"))
}
const short = jobs.filter((job) => listed.filter((j) => j === job).length !== 2)
if (short.length) {
  console.log("listed fewer than 2 targets: " + short.join(", "))
  process.exit(1)
}
'

failed=0
# check <pihole-1 address> <pihole-2 address> <expected pihole-host targets> <expected pihole-dns targets>
# "unset" leaves the variable out of vmagent's environment, as a missing secret
# does; "" sets it empty.
check() {
  local env=() listing="" ready=0 cid job want got line
  local case="pihole-1 ${1:-empty}, pihole-2 ${2:-empty}"
  [ "$1" = unset ] || env+=(-e "PIHOLE_1_IP=$1")
  [ "$2" = unset ] || env+=(-e "PIHOLE_2_IP=$2")
  cid="$(docker create --label "$run_label" "${env[@]}" -v "$work:/config:ro" "$image" \
    --promscrape.config=/config/scrape.yml \
    --remoteWrite.url=http://127.0.0.1:1/api/v1/write)"
  docker start "$cid" >/dev/null
  for _ in $(seq 30); do
    if docker exec "$cid" wget -qO- http://127.0.0.1:8429/api/v1/targets >"$work/targets.json" 2>/dev/null &&
      listing="$(node -e "$kept_targets" <"$work/targets.json")"; then
      ready=1
      break
    fi
    sleep 1
  done
  if [ "$ready" -ne 1 ]; then
    echo "FAIL $case: vmagent did not list both targets of each job in 30 seconds. Kept so far:"
    while read -r line; do echo "     $line"; done <<<"${listing:-nothing}"
    docker logs "$cid" 2>&1 | tail -20 >&2
    docker rm -fv "$cid" >/dev/null
    failed=1
    return
  fi
  docker rm -fv "$cid" >/dev/null

  for job in pihole-host pihole-dns; do
    if [ "$job" = pihole-host ]; then want="$3"; else want="$4"; fi
    got="$(sed -n "s/^$job: //p" <<<"$listing")"
    if [ "$got" = "$want" ]; then
      echo "ok   $job, $case: $got"
    else
      echo "FAIL $job, $case: kept $got, want $want"
      failed=1
    fi
  done
}

check 192.0.2.10 192.0.2.11 \
  "pihole-1 192.0.2.10:9100, pihole-2 192.0.2.11:9100" \
  "pihole-1 192.0.2.10:53, pihole-2 192.0.2.11:53"
check 192.0.2.10 unset "pihole-1 192.0.2.10:9100" "pihole-1 192.0.2.10:53"
check 192.0.2.10 "" "pihole-1 192.0.2.10:9100" "pihole-1 192.0.2.10:53"
check unset 192.0.2.11 "pihole-2 192.0.2.11:9100" "pihole-2 192.0.2.11:53"
check unset unset "none" "none"
check unset "" "none" "none"
check "" 192.0.2.11 "pihole-2 192.0.2.11:9100" "pihole-2 192.0.2.11:53"
check "" unset "none" "none"
check "" "" "none" "none"

if [ "$failed" -ne 0 ]; then exit 1; fi
