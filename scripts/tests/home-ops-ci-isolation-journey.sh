#!/usr/bin/env bash
# The CI network isolation job from end to end, in a container with no network: the real launcher, systemd, Yarn, Nx,
# ssh-agent and OpenSSH, with a stand-in 1Password, router answer, cluster and CI host. With arguments, runs only the
# tests they name.
set -euo pipefail
. "$(dirname "${BASH_SOURCE[0]}")/home-ops-user-manager.sh"
root="$(cd "$TESTS_DIR/../.." && pwd)"
journey=home-ops-ci-isolation-journey-test:noble
printf '%s\n' "FROM $image" \
  'RUN apt-get update && apt-get install -y --no-install-recommends iproute2 libatomic1 openssh-server openssl' \
  'COPY --from=node:26.15.1-bookworm /usr/local/bin/node /usr/local/bin/node' \
  'COPY --from=registry.k8s.io/kubectl:v1.36.3 /bin/kubectl /usr/local/bin/kubectl-real' |
  docker build --quiet --label home-ops.test-run=kept --tag "$journey" - >/dev/null
# The files as git has them staged, because a `yarn install` on Linux may swap the committed packages in .yarn/cache,
# and the folders this journey is about as they stand.
tree="$HOME_OPS_TEST_FOLDER/tree"
git -C "$root" checkout-index --all --prefix="$tree/"
for folder in scripts infrastructure/base/arc resources/k8s; do
  (cd "$root" && git ls-files -z --cached --others --exclude-standard -- "$folder" |
    while IFS= read -r -d '' file; do [ ! -e "$file" ] || cp --parents "$file" "$tree"; done)
done
# A reader other than the job's own kubectl makes the template the stand-in cluster answers with.
(cd "$root/resources/k8s" && yarn node -e 'const { parse } = require("yaml")
const manifest = require("fs").readFileSync(process.argv[1], "utf8")
console.log(JSON.stringify(parse(manifest).spec.values.template.spec))' \
  "$root/infrastructure/base/arc/helm-release-runner-set.yaml") >"$tree/template.json"
tar -C "$tree" -cf - . |
  docker run --rm -i --label "home-ops.test-folder=$HOME_OPS_TEST_FOLDER" --network none --cap-add NET_ADMIN \
    --cgroupns private --security-opt writable-cgroups=true "$journey" \
    sh -c 'mkdir -p /fixture/repo && tar -x --no-same-owner -C /fixture/repo &&
      exec python3 -B /fixture/repo/scripts/tests/home-ops-ci-isolation-journey-container.py "$@"' sh "$@"
