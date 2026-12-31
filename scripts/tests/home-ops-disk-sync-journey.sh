#!/usr/bin/env bash
# The job pve-node-2:disk-sync from end to end, at its real length and limits: the committed entry, the real launcher,
# systemd and OpenSSH, with a stand-in 1Password and the stand-in Proxmox nodes of home-ops-pve-read-container.py, in
# containers with no network. A loop device stands for the new drive. Takes about two and a half minutes, all its tests
# side by side.
set -euo pipefail
. "$(dirname "${BASH_SOURCE[0]}")/home-ops-user-manager.sh"
journey=home-ops-disk-sync-journey-test:noble
printf '%s\n' "FROM $image" \
  'RUN apt-get update && apt-get install -y --no-install-recommends gcc libatomic1 libc6-dev openssh-server' \
  'COPY --from=node:26.15.1-bookworm /usr/local/bin/node /usr/local/bin/node' |
  docker build --quiet --label home-ops.test-run=kept --tag "$journey" - >/dev/null
. "$TESTS_DIR/home-ops-loop-devices.sh"
status=0 running=()
tests=(a_fast_drive a_slow_drive a_real_disk a_missing_vault_field_reaches_no_node)
for test in "${tests[@]}"; do
  # The stand-in drives keep their bytes in memory. The real disk is this computer's, through a volume.
  storage=(--tmpfs /var/lib/drive:size=1g)
  [ "$test" != a_real_disk ] || storage=(-v /var/lib/drive)
  docker run --rm --label "home-ops.test-folder=$HOME_OPS_TEST_FOLDER" --network none --cgroupns private \
    --security-opt writable-cgroups=true "${loop_devices[@]}" \
    --tmpfs /sys/dev/block --security-opt apparmor=unconfined \
    -v "$TESTS_DIR/../..:/source:ro" "${storage[@]}" "$journey" \
    python3 -B /source/scripts/tests/home-ops-disk-sync-journey-container.py "Journey.test_$test" \
    >"$TMPDIR/$test" 2>&1 &
  running+=($!)
done
for number in "${!tests[@]}"; do
  wait "${running[number]}" || status=1
  cat "$TMPDIR/${tests[number]}"
done
exit "$status"
