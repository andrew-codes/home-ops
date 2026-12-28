#!/usr/bin/env bash
# The launcher's rules for a job that changes a machine, with the real launcher and a real systemd user manager, in
# containers with no network. With arguments, runs only the tests they name.
set -euo pipefail
. "$(dirname "${BASH_SOURCE[0]}")/home-ops-user-manager.sh"
if (($#)); then
  in_container home-ops-changing-jobs-container.py "$@"
else
  in_containers home-ops-changing-jobs-container.py 5
fi
