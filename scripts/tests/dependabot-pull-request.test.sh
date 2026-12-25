#!/usr/bin/env bash
#
# Checks the parts of the Verify workflow that decide whether a pull request opened by
# dependabot[bot] can pass, that a run without secrets, as a fork's is, uploads no coverage, and
# that main and deploy-all publish only after every test. GitHub gives Dependabot's runs no
# Actions secrets, and its login contains brackets, which a Docker image name cannot hold. The tests run in the reusable workflow tests.yml, which the three
# callers share. Needs docker and jq.
#
#   scripts/tests/dependabot-pull-request.test.sh [pull request workflow] [reusable tests workflow]

set -uo pipefail

TESTS_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
WORKFLOWS="$TESTS_DIR/../../.github/workflows"
WORKFLOW="${1:-$WORKFLOWS/pull-request-master.yml}"
TESTS_WORKFLOW="${2:-$WORKFLOWS/tests.yml}"
. "$TESTS_DIR/../../packages/test-leftovers/leftovers.sh"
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
# `needs` alone still lets a job run after a failed test when it has an `if` like always(), so
# publishing must have no condition of its own: the default is success().
check "main publishes only after its tests job succeeded" "test none" \
  '[(.jobs.publish.needs | if type == "array" then join(" ") else . end), (.jobs.publish | if has("if") then "if" else "none" end)] | join(" ")' main_json
check "deploy-all publishes only after its tests job succeeded" "test none" \
  '[(.jobs.deploy.needs | if type == "array" then join(" ") else . end), (.jobs.deploy | if has("if") then "if" else "none" end)] | join(" ")' all_json

# A job-level `if` would skip what Dependabot must run. The only ones are always() on the last
# jobs, which keeps them running, and failing, after a test job failed or was skipped, and
# !cancelled() on the test jobs, which keeps them running after the Nx Cloud pipeline job failed.
check "the pull request workflow's only job with an if is Verify PR - Tests, and its if is always()" "run_tests always()" \
  '[.jobs | to_entries[] | select(.value | has("if")) | "\(.key) \(.value.if)"] | join(",")'
check "Verify PR - Tests is the pull request job of that name and waits for the tests" "run_tests tests" \
  '[.jobs | to_entries[] | select(.value.name == "Verify PR - Tests") | "\(.key) \(.value.needs | if type == "array" then join(" ") else . end)"] | join(",")'
check "Verify PR - Tests fails unless the tests job succeeded" "success" \
  '.jobs.run_tests.steps[0] | select(.run == "[ \"$TESTS\" = success ]") | .env.TESTS | select(. == "${{ needs.tests.result }}") | "success"'
check "the only jobs in tests.yml with an if are the test jobs, with !cancelled(), and the last one, with always()" \
  'firstmate_vm ${{ !cancelled() }},pve_windows_dev ${{ !cancelled() }},other ${{ !cancelled() }},verify always()' \
  '[.jobs | to_entries[] | select(.value | has("if")) | "\(.key) \(.value.if)"] | join(",")' tests_json
check "the last job in tests.yml waits for every test job" "firstmate_vm other pve_windows_dev" \
  '[.jobs.verify.needs[]] | sort | join(" ")' tests_json
check "the test jobs run on hosted runners" "0" \
  '[.jobs | to_entries[] | select(.value."runs-on" != "ubuntu-latest")] | length' tests_json

# The gate's failure must reach the job: no condition or continue-on-error on its step or job.
check "Verify PR - Tests cannot be skipped or forgiven" "none none none" \
  '[(.jobs.run_tests.steps[0] | if has("if") then "if" else "none" end),
    (.jobs.run_tests.steps[0] | if has("continue-on-error") then "coe" else "none" end),
    (.jobs.run_tests | if has("continue-on-error") then "coe" else "none" end)] | join(" ")'

# A step-level `if` on a test step, or on the package step, would skip it for Dependabot.
check "the test steps stay enabled for every actor" "3" \
  '[.jobs[].steps[] | select((.name // "") | test("^Run .* tests$")) | select(has("if") | not)] | length' tests_json
# The scripts tests only keep running after another step failed; always() skips no actor.
check "no step in tests.yml has an if but Coverage and the scripts tests" "Run the scripts tests,Coverage" \
  '[.jobs[].steps[] | select(has("if")) | .name] | join(",")' tests_json
check "the scripts tests' if is always()" "always()" \
  '[.jobs[].steps[] | select(.name == "Run the scripts tests") | .if] | first' tests_json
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
# built-in token must be the Codecov token on the Coverage step guarded above or the Nx Cloud token. Plain text that
# only says secrets is not a use. The Nx Cloud token may be empty, as for Dependabot, and Nx then runs
# every test itself. The callers use none and hand the token on with `secrets: inherit`.
uses='[.. | strings | scan("\\$\\{\\{.*?\\}\\}"; "s")
      | gsub("secrets\\.GITHUB_TOKEN(?![A-Za-z0-9_-])"; "")
      | gsub("secrets\\.CODE_COV_TOKEN(?![A-Za-z0-9_-])"; "CODECOV_REF")
      | gsub("secrets\\.NX_CLOUD_ACCESS_TOKEN \\|\\| secrets\\.NX_CLOUD_READ_ONLY_TOKEN"; "NX_CLOUD_REF")
      | scan("secrets|CODECOV_REF|NX_CLOUD_REF"; "i")] | join(",")'
check "the only Actions secrets in tests.yml are the Coverage step's Codecov token and the Nx Cloud token of the record and the three test steps" \
  "NX_CLOUD_REF,NX_CLOUD_REF,NX_CLOUD_REF,NX_CLOUD_REF,CODECOV_REF CODECOV_TOKEN" \
  "[($uses), ([.jobs.other.steps[] | select(.name == \"Coverage\") | .env | to_entries[]
      | select(.value == \"\${{ secrets.CODE_COV_TOKEN }}\") | .key] | .[0] // \"missing\")] | join(\" \")" tests_json
check "the pull request workflow names no secret and passes them to tests.yml" " inherit" \
  "[($uses), (.jobs.tests.secrets // \"missing\")] | join(\" \")"

# Intent: a fork's pull request has no Codecov token, so Coverage uploads nothing. The step's own
# script runs with and without a token; a stand-in yarn, ahead on PATH, records the upload it would start.
coverage_run="$(jq -r '[.jobs.other.steps[] | select(.name == "Coverage") | .run] | .[0] // ""' <<<"$tests_json")"
scratch="$(mktemp -d)"
trap 'rm -rf "$scratch"' EXIT
printf '#!/bin/sh\necho "$*" >>"%s/uploads"\n' "$scratch" >"$scratch/yarn"
chmod +x "$scratch/yarn"
coverage_case() { # token
  rm -f "$scratch/uploads"
  PATH="$scratch:$PATH" CODECOV_TOKEN="$1" bash -c "$coverage_run" >/dev/null 2>&1
  echo "exit $? uploads $(cat "$scratch/uploads" 2>/dev/null || echo none)"
}
coverage_cases="$(coverage_case "")|$(coverage_case "a-codecov-token")"
export coverage_cases
check "Coverage uploads only when it has a Codecov token" \
  "exit 0 uploads none|exit 0 uploads run test/coverage/all" 'env.coverage_cases'

[ "$failures" -eq 0 ]
