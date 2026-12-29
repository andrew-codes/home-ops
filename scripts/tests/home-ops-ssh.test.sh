#!/usr/bin/env bash
# A job's ssh, scp, sftp and Ansible against a real sshd, under a user ssh configuration that names the
# 1Password app's agent. Real OpenSSH and Ansible, in a container with no network.
set -euo pipefail
. "$(dirname "${BASH_SOURCE[0]}")/home-ops-ssh-image.sh"
docker run --rm --label "home-ops.test-folder=$HOME_OPS_TEST_FOLDER" --network none -v "$TESTS_DIR/..:/source:ro" "$image" sh /source/tests/home-ops-ssh-container.sh
