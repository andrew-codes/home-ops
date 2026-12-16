#!/usr/bin/env bash
#
# Prints the apps that the "Publish affected apps" workflow must publish from
# HEAD, separated by commas. Prints nothing when there are none.
#
# Every published app names the commit it was built from: an image in its
# org.opencontainers.image.revision label, a Gaming PC release in its tag. An app
# is published unless HEAD, or a merge after HEAD, has the app as it was in that
# commit:
#
# - Comparing with that commit, and not with the merge before HEAD, covers the
#   merges in between whose own run failed or is still going.
# - The merges after HEAD count because runs overlap. An older run that finishes
#   last must not replace what a newer one published or chose to keep.
#
# The answer holds only while nothing else publishes, so every workflow that
# publishes shares one concurrency group.
#
# Usage:
#
#   GITHUB_REPOSITORY=<owner>/<repo> GITHUB_USERNAME=<image owner> \
#     scripts/bin/unpublished-apps.sh <branch>
#
# Requires a full clone that has origin/<branch>, jq, yarn, docker signed in to
# ghcr.io and gh with read access to the repository.

set -euo pipefail

branch="${1:?Usage: unpublished-apps.sh <branch>}"
: "${GITHUB_REPOSITORY:?}" "${GITHUB_USERNAME:?}"

errors="$(mktemp)"
trap 'rm -f "$errors"' EXIT

image_commit() { # image name
  local image="ghcr.io/$GITHUB_USERNAME/$1:latest" config
  if config="$(docker buildx imagetools inspect "$image" --format '{{json .Image}}' 2>"$errors")"; then
    # A multi-platform image holds one config per platform.
    jq -r '[.. | objects | .["org.opencontainers.image.revision"] // empty] | first // empty' <<<"$config"
  elif ! grep -q "$image: not found" "$errors"; then
    # Reading "cannot tell" as "not published" could replace a newer image.
    cat "$errors" >&2
    return 1
  fi
}

release_commit() { # tag prefix, asset name
  # The Gaming PC installs the first release in this list that has the asset.
  # The commit comes from the tag's name because older tags can point at a
  # newer commit than their asset was built from.
  gh api "repos/$GITHUB_REPOSITORY/releases?per_page=100" |
    jq -r --arg prefix "$1" --arg asset "$2" '
      map(select(.tag_name | startswith($prefix))
        | select(any(.assets[]; .name == $asset and .state == "uploaded")))
      | first | .tag_name // empty | split("-") | last'
}

published_commit() { # app
  case "$1" in
    alexa) image_commit whisper ;;
    gaming-pc) release_commit update-gaming-pc- update-gaming-pc.zip ;;
    *) image_commit "$1" ;;
  esac
}

apps="$(yarn nx show projects --json --with-target publish | jq -r '.[]')"
newer="$(git rev-list --first-parent "HEAD..origin/$branch")"
unpublished=()

for app in $apps; do
  published="$(published_commit "$app")"
  if ! [[ "$published" =~ ^[0-9a-f]{7,40}$ ]] ||
    ! git merge-base --is-ancestor "$published" "origin/$branch" 2>/dev/null; then
    echo "$app: publish, what is published does not name a commit on $branch" >&2
    unpublished+=("$app")
    continue
  fi
  for commit in HEAD $newer; do
    changed="$(yarn nx show projects --json --affected --base="$published" --head="$commit")"
    if ! jq -e --arg app "$app" 'index($app)' <<<"$changed" >/dev/null; then
      echo "$app: skip, published from $published" >&2
      continue 2
    fi
  done
  echo "$app: publish, changed since $published" >&2
  unpublished+=("$app")
done

(IFS=, && echo "${unpublished[*]-}")
