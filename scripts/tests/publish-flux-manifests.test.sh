#!/usr/bin/env bash
#
# Tests scripts/bin/publish-flux-manifests.sh, which writes the branch that Flux clones to configure the
# cluster. It checks three rules, asked for in December 2026 when Flux moved to that branch:
#
#   The branch's three folders equal those of the commit that its newest commit names: main's, or one on
#   top of it.
#
#   The branch holds nothing else.
#
#   The branch never moves to an older commit.
#
# Bounded check: the script depends only on main's head and on the branch's newest commit, so this runs
# every checkout of main from every such pair that any order of merges and runs can reach, over the
# five-commit history below. It then repeats each publishing run with a second run landing before each of
# its reads and writes of the remote, in both orders: a second run of the same or a newer main, and a
# second run of an older main that was checked before main moved on. A second run of a newer main that finds nothing to publish
# and ends between this run's check of main and its write leaves this run's older manifests on the
# branch, and the check accepts that. The README keeps a by-hand run and the workflow from overlapping.
#
#   scripts/tests/publish-flux-manifests.test.sh [script]
#
# Requires git.

set -uo pipefail

TESTS_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SCRIPT="$(cd "$(dirname "${1:-$TESTS_DIR/../bin/publish-flux-manifests.sh}")" && pwd)/$(basename "${1:-publish-flux-manifests.sh}")"
. "$TESTS_DIR/../../packages/test-leftovers/leftovers.sh"
WORK="$(mktemp -d "$TMPDIR/tmp.XXXXXXXX")"

export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_SYSTEM=/dev/null
export GIT_AUTHOR_NAME=test GIT_AUTHOR_EMAIL=test@example.com
export GIT_COMMITTER_NAME=test GIT_COMMITTER_EMAIL=test@example.com

failures=0
check() { # name, expected, actual
  [ "$2" = "$3" ] && return
  echo "FAIL  $1"
  echo "      expected: $2"
  echo "      actual:   $3"
  failures=$((failures + 1))
}

ORIGIN="$WORK/origin.git"
git init -q --bare -b main "$ORIGIN"
git clone -q "$ORIGIN" "$WORK/a" 2>/dev/null
git -C "$WORK/a" checkout -q -b main
a() { git -C "$WORK/a" "$@"; }

