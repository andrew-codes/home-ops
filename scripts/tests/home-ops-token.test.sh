#!/usr/bin/env bash
# The service token against the other programs of the account that runs the launcher: a real Linux /proc, a user
# that is not root, a stand-in op, and no network.
set -euo pipefail
TESTS_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
. "$TESTS_DIR/../../packages/test-leftovers/leftovers.sh"
docker run --rm --label "home-ops.test-folder=$HOME_OPS_TEST_FOLDER" --network none -v "$TESTS_DIR/..:/source:ro" node:22-bookworm \
  python3 -B /source/tests/home-ops-token-container.py
