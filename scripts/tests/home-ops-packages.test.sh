#!/usr/bin/env bash
# The launcher's install of this checkout's packages on Linux x64, which is firstmate, from the committed
# archives alone: real Yarn and Nx, in a container with no network.
set -euo pipefail
TESTS_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$TESTS_DIR/../.." && pwd)"
. "$ROOT/packages/test-leftovers/leftovers.sh"
# The files as git has them staged, with this folder's as they stand: a `yarn install` on Linux, as before the whole
# test run, swaps the committed packages in .yarn/cache for others.
git -C "$ROOT" checkout-index --all --prefix="$HOME_OPS_TEST_FOLDER/tree/"
cp -R "$ROOT/scripts/." "$HOME_OPS_TEST_FOLDER/tree/scripts/"
tar -C "$HOME_OPS_TEST_FOLDER/tree" -cf - . |
  docker run --rm -i --platform linux/amd64 --label "home-ops.test-folder=$HOME_OPS_TEST_FOLDER" --network none \
    node:26.15.1-bookworm sh -c 'mkdir /tmp/tree && tar -x -C /tmp/tree && exec python3 -B /tmp/tree/scripts/tests/home-ops-packages-container.py'
