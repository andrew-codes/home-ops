#!/usr/bin/env bash
#
# Checks how the workflows and nx.json use the Nx Cloud cache: only test targets are cacheable,
# no workspace ID is committed, main alone can write to the cache, and the jobs that publish,
# deploy or hold a secret use no cloud at all. Needs docker (for yq), jq and yarn, and runs
# string-utils' tests three times against a scratch cache.
#
#   scripts/tests/nx-cloud-ci.test.sh

set -uo pipefail

TESTS_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$TESTS_DIR/../.."
WORKFLOWS="$ROOT/.github/workflows"
# Pinned as in dependabot-pull-request.test.sh.
yq_image="mikefarah/yq:4.54.3"

read_yaml() { # file
  tr -d '\r' <"$1" | docker run --rm -i "$yq_image" -o=json '.' || {
    echo "FAIL  could not parse $1" >&2
    return 1
  }
}
tests_json="$(read_yaml "$WORKFLOWS/tests.yml")" || exit 1
main_json="$(read_yaml "$WORKFLOWS/commit-main.yml")" || exit 1
all_json="$(read_yaml "$WORKFLOWS/deploy-all.yml")" || exit 1
manual_json="$(read_yaml "$WORKFLOWS/manual-deploy.yml")" || exit 1
pr_json="$(read_yaml "$WORKFLOWS/pull-request-master.yml")" || exit 1
# Read from the files, not from the Nx project graph: building the graph hashes every file in the
# repository, which would make every file an input of this test.
nx_json="$(cat "$ROOT/nx.json")"
http_heartbeat_json="$(cat "$ROOT/packages/http-heartbeat/project.json")"
targets_json="$(cd "$ROOT" && git ls-files -z '**/project.json' | xargs -0 jq -s '[.[] | .targets // {} | to_entries[] | {name: .key, cache: .value.cache, commands: ([.value.options, (.value.configurations // {})[]] | map([.commands[]?, .command?] | map(select(. != null))) | add)}]')" || {
  echo "FAIL  could not read the project files" >&2
  exit 1
}

scratch="$(mktemp -d)"
trap 'rm -rf "$scratch"' EXIT

# The effective settings, after target defaults and plugins: a plugin can infer a cacheable target
# no project file names. This test's own target is uncached, so reading the graph adds no input.
# One read of the whole graph; a project Nx could not load fails it rather than dropping out of the
# list and letting its targets pass the checks below unseen.
resolve_targets() {
  (cd "$ROOT" && NX_DAEMON=false NX_NO_CLOUD=true yarn nx graph --file="$scratch/graph.json" >/dev/null 2>&1) || return 1
  jq -e '.graph.nodes | to_entries | length > 0' "$scratch/graph.json" >/dev/null || return 1
  jq -c '.graph.nodes | to_entries[] | .key as $p | (.value.data.targets // {}) | to_entries[] | {project: $p, name: .key, cache: (.value.cache // false), commands: ([.value.options.commands[]?, .value.options.command?] | map(select(. != null)))}' "$scratch/graph.json"
}
resolved_json="$(resolve_targets | jq -s '.')" || {
  echo "FAIL  could not read the resolved targets" >&2
  exit 1
}

