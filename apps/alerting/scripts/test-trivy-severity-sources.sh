#!/usr/bin/env bash
# Bounded check (HOO-1226): the operator's severity-source list names every source the pinned Trivy knows,
# and no other. A missing source leaves its findings Unknown, and a name Trivy does not know makes every
# scan job exit with a flag error. Both the Trivy image and the list are read from the HelmRelease.
# usage: test-trivy-severity-sources.sh [HELM_RELEASE]
set -euo pipefail
root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"
release="${1:-$root/infrastructure/base/trivy-operator/helm-release.yaml}"
. "$root/packages/test-leftovers/leftovers.sh"
work="$(mktemp -d "$TMPDIR/tmp.XXXXXXXX")"
chmod 755 "$work"
yq() { docker run --rm -i mikefarah/yq:4.54.3 -r "$1" <"$release"; }
image="aquasec/trivy:$(yq '.spec.values.trivy.image.tag')"
yq '.spec.values.trivy.configFile.vulnerability."severity-source"[]' | sort >"$work/listed"
# The config file is the chart's own, plus one name Trivy cannot know. Trivy names the values it accepts
# only in that error, and the error also shows that Trivy still reads the list from this key.
yq '.spec.values.trivy.configFile | .vulnerability."severity-source" += ["not-a-source"]' >"$work/trivy.yaml"

# Trivy checks its flags before the scan target, so nothing is downloaded or scanned.
rejection="$(docker run --rm --network none -v "$work:/work:ro" "$image" \
  fs --config /work/trivy.yaml /nonexistent 2>&1 || true)"
allowed="$(grep -o 'must be one of \[.*\]' <<<"$rejection" || true)"
if [ -z "$allowed" ]; then
  echo "$image did not reject an unknown source in the configFile:" >&2
  echo "$rejection" >&2
  exit 1
fi
grep -o '"[^"]*"' <<<"$allowed" | tr -d '"' | grep -vx auto | sort >"$work/known"
if ! diff "$work/known" "$work/listed" >"$work/diff"; then
  echo "severity-source differs from the sources $image knows ('<' only Trivy, '>' only the list):" >&2
  cat "$work/diff" >&2
  exit 1
fi
echo "severity-source lists all $(wc -l <"$work/known") sources of $image"
