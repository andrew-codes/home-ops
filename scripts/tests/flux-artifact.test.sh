#!/usr/bin/env bash
#
# Tests .github/workflows/flux-artifact.yml, which publishes the configuration that Flux applies to
# the clusters. It guards two rules. The first was asked for in December 2026, when the workflow
# published every merge at once, whatever its tests said. The second follows from it, because main
# builds overlap and an older one can finish last:
#
#   A commit is published only after its own tests passed.
#
#   A commit never replaces a newer one as latest.
#
# The jobs' own conditions are evaluated for every way a run can go, as GitHub evaluates them. The
# publish step's own script runs on a real git history with merge commits. `flux` is a stub that
# keeps the registry in a folder and prints what flux 2.9.5 prints.
#
#   scripts/tests/flux-artifact.test.sh [flux-artifact.yml] [commit-main.yml]
#
# Requires docker, git, jq and node.

set -uo pipefail

TESTS_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
WORKFLOWS="$TESTS_DIR/../../.github/workflows"
WORKFLOW="${1:-$WORKFLOWS/flux-artifact.yml}"
MAIN="${2:-$WORKFLOWS/commit-main.yml}"
. "$TESTS_DIR/../../packages/test-leftovers/leftovers.sh"
WORK="$(mktemp -d "$TMPDIR/tmp.XXXXXXXX")"
# Pinned as in dependabot-pull-request.test.sh.
yq_image="mikefarah/yq:4.54.3"

read_yaml() { # file
  tr -d '\r' <"$1" | docker run --rm -i "$yq_image" -o=json '.' || {
    echo "FAIL  could not parse $1" >&2
    return 1
  }
}
read_yaml "$WORKFLOW" >"$WORK/flux.json" || exit 1
read_yaml "$MAIN" >"$WORK/main.json" || exit 1

failures=0
check() { # name, expected, actual
  if [ "$2" = "$3" ]; then
    echo "ok    $1"
  else
    echo "FAIL  $1"
    echo "      expected: $2"
    echo "      actual:   $3"
    failures=$((failures + 1))
  fi
}

# A push that reaches the publish job counts as tested, so nothing else may bring one there.
check "a push reaches the workflow only through another workflow" "workflow_call workflow_dispatch" \
  "$(jq -r '.on | keys | join(" ")' "$WORK/flux.json")"
check "the main build is the only workflow that calls it" "commit-main.yml" \
  "$(cd "$WORKFLOWS" && grep -lF 'uses: ./.github/workflows/flux-artifact.yml' ./*.yml | sed 's|^\./||' | paste -sd ' ' -)"

cat >"$WORK/gate.mjs" <<'NODE'
import { readFileSync } from "node:fs"
const [flux, main] = process.argv.slice(2).map((file) => JSON.parse(readFileSync(file)))

// GitHub's conditions use JavaScript's operators and strings. One that names no status function
// also needs success(), which is false after a needed job failed or was skipped.
const runs = (job, github, results, isCancelled) => {
  const condition = String(job.if ?? "success()")
  const success = () => !isCancelled && [job.needs ?? []].flat().every((name) => results[name] === "success")
  const needs = Object.fromEntries(Object.entries(results).map(([name, result]) => [name, { result }]))
  const holds = Function("github", "needs", "success", "cancelled", "always", `return (${condition})`)(
    github, needs, success, () => isCancelled, () => true)
  return Boolean(/\b(success|cancelled|always)\(/.test(condition) ? holds : success() && holds)
}

const TESTS = "./.github/workflows/tests.yml"
const refs = new Set([flux.jobs.publish.steps.find((step) => step.uses?.startsWith("actions/checkout@"))?.with?.ref])
let cases = 0
const broken = []
const judge = (name, published, expected) => {
  cases += 1
  if (published !== expected) broken.push(`${name}: ${published ? "published" : "not published"}`)
}

const caller = Object.values(main.jobs).find((job) => job.uses === "./.github/workflows/flux-artifact.yml")
const callerTests = Object.keys(main.jobs).find((name) => main.jobs[name].uses === TESTS)
const ownTests = Object.keys(flux.jobs).find((name) => flux.jobs[name].uses === TESTS)
refs.add(main.jobs[callerTests].with?.ref).add(flux.jobs[ownTests].with?.ref)

for (const isCancelled of [false, true]) {
  const push = { event_name: "push", ref: "refs/heads/main" }
  for (const result of ["success", "failure", "cancelled", "skipped"]) {
    const testsRunAgain = runs(flux.jobs[ownTests], push, {}, isCancelled)
    judge(`push to main, tests ${result}, run cancelled ${isCancelled}`,
      !testsRunAgain && runs(caller, push, { [callerTests]: result }, isCancelled) &&
        runs(flux.jobs.publish, push, { [ownTests]: "skipped" }, isCancelled),
      result === "success" && !isCancelled)
  }
  for (const ref of ["refs/heads/main", "refs/heads/other", "refs/tags/main"]) {
    const manual = { event_name: "workflow_dispatch", ref }
    const results = runs(flux.jobs[ownTests], manual, {}, isCancelled) ? ["success", "failure", "cancelled"] : ["skipped"]
    for (const result of results)
      judge(`by hand on ${ref}, tests ${result}, run cancelled ${isCancelled}`,
        runs(flux.jobs.publish, manual, { [ownTests]: result }, isCancelled),
        ref === "refs/heads/main" && result === "success" && !isCancelled)
  }
}
console.log([...refs].join(" and "))
console.log(cases)
console.log(broken.join("; ") || "none")
NODE
{ read -r refs && read -r cases && read -r broken; } < <(node "$WORK/gate.mjs" "$WORK/flux.json" "$WORK/main.json")
check "the tests and the publish job take the commit that started the run" '${{ github.sha }}' "${refs-}"
check "a run publishes if and only if it is on main and its tests passed, in all ${cases-0} ways it can go" \
  "none" "${broken-no answer}"

mkdir "$WORK/bin" "$WORK/runner"
jq -r '.jobs.publish.steps[] | select(.name == "Push artifact") | .run' "$WORK/flux.json" >"$WORK/step.sh"
# REGISTRY holds one file per tag with its digest, and one per digest with its revision.
cat >"$WORK/bin/flux" <<'STUB'
#!/usr/bin/env bash
set -euo pipefail
command="$1 $2" url="${3#oci://}"
shift 3
while [ $# -gt 0 ]; do
  case "$1" in
    --revision=*) revision="${1#*=}" ;;
    --filter-regex=*) filter="${1#*=}" ;;
    --tag) shift && tag="$1" ;;
  esac
  shift
