#!/usr/bin/env bash
#
# Replaces the Control4 license service's owner page password. Run it from a
# checkout of this repository, at the tip of the branch it pushes to:
#
#   ROTATE_BRANCH=inf/example scripts/bin/rotate-control4-owner-password.sh
#
# What it does, in order:
#   1. Checks that the working tree is clean and that HEAD is the tip of
#      $BRANCH on $REMOTE, so the commit it makes is a fast-forward.
#   2. Writes a new random password into the owner-password field of the
#      control4-licenses item in the vault. The item goes to op on stdin as JSON,
#      so no value is in op's arguments or in this shell.
#   3. Runs the nx seal generator, which re-seals every secret and so changes
#      every sealed file.
#   4. Restores every file the generator changed except the Control4 sealed file,
#      and puts back the old ciphertext of every other value in that file. Only
#      the new owner-password ciphertext is kept.
#   5. Sets the pod template's digest of the new ciphertext in the deployment,
#      so the merge restarts the pod, then commits the two files and pushes them
#      to $BRANCH.
#
# The password is never printed, passed as an argument or written to a file.
# op's own output goes to /dev/null. If the command fails after step 2, the
# vault holds the new password and the sealed file still holds the old one:
# run the command again, which writes and seals a new password.
#
# Environment:
#   ROTATE_BRANCH  branch to push the sealed file to, required. Create it from
#                  main and push it first, then open a pull request from it.
#   OP_VAULT       vault of the item, default home-ops
#   ROTATE_REMOTE  git remote to fetch from and push to, default origin

set -euo pipefail

ITEM="control4-licenses"
FIELD="owner-password"
SEALED="infrastructure/production/secrets/control4-licenses-sealed.yaml"
DEPLOYMENT="deployments/production/control4-licenses/deployment.yaml"
ANNOTATION="checksum/owner-password"
REMOTE="${ROTATE_REMOTE:-origin}"
BRANCH="${ROTATE_BRANCH:?set ROTATE_BRANCH to the branch to push the sealed file to}"
VAULT="${OP_VAULT:-home-ops}"

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO="$(cd "$HERE/../.." && pwd)"
HELPER="$HERE/rotate-control4-owner-password.mjs"
WORK="$(mktemp -d)"

# Set once the 1Password write has happened, so a later failure can say so.
written=0
committed=0

fail() {
  echo "rotate-control4-owner-password: $1" >&2
  if [ "$written" -eq 1 ] && [ "$committed" -eq 0 ]; then
    echo "The vault already holds the new password; the sealed file does not. Run the command again to seal a new one." >&2
  fi
  exit 1
}

cleanup() {
  local status=$?
  if [ "$status" -ne 0 ] && [ "$written" -eq 1 ] && [ "$committed" -eq 0 ]; then
    # Only after the 1Password write, when the generator or the annotation step may
    # have run: the tree was clean at the start, so what differs there is ours.
    (cd "$REPO" && git checkout -- infrastructure/ "$DEPLOYMENT" 2>/dev/null) || true
  fi
  rm -rf "$WORK"
}
trap cleanup EXIT

cd "$REPO"

# Step 1: a clean tree, on the branch tip.
if [ -n "$(git status --porcelain)" ]; then
  fail "the working tree has changes. Commit or stash them, then run the command again."
fi
git fetch --quiet "$REMOTE" "$BRANCH" || fail "could not fetch $REMOTE $BRANCH."
if [ "$(git rev-parse HEAD)" != "$(git rev-parse "$REMOTE/$BRANCH")" ]; then
  fail "HEAD is not the tip of $REMOTE/$BRANCH. Check out that branch's latest commit, then run the command again."
fi

# The vault must be read with the desktop app's sign-in, not the service account
# token, which cannot see this vault.
unset OP_SERVICE_ACCOUNT_TOKEN
export OP_VAULT="$VAULT"

cp "$SEALED" "$WORK/base-sealed.yaml"

# Step 2: the new password, from the helper, straight into op's stdin.
op item get "$ITEM" --vault "$VAULT" --format json \
  | node "$HELPER" item "$FIELD" \
  | op item edit "$ITEM" --vault "$VAULT" >/dev/null \
  || fail "could not write $FIELD in the $ITEM item of $VAULT."
written=1

# Step 3: the nx generator seals every secret from the vault.
yarn nx g @ha/secrets:seal production || fail "the seal generator failed."

# Step 4: keep only the owner-password ciphertext from the generator's output.
while IFS= read -r path; do
  [ -z "$path" ] && continue
  if [ "$path" != "$SEALED" ]; then
    git checkout -- "$path"
  fi
done < <(git diff --name-only -- infrastructure/)
untracked="$(git ls-files --others --exclude-standard -- infrastructure/)"
[ -z "$untracked" ] || fail "the generator created files that are not tracked: $untracked"

node "$HELPER" splice "$WORK/base-sealed.yaml" "$SEALED" "$FIELD" > "$WORK/spliced.yaml" \
  || fail "could not splice the sealed file."
cp "$WORK/spliced.yaml" "$SEALED"

# The digest of the new ciphertext goes into the pod template. A changed pod
# template makes Flux recreate the pod, which then reads the new password. The
# generator never touches the deployment, so this is the only edit there.
digest="$(node "$HELPER" digest "$SEALED" "$FIELD")" || fail "could not digest the sealed owner password."
node "$HELPER" annotate "$DEPLOYMENT" "$ANNOTATION" "$digest" > "$WORK/deployment.yaml" \
  || fail "could not set $ANNOTATION in $DEPLOYMENT."
cp "$WORK/deployment.yaml" "$DEPLOYMENT"

changed="$(git status --porcelain | awk '{print $2}' | sort | tr '\n' ' ')"
[ "$changed" = "$(printf '%s\n' "$DEPLOYMENT" "$SEALED" | sort | tr '\n' ' ')" ] \
  || fail "unexpected changes after sealing: $changed"

# Step 5: one commit, pushed as a fast-forward of the branch tip. Flux applies
# it, and the changed digest restarts the pod.
git add -- "$SEALED" "$DEPLOYMENT"
git commit --quiet -m "chore(control4-licenses): seal a new owner page password"
committed=1
git push --quiet "$REMOTE" "HEAD:refs/heads/$BRANCH" \
  || fail "the commit is made but the push to $REMOTE $BRANCH failed. Run: git push $REMOTE HEAD:refs/heads/$BRANCH"

echo "Sealed a new owner page password and pushed it to $BRANCH as $(git rev-parse --short HEAD)."
