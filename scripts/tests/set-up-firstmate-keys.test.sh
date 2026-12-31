#!/usr/bin/env bash
# The setup command, rehearsed on stand-ins with no route off them: real OpenSSH and Ansible in containers, a
# stand-in 1Password, guest agent, TrueNAS middleware and router target.
set -euo pipefail

TESTS_DIR="$(cd "$(dirname "$0")" && pwd)"
. "$TESTS_DIR/../../packages/test-leftovers/leftovers.sh"

image=home-ops-firstmate-keys-test:bookworm
docker build -q -t "$image" --label home-ops.test-run=kept - <"$TESTS_DIR/firstmate-keys/Dockerfile" >/dev/null
python3 "$TESTS_DIR/firstmate-keys/journey.py" "$image" "$(cd "$TESTS_DIR/../.." && pwd)" set-up-firstmate-keys