failures=0
check() { # name, expected, jq filter, name of the document variable
  if ! actual="$(jq -er "$3" <<<"${!4}" 2>&1)"; then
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

# Nx 24 ignores the old cacheableOperations list, so each target says whether it caches.
check "nx.json sets no cacheableOperations" "none" \
  'if .tasksRunnerOptions != null then "found" else "none" end' nx_json
# A targetDefaults entry is either one object or a list of objects, each with its own filter.
check "only test targets are cacheable by default" "test,test/*" \
  '[.targetDefaults | to_entries[] | select([.value] | flatten | any(.cache == true)) | .key] | sort | join(",")' nx_json
check "lint stays uncached, whatever the eslint plugin infers" "false" \
  '.targetDefaults.lint.cache | tostring' nx_json
check "a project that sets cache on a target sets it on a test target" "" \
  '[.[] | select(.cache == true) | .name | select(. != "test" and (startswith("test/") | not))] | unique | join(",")' targets_json
check "no target a project sets to cache is a deploy, provision, plan, publish, coverage or verify one" "0" \
  '[.[] | select(.cache == true) | .name | select(test("deploy|provision|plan|publish|coverage|verify|image|package"))] | length' targets_json

if (cd "$ROOT" && git grep -nE 'nxCloudId|nxCloudAccessToken|NX_CLOUD_ID' -- nx.json package.json '**/project.json' .github) | grep -q .; then
  echo "FAIL  a workspace ID or token is committed"
  failures=$((failures + 1))
else
  echo "ok    no nxCloudId or committed token anywhere in the repository"
fi

if (cd "$ROOT" && git grep -nE 'start-ci-run|distribute-on|NX_CLOUD_DISTRIBUTED|nx-cloud (start|stop)' -- .github package.json nx.json '**/project.json') | grep -q .; then
  echo "FAIL  a workflow starts Nx Cloud machines"
  failures=$((failures + 1))
else
  echo "ok    no workflow or script uses Nx Cloud machines"
fi

# Pull requests get the read-only repository secret; only main's call names the environment
# that holds the read-write one, and that environment accepts main's ref alone.
check "main's call names the write environment" "nx-cloud-main" \
  '.jobs.test.with.cache_environment // "none"' main_json
check "the pull request workflow does not name a write environment" "none" \
  '.jobs.tests.with.cache_environment // "none"' pr_json
check "deploy-all does not name a write environment" "none" \
  '.jobs.test.with.cache_environment // "none"' all_json
check "every job that holds the Nx Cloud token takes its environment from the caller" "4 true" \
  '[.jobs[] | select(any(.steps[]?; .env.NX_CLOUD_ACCESS_TOKEN != null)) | .environment == "${{ inputs.cache_environment }}"] | "\(length) \(all)"' tests_json
check "no workflow but tests.yml reads a Nx Cloud token secret" "0" \
  '[.. | strings | select(test("NX_CLOUD_(ACCESS|READ)"))] | length' main_json
check "the pull request workflow reads no Nx Cloud token secret" "0" \
  '[.. | strings | select(test("NX_CLOUD_(ACCESS|READ)"))] | length' pr_json
check "the read-write secret is read only where the token is set" "NX_CLOUD_ACCESS_TOKEN" \
  '[.jobs[].steps[]? | select(.env != null) | .env | to_entries[] | select(.value | tostring | test("secrets.NX_CLOUD_ACCESS_TOKEN")) | .key] | unique | join(",")' tests_json
check "the token goes only to the pipeline's record and to steps that run test targets" "Record the pipeline's first Nx Cloud run,firstmate-vm Python tests,pve and windows-dev tests,all other tests" \
  '[.jobs[].steps[]? | select(.env.NX_CLOUD_ACCESS_TOKEN != null) | .name | sub("^Run "; "")] | join(",")' tests_json
# Intent: every test task, the first one too, replays or stores its pass. Nx Cloud gives the first
# request of a pipeline none of the pull request's cache, so a record that runs no task sends it
# before any test job starts, and a failed or unanswered record, or a failed job around it, never
# holds the tests back.
check "every job that runs tests with the token waits for the pipeline's record" "3 true" \
  '[.jobs[] | select(any(.steps[]?; .env.NX_CLOUD_ACCESS_TOKEN != null and (.name | test("^Run .* tests$")))) | (.needs // []) | (if type == "array" then . else [.] end) | index("cloud_pipeline") != null] | "\(length) \(all)"' tests_json
check "every job that runs tests with the token runs even when the pipeline's job failed" "3 true" \
  '[.jobs[] | select(any(.steps[]?; .env.NX_CLOUD_ACCESS_TOKEN != null and (.name | test("^Run .* tests$")))) | .if == "${{ !cancelled() }}"] | "\(length) \(all)"' tests_json
check "the record may fail, and times out before its job does" "true" \
  '.jobs.cloud_pipeline as $j | [$j.steps[] | select(.name == "Record the pipeline'"'"'s first Nx Cloud run") | (."continue-on-error" == true) and (."timeout-minutes" < $j."timeout-minutes")] | first' tests_json
# The record step's own script runs with and without a token; a stand-in yarn, ahead on PATH,
# records each call. An empty token, as Dependabot's and forks' runs have, makes no cloud call.
record_run="$(jq -r '[.jobs.cloud_pipeline.steps[] | select(.name == "Record the pipeline'"'"'s first Nx Cloud run") | .run] | .[0] // ""' <<<"$tests_json")"
mkdir -p "$scratch/bin"
printf '#!/bin/sh\necho "$*" >>"%s/yarn-calls"\n' "$scratch" >"$scratch/bin/yarn"
chmod +x "$scratch/bin/yarn"
record_case() { # token
  rm -f "$scratch/yarn-calls"
  PATH="$scratch/bin:$PATH" NX_CLOUD_ACCESS_TOKEN="$1" bash -eo pipefail -c "$record_run" >/dev/null 2>&1
  echo "exit $? calls $(cat "$scratch/yarn-calls" 2>/dev/null || echo none)"
}
record_cases="$(record_case "")|$(record_case "an-nx-cloud-token")"
export record_cases
check "the record calls Nx Cloud only with a token, and runs no task" \
  "exit 0 calls none|exit 0 calls nx record -- true" 'env.record_cases' tests_json
