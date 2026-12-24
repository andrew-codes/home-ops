#!/usr/bin/env bash
# Runs the real deploy and verify playbooks against k3s in a privileged Ubuntu 24.04
# container, with a throwaway kubeconfig. It pulls the public Flux artifact, so it needs
# the internet and Docker. No Proxmox node is reached.
set -euo pipefail
cd "$(dirname "$0")/.."
name="k8s-ci-test-$$"
work="$(mktemp -d)"
cleanup() {
  docker rm -f "$name" >/dev/null 2>&1 || true
  docker volume rm "$name-rancher" "$name-kubelet" >/dev/null 2>&1 || true
  rm -rf "$work"
}
trap cleanup EXIT

docker build -q -t k8s-ci-test-guest - <tests/Dockerfile >/dev/null
# k3s cannot stack its overlay snapshots on the container's own overlay, hence the volumes.
docker run -d --name "$name" --privileged --cgroupns=private --tmpfs /run --tmpfs /tmp \
  -v /lib/modules:/lib/modules:ro \
  -v "$name-rancher:/var/lib/rancher" -v "$name-kubelet:/var/lib/kubelet" \
  k8s-ci-test-guest >/dev/null
ip="$(docker inspect -f '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}' "$name")"
kubeconfig="$work/kube/config"
# Host variables, not extra variables: those would also send the tasks delegated to
# localhost into the container.
echo "$name ansible_connection=community.docker.docker ansible_python_interpreter=/usr/bin/python3" >"$work/inventory"

# clusters/ci comes with the runner manifests; until the artifact holds it, apply a
# small path that every published artifact has.
play() {
  local playbook="$1"
  shift
  ansible-playbook --inventory "$work/inventory" "src/deployment/$playbook" \
    --extra-vars "node_ip=$ip kubeconfig_path=$kubeconfig flux_path=./infrastructure/base/sealed-secrets" \
    "$@" 2>&1 | tee "$work/last.log"
}
fail() {
  echo "FAIL - $*" >&2
  exit 1
}
pass() { echo "PASS - $*"; }

previous=(--extra-vars "k3s_version=v1.36.8+k3s1 k3s_sha256=6f549a6b19f92a3626de9490ac63ae5286504e42de05aca58de85a7d95ac0ae8")

if play deploy.yml --extra-vars "k3s_sha256=$(printf '0%.0s' {1..64})" >/dev/null; then
  fail "a wrong checksum was accepted"
fi
docker exec "$name" test ! -e /usr/local/bin/k3s || fail "a binary with a wrong checksum was installed"
pass "a wrong checksum installs nothing"

play deploy.yml "${previous[@]}"
pass "the previous minor version deploys on a fresh machine"
grep -q "client-key-data" "$work/last.log" && fail "the kubeconfig was printed"
[ "$(stat -c %a "$kubeconfig")" = 600 ] || fail "the kubeconfig is not mode 600"
play verify.yml "${previous[@]}"
pass "verify passes"

play deploy.yml "${previous[@]}"
grep -Eq 'changed=0 .*failed=0' "$work/last.log" || fail "a second deploy changed something"
pass "a second deploy changes nothing"

play deploy.yml
[ "$(kubectl --kubeconfig "$kubeconfig" get node k8s-ci -o jsonpath='{.status.nodeInfo.kubeletVersion}')" = "v1.37.4+k3s1" ] ||
  fail "the node did not move to the pinned version"
play verify.yml
pass "a changed pin and another deploy upgrades one minor version"

for refused in v1.39.0+k3s1 v1.36.8+k3s1; do
  if play deploy.yml --extra-vars "k3s_version=$refused" >/dev/null; then
    fail "$refused was accepted"
  fi
  grep -q "Nothing was changed" "$work/last.log" || fail "$refused failed for another reason"
  [ "$(docker exec "$name" /usr/local/bin/k3s --version | awk 'NR==1{print $3}')" = "v1.37.4+k3s1" ] ||
    fail "$refused replaced the binary"
done
pass "a skipped minor version and a downgrade are refused before anything changes"

docker exec "$name" systemctl stop prometheus-node-exporter
if play verify.yml; then
  fail "verify passed with node metrics stopped"
fi
grep -q "FAIL - node metrics answer" "$work/last.log" || fail "verify did not name the failed check"
pass "verify fails and names the check when node metrics stop"
