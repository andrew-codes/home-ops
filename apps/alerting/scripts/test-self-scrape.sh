#!/usr/bin/env bash
# Runs two vmagents at once on the vmagent job of
# deployments/base/metrics/helm-release.yaml, as a rolling update does, and checks
# the readings they store (tests/self-scrape.cjs). Needs docker.
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
helm_release="$root/../../deployments/base/metrics/helm-release.yaml"
# Keep in step with the VictoriaMetrics version in deployments/base/metrics/vmsingle.yaml
# and the vmagent version of the chart in helm-release.yaml.
version="v1.156.0"
yq_image="mikefarah/yq:4.54.3"

work="$(mktemp -d)"
run="self-scrape-$$"
cleanup() {
  docker rm -fv "$run-store" "$run-old" "$run-new" >/dev/null 2>&1 || true
  docker network rm "$run" >/dev/null 2>&1 || true
  rm -rf "$work"
}
trap cleanup EXIT
# mktemp -d is mode 0700; the container user must be able to read the mount.
chmod 755 "$work"

docker run --rm -i "$yq_image" '
  .spec.values.config
  | .global.scrape_interval = "1s"
  | .scrape_configs |= map(select(.job_name == "vmagent"))
' <"$helm_release" >"$work/scrape.yml"

docker network create "$run" >/dev/null
docker run -d --name "$run-store" --network "$run" "victoriametrics/victoria-metrics:$version" >/dev/null

# The chart sets POD_NAME to the name of the pod.
vmagent() {
  docker run -d --name "$run-$1" --network "$run" -e "POD_NAME=vmagent-$1" -v "$work:/config:ro" \
    "victoriametrics/vmagent:$version" --promscrape.config=/config/scrape.yml \
    --remoteWrite.url="http://$run-store:8428/api/v1/write" >/dev/null
}

# Waits until the store holds at least 3 readings of each of <count> vmagents.
wait_for() {
  for _ in $(seq 60); do
    docker exec "$run-store" wget -qO- 'http://127.0.0.1:8428/api/v1/export?match[]={job="vmagent"}' \
      >"$work/readings.jsonl" 2>/dev/null || true
    if node "$root/tests/self-scrape.cjs" wait "$1" <"$work/readings.jsonl"; then return; fi
    sleep 1
  done
  echo "FAIL: the store did not get readings from $1 vmagent(s) in 60 seconds" >&2
  docker logs "$run-old" 2>&1 | tail -20 >&2
  exit 1
}

vmagent old
wait_for 1
vmagent new
wait_for 2
node "$root/tests/self-scrape.cjs" check <"$work/readings.jsonl"
