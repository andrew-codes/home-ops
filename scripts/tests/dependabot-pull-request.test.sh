#!/usr/bin/env bash
#
# Checks the parts of the Verify workflow that decide whether a pull request opened by
# dependabot[bot] can pass. GitHub gives its runs no Actions secrets, and its login
# contains brackets, which a Docker image name cannot hold. Needs docker and jq.
#
#   scripts/tests/dependabot-pull-request.test.sh [workflow file]

set -uo pipefail

TESTS_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
WORKFLOW="${1:-$TESTS_DIR/../../.github/workflows/pull-request-master.yml}"
# Pinned as in apps/alerting/scripts/test-rules.sh, so a developer machine and CI parse alike.
yq_image="mikefarah/yq:4.54.3"

json="$(tr -d '\r' <"$WORKFLOW" | docker run --rm -i "$yq_image" -o=json '.')" || {
  echo "FAIL  could not parse $WORKFLOW"
  exit 1
}

failures=0
check() { # name, expected, jq filter
  actual="$(jq -r "$3" <<<"$json")"
  if [ "$actual" = "$2" ]; then
    echo "ok    $1"
  else
    echo "FAIL  $1"
    echo "      expected: $2"
    echo "      actual:   $actual"
    failures=$((failures + 1))
  fi
}

# A job-level `if` or a step that is not Coverage could skip or change what Dependabot runs.
check "no job is skipped for any actor" "0" '[.jobs[] | select(has("if"))] | length'

# GitHub's default step condition is success(); always() keeps Coverage running after a
# failed test step for a person, and the actor test drops it for dependabot[bot].
check "Coverage runs after failed tests, except for dependabot[bot]" \
  "always() && github.actor != 'dependabot[bot]'" \
  '[.jobs.run_tests.steps[] | select(.name == "Coverage") | .if] | .[0] // "missing"'

# The package step names images ghcr.io/<GITHUB_USERNAME>/<app>; the actor is not valid there.
check "the package step names images after the repository owner" \
  '${{ github.repository_owner }}' \
  '[.jobs.build.steps[] | select(.name == "Compile affected apps") | .env.GITHUB_USERNAME] | .[0] // "missing"'

check "no step that needs an Actions secret runs for dependabot[bot]" "" \
  '[.jobs[].steps[] | select((tostring | test("secrets\\.(?!GITHUB_TOKEN)")) and ((.if // "") | contains("github.actor != '"'"'dependabot[bot]'"'"'") | not)) | .name] | join(",")'

[ "$failures" -eq 0 ]
