#!/bin/bash
# The deploy's entry point: the program the app's Secrets starts with the admin password in
# MAC_RUNNER_PASSWORD (`yarn nx run mac-mini:deploy` runs it too, without one), inside the checkout.
# This shell is the one process that receives the password in its environment, and only until the
# exec below, which hands it to the deploy on standard input instead, so no environment of yarn,
# Node or any program the deploy starts (op, ssh, ansible-playbook) holds it. The subshell that
# writes it there holds it until the pipe has taken it.
# Options: --host=, --user=, --sshPublicKeysFile=, --devtools=false, --xcodeXip=, and --log-folder= (read here, never
# passed on).
set -euo pipefail

# Nx and yarn above this script would already hold the password in their environments.
if [[ -n "${MAC_RUNNER_PASSWORD+set}" && -n "${NX_TASK_TARGET_PROJECT:-}" ]]; then
  echo "MAC_RUNNER_PASSWORD reached the deploy through Nx, which keeps it in its own environment. Let the app's Secrets start apps/mac-mini/scripts/deploy.sh directly." >&2
  exit 1
fi

# Assigning to a variable that came in exported keeps it exported, and every program below would
# then inherit the password.
declare +x password=${MAC_RUNNER_PASSWORD-}
unset MAC_RUNNER_PASSWORD

# The app's Secrets starts a private copy of this script from outside the checkout, in the folder
# it was asked from, so the checkout is found from the working directory, never from this file.
root=$PWD
while [[ ! -f "$root/apps/mac-mini/scripts/deploy-entry.js" ]]; do
  if [[ -z "$root" ]]; then
    echo "Start the deploy inside a home-ops checkout: no folder from $PWD up holds apps/mac-mini/scripts/deploy-entry.js." >&2
    exit 1
  fi
  root=${root%/*}
done
cd "${root:-/}"

# The app's Secrets run gives a program only a few variables, so the 1Password vault the deploy reads
# (home-ops, as in the rest of home-ops) is not there unless it is set here. A vault already set is kept.
export OP_VAULT="${OP_VAULT:-home-ops}"

# --log-folder=<absolute folder> keeps the deploy's output in <folder>/deploy.log: the app's Secrets keeps
# a run's files only when an output folder is named, and otherwise shows the output to its recipient alone.
# The password is never printed: Ansible masks the tasks that take it (no_log).
log_folder=
args=()
for arg in "$@"; do
  case "$arg" in
    --log-folder=*) log_folder=${arg#--log-folder=} ;;
    *) args+=("$arg") ;;
  esac
done
if [[ -n "$log_folder" ]]; then
  if [[ "$log_folder" != /* ]]; then
    echo "--log-folder must be an absolute folder." >&2
    exit 1
  fi
  # The folder and the log are owner-only: the output names the Mac's settings and its accounts. The umask
  # applies to this subshell and to tee, which creates the log, not to the deploy.
  (umask 077 && mkdir -p "$log_folder")
  exec > >(umask 077 && exec tee -a "$log_folder/deploy.log") 2>&1
fi

# A here-string would put the password in a temporary file; process substitution keeps it in a pipe.
exec yarn node apps/mac-mini/scripts/deploy-entry.js ${args[@]+"${args[@]}"} < <(printf '%s' "$password")
