#!/usr/bin/env bash
#
# Prints the commit that the "Publish affected apps" workflow compares HEAD
# with to choose which apps to publish: the newest commit on the branch whose
# run of that workflow passed.
#
# - HEAD~ is not enough. Tests take long enough for merges to overlap, so an
#   earlier merge may still be unpublished, or its run may have failed.
# - When a newer commit is already published, this prints HEAD. Nothing is
#   selected, so an older run that finishes last cannot replace newer images.
# - When no run has passed, this prints the first commit, which selects every
#   app.
#
# The answer holds only while no other publish job runs, so the workflow runs
# them one at a time.
#
# Usage:
#
#   scripts/bin/publish-base.sh <branch>
#
# Requires gh with read access to Actions, and a full clone that has
# origin/<branch>.

set -euo pipefail

branch="${1:?Usage: publish-base.sh <branch>}"

published="$(gh run list --workflow commit-main.yml --branch "$branch" --limit 100 \
  --json conclusion,headSha --jq '.[] | select(.conclusion == "success") | .headSha')"

# The newest commit comes from the branch history. Runs are listed by start
# time, which need not match merge order when two merges land together.
history="$(git rev-list --first-parent "origin/$branch")"
newest="$(grep --max-count=1 --fixed-strings --line-regexp "$published" <<<"$history" ||
  git rev-list --max-parents=0 HEAD | tail -n 1)"

git merge-base HEAD "$newest"