write() { # file, text
  mkdir -p "$(dirname "$WORK/a/$1")"
  echo "$2" >"$WORK/a/$1"
}
record() { # message
  a add -A
  a commit -q -m "$1"
  commits+=("$(a rev-parse HEAD)")
}
commits=()
write clusters/production/apps.yaml first
write infrastructure/base/app.yaml first
write deployments/base/app.yaml first
write .yarn/cache/package.zip first
write README.md first
record "first"
write clusters/production/apps.yaml second
record "change a cluster"
write .yarn/cache/package.zip second
record "change only the package cache"
a checkout -q -b side
write infrastructure/base/app.yaml second
a commit -q -am "change infrastructure"
a checkout -q main
a merge -q --no-ff -m "merge the infrastructure change" side
commits+=("$(a rev-parse HEAD)")
write infrastructure/base/app.yaml first
record "revert the infrastructure change"
# Which of the commits above hold the same three folders.
manifests=(0 1 1 2 1)
last=$((${#commits[@]} - 1))
a push -q origin main
git clone -q "$ORIGIN" "$WORK/b"

main_at() { git -C "$ORIGIN" update-ref refs/heads/main "${commits[$1]}"; }
tip() { git -C "$ORIGIN" rev-parse -q --verify refs/heads/flux-manifests || echo none; }
branch_at() { # commit of the branch, or none
  if [ "$1" = none ]; then
    git -C "$ORIGIN" update-ref -d refs/heads/flux-manifests
  else
    git -C "$ORIGIN" update-ref refs/heads/flux-manifests "$1"
  fi
}
run() { # clone, commit to check out; prints ok or refused
  git -C "$WORK/$1" checkout -q --detach "$2"
  if (cd "$WORK/$1" && "$SCRIPT") >"$WORK/$1.out" 2>&1; then echo ok; else echo refused; fi
}
named() { git -C "$ORIGIN" log -1 --format='%(trailers:key=Source-Commit,valueonly)' "$1" | head -1; }
# The branch's tip holds the three folders of commit $2 of main, and nothing else.
holds() { # case, index
  local folder
  check "$1: the branch names commit $2" "${commits[$2]}" "$(named "$(tip)")"
  check "$1: the branch holds only the three folders" "clusters deployments infrastructure" \
    "$(git -C "$ORIGIN" ls-tree --name-only "$(tip)" | paste -sd ' ' -)"
  for folder in clusters deployments infrastructure; do
    check "$1: $folder is that of commit $2" "$(git -C "$ORIGIN" rev-parse "${commits[$2]}:$folder")" \
      "$(git -C "$ORIGIN" rev-parse "$(tip):$folder")"
  done
}
# The commit the branch names after a run of main's head $1, when it named $2 (none for no branch).
after() {
  if [ "$2" = none ] || [ "${manifests[$1]}" != "${manifests[$2]}" ]; then echo "$1"; else echo "$2"; fi
}

# States are "head named tip": main's head, the commit the branch names and the branch's commit.
states=("0 none none")
declare -A seen=(["0 none"]=1)
reach() { # head, named, tip
  [ -n "${seen["$1 $2"]:-}" ] && return
  seen["$1 $2"]=1
  states+=("$1 $2 $3")
}
runs=0
for ((s = 0; s < ${#states[@]}; s++)); do
  read -r head name commit <<<"${states[s]}"
  [ "$head" = "$last" ] || reach $((head + 1)) "$name" "$commit"
  for ((i = 0; i <= head; i++)); do
    main_at "$head"
    branch_at "$commit"
    case="main at $head, branch naming $name, run of $i"
    outcome="$(run a "${commits[i]}")"
    runs=$((runs + 1))
    if [ "$i" != "$head" ]; then
      check "$case: an older commit publishes nothing" "refused $commit" "$outcome $(tip)"
      continue
    fi
    next="$(after "$i" "$name")"
    check "$case: exit" ok "$outcome"
    holds "$case" "$next"
    if [ "$next" = "$name" ]; then
      check "$case: unchanged manifests add no commit" "$commit" "$(tip)"
    elif [ "$commit" != none ]; then
      check "$case: the new commit follows the old one" "$commit" "$(git -C "$ORIGIN" rev-parse "$(tip)^")"
    fi
    reach "$head" "$next" "$(tip)"
  done
done

# This git runs the second run once, before the given command of this run that reads or writes the remote.
# PLAN holds that command's number, main's head during the second run, the commit it checks out and
# main's head afterwards. A commit of - runs no second run and only moves main.
export REAL_GIT="$(command -v git)" HOOK_PLAN="$WORK/plan" ORIGIN SCRIPT OTHER="$WORK/b"
mkdir "$WORK/bin"
cat >"$WORK/bin/git" <<'STUB'
#!/usr/bin/env bash
case "$1" in ls-remote | fetch | push)
  if [ -f "$HOOK_PLAN" ]; then
    read -r at during commit after <"$HOOK_PLAN"
    echo >>"$HOOK_PLAN.commands"
    if [ "$(wc -l <"$HOOK_PLAN.commands")" -eq "$at" ]; then
      rm "$HOOK_PLAN"
      "$REAL_GIT" -C "$ORIGIN" update-ref refs/heads/main "$during"
      if [ "$commit" != - ]; then
        "$REAL_GIT" -C "$OTHER" checkout -q --detach "$commit"
        # Its own time, or two runs of one commit within a second would make the identical commit.
        (cd "$OTHER" && GIT_COMMITTER_DATE="@0 +0000" "$SCRIPT") >"$OTHER.out" 2>&1
      fi
      "$REAL_GIT" -C "$ORIGIN" update-ref refs/heads/main "$after"
      echo ran >"$HOOK_PLAN.ran"
    fi
  fi
  ;;
esac
exec "$REAL_GIT" "$@"
STUB
chmod +x "$WORK/bin/git"
PATH="$WORK/bin:$PATH"

races=0
# Runs commit $1 with main at $1, and a second run of commit $4 with main at $3 before command $2, after
# which main is at $5. Sets outcome, and returns false when this run ended before it reached that command.
overlap() { # head, command, main during, second run, main after
  main_at "$1"
  branch_at "$commit"
  rm -f "$HOOK_PLAN.ran" "$HOOK_PLAN.commands"
  echo "$2 ${commits[$3]} ${commits[$4]} ${commits[$5]}" >"$HOOK_PLAN"
  outcome="$(run a "${commits[$1]}")"
  rm -f "$HOOK_PLAN"
  [ -f "$HOOK_PLAN.ran" ] || return 1
  races=$((races + 1))
}
for state in "${states[@]}"; do
  read -r head name commit <<<"$state"

  # The second run is of the same or a newer main. Only a run that publishes can take the branch back.
  if [ "$(after "$head" "$name")" != "$name" ]; then
    for ((then = head; then <= last; then++)); do
      at=1
      while overlap "$head" "$at" "$then" "$then" "$then"; do
        case="main at $head, branch naming $name, run of $head, run of $then before command $at"
        other="$(after "$then" "$name")"
        if [ "$other" != "$name" ]; then
          holds "$case" "$other"
          if [ "$then" = "$head" ]; then
            check "$case: exit" ok "$outcome"
          else
            check "$case: the overtaken run fails" refused "$outcome"
          fi
        elif [ "$outcome" = ok ]; then
          holds "$case" "$head"
        else
          check "$case: a refused run writes nothing" "$commit" "$(tip)"
        fi
        at=$((at + 1))
      done
      check "main at $head, run of $head, run of $then: the second run had its turn" true \
        "$([ "$at" -gt 1 ] && echo true)"
    done
  fi

  # The second run is of an older main, no older than what the branch names, checked before main moved on.
  for ((i = 0; i < head; i++)); do
    [ "$name" = none ] || [ "$i" -ge "$name" ] || continue
    [ "$(after "$i" "$name")" != "$name" ] || continue
    at=1
    while overlap "$head" "$at" "$i" "$i" "$head"; do
      case="main at $head, branch naming $name, run of $head, older run of $i before command $at"
      check "$case: exit" ok "$outcome"
      for folder in clusters deployments infrastructure; do
        check "$case: $folder is that of main" "$(git -C "$ORIGIN" rev-parse "${commits[head]}:$folder")" \
          "$(git -C "$ORIGIN" rev-parse "$(tip):$folder")"
      done
      at=$((at + 1))
    done
  done
done

# A by-hand run takes its turn while the workflow is disabled, so no workflow run starts when main reverts
# to what the branch holds before the by-hand run writes (its 4th remote command, the push). The workflow
# run made after it is enabled again puts main's manifests back. Commits 2, 3 and 4 hold manifests A, B, A.
main_at 2
branch_at none
check "by-hand handoff: A publishes" ok "$(run a "${commits[2]}")"
main_at 3
rm -f "$HOOK_PLAN.ran" "$HOOK_PLAN.commands"
echo "4 ${commits[4]} - ${commits[4]}" >"$HOOK_PLAN"
check "by-hand handoff: the by-hand run publishes B" ok "$(run a "${commits[3]}")"
check "by-hand handoff: main reverted before it wrote" ran "$(cat "$HOOK_PLAN.ran" 2>/dev/null)"
check "by-hand handoff: the enabled workflow publishes" ok "$(run b "${commits[4]}")"
holds "by-hand handoff: A is back" 4

# A push that the server refuses while the branch stays put ends the run.
main_at 1
branch_at none
printf '#!/bin/sh\nexit 1\n' >"$ORIGIN/hooks/pre-receive"
chmod +x "$ORIGIN/hooks/pre-receive"
check "a refused push fails the run" "refused none" "$(run a "${commits[1]}") $(tip)"
rm "$ORIGIN/hooks/pre-receive"

# The branch is published from a pull request's commit before the merge, on top of main.
main_at 1
branch_at none
a checkout -q --detach "${commits[1]}"
write clusters/production/apps.yaml proposed
a commit -q -am "proposed"
proposed="$(a rev-parse HEAD)"
check "a commit on top of main publishes" ok "$(run a "$proposed")"
check "a commit on top of main is the one named" "$proposed" "$(named "$(tip)")"
main_at 3
published="$(tip)"
check "a commit on top of an older main publishes nothing" "refused $published" "$(run a "$proposed") $(tip)"
check "main publishes over a commit that was never merged" ok "$(run a "${commits[3]}")"
holds "after the merge" 3

# Flux's bootstrap command can commit to the branch it clones.
git -C "$WORK/b" fetch -q origin flux-manifests
git -C "$WORK/b" checkout -q --detach FETCH_HEAD
echo extra >"$WORK/b/extra.yaml"
git -C "$WORK/b" add extra.yaml
git -C "$WORK/b" commit -q -m "extra"
git -C "$WORK/b" push -q origin HEAD:flux-manifests
main_at 4
check "a run restores a branch that something else wrote" ok "$(run a "${commits[4]}")"
holds "after a foreign commit" 4

echo "${#states[@]} states, $runs runs, $races overlapping runs, $failures failures"
[ "$failures" = 0 ]
