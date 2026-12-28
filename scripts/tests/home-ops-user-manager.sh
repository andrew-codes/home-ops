# Sourced by the tests that run the launcher against a real systemd user manager, as firstmate has. Each container
# has a manager of its own, so several can run side by side. The test's Python file starts the manager.
TESTS_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
. "$TESTS_DIR/../../packages/test-leftovers/leftovers.sh"
image=home-ops-launcher-systemd-test:noble
# firstmate's own release, for its systemd.
printf '%s\n' 'FROM ubuntu:24.04' \
  'RUN apt-get update && apt-get install -y --no-install-recommends dbus-user-session git openssh-client python3 systemd tzdata' |
  docker build --quiet --label home-ops.test-run=kept --tag "$image" - >/dev/null

# Runs a Python test file of this folder in one container. A manager needs a cgroup tree it can write, which Docker 28
# and later gives a container of its own cgroup namespace without any further right.
in_container() {
  docker run --rm --label "home-ops.test-folder=$HOME_OPS_TEST_FOLDER" --network none \
    --cgroupns private --security-opt writable-cgroups=true -v "$TESTS_DIR/..:/source:ro" "$image" \
    python3 -B "/source/tests/$1" "${@:2}"
}

# Runs every test of the file, spread over that many containers at once, since most of the time is spent waiting.
in_containers() {
  local file=$1 parts=$2 part status=0 running=()
  for ((part = 1; part <= parts; part++)); do
    in_container "$file" --part "$part/$parts" >"$TMPDIR/part-$part" 2>&1 &
    running+=($!)
  done
  for ((part = 1; part <= parts; part++)); do
    wait "${running[part - 1]}" || status=1
    cat "$TMPDIR/part-$part"
  done
  return "$status"
}
