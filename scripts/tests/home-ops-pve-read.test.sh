#!/usr/bin/env bash
# The k8s-main move's read jobs on the Proxmox nodes: home-ops-pve-read.py with real OpenSSH and Ansible, against two
# sshds that stand for pve-next and pve-node-2, in a container with no network.
set -euo pipefail
. "$(dirname "${BASH_SOURCE[0]}")/home-ops-ssh-image.sh"
# SYS_ADMIN and no AppArmor: the move puts a script in the place of ssh, in a view of the files that only it has.
docker run --rm --label "home-ops.test-folder=$HOME_OPS_TEST_FOLDER" --network none --cap-add SYS_ADMIN \
  --security-opt apparmor=unconfined -v "$TESTS_DIR/../..:/source:ro" \
  "$image" bash -c '. /source/packages/ansible/testing/needs-ansible.sh
    exec python3 -B /source/scripts/tests/home-ops-pve-read-container.py "$@"' bash "$@"
