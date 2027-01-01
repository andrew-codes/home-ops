#!/usr/bin/env bash
#
# Checks the parts of the Verify workflow that decide whether a pull request opened by
# dependabot[bot] can pass, and that main and deploy-all publish only after every test. GitHub
# gives Dependabot's runs no Actions secrets, and its login contains brackets, which a Docker
# image name cannot hold. The tests run in the reusable workflow tests.yml, which the three
# callers share. Needs docker and jq.

set -uo pipefail

TESTS_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
WORKFLOWS="$TESTS_DIR/../../.github/workflows"
WORKFLOW="${1:-$WORKFLOWS/pull-request-master.yml}"
TESTS_WORKFLOW="${2:-$WORKFLOWS/tests.yml}"
NODE_SETUP="${3:-$WORKFLOWS/../actions/test-node-setup/action.yml}"
MAIN_WORKFLOW="${4:-$WORKFLOWS/commit-main.yml}"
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
setup_json="$(read_yaml "$NODE_SETUP")" || exit 1
main_json="$(read_yaml "$MAIN_WORKFLOW")" || exit 1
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
check "both new main checkouts limit stalled fetches" "true" \
  '[.jobs.decide.steps[], .jobs.coverage.steps[] | select(.uses == "actions/checkout@v4") | ."timeout-minutes" == 10 and .env.GIT_HTTP_LOW_SPEED_LIMIT == "1000" and .env.GIT_HTTP_LOW_SPEED_TIME == "120"] == [true,true]' main_json
check "deploy-all runs its tests through tests.yml" "./.github/workflows/tests.yml" \
  '.jobs.test.uses // "missing"' all_json
# The explicit condition lets publishing run after a reused test was skipped, but only if the gate passed.
check "main publishes only after its test gate succeeded" "gate \${{ !cancelled() && needs.gate.result == 'success' }}" \
  '[(.jobs.publish.needs | if type == "array" then join(" ") else . end), .jobs.publish.if] | join(" ")' main_json
check "deploy-all publishes only after its tests job succeeded" "test none" \
  '[(.jobs.deploy.needs | if type == "array" then join(" ") else . end), (.jobs.deploy | if has("if") then "if" else "none" end)] | join(" ")' all_json

# A job-level `if` would skip what Dependabot must run. The only ones are always() on the last
# jobs, which keeps them running, and failing, after a test job failed or was skipped.
check "the pull request workflow's only job with an if is Verify PR - Tests, and its if is always()" "run_tests always()" \
  '[.jobs | to_entries[] | select(.value | has("if")) | "\(.key) \(.value.if)"] | join(",")'
check "Verify PR - Tests is the pull request job of that name and waits for the tests" "run_tests tests" \
  '[.jobs | to_entries[] | select(.value.name == "Verify PR - Tests") | "\(.key) \(.value.needs | if type == "array" then join(" ") else . end)"] | join(",")'
check "Verify PR - Tests fails unless the tests job succeeded" "success" \
  '.jobs.run_tests.steps[0] | select(.run == "[ \"$TESTS\" = success ]") | .env.TESTS | select(. == "${{ needs.tests.result }}") | "success"'
check "the only job in tests.yml with an if is the last one, and its if is always()" "verify always()" \
  '[.jobs | to_entries[] | select(.value | has("if")) | "\(.key) \(.value.if)"] | join(",")' tests_json
check "the final gate waits for each of the seventeen test parts" "firstmate_vm_1 firstmate_vm_2 firstmate_vm_3 firstmate_vm_4 mac_mini other_1 other_2 pihole_1 pihole_2 pve_1 pve_2 pve_3 pve_4 scripts_1 scripts_2 scripts_3 windows_ci" \
  '[.jobs.verify.needs[]] | sort | join(" ")' tests_json
check "the final gate waits for every job in the reusable workflow" "true" \
  '([.jobs | keys[] | select(. != "verify")] | sort) == (.jobs.verify.needs | sort)' tests_json
check "the final gate reads GitHub's named job results without checkout" '${{ toJSON(needs) }} 1' \
  '[.jobs.verify.steps[0].env.NEEDS, (.jobs.verify.steps | length)] | join(" ")' tests_json
check "the final gate runs without a condition or an error override" "none none" \
  '[.jobs.verify.steps[] | select(.name == "Fail unless every test job succeeded") | (if has("if") then "if" else "none" end), (if has("continue-on-error") then "coe" else "none" end)] | join(" ")' tests_json
