#!/usr/bin/env bash
#
# Tests scripts/bin/unpublished-apps.sh, which decides what a merge to main
# publishes. It guards two rules, asked for after a merge on 2026-12-15 was
# never published because another one landed while its tests ran:
#
#   Once the main build of a merge passes, every app is published as that merge
#   or a later one has it.
#
#   An app published from one merge is never replaced from an older one.
#
# The script runs against a real git history with merge commits. `docker` and
# `gh` are stubs that serve what a case has published, in the shape the real
# commands print. `yarn` is a stub for nx that names the apps whose files changed
# between the two commits it is given, compared from where they part, as nx does.
#
#   scripts/tests/unpublished-apps.test.sh
#
# Requires git and jq.

set -uo pipefail

TESTS_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SCRIPT="$TESTS_DIR/../bin/unpublished-apps.sh"
. "$TESTS_DIR/../../packages/test-leftovers/leftovers.sh"
WORK="$(mktemp -d "$TMPDIR/tmp.XXXXXXXX")"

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
cat >"$WORK/bin/yarn" <<'STUB'
#!/usr/bin/env bash
exec 3>&1
base="" head=""
for arg in "$@"; do
  case "$arg" in
    --base=*) base="${arg#*=}" ;;
    --head=*) head="${arg#*=}" ;;
  esac
done
if [ -n "$base" ]; then
  [ -z "${NX_GARBLED:-}" ] || echo "NX  a line that is not JSON" >&3
  git diff --name-only "$base...$head" | cut -d/ -f2 | sort -u
else
  tr ' ' '\n' <<<"$APPS"
fi | jq -R . | jq -s .
STUB
# IMAGES holds one file per published image, named after it, with the commit in
# its label, or empty when it has no such label.
cat >"$WORK/bin/docker" <<'STUB'
#!/usr/bin/env bash
image="$4"
[ -z "${REGISTRY_FAILS:-}" ] ||
  { echo "ERROR: unexpected status from HEAD request to https://ghcr.io/v2/: 502 Bad Gateway" >&2; exit 1; }
name="${image#ghcr.io/owner/}"
[ -f "$IMAGES/${name%:latest}" ] || { echo "ERROR: $image: not found" >&2; exit 1; }
jq -n --arg commit "$(cat "$IMAGES/${name%:latest}")" '{
  architecture: "amd64", os: "linux",
  config: {Labels: ({"org.opencontainers.image.source": "https://github.com/owner/repo"}
    + if $commit == "" then {} else {"org.opencontainers.image.revision": $commit} end)},
  history: [{created_by: "CMD [\"/bin/sh\"]", empty_layer: true}]
}'
STUB
cat >"$WORK/bin/gh" <<'STUB'
#!/usr/bin/env bash
cat "$RELEASES"
STUB
chmod +x "$WORK/bin/"*

export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_SYSTEM=/dev/null
export GIT_AUTHOR_NAME=test GIT_AUTHOR_EMAIL=test@example.com
export GIT_COMMITTER_NAME=test GIT_COMMITTER_EMAIL=test@example.com
REPO="$WORK/repo"
IMAGES="$WORK/images"
RELEASES="$WORK/releases.json"
mkdir "$IMAGES"
echo '[]' >"$RELEASES"
git init -q -b main "$REPO"
g() { git -C "$REPO" "$@"; }

# Each app is named after what its file holds at the first commit and after each
# of three merges: merge 1 changes app-ABAA and merge 2 reverts it. These are
# all the ways four commits can agree and differ.
histories=(AAAA AAAB AABA AABB AABC ABAA ABAB ABAC ABBA ABBB ABBC ABCA ABCB ABCC ABCD)
write_apps() { # merge
  local history
  for history in "${histories[@]}"; do
    mkdir -p "$REPO/apps/app-$history"
    echo "${history:$1:1}" >"$REPO/apps/app-$history/Dockerfile"
  done
  g add -A
}
write_apps 0
g commit -q -m "first commit"
merge=("$(g rev-parse HEAD)")
for n in 1 2 3; do
  g checkout -q -b "change-$n"
  write_apps "$n"
  g commit -q -m "change $n"
  g checkout -q main
  g merge -q --no-ff -m "merge $n" "change-$n"
  merge+=("$(g rev-parse HEAD)")
done

# Prints what the run of merge $1 publishes, out of the apps in $3, while main is
# at merge $2.
published_by() {
  g update-ref refs/remotes/origin/main "${merge[$2]}"
  g checkout -q --detach "${merge[$1]}"
  (cd "$REPO" && PATH="$WORK/bin:$PATH" APPS="$3" IMAGES="$IMAGES" RELEASES="$RELEASES" \
    GITHUB_REPOSITORY=owner/repo GITHUB_USERNAME=owner "$SCRIPT" main 2>"$WORK/log") || echo "error"
}

