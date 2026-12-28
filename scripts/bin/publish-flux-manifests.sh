#!/usr/bin/env bash
#
# Copies clusters/, infrastructure/ and deployments/ of the checked-out commit to a branch that holds
# nothing else. Flux clones that branch, so it never downloads .yarn/cache.
#
#   scripts/bin/publish-flux-manifests.sh [branch]        the branch defaults to flux-manifests
#
# The checked-out commit must hold everything main holds: main itself, or a commit on top of it.
set -euo pipefail
branch="${1:-flux-manifests}"
folders=(clusters infrastructure deployments)
cd "$(git rev-parse --show-toplevel)"
source_commit="$(git rev-parse HEAD)"

git fetch -q origin refs/heads/main
# An older commit, from a stale checkout or a late run, would take the cluster back.
if ! git merge-base --is-ancestor FETCH_HEAD "$source_commit"; then
  echo "$source_commit lacks commits that main holds, so $branch stays as it is" >&2
  exit 1
fi

entries="$(git ls-tree "$source_commit" "${folders[@]}")"
if [ "$(grep -c ' tree ' <<<"$entries")" != "${#folders[@]}" ]; then
  echo "$source_commit does not hold all of these folders: ${folders[*]}" >&2
  exit 1
fi
tree="$(git mktree <<<"$entries")"

parent=()
status=0
git ls-remote --exit-code origin "refs/heads/$branch" >/dev/null || status=$?
# ls-remote exits with 2 when the branch does not exist, and otherwise when it could not look.
if [ "$status" = 0 ]; then
  git fetch -q origin "refs/heads/$branch"
  tip="$(git rev-parse FETCH_HEAD)"
  # No new commit, so that Flux downloads only when the manifests change.
  if [ "$(git rev-parse "$tip^{tree}")" = "$tree" ]; then
    echo "$branch already holds the manifests of $source_commit"
    exit 0
  fi
  parent=(-p "$tip")
elif [ "$status" != 2 ]; then
  exit "$status"
fi

commit="$(git commit-tree "$tree" "${parent[@]}" \
  -m "$(git log -1 --format=%s "$source_commit")" \
  -m "Source-Commit: $source_commit")"
# Never forced: when another run moved the branch after the fetch above, this push fails.
git push -q origin "$commit:refs/heads/$branch"
echo "$branch is now $commit, the manifests of $source_commit"
