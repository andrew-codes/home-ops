#!/usr/bin/env bash
# The Mac mini's jobs from end to end, in a container with no network: the real launcher, systemd, Yarn, Nx, Ansible
# and OpenSSH, with a stand-in 1Password and a stand-in Mac. With arguments, runs only the tests they name.
set -euo pipefail
. "$(dirname "${BASH_SOURCE[0]}")/home-ops-user-manager.sh"
root="$(cd "$TESTS_DIR/../.." && pwd)"
journey=home-ops-mac-mini-journey-test:noble
printf '%s\n' "FROM $image" \
  'RUN apt-get update && apt-get install -y --no-install-recommends ansible-core git-lfs libatomic1 openssh-server python3-venv' \
  'RUN apt-get install -y --no-install-recommends software-properties-common && add-apt-repository -y ppa:git-core/ppa && apt-get install -y --no-install-recommends git' \
  'COPY --from=node:26.15.1-bookworm /usr/local/bin/node /usr/local/bin/node' |
  docker build --quiet --label home-ops.test-run=kept --tag "$journey" - >/dev/null
# The files as git has them staged, because a `yarn install` on Linux swaps the committed packages in .yarn/cache for
# others, and the folders this journey is about as they stand.
tree="$HOME_OPS_TEST_FOLDER/tree"
git -C "$root" checkout-index --all --prefix="$tree/"
for folder in scripts apps/mac-mini packages/configuration-1password packages/ssh-public-keys; do
  (cd "$root" && git ls-files -z --cached --others --exclude-standard -- "$folder" | xargs -0 cp --parents -t "$tree")
done
tar -C "$tree" -cf - . |
  docker run --rm -i --label "home-ops.test-folder=$HOME_OPS_TEST_FOLDER" --network none \
    --cgroupns private --security-opt writable-cgroups=true "$journey" \
    sh -c 'mkdir -p /fixture/repo && tar -x --no-same-owner -C /fixture/repo &&
      exec python3 -B /fixture/repo/scripts/tests/home-ops-mac-mini-journey-container.py "$@"' sh "$@"
