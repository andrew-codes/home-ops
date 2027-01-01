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
# The publish step's own script runs on a real git history with merge commits. `flux` is a stub that
# keeps the registry in a folder and prints what flux 2.9.5 prints.
#
#   scripts/tests/flux-artifact.test.sh [workflows folder]
#
# Requires docker, git and jq.

set -uo pipefail

TESTS_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
WORKFLOWS="${1:-$TESTS_DIR/../../.github/workflows}"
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
read_yaml "$WORKFLOWS/flux-artifact.yml" >"$WORK/flux.json" || exit 1
read_yaml "$WORKFLOWS/commit-main.yml" >"$WORK/main.json" || exit 1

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

# Only GitHub evaluates the conditions as GitHub does, so these checks hold the order of the jobs and
# the words of each condition. Try a new condition on GitHub before you change its words here.
job() { # document, jq filter on its jobs
  jq -r "def list: if type == \"array\" then join(\" \") else . // \"none\" end; .jobs | $2" "$WORK/$1.json"
}
# A push that reaches the publish job counts as tested, so nothing else may bring one there.
check "a push reaches the workflow only through another workflow" "workflow_call workflow_dispatch" \
  "$(jq -r '.on | keys | join(" ")' "$WORK/flux.json")"
callers() { # Prints the file and the called path of each job that calls the workflow.
  local file
  for file in "$WORKFLOWS"/*.yml "$WORKFLOWS"/*.yaml; do
    grep -qs flux-artifact "$file" || continue
    read_yaml "$file" | jq -r --arg file "${file##*/}" \
      '.jobs[].uses // empty | select(test("/flux-artifact\\.yml(@|$)")) | "\($file) \(.)"' || echo "${file##*/} unreadable"
  done
}
check "the main build is the only workflow that calls it" "commit-main.yml ./.github/workflows/flux-artifact.yml" "$(callers)"
# Without an if of its own, a job waits for its needs to succeed.
check "the main build calls it only after its gate succeeded" "gate none" \
  "$(job main '.[] | select(.uses == "./.github/workflows/flux-artifact.yml") | "\(.needs | list) \(if has("if") then "if" else "none" end)"')"
check "the decision uses the pushed commit and the real decision script" \
  '${{ github.sha }} python3 scripts/bin/publish-tested.py ${{ steps.decide.outputs.skip }}' \
  "$(job main '.decide | "\(.steps[0].with.ref) \(.steps[1].run) \(.outputs.skip)"')"
check "tests are skipped only when the deciding job says so" \
  "decide needs.decide.outputs.skip != 'true'" "$(job main '.test | "\(.needs | list) \(.if)"')"
check "a reuse decision keeps only the checked reports" \
  "steps.decide.outputs.skip == 'true' actions/upload-artifact@v4 \${{ runner.temp }}/verified-coverage/reports" \
  "$(job main '.decide.steps[2] | "\(.if) \(.uses) \(.with.path)"')"
check "the report list is passed to Codecov without automatic search" \
  'tested-coverage ${{ steps.reports.outputs.files }} true ${{ github.sha }}' \
  "$(job main '.coverage.steps | "\(.[1].with.path) \(.[3].with.files) \(.[3].with.disable_search) \(.[3].with.override_commit)"')"
check "the gate waits for the decision and tests, even when either was skipped or failed" \
  "decide test always() && !cancelled()" "$(job main '.gate | "\(.needs | list) \(.if)"')"
check "the gate reads the results and decision output" \
  '${{ needs.decide.result }} ${{ needs.decide.outputs.skip }} ${{ needs.test.result }}' \
  "$(job main '.gate.steps[0].env | "\(.DECISION) \(.SKIP) \(.TEST)"')"
check "the gate step cannot be skipped or forgiven" "none none none" \
  "$(job main '.gate | "\(if has("continue-on-error") then "coe" else "none" end) \(.steps[0] | if has("if") then "if" else "none" end) \(.steps[0] | if has("continue-on-error") then "coe" else "none" end)"')"
