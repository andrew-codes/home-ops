#!/usr/bin/env bash
#
# Replaces the Control4 license service's owner page password. Run it from a
# checkout of this repository, at the tip of the branch it pushes to:
#
#   git fetch origin && git checkout --detach origin/inf/example && \
#     ROTATE_BRANCH=inf/example scripts/bin/rotate-control4-owner-password.sh
#
# What it does, in order:
#   1. Checks the tree, branch tip, seal registration, 1Password sign-in and kubeseal.
#   2. Writes a new random password into the owner-password field of the
#      control4-licenses item. The item goes to op on stdin, through a jq filter
#      that reads the new value from stdin too, so no value is in op's arguments
#      or on this command line.
#   3. Runs the nx seal generator for the control4-licenses Secret alone. It
#      reads no other 1Password item, so an item elsewhere in the vault that
#      cannot be sealed cannot stop the run after step 2.
#   4. Keeps only the new owner-password line from the generator's output: every
#      other line of the sealed file is the committed one. Sets the pod template's
#      digest of the new ciphertext in the deployment, so the merge restarts the
#      pod.
#   5. Commits the two files and pushes them to $BRANCH as a fast-forward.
#
# The password is never printed, passed as an argument or written to a file.
# If the command fails before the commit, the tree is restored and the command
# can be run again. If the commit is made but the push fails, do not run the
# command again; push the commit as the message says.
#
# Environment:
#   ROTATE_BRANCH  branch to push the sealed file to, required. Not main.

set -euo pipefail

ITEM="control4-licenses"
VAULT="home-ops"
FIELD="owner-password"
SEALED="infrastructure/production/secrets/control4-licenses-sealed.yaml"
DEPLOYMENT="deployments/production/control4-licenses/deployment.yaml"
ANNOTATION="checksum/owner-password"
BRANCH="${ROTATE_BRANCH:?set ROTATE_BRANCH to the branch to push the sealed file to}"

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
WORK="$(mktemp -d)"

# Set once the 1Password write has happened, so a later failure can say so.
written=0
committed=0

fail() {
  echo "rotate-control4-owner-password: $1" >&2
  exit 1
}

cleanup() {
  local status=$?
  if [ "$status" -ne 0 ] && [ "$written" -eq 1 ] && [ "$committed" -eq 0 ]; then
    # Do not discard unrelated changes made after the initial clean-tree check.
    (cd "$REPO" && git restore --source=HEAD --staged --worktree -- "$SEALED" "$DEPLOYMENT") >/dev/null 2>&1 || true
    echo "The vault holds the new password and the sealed file does not. Run the command again to seal a new one." >&2
  fi
  rm -rf "$WORK"
}
trap cleanup EXIT

cd "$REPO"

# Step 1: the branch, a clean tree and the tools.
[ "$BRANCH" != "main" ] || fail "refusing to push to main."
[ -z "$(git status --porcelain --untracked-files=no)" ] \
  || fail "tracked files have changes. Commit or stash them, then run the command again."
[ -z "$(git ls-files --others --exclude-standard -- infrastructure)" ] \
  || fail "untracked files under infrastructure would be sealed. Move them, then run the command again."
git fetch --quiet origin "$BRANCH" || fail "could not fetch origin $BRANCH."
[ "$(git rev-parse HEAD)" = "$(git rev-parse "origin/$BRANCH")" ] \
  || fail "HEAD is not the tip of origin/$BRANCH. Run: git fetch origin && git checkout --detach origin/$BRANCH"
command -v kubeseal >/dev/null || fail "kubeseal is not installed."
command -v yarn >/dev/null || fail "yarn is not installed."
yarn nx g @ha/secrets:seal --help >/dev/null 2>&1 \
  || fail "the seal generator does not run. Run yarn install, then run the command again."
