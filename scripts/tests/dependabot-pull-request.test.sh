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
  if ! actual="$(jq -er "$3" <<<"$json" 2>&1)"; then
    actual="jq failed: $actual"
  fi
  if [ "$actual" = "$2" ]; then
    echo "ok    $1"
  else
    echo "FAIL  $1"
    echo "      expected: $2"
    echo "      actual:   $actual"
    failures=$((failures + 1))
  fi
}

# A job-level `if`, or one on the test or package step, would skip what Dependabot must run.
check "no job is skipped for any actor" "0" '[.jobs[] | select(has("if"))] | length'
check "Run all tests and Compile affected apps stay enabled for every actor" "2" \
  '[.jobs[].steps[] | select(.name == "Run all tests" or .name == "Compile affected apps") | select(has("if") | not)] | length'

# GitHub's default step condition is success(); always() keeps Coverage running after a
# failed test step for a person, and the actor test drops it for dependabot[bot].
check "Coverage runs after failed tests, except for dependabot[bot]" \
  "always() && github.actor != 'dependabot[bot]'" \
  '[.jobs.run_tests.steps[] | select(.name == "Coverage") | .if] | .[0] // "missing"'

# The package step names images ghcr.io/<GITHUB_USERNAME>/<app>; the actor is not valid there.
check "the package step names images after the repository owner" \
  '${{ github.repository_owner }}' \
  '[.jobs.build.steps[] | select(.name == "Compile affected apps") | .env.GITHUB_USERNAME] | .[0] // "missing"'

# Every use of the secrets context in an Actions expression, dotted or bracket, other than the
# built-in token must be the Codecov token on the Coverage step guarded above. Plain text that
# only says secrets is not a use.
check "the only Actions secret in the workflow is the Coverage step's Codecov token" \
  "CODECOV_REF CODECOV_TOKEN" \
  '[([.. | strings | scan("\\$\\{\\{.*?\\}\\}"; "s")
      | gsub("secrets\\.GITHUB_TOKEN(?![A-Za-z0-9_-])"; "")
      | gsub("secrets\\.CODE_COV_TOKEN(?![A-Za-z0-9_-])"; "CODECOV_REF")
      | scan("secrets|CODECOV_REF"; "i")] | join(",")),
    ([.jobs.run_tests.steps[] | select(.name == "Coverage") | .env | to_entries[]
      | select(.value == "${{ secrets.CODE_COV_TOKEN }}") | .key] | .[0] // "missing")] | join(" ")'

[ "$failures" -eq 0 ]
