#!/bin/bash
# Runs inside the Ubuntu 24.04 test container (tests/test_keyring_credential.py): starts a
# throwaway GNOME keyring on a private session bus, puts the kubectl token item in it as the
# scenario says, then runs the helper once. $1 is unlocked, locked or missing.
set -eu
scenario=$1
exec dbus-run-session -- bash -c '
  set -eu
  printf %s "throwaway-keyring-password" | gnome-keyring-daemon --unlock --components=secrets >/dev/null
  if [ "$0" != missing ]; then
    printf %s "test-token-0123456789" |
      secret-tool store --label="Kubernetes home-ops firstmate" service kubernetes cluster home-ops user firstmate
  fi
  if [ "$0" = locked ]; then
    gdbus call --session --dest org.freedesktop.secrets --object-path /org/freedesktop/secrets \
      --method org.freedesktop.Secret.Service.Lock "[\"/org/freedesktop/secrets/collection/login\"]" >/dev/null
  fi
  start=$(date +%s.%N)
  set +e
  /usr/local/bin/kubectl-keyring-credential >/tmp/stdout 2>/tmp/stderr
  status=$?
  set -e
  end=$(date +%s.%N)
  printf "status=%s\nseconds=%s\n" "$status" "$(echo "$end - $start" | bc)"
  printf "stdout<<\n%s\nstdout>>\nstderr<<\n%s\nstderr>>\n" "$(cat /tmp/stdout)" "$(cat /tmp/stderr)"
' "$scenario"
