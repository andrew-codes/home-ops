#!/bin/bash
# The deploy's entry point: the program the app's Secrets starts with the admin password in
# MAC_RUNNER_PASSWORD (`yarn nx run mac-runner:deploy` runs it too, without one), inside the checkout.
# This shell is the one process that receives the password in its environment, and only until the
# exec below, which hands it to the deploy on standard input instead, so no environment of yarn,
# Node or any program the deploy starts (op, ssh, ansible-playbook) holds it. The subshell that
# writes it there holds it until the pipe has taken it.
# Options: --host=, --user=, --sshPublicKeysFile=, --devtools=false.
set -euo pipefail

# Nx and yarn above this script would already hold the password in their environments.
if [[ -n "${MAC_RUNNER_PASSWORD+set}" && -n "${NX_TASK_TARGET_PROJECT:-}" ]]; then
  echo "MAC_RUNNER_PASSWORD reached the deploy through Nx, which keeps it in its own environment. Let the app's Secrets start apps/mac-runner/scripts/deploy.sh directly." >&2
  exit 1
fi

# Assigning to a variable that came in exported keeps it exported, and every program below would
# then inherit the password.
declare +x password=${MAC_RUNNER_PASSWORD-}
unset MAC_RUNNER_PASSWORD

# The app's Secrets starts a private copy of this script from outside the checkout, in the folder
# it was asked from, so the checkout is found from the working directory, never from this file.
root=$PWD
while [[ ! -f "$root/apps/mac-runner/scripts/deploy-entry.js" ]]; do
  if [[ -z "$root" ]]; then
    echo "Start the deploy inside a home-ops checkout: no folder from $PWD up holds apps/mac-runner/scripts/deploy-entry.js." >&2
    exit 1
  fi
  root=${root%/*}
done
cd "${root:-/}"
# A here-string would put the password in a temporary file; process substitution keeps it in a pipe.
exec yarn node apps/mac-runner/scripts/deploy-entry.js "$@" < <(printf '%s' "$password")
