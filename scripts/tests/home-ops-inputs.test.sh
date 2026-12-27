#!/usr/bin/env bash
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$ROOT"
NX_DAEMON=false node .yarn/releases/yarn-4.17.0.cjs nx show target inputs scripts:test --check apps/pihole/scripts/phone-status.py
