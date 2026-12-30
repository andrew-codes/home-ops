#!/usr/bin/env bash
# Runs the real deploy and verify playbooks over SSH against k3s in a privileged Ubuntu
# 24.04 container, with a throwaway key, known hosts file and kubeconfig. It pulls the
# public Flux artifact, so it needs the internet and Docker. No Proxmox node is reached.
set -euo pipefail

cd "$(dirname "$0")/.."
. ../../packages/ansible/testing/needs-ansible.sh

# The deploy playbook requires x86_64, and Docker builds the guest for the server by default.
docker_arch="$(docker version --format '{{.Server.Arch}}')"
if [[ "$docker_arch" != amd64 ]]; then
  printf 'FAIL - the cluster test needs an amd64 Docker host (found %s).\n' "$docker_arch" >&2
  exit 1
fi

# The playbooks have to check host keys themselves, whatever the caller's environment says.
export ANSIBLE_HOST_KEY_CHECKING=False
. ../../packages/test-leftovers/leftovers.sh
name="k8s-ci-test-$$"
work="$(mktemp -d "$TMPDIR/tmp.XXXXXXXX")"
# Control sockets live under /tmp: a socket path is limited to 104 characters, and the temporary folder is longer.
# One root per run, removed with the run's own exit trap.
socket_root="$(mktemp -d /tmp/ci-XXXXXX)"
trap 'rm -rf "$socket_root"; end_test_run' EXIT

# Kept, so later runs reuse the built image instead of building it again.
# Guests boot by this run's image ID: another checkout's build can move the tag to a guest without the binfmt masks.
image="$(docker build -q --label home-ops.test-run=kept -t k8s-ci-test-guest - <tests/Dockerfile)"
kubeconfig="$work/kube/config"
ssh-keygen -q -t ed25519 -N '' -C test -f "$work/key"

# An empty machine, in place of the one before it.
machine() {
  docker rm -fv "$name" >/dev/null 2>&1 || true
  rm -rf "$work/kube"
  # k3s cannot stack its overlay snapshots on the container's own overlay, hence the volumes.
  # They have no name, so that they go with the container, also when this run is killed.
  docker run -d --name "$name" --privileged --cgroupns=private --tmpfs /run --tmpfs /tmp \
    -v /lib/modules:/lib/modules:ro \
    -v /var/lib/rancher -v /var/lib/kubelet \
    "$image" >/dev/null
  ip="$(docker inspect -f '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}' "$name")"
  docker exec -i "$name" sh -c 'mkdir -m 700 -p /root/.ssh && cat >/root/.ssh/authorized_keys' <"$work/key.pub"
  # Host variables, not extra variables: those would also reach the tasks delegated to localhost.
  echo "$name ansible_host=$ip ansible_ssh_private_key_file='$work/key' ansible_python_interpreter=/usr/bin/python3" >"$work/inventory"
  # Returns when boot is complete, so sshd listens. A container reports "degraded". Before systemd opens its bus,
  # on a busy computer, --wait does not wait but fails.
  local state asked=0
  until
    state="$(docker exec "$name" systemctl is-system-running --wait 2>/dev/null)"
    [[ $state == running || $state == degraded ]]
  do
    ((++asked < 60)) || fail "the container does not finish its boot: ${state:-no answer}"
    sleep 1
  done
}

