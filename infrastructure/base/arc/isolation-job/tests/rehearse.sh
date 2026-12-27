#!/usr/bin/env bash
set -euo pipefail
root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../../../.." && pwd)"
# shellcheck source=packages/test-leftovers/leftovers.sh
. "$root/packages/test-leftovers/leftovers.sh"
work="$(mktemp -d "$TMPDIR/ci-isolation-XXXXXX")"
mkdir -p "$work/work/infrastructure/base/arc" "$work/work/resources/k8s-ci/scripts" \
  "$work/work/resources/k8s-ci/._secrets/ci/.kube" \
  "$work/work/resources/k8s/src/deployment/vars" "$work/work/apps/unifi/src/ci" "$work/lab"
cp -R "$root/infrastructure/base/arc/isolation-job" "$work/work/infrastructure/base/arc/"
cp "$root/infrastructure/base/arc/probe.py" "$work/work/infrastructure/base/arc/"
cp "$root/infrastructure/base/arc/helm-release-runner-set.yaml" "$work/work/infrastructure/base/arc/"
cp "$root/resources/k8s-ci/scripts/vm.ts" "$work/work/resources/k8s-ci/scripts/"
cp "$root/resources/k8s/src/deployment/vars/storage-network.yml" "$work/work/resources/k8s/src/deployment/vars/"
cp "$root/apps/unifi/src/ci/settings.ts" "$work/work/apps/unifi/src/ci/"
: > "$work/work/resources/k8s-ci/._secrets/ci/.kube/config"
cp -R "$root/infrastructure/base/arc/isolation-job/tests/bin" "$work/lab/"
cp "$root/infrastructure/base/arc/isolation-job/tests/"{sitecustomize.py,phone_job_lab.py} "$work/lab/"
/usr/bin/ruby -ryaml -rjson -e 'print JSON.generate(YAML.safe_load(File.read(ARGV[0])).dig("spec","values","template","spec"))' \
  "$root/infrastructure/base/arc/helm-release-runner-set.yaml" > "$work/lab/template.json"
docker run --rm --network none \
  -v "$work/work:/work:ro" -v "$work/lab:/lab:ro" \
  python:3.13-alpine python3 /lab/phone_job_lab.py
