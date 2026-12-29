#!/usr/bin/env bash
# The command that saves a rebuilt machine's host key, rehearsed on the stand-ins of the setup command's rehearsal.
set -euo pipefail

TESTS_DIR="$(cd "$(dirname "$0")" && pwd)"
. "$TESTS_DIR/../../packages/test-leftovers/leftovers.sh"

image=home-ops-firstmate-keys-test:bookworm
docker build -q -t "$image" --label home-ops.test-run=kept - <"$TESTS_DIR/firstmate-keys/Dockerfile" >/dev/null
python3 "$TESTS_DIR/firstmate-keys/journey.py" "$image" "$(cd "$TESTS_DIR/../.." && pwd)" save-host-key
