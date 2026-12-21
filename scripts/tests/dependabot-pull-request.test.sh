#!/usr/bin/env bash
#
# Checks the parts of the Verify workflow that decide whether a pull request opened by
# dependabot[bot] can pass, and that main and deploy-all publish only after every test. GitHub
# gives Dependabot's runs no Actions secrets, and its login contains brackets, which a Docker
# image name cannot hold. The tests run in the reusable workflow tests.yml, which the three
# callers share. Needs docker and jq.
#
#   scripts/tests/dependabot-pull-request.test.sh [pull request workflow] [reusable tests workflow]

set -uo pipefail

TESTS_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
WORKFLOWS="$TESTS_DIR/../../.github/workflows"
WORKFLOW="${1:-$WORKFLOWS/pull-request-master.yml}"
TESTS_WORKFLOW="${2:-$WORKFLOWS/tests.yml}"
# Pinned as in apps/alerting/scripts/test-rules.sh, so a developer machine and CI parse alike.
yq_image="mikefarah/yq:4.54.3"

read_yaml() { # file
  tr -d '\r' <"$1" | docker run --rm -i "$yq_image" -o=json '.' || {
    echo "FAIL  could not parse $1" >&2
    return 1
  }
}
json="$(read_yaml "$WORKFLOW")" || exit 1
tests_json="$(read_yaml "$TESTS_WORKFLOW")" || exit 1
main_json="$(read_yaml "$WORKFLOWS/commit-main.yml")" || exit 1
all_json="$(read_yaml "$WORKFLOWS/deploy-all.yml")" || exit 1

failures=0
check() { # name, expected, jq filter, optional name of the document variable (default json)
  doc="${4:-json}"
  if ! actual="$(jq -er "$3" <<<"${!doc}" 2>&1)"; then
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

# The tests run in tests.yml; the three callers only call it, and publishing waits for the call.
check "the pull request workflow runs its tests through tests.yml" "./.github/workflows/tests.yml" \
  '.jobs.tests.uses // "missing"'
check "main runs its tests through tests.yml" "./.github/workflows/tests.yml" \
  '.jobs.test.uses // "missing"' main_json
check "deploy-all runs its tests through tests.yml" "./.github/workflows/tests.yml" \
  '.jobs.test.uses // "missing"' all_json
check "main publishes only after its tests job" "test" \
  '.jobs.publish.needs | if type == "array" then join(" ") else . end' main_json
check "deploy-all publishes only after its tests job" "test" \
  '.jobs.deploy.needs | if type == "array" then join(" ") else . end' all_json

# A job-level `if` would skip what Dependabot must run. The only one is the last job's always(),
# which keeps it running, and failing, after a test job failed or was skipped.
check "no job in the pull request workflow is skipped for any actor" "0" '[.jobs[] | select(has("if"))] | length'
check "the only job in tests.yml with an if is Verify PR - Tests, and its if is always()" "verify always()" \
  '[.jobs | to_entries[] | select(.value | has("if")) | "\(.key) \(.value.if)"] | join(",")' tests_json
check "Verify PR - Tests is the job of that name" "verify" \
  '[.jobs | to_entries[] | select(.value.name == "Verify PR - Tests") | .key] | join(",")' tests_json
check "Verify PR - Tests waits for every other job" "firstmate_vm other pve_windows_dev" \
  '[.jobs.verify.needs[]] | sort | join(" ")' tests_json
check "the test jobs run on hosted runners" "0" \
  '[.jobs | to_entries[] | select(.value."runs-on" != "ubuntu-latest")] | length' tests_json

# A step-level `if` on a test step, or on the package step, would skip it for Dependabot.
check "the test steps stay enabled for every actor" "3" \
  '[.jobs[].steps[] | select((.name // "") | test("^Run .* tests$")) | select(has("if") | not)] | length' tests_json
check "no step in tests.yml has an if but Coverage" "Coverage" \
  '[.jobs[].steps[] | select(has("if")) | .name] | join(",")' tests_json
check "Compile affected apps stays enabled for every actor" "1" \
  '[.jobs[].steps[]? | select(.name == "Compile affected apps") | select(has("if") | not)] | length'

# GitHub's default step condition is success(); always() keeps Coverage running after a
# failed test step for a person, and the actor test drops it for dependabot[bot].
check "Coverage runs after failed tests, except for dependabot[bot]" \
  "always() && github.actor != 'dependabot[bot]'" \
  '[.jobs.other.steps[] | select(.name == "Coverage") | .if] | .[0] // "missing"' tests_json

# The package step names images ghcr.io/<GITHUB_USERNAME>/<app>; the actor is not valid there.
check "the package step names images after the repository owner" \
  '${{ github.repository_owner }}' \
  '[.jobs.build.steps[] | select(.name == "Compile affected apps") | .env.GITHUB_USERNAME] | .[0] // "missing"'

# Every use of the secrets context in an Actions expression, dotted or bracket, other than the
# built-in token must be the Codecov token on the Coverage step guarded above. Plain text that
# only says secrets is not a use. The callers use none and hand the token on with `secrets: inherit`.
uses='[.. | strings | scan("\\$\\{\\{.*?\\}\\}"; "s")
      | gsub("secrets\\.GITHUB_TOKEN(?![A-Za-z0-9_-])"; "")
      | gsub("secrets\\.CODE_COV_TOKEN(?![A-Za-z0-9_-])"; "CODECOV_REF")
      | scan("secrets|CODECOV_REF"; "i")] | join(",")'
check "the only Actions secret in tests.yml is the Coverage step's Codecov token" \
  "CODECOV_REF CODECOV_TOKEN" \
  "[($uses), ([.jobs.other.steps[] | select(.name == \"Coverage\") | .env | to_entries[]
      | select(.value == \"\${{ secrets.CODE_COV_TOKEN }}\") | .key] | .[0] // \"missing\")] | join(\" \")" tests_json
check "the pull request workflow names no secret and passes them to tests.yml" " inherit" \
  "[($uses), (.jobs.tests.secrets // \"missing\")] | join(\" \")"

[ "$failures" -eq 0 ]
