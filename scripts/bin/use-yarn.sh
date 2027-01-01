#!/usr/bin/env bash
# Turns Corepack on and downloads the Yarn that package.json names, with one more try after a
# failed download. The workflows and the shared test setup run it.
set -euo pipefail
corepack enable
corepack install || { sleep 15; corepack install; }
