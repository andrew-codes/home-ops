#!/usr/bin/env bash
# The reviewed job list, run by the real launcher against a stand-in 1Password, in a container with no network.
set -euo pipefail
TESTS_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
. "$TESTS_DIR/../../packages/test-leftovers/leftovers.sh"
docker run --rm --label "home-ops.test-folder=$HOME_OPS_TEST_FOLDER" --network none -v "$TESTS_DIR/..:/source:ro" node:22-bookworm \
  python3 -B /source/tests/home-ops-jobs-container.py "$@"