(cd tools/nx-secrets-generators && yarn node -e '
  const fs = require("node:fs");
  const { withKustomizationResource } = require("./src/generators/kustomization-resource");
  const index = process.argv[1];
  if (withKustomizationResource(index, fs.readFileSync(index, "utf8"), "control4-licenses-sealed.yaml") !== undefined) process.exit(1);
' "$REPO/infrastructure/production/secrets/kustomization.yaml") >/dev/null 2>&1 \
  || fail "the Control4 seal is not registered in a supported production secrets kustomization."

# The vault must be read with the desktop app's sign-in, not the service account
# token, which cannot see this vault.
unset OP_SERVICE_ACCOUNT_TOKEN
export OP_VAULT="$VAULT"
op whoami >/dev/null 2>&1 || op signin >/dev/null || fail "1Password sign-in failed."

# Step 2: the new password, read by a jq filter from stdin after the item. The
# value never reaches an argument.
new="$(openssl rand -hex 20)"
{ op item get "$ITEM" --vault "$VAULT" --format json; printf '"%s"' "$new"; } \
  | jq -s '.[1] as $v | .[0]
      | if ([.fields[] | select(.label == "owner-password")] | length) != 1
        then error("the item needs exactly one owner-password field") else . end
      | .fields |= map(if .label == "owner-password" then .value = $v else . end)' \
  | op item edit "$ITEM" --vault "$VAULT" >/dev/null \
  || fail "could not write $FIELD in the $ITEM item of $VAULT."

# Read the field back and compare hashes, so the value is never printed. Only
# after this does the vault count as written.
expected="$(printf '%s' "$new" | shasum -a 256)"
stored="$(op item get "$ITEM" --vault "$VAULT" --format json \
  | jq -j '.fields[] | select(.label == "owner-password") | .value' | shasum -a 256)" \
  || fail "could not read $FIELD back from the $ITEM item."
[ "$stored" = "$expected" ] || fail "the vault does not hold the new password. Check the $ITEM item before running the command again."
written=1

# Step 3: the nx generator seals the control4-licenses Secret from the vault.
yarn nx g @ha/secrets:seal production --secret=control4-licenses || fail "the seal generator failed."
cp "$SEALED" "$WORK/generated.yaml"

# Step 4: back to the committed files, then only the new owner-password line.
git restore --source=HEAD --staged --worktree -- "$SEALED"
[ "$(grep -c '^    owner-password: ' "$WORK/generated.yaml")" = 1 ] \
  || fail "the generated sealed file does not have one owner-password line."
awk 'FNR == NR { if ($0 ~ /^    owner-password: /) line = $0; next }
     /^    owner-password: / { print line; next }
     { print }' "$WORK/generated.yaml" "$SEALED" > "$WORK/sealed.yaml"
cp "$WORK/sealed.yaml" "$SEALED"
[ "$(grep '^    owner-password: ' "$SEALED")" != "$(git show "HEAD:$SEALED" | grep '^    owner-password: ')" ] \
  || fail "the sealed owner password did not change."

# The digest of the new ciphertext goes into the pod template. A changed pod
# template makes Flux recreate the pod, which then reads the new password.
digest="$(sed -n 's/^    owner-password: //p' "$SEALED" | tr -d '\n' | shasum -a 256 | cut -d' ' -f1)"
[ "$(grep -c -F "$ANNOTATION:" "$DEPLOYMENT")" = 1 ] \
  || fail "$DEPLOYMENT needs exactly one $ANNOTATION line."
awk -v key="$ANNOTATION:" -v digest="$digest" \
  '$1 == key { sub(/"[^"]*"/, "\"" digest "\"") } { print }' "$DEPLOYMENT" > "$WORK/deployment.yaml"
cp "$WORK/deployment.yaml" "$DEPLOYMENT"

changed="$(git diff --name-only | sort)"
[ "$changed" = "$(printf '%s\n' "$DEPLOYMENT" "$SEALED" | sort)" ] \
  || fail "unexpected changes after sealing: $changed"

# Step 5: one commit, pushed as a fast-forward of the branch tip. Flux applies
# it, and the changed digest restarts the pod.
git add -- "$SEALED" "$DEPLOYMENT"
git commit --quiet --only -m "chore(control4-licenses): seal a new owner page password" -- "$SEALED" "$DEPLOYMENT" \
  || fail "could not commit the sealed file."
committed=1
git push --quiet origin "HEAD:refs/heads/$BRANCH" \
  || fail "the commit is made but the push failed. Do not run the command again. Push the commit with: git push origin HEAD:refs/heads/$BRANCH"

echo "Sealed a new owner page password and pushed it to $BRANCH as $(git rev-parse --short HEAD)."
