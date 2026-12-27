#!/usr/bin/env bash
set -euo pipefail
TESTS_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
. "$TESTS_DIR/../../packages/test-leftovers/leftovers.sh"
# The container writes its fixture as root. In a mounted folder those files would outlive the run, because only root
# can remove them. The label puts the run's folder on the command line: a run killed while Docker still pulls the image
# leaves this client, and the next run finds it by that path before it starts the container.
docker run --rm --label "home-ops.test-folder=$HOME_OPS_TEST_FOLDER" --network none -v "$TESTS_DIR/../..:/source:ro" \
  node:22-bookworm sh /source/scripts/tests/home-ops-launcher-container.sh