play() {
  local playbook="$1"
  [[ $playbook == */* ]] || playbook="deployment/$playbook"
  shift
  # One control directory per play, as scripts/ssh-session.ts gives each run: the connection is closed when the play ends.
  local ctl status s
  ctl="$(mktemp -d "$socket_root/p-XXXXXX")"
  ansible-playbook --inventory "$work/inventory" "src/$playbook" \
    --extra-vars "node_ip=$ip kubeconfig_path='$kubeconfig' known_hosts_file='$work/known_hosts' ssh_control_path='$ctl/%C'" \
    "$@" </dev/null 2>&1 | tee "$work/last.log"
  status=${PIPESTATUS[0]}
  for s in "$ctl"/*; do
    [[ -S $s ]] && timeout 10 ssh -S "$s" -O exit ci-control 2>/dev/null || true
  done
  rm -rf "$ctl"
  return "$status"
}
fail() {
  # Many plays run silently, so the reason for a failure is only in here.
  tail -n 40 "$work/last.log" >&2 || true
  echo "FAIL - $*" >&2
  exit 1
}
pass() { echo "PASS - $*"; }

# What provision.yml records from the guest agent.
trust() { echo "$ip $(cut -d' ' -f1,2 <<<"$1")" >"$work/known_hosts"; }
machine
: >"$work/known_hosts"
for known in "no key" "another key" "a key of another type"; do
  for playbook in provision/pve-prepare.yml provision/provision.yml deployment/deploy.yml deployment/verify.yml; do
    # vm_id and guest_ip let provision.yml's first task reach its login. Pipelined, Ansible can lose
    # the reason that ssh gives (src/deployment/tasks/ssh-login.yml), and the text below is that reason.
    if play "$playbook" --extra-vars "vm_id=30200 guest_ip=$ip ansible_pipelining=false" >/dev/null; then
      fail "$playbook logged in with $known trusted"
    fi
    grep -q "Host key verification failed" "$work/last.log" || fail "with $known trusted, $playbook failed for another reason"
  done
  case $known in
  "no key") trust "$(cat "$work/key.pub")" ;;
  "another key") trust "$(docker exec "$name" cat /etc/ssh/ssh_host_rsa_key.pub)" ;;
  esac
done
pass "every playbook refuses a host whose ED25519 key is not the trusted one"
trust_machine() { trust "$(docker exec "$name" cat /etc/ssh/ssh_host_ed25519_key.pub)"; }
trust_machine

previous=(--extra-vars "k3s_version=v1.36.8+k3s1 k3s_sha256=6f549a6b19f92a3626de9490ac63ae5286504e42de05aca58de85a7d95ac0ae8")

if play deploy.yml --extra-vars "k3s_sha256=$(printf '0%.0s' {1..64})" >/dev/null; then
  fail "a wrong checksum was accepted"
fi
docker exec "$name" test ! -e /usr/local/bin/k3s || fail "a binary with a wrong checksum was installed"
pass "a wrong checksum installs nothing"

# The first bring-up: an empty machine, the shipped pins and path, nothing overridden.
machine
trust_machine
play deploy.yml
grep -q "client-key-data" "$work/last.log" && fail "the kubeconfig was printed"
[ "$(stat -c %a "$kubeconfig")" = 600 ] || fail "the kubeconfig is not mode 600"
[ "$(kubectl --kubeconfig "$kubeconfig" get kustomization default -n default -o jsonpath='{.spec.path}')" = "./clusters/ci" ] ||
  fail "Flux was not pointed at ./clusters/ci"
play verify.yml
pass "the pinned version deploys on an empty machine, and verify passes on ./clusters/ci"

machine
trust_machine
play deploy.yml "${previous[@]}"
play deploy.yml "${previous[@]}"
grep -Eq 'changed=0 .*failed=0' "$work/last.log" || fail "a second deploy changed something"
pass "a second deploy changes nothing"

# A repaired file restarts k3s even though the stamp still matches.
docker exec "$name" sh -c 'echo "# drift" >>/etc/rancher/k3s/config.yaml'
started() { docker exec "$name" systemctl show k3s -p ActiveEnterTimestampMonotonic --value; }
before="$(started)"
play deploy.yml "${previous[@]}"
[ "$(started)" != "$before" ] || fail "k3s was not restarted after its settings were repaired"
pass "a repaired settings file restarts k3s"

# Also checks that a corrupt local kubeconfig fails verify without being printed.
cp "$kubeconfig" "$work/good"
sed -i 's/client-key-data: .*/client-key-data: bm90IGEga2V5/' "$kubeconfig"
if play verify.yml "${previous[@]}"; then
  fail "verify passed with a broken kubeconfig"
fi
grep -q "FAIL - the kubeconfig for env ci reads the cluster" "$work/last.log" || fail "verify did not name the kubeconfig"
grep -q "bm90IGEga2V5" "$work/last.log" && fail "the kubeconfig was printed"
cp "$work/good" "$kubeconfig"
pass "verify fails on a broken kubeconfig"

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