echo "${merge[0]}" >"$IMAGES/app-ABBB"
check "a merge that lands during the tests does not hide this merge's change" \
  "app-ABBB" "$(published_by 1 2 app-ABBB)"

echo "${merge[1]}" >"$IMAGES/app-ABAA"
check "a revert replaces the image that a failed run left behind" \
  "app-ABAA" "$(published_by 2 2 app-ABAA)"

echo "${merge[0]}" >"$IMAGES/app-ABAA"
check "a restarted run does not bring back a change that a later merge reverted" \
  "" "$(published_by 1 2 app-ABAA)"

: >"$IMAGES/app-AAAA"
check "an image that names no commit is published again" \
  "app-AAAA" "$(published_by 3 3 app-AAAA)"
echo "0123456789012345678901234567890123456789" >"$IMAGES/app-AAAA"
check "an image that names a commit from another repository is published again" \
  "app-AAAA" "$(published_by 3 3 app-AAAA)"
g checkout -q -b side "${merge[2]}"
echo side >"$REPO/apps/app-AAAA/Dockerfile"
g commit -q -a -m "never merged"
g rev-parse HEAD >"$IMAGES/app-AAAA"
check "an image that names a commit that is not on main is published again" \
  "app-AAAA" "$(published_by 3 3 app-AAAA)"
check "a registry that cannot be read stops the publish" \
  "error" "$(REGISTRY_FAILS=1 published_by 3 3 app-AAAA)"

echo "${merge[0]}" >"$IMAGES/app-ABBB"
check "an answer from nx that cannot be read stops the publish" \
  "error" "$(NX_GARBLED=1 published_by 1 1 app-ABBB)"

echo "${merge[3]}" >"$IMAGES/whisper"
check "the alexa app is published as the whisper image" \
  "" "$(published_by 3 3 alexa)"

release() { # merge, asset
  printf '{"tag_name":"update-gaming-pc-20261215-154623-%s","assets":[{"name":"%s","state":"uploaded"}]}' \
    "${merge[$1]:0:7}" "$2"
}
echo "[$(release 3 update-gaming-pc.zip)]" >"$RELEASES"
check "a Gaming PC release names its commit in its tag" \
  "" "$(published_by 3 3 gaming-pc)"
echo "[$(release 3 other.zip)]" >"$RELEASES"
check "a Gaming PC release without its zip is not published" \
  "gaming-pc" "$(published_by 3 3 gaming-pc)"

# Every publish turn that three merges can come to. A turn depends only on the
# merge that takes it, the newest merge on main and the merge an app is published
# from, so each such turn is checked from every state that keeps the first rule.
# When no turn breaks a rule from there, no order of merges, failures, restarts
# and publishes does.

# Succeeds when an app with history $1, published from merge $2, is as merge $3
# or a later one up to merge $4 has it.
is_current() {
  local n
  [ "$2" != none ] || return 1
  for ((n = $3; n <= $4; n++)); do
    [ "${1:$2:1}" != "${1:$n:1}" ] || return 0
  done
  return 1
}
turns=0
broken=0
broke() {
  broken=$((broken + 1))
  ((broken > 5)) ||
    echo "      app-$history, published from merge $from: the run of merge $head, with main at merge $newest, $1"
}
all_apps="${histories[*]/#/app-}"
for head in 1 2 3; do
  for ((newest = head; newest <= 3; newest++)); do
    for from in none 0 1 2 3; do
      [ "$from" = none ] || ((from <= newest)) || continue
      for app in $all_apps; do
        if [ "$from" = none ]; then rm -f "$IMAGES/$app"; else echo "${merge[$from]}" >"$IMAGES/$app"; fi
      done
      result="$(published_by "$head" "$newest" "$all_apps")"
      [ "$result" != error ] || { check "the run of merge $head" "a list of apps" "$(cat "$WORK/log")"; exit 1; }
      for history in "${histories[@]}"; do
        now="$from"
        if [[ ",$result," == *",app-$history,"* ]]; then
          now="$head"
          if [ "$from" != none ]; then
            ((head > from)) || broke "replaced it from an older merge"
            [ "${history:$from:1}" != "${history:$head:1}" ] || broke "published it again unchanged"
          fi
        fi
        # passed is the newest merge whose main build passed before this turn, 0
        # for none. The turn can end with the app published and the build failed.
        for ((passed = 0; passed <= newest; passed++)); do
          ((passed == 0)) || is_current "$history" "$from" "$passed" "$newest" || continue
          turns=$((turns + 1))
          ((passed == 0)) || is_current "$history" "$now" "$passed" "$newest" ||
            broke "undid merge $passed, whose build had passed"
          is_current "$history" "$now" "$((head > passed ? head : passed))" "$newest" ||
            broke "passed, but left it behind merge $((head > passed ? head : passed))"
        done
      done
    done
  done
done
check "no publish turn breaks a rule, in all $turns turns" "0" "$broken"

[ "$failures" -eq 0 ] || { echo "$failures failed"; exit 1; }
