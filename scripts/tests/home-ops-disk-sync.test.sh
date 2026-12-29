#!/usr/bin/env bash
# The job pve-node-2:disk-sync: home-ops-disk-sync.py with real OpenSSH, its real program on the node and real files,
# against the stand-in Proxmox nodes of home-ops-pve-read-container.py, in a container with no network. With arguments,
# runs only the tests they name.
set -euo pipefail
. "$(dirname "${BASH_SOURCE[0]}")/home-ops-ssh-image.sh"
# The storage folders of the stand-in node: a disk's file system, which overlayfs is not, one in memory whose used
# space no other program changes, and one that is too small. Direct I/O in memory needs Linux 6.6.
docker run --rm --label "home-ops.test-folder=$HOME_OPS_TEST_FOLDER" --network none -v "$TESTS_DIR/../..:/source:ro" \
  -v /var/lib/vz --tmpfs /var/lib/counted:size=6g --tmpfs /var/lib/small:size=1g \
  "$image" python3 -B /source/scripts/tests/home-ops-disk-sync-container.py "$@"
