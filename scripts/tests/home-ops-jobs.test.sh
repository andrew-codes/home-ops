#!/usr/bin/env bash
# The reviewed job list, run by the real launcher against a stand-in 1Password, in containers with no network.
# With arguments, runs only the tests they name.
set -euo pipefail
. "$(dirname "${BASH_SOURCE[0]}")/home-ops-user-manager.sh"
if (($#)); then
  in_container home-ops-jobs-container.py "$@"
else
  in_containers home-ops-jobs-container.py 3
fi