check "each pve part runs its own Nx configuration" "true" \
  '[range(1;4) as $i | .jobs["pve_" + ($i|tostring)].steps[] | select(.name == ("Run pve part " + ($i|tostring) + " tests")) | .run | contains("yarn nx run pve:test:ci-part-" + ($i|tostring))] == [true,true,true]' tests_json

gate_script="$(jq -r '.jobs.verify.steps[0].run' <<<"$tests_json")"
names="$(jq -r '.jobs.verify.needs[]' <<<"$tests_json")"
needs="$(jq -n --args '$ARGS.positional | map({key: ., value: {result: "success"}}) | from_entries' $names)"
if NEEDS="$needs" bash -eo pipefail -c "$gate_script" >/dev/null; then
  echo "ok    the final gate accepts all successful jobs"
else
  echo "FAIL  the final gate rejected successful jobs"
  failures=$((failures + 1))
fi
for name in $names; do
  for result in failure cancelled skipped; do
    changed="$(jq --arg name "$name" --arg result "$result" '.[$name].result = $result' <<<"$needs")"
    if NEEDS="$changed" bash -eo pipefail -c "$gate_script" >/dev/null; then
      echo "FAIL  the final gate accepted $name: $result"
      failures=$((failures + 1))
    fi
    for other in $names; do
      [[ "$other" > "$name" ]] || continue
      for second in failure cancelled skipped; do
        pair="$(jq --arg name "$other" --arg result "$second" '.[$name].result = $result' <<<"$changed")"
        if NEEDS="$pair" bash -eo pipefail -c "$gate_script" >/dev/null; then
          echo "FAIL  the final gate accepted $name: $result and $other: $second"
          failures=$((failures + 1))
        fi
      done
    done
  done
done
missing="$(jq '.[keys[0]] |= del(.result)' <<<"$needs")"
if NEEDS="$missing" bash -eo pipefail -c "$gate_script" >/dev/null; then
  echo "FAIL  the final gate accepted a missing job result"
  failures=$((failures + 1))
fi
if NEEDS='{}' bash -eo pipefail -c "$gate_script" >/dev/null; then
  echo "FAIL  the final gate accepted no job results"
  failures=$((failures + 1))
else
  echo "ok    the final gate rejects empty results and every one- or two-job failure"
fi
check "each firstmate-vm part runs its own Python selection" "true" \
  '[range(1;5) as $i | .jobs["firstmate_vm_" + ($i|tostring)].steps[] | select(.name == "Run firstmate-vm Python tests") | .run == ("python3 tests/ci_parts.py --part " + (($i-1)|tostring) + " --parts 4 --processes 4")] == [true,true,true,true]' tests_json
check "test jobs and test steps do not forgive failures" "0" \
  '[.jobs | to_entries[] | select(.key != "verify") | (.value | select(has("continue-on-error"))), (.value.steps[] | select((.name // "") | test("^Run .* tests$")) | select(has("continue-on-error")))] | length' tests_json
check "all thirteen Node jobs use the shared test setup" "13" \
  '[.jobs[].steps[] | select(.uses == "./.github/actions/test-node-setup")] | length' tests_json
check "the shared test setup enables the Docker cache, Node and Yarn" "./.github/actions/docker-hub-cache actions/setup-node@v4 scripts/bin/use-yarn.sh yarn" \
  '[(.runs.steps[] | select(.name == "Use the Docker Hub cache") | .uses), (.runs.steps[] | select(.name == "Use Node.js") | .uses), (.runs.steps[] | select(.name == "Use Yarn") | .run), (.runs.steps[] | select(.name == "Install deps") | .run)] | join(" ")' setup_json
# Use Yarn, with a stand-in corepack whose first $1 downloads fail, and a sleep that does not wait.
stubs="$(mktemp -d "$TMPDIR/tmp.XXXXXXXX")"
printf '%s\n' '#!/bin/sh' 'echo "$1" >>"$CALLS"' \
  '[ "$1" != install ] || [ "$(grep -c install "$CALLS")" -gt "$FAILS" ]' >"$stubs/corepack"
printf '%s\n' '#!/bin/sh' >"$stubs/sleep"
chmod +x "$stubs/corepack" "$stubs/sleep"
use_yarn() { # failing downloads: prints the exit status and what corepack was asked
  : >"$stubs/calls"
  PATH="$stubs:$PATH" CALLS="$stubs/calls" FAILS="$1" "$TESTS_DIR/../bin/use-yarn.sh"
  echo "$? $(paste -sd' ' "$stubs/calls")"
}
yarn_json="$(jq -n --arg one "$(use_yarn 1)" --arg two "$(use_yarn 2)" '{$one, $two}')"
check "Yarn's download is tried once more after a failure" "0 enable install install" '.one' yarn_json
check "a second failed download fails the step" "1 enable install install" '.two' yarn_json

