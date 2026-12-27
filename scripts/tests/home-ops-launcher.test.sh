#!/usr/bin/env bash
set -euo pipefail
TESTS_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
. "$TESTS_DIR/../../packages/test-leftovers/leftovers.sh"
WORK="$(mktemp -d "$TMPDIR/launcher.XXXXXXXX")"
docker run --rm --network none -v "$TESTS_DIR/../..:/source:ro" -v "$WORK:/fixture" \
  node:22-bookworm sh /source/scripts/tests/home-ops-launcher-container.sh
