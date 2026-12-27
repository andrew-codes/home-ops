#!/usr/bin/env bash
# A job's ssh, scp, sftp and Ansible against a real sshd, under a user ssh configuration that names the
# 1Password app's agent. Real OpenSSH and Ansible, in a container with no network.
set -euo pipefail
TESTS_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
. "$TESTS_DIR/../../packages/test-leftovers/leftovers.sh"
image=home-ops-launcher-ssh-test:bookworm
printf '%s\n' 'FROM node:22-bookworm' \
  'RUN apt-get update && apt-get install -y --no-install-recommends openssh-server ansible-core' |
  docker build --quiet --label home-ops.test-run=kept --tag "$image" - >/dev/null
docker run --rm --label "home-ops.test-folder=$HOME_OPS_TEST_FOLDER" --network none -v "$TESTS_DIR/..:/source:ro" "$image" sh /source/tests/home-ops-ssh-container.sh