check "the test jobs run on hosted runners" "0" \
  '[.jobs | to_entries[] | select(.value."runs-on" != "ubuntu-latest")] | length' tests_json

# The gate's failure must reach the job: no condition or continue-on-error on its step or job.
check "Verify PR - Tests cannot be skipped or forgiven" "none none none" \
  '[(.jobs.run_tests.steps[0] | if has("if") then "if" else "none" end),
    (.jobs.run_tests.steps[0] | if has("continue-on-error") then "coe" else "none" end),
    (.jobs.run_tests | if has("continue-on-error") then "coe" else "none" end)] | join(" ")'

# A step-level `if` on a test step, or on the package step, would skip it for Dependabot.
check "the test steps stay enabled for every actor" "17" \
  '[.jobs[].steps[] | select((.name // "") | test("^Run .* tests$")) | select(has("if") | not)] | length' tests_json
check "only Coverage and its PR artifacts have conditions" \
  "Record the tested coverage tree,Keep the tested coverage,Record the tested coverage tree,Keep the tested coverage,Coverage,Record the tested coverage tree,Keep the tested coverage,Coverage,Record the tested coverage tree,Keep the tested coverage" \
  '[.jobs[].steps[] | select(has("if")) | .name] | join(",")' tests_json
check "Compile affected apps stays enabled for every actor" "1" \
  '[.jobs[].steps[]? | select(.name == "Compile affected apps") | select(has("if") | not)] | length'

# GitHub's default step condition is success(); always() keeps Coverage running after a
# failed test step for a person, and the actor test drops it for dependabot[bot].
check "Coverage runs after failed tests, except for dependabot[bot]" \
  "always() && github.actor != 'dependabot[bot]',always() && github.actor != 'dependabot[bot]'" \
  '[.jobs.other_1.steps[], .jobs.other_2.steps[] | select(.name == "Coverage") | .if] | join(",")' tests_json
check "each successful PR job with reports keeps its own tree and coverage" "true" \
  '[(["other_1",1], ["other_2",2], ["pihole_1",3], ["pihole_2",4]) as [$job, $n] | .jobs[$job].steps as $s |
    ($s | any(.name == "Record the tested coverage tree" and .if == "success() && github.event_name == '\''pull_request'\''" and .run == "git rev-parse '\''HEAD^{tree}'\'' > tested-tree.txt")) and
    ($s | any(.name == "Keep the tested coverage" and .if == "success() && github.event_name == '\''pull_request'\''" and .uses == "actions/upload-artifact@v4" and .with.name == ("coverage-part-" + ($n|tostring)) and .with."include-hidden-files" == true and .with.overwrite == true and (.with.path | contains("**/.test-runs/unit/lcov.info"))))] | all' tests_json
check "main uploads the kept reports under the merge SHA" "true" \
  '.jobs.coverage | (.needs == "decide") and (.if == "needs.decide.outputs.skip == '\''true'\''") and .permissions.actions == "read" and
    (any(.steps[]; .uses == "actions/download-artifact@v4" and .with.pattern == "coverage-part-*" and .with."run-id" == "${{ needs.decide.outputs.run_id }}" and .with."github-token" == "${{ github.token }}")) and
    (any(.steps[]; .uses == "codecov/codecov-action@v5" and ."continue-on-error" == true and .with.override_commit == "${{ github.sha }}" and .with.directory == "tested-coverage" and .with."fail_ci_if_error" == true))' main_json

check "a Codecov error does not fail a test job" "true,true" \
  '[.jobs.other_1.steps[], .jobs.other_2.steps[] | select(.name == "Coverage") | ."continue-on-error"] | join(",")' tests_json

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
  "CODECOV_REF,CODECOV_REF CODECOV_TOKEN CODECOV_TOKEN" \
  "[($uses), ([.jobs.other_1.steps[], .jobs.other_2.steps[] | select(.name == \"Coverage\") | .env | to_entries[]
      | select(.value == \"\${{ secrets.CODE_COV_TOKEN }}\") | .key] | join(\" \"))] | join(\" \")" tests_json
check "the pull request workflow names no secret and passes them to tests.yml" " inherit" \
  "[($uses), (.jobs.tests.secrets // \"missing\")] | join(\" \")"

[ "$failures" -eq 0 ]
