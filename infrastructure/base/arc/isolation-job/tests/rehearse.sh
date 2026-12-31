#!/usr/bin/env bash
set -euo pipefail
root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../../../.." && pwd)"
# shellcheck source=packages/test-leftovers/leftovers.sh
. "$root/packages/test-leftovers/leftovers.sh"
work="$(mktemp -d "$TMPDIR/ci-isolation-XXXXXX")"
mkdir -p "$work/work/infrastructure/base/arc" "$work/work/resources/k8s-ci/scripts" \
  "$work/work/resources/k8s/._secrets/ci/.kube" \
  "$work/work/resources/k8s/src/deployment/vars" "$work/work/apps/unifi/src/ci" "$work/lab"
cp -R "$root/infrastructure/base/arc/isolation-job" "$work/work/infrastructure/base/arc/"
cp "$root/infrastructure/base/arc/"{probe.py,targets.py} "$work/work/infrastructure/base/arc/"
cp "$root/infrastructure/base/arc/helm-release-runner-set.yaml" "$work/work/infrastructure/base/arc/"
cp "$root/resources/k8s-ci/scripts/vm.ts" "$work/work/resources/k8s-ci/scripts/"
cp "$root/resources/k8s/src/deployment/vars/storage-network.yml" "$work/work/resources/k8s/src/deployment/vars/"
cp "$root/apps/unifi/src/ci/settings.ts" "$root/apps/unifi/src/ci/rule-names.json" "$work/work/apps/unifi/src/ci/"
: > "$work/work/resources/k8s/._secrets/ci/.kube/config"
cp -R "$root/infrastructure/base/arc/isolation-job/tests/bin" "$work/lab/"
cp "$root/infrastructure/base/arc/isolation-job/tests/"{sitecustomize.py,phone_job_lab.py} "$work/lab/"
# A reader other than the job's own kubectl makes the template the stand-in cluster answers with.
(cd "$root/resources/k8s" && yarn node -e 'const { parse } = require("yaml")
const manifest = require("fs").readFileSync(process.argv[1], "utf8")
console.log(JSON.stringify(parse(manifest).spec.values.template.spec))' \
  "$root/infrastructure/base/arc/helm-release-runner-set.yaml") > "$work/lab/template.json"
image=home-ops-ci-isolation-rehearsal-test:alpine
printf '%s\n' 'FROM python:3.13-alpine' \
  'COPY --from=registry.k8s.io/kubectl:v1.36.3 /bin/kubectl /usr/local/bin/kubectl-real' |
  docker build --quiet --label home-ops.test-run=kept --tag "$image" - >/dev/null
docker run --rm --network none \
  -v "$work/work:/work:ro" -v "$work/lab:/lab:ro" \
  "$image" python3 /lab/phone_job_lab.py
