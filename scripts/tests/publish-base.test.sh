#!/usr/bin/env bash
#
# Tests scripts/bin/publish-base.sh, which decides what a merge to main
# publishes. It guards one rule, asked for after a merge on 2026-12-15 was
# never published because another one landed while its tests ran:
#
#   Once a main build passes, every app is at least as new as the latest change
#   made to it up to that merge, whatever order the tests and publishes of
#   other merges end in.
#
# The script runs against a real git history with merge commits. `gh` is a stub
# that serves the runs a case names and applies the script's own --jq filter
# with a real `jq`.
#
#   scripts/tests/publish-base.test.sh
#
# Requires git and jq.

set -uo pipefail

TESTS_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SCRIPT="$TESTS_DIR/../bin/publish-base.sh"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

command -v jq >/dev/null 2>&1 || { echo "FAIL  jq is required"; exit 1; }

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

mkdir -p "$WORK/bin"
cat >"$WORK/bin/gh" <<'STUB'
#!/usr/bin/env bash
[ -z "${GH_FAILS:-}" ] || { echo "HTTP 502" >&2; exit 1; }
while [ "$#" -gt 0 ]; do
  [ "$1" = "--jq" ] && filter="$2"
  shift
done
jq -r "$filter" "$GH_RUNS"
STUB
chmod +x "$WORK/bin/gh"

export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_SYSTEM=/dev/null
export GIT_AUTHOR_NAME=test GIT_AUTHOR_EMAIL=test@example.com
export GIT_COMMITTER_NAME=test GIT_COMMITTER_EMAIL=test@example.com
REPO="$WORK/repo"
git init -q -b main "$REPO"
g() { git -C "$REPO" "$@"; }

# merge[0] is the first commit, merge[1..3] are three merges in the order they
# landed.
g commit -q --allow-empty -m "first commit"
merge=("$(g rev-parse HEAD)")
for n in 1 2 3; do
  g checkout -q -b "change-$n"
  g commit -q --allow-empty -m "change $n"
  g checkout -q main
  g merge -q --no-ff -m "merge $n" "change-$n"
  merge+=("$(g rev-parse HEAD)")
done

# Prints which merge the script compares merge $1 with, while main is at merge
# $2 and the merges listed in $3 have a passed run. The run of merge $1 itself
# is still going, and every other landed merge has a failed one.
base_of() {
  local head="$1" landed="$2" passed=" $3 " n conclusion base
  local runs="$WORK/runs.json"
  # The three merges landed together, so their runs are listed the wrong way round.
  for n in 1 2 3 0; do
    ((n <= landed)) || continue
    conclusion="failure"
    [[ "$passed" == *" $n "* ]] && conclusion="success"
    [ "$n" = "$head" ] && conclusion=""
    printf '{"headSha":"%s","conclusion":"%s"}\n' "${merge[$n]}" "$conclusion"
  done | jq -s . >"$runs"
  g update-ref refs/remotes/origin/main "${merge[$landed]}"
  g checkout -q --detach "${merge[$head]}"
  base="$(cd "$REPO" && PATH="$WORK/bin:$PATH" GH_RUNS="$runs" "$SCRIPT" main)" || { echo "error"; return; }
  for n in 0 1 2 3; do
    [ "${merge[$n]}" = "$base" ] && { echo "$n"; return; }
  done
  echo "unknown commit $base"
}

check "a merge that lands during the tests does not hide this merge's change" \
  "0" "$(base_of 1 2 "0")"
check "a merge still unpublished is covered by the next one to finish" \
  "0" "$(base_of 2 2 "0")"
check "an older run that finishes last selects nothing" \
  "1" "$(base_of 1 2 "0 2")"

check "a run list that cannot be read stops the publish" \
  "error" "$(GH_FAILS=1 base_of 2 2 "0" 2>/dev/null)"

# Every order in which three merges can take their publish turn, with each run
# passing, failing before it pushes or failing after it pushes, for every
# choice of merges that change the app.
order_failures=0
orders=0
for order in "1 2 3" "1 3 2" "2 1 3" "2 3 1" "3 1 2" "3 2 1"; do
  for results in {pass,fail,partial}\ {pass,fail,partial}\ {pass,fail,partial}; do
    for changes in {0,1}\ {0,1}\ {0,1}; do
      for landing in "as late as possible" "all before the first publish"; do
        read -r -a result <<<"- $results"
        read -r -a changed <<<"0 $changes"
        orders=$((orders + 1))
        has_passed=(0 0 0 0) image=0 landed=0 newest_passed=0
        for head in $order; do
          ((head > landed)) && landed=$head
          [ "$landing" = "as late as possible" ] || landed=3
          if [ "${result[$head]}" != fail ]; then
            passed=""
            for n in 1 2 3; do
              ((has_passed[n])) && passed+=" $n"
            done
            # The same turn comes back in many orders, so each is asked once.
            turn="base_${head}_${landed}_${passed// /_}"
            [ -n "${!turn:-}" ] || printf -v "$turn" '%s' "$(base_of "$head" "$landed" "$passed")"
            base="${!turn}"
            [[ "$base" =~ ^[0-3]$ ]] || { check "$turn" "a merge" "$base"; exit 1; }
            for ((n = base + 1; n <= head; n++)); do
              ((changed[n])) && image=$head
            done
          fi
          if [ "${result[$head]}" = pass ]; then
            has_passed[head]=1
            ((head > newest_passed)) && newest_passed=$head
          fi
          for ((n = 1; n <= newest_passed; n++)); do
            if ((changed[n] && image < n)); then
              order_failures=$((order_failures + 1))
              ((order_failures > 3)) ||
                echo "      order $order, results $results, changes $changes: app is from merge $image after merge $newest_passed passed, but merge $n changed it"
              break
            fi
          done
        done
      done
    done
  done
done
check "published apps are never older than a passed merge, in all $orders orders" "0" "$order_failures"

[ "$failures" -eq 0 ] || { echo "$failures failed"; exit 1; }
