#!/usr/bin/env bash
# The job pve-node-2:disk-sync: home-ops-disk-sync.py with real OpenSSH, its real program on the node and a real block
# device, against the stand-in Proxmox nodes of home-ops-pve-read-container.py, in a container with no network. With
# arguments, runs only the tests they name.
set -euo pipefail
. "$(dirname "${BASH_SOURCE[0]}")/home-ops-ssh-image.sh"
# A loop device stands for the new drive, and a folder for what the kernel says of the drives. The kernel frees the device
# when the container is gone. The container mounts file systems on its own loop devices. Its partitions have the major
# number 259, as this computer's own NVMe drives do, so it may only read those.
docker run --rm --label "home-ops.test-folder=$HOME_OPS_TEST_FOLDER" --network none -v "$TESTS_DIR/../..:/source:ro" \
  -v /var/lib/drive --device /dev/loop-control --device-cgroup-rule 'b 7:* rwm' --device-cgroup-rule 'b 259:* rm' \
  --tmpfs /sys/dev/block --cap-add SYS_ADMIN --security-opt apparmor=unconfined \
  "$image" python3 -B /source/scripts/tests/home-ops-disk-sync-container.py "$@"
