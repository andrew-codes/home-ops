#!/usr/bin/env bash
# The cluster's pods, warnings and Flux state, read with the read-only kubeconfig. Run by the job
# `cluster:status` of scripts/bin/with-home-ops-secrets.

set -euo pipefail

# The kubeconfig goes from op to kubectl through a pipe, one read for each command.
run() {
  "${KUBECTL:-kubectl}" --kubeconfig <(op read 'op://home-ops/k8s-firstmate-readonly/kubeconfig') --request-timeout=30s "$@"
}

run get pods -A
run get events -A --field-selector type=Warning
run get kustomizations.kustomize.toolkit.fluxcd.io -A
run get helmreleases.helm.toolkit.fluxcd.io -A