done
echo "► logging in to registry with credentials" >&2
case "$command" in
  "push artifact")
    digests=("$REGISTRY"/digests/*)
    digest="$(printf '%064d' "${#digests[@]}")"
    echo "$revision" >"$REGISTRY/digests/$digest"
    echo "$digest" >"$REGISTRY/tags/${url##*:}"
    jq -n --arg repository "${url%:*}" --arg tag "${url##*:}" --arg digest "sha256:$digest" \
      '{url: "oci://\($repository)@\($digest)", repository: $repository, tag: $tag, digest: $digest}'
    ;;
  "list artifacts")
    [ -z "${LIST_FAILS:-}" ] || { echo "✗ listing tags failed: unexpected status code 502 Bad Gateway" >&2; exit 1; }
    printf 'ARTIFACT\tDIGEST\tSOURCE\tREVISION \n'
    for file in "$REGISTRY"/tags/*; do
      [[ "${file##*/}" =~ $filter ]] || continue
      digest="$(cat "$file")"
      printf '%s:%s\tsha256:%s\thttps://github.com/owner/repo\t%s\t\n' \
        "$url" "${file##*/}" "$digest" "$(cat "$REGISTRY/digests/$digest")"
    done
    ;;
  "tag artifact") echo "${url##*@sha256:}" >"$REGISTRY/tags/$tag" ;;
  *) exit 64 ;;
esac
STUB
chmod +x "$WORK/bin/flux"

export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_SYSTEM=/dev/null
export GIT_AUTHOR_NAME=test GIT_AUTHOR_EMAIL=test@example.com
export GIT_COMMITTER_NAME=test GIT_COMMITTER_EMAIL=test@example.com
REPO="$WORK/repo"
git init -q -b main "$REPO"
g() { git -C "$REPO" "$@"; }
g remote add origin https://github.com/owner/repo
g commit -q --allow-empty -m "first commit"
merge=("$(g rev-parse HEAD)")
for n in 1 2 3; do
  g checkout -q -b "change-$n"
  g commit -q --allow-empty -m "change $n"
  g checkout -q main
  g merge -q --no-ff -m "merge $n" "change-$n"
  merge+=("$(g rev-parse HEAD)")
done

# Runs the publish step for merge $1 with latest at commit $2, or with no latest when $2 is none.
# Prints the commit that latest then names and the commit that merge $1's own tag names.
publish() {
  local REGISTRY
  REGISTRY="$(mktemp -d "$WORK/registry.XXXXXXXX")"
  mkdir "$REGISTRY/tags" "$REGISTRY/digests"
  if [ "$2" != none ]; then
    echo before >"$REGISTRY/tags/latest"
    echo "main@sha1:$2" >"$REGISTRY/digests/before"
  fi
  g checkout -q --detach "${merge[$1]}"
  (cd "$REPO" && PATH="$WORK/bin:$PATH" REGISTRY="$REGISTRY" RUNNER_TEMP="$WORK/runner" \
    ARTIFACT=ghcr.io/owner/config CREDS=owner:token bash -e "$WORK/step.sh" >"$WORK/log" 2>&1) || printf 'failed '
  named_by "$REGISTRY" latest
  printf ' '
  named_by "$REGISTRY" "${merge[$1]:0:7}"
}
named_by() { # registry, tag
  local revision=none
  [ ! -f "$1/tags/$2" ] || revision="$(cat "$1/digests/$(cat "$1/tags/$2")")"
  printf '%s' "${revision#main@sha1:}"
}

# A turn depends only on its own commit and on what latest names, so every order of merges, late
# tests and restarts is made of these turns.
turns=0
broken=0
for head in 0 1 2 3; do
  for latest in none 0 1 2 3; do
    before=none newest="$head"
    if [ "$latest" != none ]; then
      before="${merge[$latest]}"
      ((latest <= head)) || newest="$latest"
    fi
    turns=$((turns + 1))
    actual="$(publish "$head" "$before")"
    [ "$actual" = "${merge[$newest]} ${merge[$head]}" ] || {
      broken=$((broken + 1))
      echo "      commit $head with latest at $latest: expected latest at $newest, got: $actual"
    }
  done
done
check "latest ends at the newer commit, and the run's commit gets its own tag, in all $turns turns" "0" "$broken"

unknown=0123456789012345678901234567890123456789
check "latest moves on from a commit that is not in the repository" \
  "${merge[1]} ${merge[1]}" "$(publish 1 "$unknown")"
check "a registry that cannot be read leaves latest alone and fails the job" \
  "failed ${merge[2]} ${merge[1]}" "$(LIST_FAILS=1 publish 1 "${merge[2]}")"

[ "$failures" -eq 0 ] || { echo "$failures failed"; exit 1; }