# Intent: only tests whose reads the trace check can see completely are cached. scripts:test reads
# the whole repository through a scratch clone, and windows-dev's tests and pve's bounded
# storage-guard check take too long under the trace.
check "http-heartbeat's tests, cleanup and coverage all use its own folder" "0" \
  '[.. | strings | select(test("mqtt-heartbeat"))] | length' http_heartbeat_json

check "no resolved target caches unless it is a test target" "" \
  '[.[] | select(.cache == true) | select(.name != "test" and (.name | startswith("test/") | not)) | "\(.project):\(.name)"] | join(",")' resolved_json
check "scripts:test, windows-dev:test and pve:test/bounded resolve to uncached" "pve:test/bounded:false,scripts:test:false,windows-dev:test:false" \
  '[.[] | select(((.project == "scripts" or .project == "windows-dev") and .name == "test") or (.project == "pve" and .name == "test/bounded")) | "\(.project):\(.name):\(.cache)"] | sort | join(",")' resolved_json

# Intent: a run with an empty token (Dependabot, forks) runs every test with no cache of either kind.
# Every cacheable call keeps the skip flag and its task dependencies' normal run (excluded only
# because the cloud-free prepare step ran them), so the audit lives in the task, not in the workflow.
check "each test step skips the cache when the token is empty and every cacheable call carries the flag" "3 true" \
  '[.jobs[].steps[]? | select(.env.NX_CLOUD_ACCESS_TOKEN != null and (.name | test("^Run .* tests$"))) | .run as $r | ($r | contains("[ -n \"$NX_CLOUD_ACCESS_TOKEN\" ] || skip=\"--skip-nx-cache\"")) and (([$r | split("\n")[] | select(test("yarn nx run") and (test("^ *env -u NX_CLOUD_ACCESS_TOKEN ") | not))] | length) >= 1) and (([$r | split("\n")[] | select(test("yarn nx run") and (test("^ *env -u NX_CLOUD_ACCESS_TOKEN ") | not) and (test("--excludeTaskDependencies [$]skip") | not))] | length) == 0)] | "\(length) \(all)"' tests_json
check "every test step audits only when it has a token, and the audit mode is part of the cache key" "3 true" \
  '[.jobs[].steps[]? | select(.env.NX_CLOUD_ACCESS_TOKEN != null and (.name | test("^Run .* tests$"))) | (.env.AUDIT_TEST_INPUTS == null) and (.run | contains("[ -z \"$NX_CLOUD_ACCESS_TOKEN\" ] || export AUDIT_TEST_INPUTS=1"))] | "\(length) \(all)"' tests_json
check "windows-dev's tests and pve's bounded check run cloud-free beside pve's tests and every result counts" "true" \
  '[.jobs.pve_windows_dev.steps[] | select(.name == "Run pve and windows-dev tests") | .run | (contains("env -u NX_CLOUD_ACCESS_TOKEN -u AUDIT_TEST_INPUTS NX_NO_CLOUD=true yarn nx run windows-dev:test")) and contains("wait \"$windows_dev\" || status=1") and contains("env -u NX_CLOUD_ACCESS_TOKEN -u AUDIT_TEST_INPUTS NX_NO_CLOUD=true yarn nx run pve:test/bounded") and contains("wait \"$pve_bounded\" || status=1") and contains("pve:test --excludeTaskDependencies $skip || status=1")] | first' tests_json
