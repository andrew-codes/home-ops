#!/usr/bin/env bash
set -euo pipefail
TESTS_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
. "$TESTS_DIR/../../packages/test-leftovers/leftovers.sh"
# The container writes its fixture as root. In a mounted folder those files would outlive the run, because only root
# can remove them.
docker run --rm --network none -v "$TESTS_DIR/../..:/source:ro" \
  node:22-bookworm sh /source/scripts/tests/home-ops-launcher-container.sh