gate_script="$(job main '.gate.steps[0].run')"
for decision in success failure cancelled skipped; do
  for result in success failure cancelled skipped; do
    for skip in true false empty; do
      actual=failure expected=failure
      [ "$skip" != empty ] || skip=''
      if DECISION="$decision" TEST="$result" SKIP="$skip" bash -eo pipefail -c "$gate_script"; then actual=success; fi
      case "$decision:$result:$skip" in success:success:* | success:skipped:true) expected=success ;; esac
      check "gate with decision=$decision test=$result skip=$skip" "$expected" "$actual"
    done
  done
done
check "a manual run starts all tests" "./.github/workflows/tests.yml github.event_name == 'workflow_dispatch'" \
  "$(job flux '.test | "\(.uses) \(.if)"')"
check "the publish job waits for the tests of a manual run" "test" "$(job flux '.publish.needs | list')"
check "the publish job runs on main, after its tests succeeded or for a push" \
  "!cancelled() && github.ref == 'refs/heads/main' && (needs.test.result == 'success' || github.event_name == 'push')" \
  "$(job flux '.publish.if')"
check "the tests and the publish job take the commit that started the run" \
  '${{ github.sha }} ${{ github.sha }} ${{ github.sha }}' \
  "$(job main '.test.with.ref') $(job flux '.test.with.ref, (.publish.steps[] | select(.uses // "" | startswith("actions/checkout@")) | .with.ref)' | paste -sd ' ' -)"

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
merge=("main@sha1:$(g rev-parse HEAD)")
for n in 1 2 3; do
  g checkout -q -b "change-$n"
  g commit -q --allow-empty -m "change $n"
  g checkout -q main
  g merge -q --no-ff -m "merge $n" "change-$n"
  merge+=("main@sha1:$(g rev-parse HEAD)")
done

# Runs the publish step for merge $1 with latest at revision $2, or with no latest when $2 is none.
# Prints the revision that latest then has and the one that merge $1's own tag has.
publish() {
  local REGISTRY
  REGISTRY="$(mktemp -d "$WORK/registry.XXXXXXXX")"
  mkdir "$REGISTRY/tags" "$REGISTRY/digests"
  if [ "$2" != none ]; then
    echo before >"$REGISTRY/tags/latest"
    echo "$2" >"$REGISTRY/digests/before"
  fi
  local commit="${merge[$1]#*:}"
  g checkout -q --detach "$commit"
  (cd "$REPO" && PATH="$WORK/bin:$PATH" REGISTRY="$REGISTRY" RUNNER_TEMP="$WORK/runner" \
    GITHUB_REF="${ref:-refs/heads/main}" \
    ARTIFACT=ghcr.io/owner/config CREDS=owner:token bash -e "$WORK/step.sh" >"$WORK/log" 2>&1) || printf 'failed '
  named_by "$REGISTRY" latest
  printf ' '
  named_by "$REGISTRY" "${commit:0:7}"
}
named_by() { # registry, tag
  if [ -f "$1/tags/$2" ]; then printf '%s' "$(cat "$1/digests/$(cat "$1/tags/$2")")"; else printf none; fi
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

check "latest moves on from a commit that is not in the repository" \
  "${merge[1]} ${merge[1]}" "$(publish 1 main@sha1:0123456789012345678901234567890123456789)"
check "a latest that names no commit stays, and the job fails" \
  "failed by-hand ${merge[1]}" "$(publish 1 by-hand)"
check "a latest whose revision only starts like a commit stays, and the job fails" \
  "failed ${merge[0]}beef ${merge[1]}" "$(publish 1 "${merge[0]}beef")"
check "a registry that cannot be read leaves latest alone and fails the job" \
  "failed ${merge[2]} ${merge[1]}" "$(LIST_FAILS=1 publish 1 "${merge[2]}")"
# GitHub ignores case when it compares strings, so the publish job starts for this branch.
check "a branch whose name differs from main only in case publishes nothing" \
  "failed ${merge[2]} none" "$(ref=refs/heads/Main publish 1 "${merge[2]}")"

[ "$failures" -eq 0 ] || { echo "$failures failed"; exit 1; }