# Intent: an empty token runs every test again, even where a cache holds its pass. The test steps'
# own skip line runs here against a cache that an ordinary run has just filled; the run between
# them shows the cache would otherwise replay the pass.
skip_line="$(jq -r '[.jobs[].steps[]? | select(.env.NX_CLOUD_ACCESS_TOKEN != null and (.name | test("^Run .* tests$"))) | .run | split("\n")[] | select(contains("skip=\"--skip-nx-cache\""))] | unique | if length == 1 then .[0] elif length == 0 then error("no test step has a skip line") else error("the test steps differ in their skip line") end' <<<"$tests_json")" || skip_line=""
run_cached() { # label, then the script to run; prints hit, ran or failed
  if ! (cd "$ROOT" && NX_DAEMON=false NX_NO_CLOUD=true NX_CACHE_DIRECTORY="$scratch/cache" NX_CLOUD_ACCESS_TOKEN="" AUDIT_TEST_INPUTS="" \
    bash -c "$2" >"$scratch/$1.txt" 2>&1); then
    echo "      $1 run failed: $(tail -5 "$scratch/$1.txt")" >&2
    echo failed
  elif grep -q "1/1 hit\|read the output from the cache" "$scratch/$1.txt"; then echo hit; else echo ran; fi
}
if [ -z "$skip_line" ]; then
  echo "FAIL  the test steps hold no single skip line to run"
  failures=$((failures + 1))
else
  one="yarn nx run string-utils:test --excludeTaskDependencies --output-style=static"
  tokenless="$(run_cached fill "$one"; run_cached replay "$one"; run_cached tokenless "$skip_line"$'\n'"${one/--output-style/\$skip --output-style}")"
  if [ "$tokenless" = "$(printf 'ran\nhit\nran')" ]; then
    echo "ok    with an empty token the step's own skip line runs a test whose pass the cache holds"
  else
    echo "FAIL  with an empty token the step's own skip line runs a test whose pass the cache holds"
    echo "      expected fill, replay and tokenless runs: ran hit ran"
    echo "      actual: ${tokenless//$'\n'/ }"
    failures=$((failures + 1))
  fi
fi

check "no job runs a separate audit of the tests' inputs" "0" \
  '[.jobs[].steps[]? | select((.run // "") | contains("check-test-inputs.py --"))] | length' tests_json
check "the prepare steps, which hold no token, use no cloud" "3" \
  '[.jobs[].steps[]? | select(.name == "Prepare the projects" and .env.NX_NO_CLOUD == "true" and .env.NX_CLOUD_ACCESS_TOKEN == null)] | length' tests_json
check "the scripts tests step uses no cloud" "Run the scripts tests" \
  '[.jobs[].steps[]? | select(.env.NX_NO_CLOUD == "true" and (.name == "Run the scripts tests")) | .name] | join(",")' tests_json
# Intent: preparation runs without the token before any step that excludes task dependencies.
check "each job prepares before it runs a test target" "true" \
  '[.jobs[] | select(any(.steps[]?; (.run // "") | test("yarn nx run "))) | [.steps[] | (.name == "Prepare the projects") as $p | {p: $p, t: ((.run // "") | test("yarn nx run (firstmate-vm|pve|windows-dev|scripts|run-many)")) or ((.run // "") | test("yarn nx run-many --target=test"))}] | (map(.p) | index(true)) as $i | ($i != null) and ((map(.t) | index(true)) as $t | $t == null or $i < $t)] | all' tests_json
# Intent: the audit is part of the task Nx stores, so each cacheable target's every command is the wrapper.
check "every command of a cacheable test target runs through the audit wrapper" "" \
  '[.[] | select(.cache == true) | . as $t | .commands[] | select(contains("check-test-inputs.py\" --exec ") | not) | "\($t.project):\($t.name)"] | unique | join(",")' resolved_json
check "every command of every test target and configuration that may cache is the wrapper" "" \
  '[.[] | select((.name == "test" or (.name | startswith("test/"))) and .cache != false) | .commands[] | select(contains("check-test-inputs.py\" --exec ") | not)] | unique | join(",")' targets_json
check "every cacheable test target has a command" "0" \
  '[.[] | select(.cache == true and (.commands | length) == 0)] | length' resolved_json
check "the coverage step, which holds the Codecov token, uses no cloud" "true" \
  '[.jobs.other.steps[] | select(.name == "Coverage") | .env.NX_NO_CLOUD] | first' tests_json

check "the publish job uses no cloud" "true" '.jobs.publish.env.NX_NO_CLOUD' main_json
check "deploy-all's publish job uses no cloud" "true" '.jobs.deploy.env.NX_NO_CLOUD' all_json
check "the manual publish job uses no cloud" "true" '.jobs.deploy.env.NX_NO_CLOUD' manual_json
check "the pull request package job uses no cloud" "true" '.jobs.build.env.NX_NO_CLOUD' pr_json

if [ "$failures" -ne 0 ]; then
  echo "$failures check(s) failed" >&2
  exit 1
fi
