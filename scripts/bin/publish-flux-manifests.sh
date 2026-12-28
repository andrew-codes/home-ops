#!/usr/bin/env bash
#
# Copies clusters/, infrastructure/ and deployments/ of the checked-out commit to a branch that holds
# nothing else. Flux clones that branch, so it never downloads .yarn/cache.
#
#   scripts/bin/publish-flux-manifests.sh [branch]        the branch defaults to flux-manifests
#
# The checked-out commit must hold everything main holds: main itself, or a commit on top of it.
# Run it by hand only while the workflow is disabled and idle (README, "flux-manifests branch"): a
# workflow run with nothing to publish does not stop an older run in progress from pushing.
set -euo pipefail
branch="${1:-flux-manifests}"
folders=(clusters infrastructure deployments)
cd "$(git rev-parse --show-toplevel)"
source_commit="$(git rev-parse HEAD)"

entries="$(git ls-tree "$source_commit" "${folders[@]}")"
if [ "$(grep -c ' tree ' <<<"$entries")" != "${#folders[@]}" ]; then
  echo "$source_commit does not hold all of these folders: ${folders[*]}" >&2
  exit 1
fi
tree="$(git mktree <<<"$entries")"

# Prints the branch's commit, or nothing when there is no such branch.
remote_tip() { git ls-remote origin "refs/heads/$branch" | cut -f1; }

while :; do
  # The branch is read before main. A run that published a newer main before this read is then seen in
  # main below, and one that publishes after it moves the branch, which refuses this run's push.
  tip="$(remote_tip)"
  [ -z "$tip" ] || git fetch -q origin "refs/heads/$branch"

  git fetch -q origin refs/heads/main
  # An older commit, from a stale checkout or a late run, would take the cluster back.
  if ! git merge-base --is-ancestor FETCH_HEAD "$source_commit"; then
    echo "$source_commit lacks commits that main holds, so $branch stays as it is" >&2
    exit 1
  fi

  parent=()
  if [ -n "$tip" ]; then
    # No new commit, so that Flux downloads only when the manifests change.
    if [ "$(git rev-parse "$tip^{tree}")" = "$tree" ]; then
      now="$(remote_tip)"
      [ "$now" = "$tip" ] || continue
      echo "$branch already holds the manifests of $source_commit"
      exit 0
    fi
    parent=(-p "$tip")
  fi

  commit="$(git commit-tree "$tree" "${parent[@]}" \
    -m "$(git log -1 --format=%s "$source_commit")" \
    -m "Source-Commit: $source_commit")"
  # Never forced.
  if git push -q origin "$commit:refs/heads/$branch"; then
    echo "$branch is now $commit, the manifests of $source_commit"
    exit 0
  fi
  # Only a branch that moved is worth another try: any other refusal would come again.
  now="$(remote_tip)"
  [ "$now" != "$tip" ] || exit 1
done
