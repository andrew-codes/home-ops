#!/usr/bin/env bash
# The job pve-node-2:disk-sync: home-ops-disk-sync.py with real OpenSSH, its real program on the node and a real block
# device, against the stand-in Proxmox nodes of home-ops-pve-read-container.py, in a container with no network. With
# arguments, runs only the tests they name.
set -euo pipefail
. "$(dirname "${BASH_SOURCE[0]}")/home-ops-ssh-image.sh"
. "$TESTS_DIR/home-ops-loop-devices.sh"
# A loop device stands for the new drive, and a folder for what the kernel says of the drives.
options=(--label "home-ops.test-folder=$HOME_OPS_TEST_FOLDER" --network none "${loop_devices[@]}")
tests=(python3 -B /source/scripts/tests/home-ops-disk-sync-container.py)
# Linux gives a partition its number only once its drive is there. So another container fits the one drive that has a
# partition, and the tests can then open that one too.
# The drives keep their bytes in memory: on this computer's disk, a busy hour makes a fast drive slow.
fitter=$(docker run --detach --rm "${options[@]}" -v "$TESTS_DIR/../..:/source:ro" \
  --mount type=volume,dst=/var/lib/drive,volume-opt=type=tmpfs,volume-opt=device=tmpfs,volume-opt=o=size=1g "$image" \
  "${tests[@]}" fit-partitioned)
read -r drive partition file < <(docker logs --follow "$fitter")
status=0
docker run --rm "${options[@]}" --volumes-from "$fitter" --env "PARTITIONED=$drive $partition $file" \
  --device-cgroup-rule "b $partition rm" "$image" "${tests[@]}" "$@" || status=$?
docker stop "$fitter" >/dev/null
exit "$status"
