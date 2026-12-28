#!/usr/bin/env bash
#
# Tests scripts/bin/rotate-control4-owner-password.sh end to end, with no real
# 1Password item, cluster or network involved:
#
# - the vault is a stand-in `op` on PATH that keeps the control4-licenses item in
#   a file in the test's temp directory, so the value the script writes is the
#   value the generator then reads back. It refuses a read of any other item.
#   Intent (a bug fix): the rotation seals the control4-licenses Secret alone, so
#   an item elsewhere in the vault, such as the runner App's, cannot stop it
#   after the new password is written and leave the vault and the deployed
#   password apart;
# - the script runs in a scratch clone of this repository, with a scratch bare
#   repository as its remote;
# - the seal generator and kubeseal are the real ones. The scratch clone seals
#   against a throwaway certificate, so the test can unseal the committed file
#   with the matching key and compare the owner password with the vault's.
#
# The old and new owner passwords here are fixtures the test makes up. The real
# item is never read. The test needs kubeseal; without it the test is skipped,
# or fails when CI is nonempty.
#
# Run it after any change to the script:
#
#   scripts/tests/rotate-control4-owner-password.test.sh

set -uo pipefail

if ! command -v kubeseal >/dev/null 2>&1; then
  # GitHub's runners set CI. A skip there would hide in a passing check, and nothing else tests the rotation.
  if [ -n "${CI:-}" ]; then
    echo "FAIL  kubeseal is not installed; the rotation test seals with the real kubeseal" >&2
    exit 1
  fi
  echo "skip  kubeseal is not installed; the rotation test seals with the real kubeseal"
  exit 0
fi

TESTS_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$TESTS_DIR/../.." && pwd)"
. "$TESTS_DIR/../../packages/test-leftovers/leftovers.sh"
WORK="$(mktemp -d "$TMPDIR/tmp.XXXXXXXX")"

BRANCH="test-rotate"
SEALED="infrastructure/production/secrets/control4-licenses-sealed.yaml"
DEPLOYMENT="deployments/production/control4-licenses/deployment.yaml"
PUBLIC_KEY="resources/sealed-secrets/keys/production.pub"
ANNOTATION="checksum/owner-password"
OLD_PASSWORD="FIXTURE-OLD-OWNER-PASSWORD"
pass=0
fail=0

# check "name" command [args...]: passes when the command exits 0. Its output is
# kept in $WORK/check.out and shown when the check fails.
check() {
  local name="$1"
  shift
  if "$@" >"$WORK/check.out" 2>&1; then
    pass=$((pass + 1))
    echo "ok    $name"
  else
    fail=$((fail + 1))
    echo "FAIL  $name"
    tail -20 "$WORK/check.out" | sed 's/^/      /'
  fi
}

# The item the stand-in op serves, a log of every op call's arguments, and a log
# of whether the service account token was set in each call's environment. The
# password is never an argument, so the argument log is the evidence for that.
VAULT_DIR="$WORK/vault"
mkdir -p "$VAULT_DIR" "$WORK/bin"
cat >"$VAULT_DIR/item.json" <<EOF
{"id":"fixture-item","title":"control4-licenses","fields":[
 {"id":"lease","label":"lease-private-key","type":"CONCEALED","value":"FIXTURE-LEASE-KEY"},
 {"id":"owner","label":"owner-password","type":"CONCEALED","value":"$OLD_PASSWORD"}]}
EOF
cat >"$WORK/bin/op" <<'EOF'
#!/usr/bin/env bash
printf '%s\n' "$*" >>"$VAULT_DIR/argv.log"
if [ -n "${OP_SERVICE_ACCOUNT_TOKEN:-}" ]; then
  echo token-set >>"$VAULT_DIR/env.log"
else
  echo token-unset >>"$VAULT_DIR/env.log"
fi
case "$1" in
  whoami) exit 0 ;;
  read)
    ref="${*: -1}"
    case "$ref" in
      op://home-ops/control4-licenses/owner-password) label=owner-password ;;
      op://home-ops/control4-licenses/lease-private-key) label=lease-private-key ;;
      op://home-ops/control4-licenses/*) printf '%s' 'dummy-value'; exit 0 ;;
      *) echo "[ERROR] $ref is outside the control4-licenses item" >&2; exit 1 ;;
    esac
    node -e 'const i=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));process.stdout.write(i.fields.find((f)=>f.label===process.argv[2]).value)' \
      "$VAULT_DIR/item.json" "$label"
    ;;
  item)
    case "$2" in
      get) cat "$VAULT_DIR/item.json" ;;
      edit)
        if [ -e "$VAULT_DIR/create-unrelated" ]; then
          mkdir -p infrastructure/extra
          printf 'created after the clean-tree check\n' > infrastructure/extra/unrelated.yaml
        fi
        if [ -e "$VAULT_DIR/change-tracked" ]; then
          printf '\n# concurrent edit\n' >> infrastructure/production/tailscale-operator/kustomization.yaml
        fi
        if [ -e "$VAULT_DIR/stage-tracked" ]; then
          printf '\n# concurrently staged edit\n' >> infrastructure/production/tailscale-operator/kustomization.yaml
          git add infrastructure/production/tailscale-operator/kustomization.yaml
        fi
        if [ -e "$VAULT_DIR/ignore-edit" ]; then cat >/dev/null; echo "edited"; exit 0; fi
        cat >"$VAULT_DIR/item.json.tmp" && mv "$VAULT_DIR/item.json.tmp" "$VAULT_DIR/item.json"
        echo "edited"
        ;;
      *) exit 1 ;;
    esac
    ;;
  *) exit 1 ;;
esac
EOF
chmod +x "$WORK/bin/op"

export VAULT_DIR
export PATH="$WORK/bin:$PATH"
export OP_SERVICE_ACCOUNT_TOKEN="fixture-token-not-real"
export NX_DAEMON=false NX_NO_CLOUD=true
export GIT_AUTHOR_NAME=test GIT_AUTHOR_EMAIL=test@example.invalid
export GIT_COMMITTER_NAME=test GIT_COMMITTER_EMAIL=test@example.invalid
# The scratch commits are unsigned whatever the machine's git config says.
export GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=commit.gpgsign GIT_CONFIG_VALUE_0=false

item_hash() { cksum <"$VAULT_DIR/item.json"; }
owner_value() {
  node -e 'const i=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));process.stdout.write(i.fields.find((f)=>f.label==="owner-password").value)' "$VAULT_DIR/item.json"
}
absent_in() { ! grep -qF -- "$1" "$2"; }
owner_line() { git -C "$WORK/repo" show "$1:$SEALED" | grep -E '^    owner-password: '; }
lease_line() { git -C "$WORK/repo" show "$1:$SEALED" | grep -E '^    lease-private-key: '; }
other_lines() {
  git -C "$WORK/repo" show "$1:$SEALED" | grep -v -E '^    (owner-password|lease-private-key): '
}
unrelated_edit_staged() {
  [ "$(git -C "$WORK/repo" diff --cached --name-only -- infrastructure/production/tailscale-operator/kustomization.yaml)" = "infrastructure/production/tailscale-operator/kustomization.yaml" ] \
    && git -C "$WORK/repo" show :infrastructure/production/tailscale-operator/kustomization.yaml | grep -q '# concurrently staged edit'
}
only_sealed_and_deployment_changed() {
  [ "$(git -C "$WORK/repo" show --name-only --format= HEAD | sort | tr '\n' ' ')" = "$(printf '%s\n' "$DEPLOYMENT" "$SEALED" | sort | tr '\n' ' ')" ]
}
# yaml_value file key...: the string at that path, as Kubernetes reads it. The
# script under test matches lines instead, so a value it extracts wrongly differs
# here. The yaml package is the seal generator's own dependency.
yaml_value() {
  (cd "$REPO_ROOT/tools/nx-secrets-generators" && yarn node -e '
    const [file, ...path] = process.argv.slice(1)
    const document = require("yaml").parseDocument(require("fs").readFileSync(file, "utf8"))
    if (document.errors.length) throw document.errors[0]
    const value = document.getIn(path)
    if (typeof value !== "string" || !value) throw new Error(`${file} has no string at ${path.join(" > ")}`)
    process.stdout.write(value)' "$@")
}
owner_digest_of() {
  yaml_value "$1" spec encryptedData owner-password | sha256sum | cut -d' ' -f1
}
annotation_in() {
  yaml_value "$1" spec template metadata annotations "$ANNOTATION"
}
committed_annotation_matches_new_ciphertext() {
  local annotation new old
  git -C "$WORK/repo" show "HEAD:$SEALED" >"$WORK/committed-sealed.yaml"
  git -C "$WORK/repo" show "HEAD:$DEPLOYMENT" >"$WORK/committed-deployment.yaml"
  annotation="$(annotation_in "$WORK/committed-deployment.yaml")" \
    && new="$(owner_digest_of "$WORK/committed-sealed.yaml")" \
    && old="$(owner_digest_of "$WORK/base-sealed.yaml")" \
    && [ "$annotation" = "$new" ] && [ "$annotation" != "$old" ]
}
deployment_changed_by_one_line() {
  [ "$(git -C "$WORK/repo" show --numstat --format= HEAD -- "$DEPLOYMENT" | awk '{print $1 "+" $2}')" = "1+1" ]
}
# The committed owner password, unsealed with the test's own key. Every other
# entry is sealed with the production key, which the test does not hold, and
# kubeseal refuses the whole secret when one entry cannot be decrypted, so only
# the owner-password entry stays in the copy that is unsealed. The value is never
# echoed.
sealed_owner_value() {
  awk '!/^    [a-z0-9-]+: / || /^    owner-password: /' "$WORK/committed-sealed.yaml" \
    | kubeseal --recovery-unseal --recovery-private-key "$WORK/recovery.key" \
    | jq -r '.data["owner-password"]' | openssl base64 -d -A
}
sealed_owner_is_new() {
  git -C "$WORK/repo" show "HEAD:$SEALED" >"$WORK/committed-sealed.yaml" \
    && [ "$(sealed_owner_value)" = "$NEW_PASSWORD" ]
}
# Every op read the runs made was of a control4-licenses field, and the
# rotation read the owner password back through the generator.
reads_only_control4_licenses() {
  grep -q '^read .*op://home-ops/control4-licenses/owner-password$' "$VAULT_DIR/argv.log" \
    && ! grep '^read ' "$VAULT_DIR/argv.log" | grep -qv ' op://home-ops/control4-licenses/'
}
token_cleared() {
  grep -q '^token-unset$' "$VAULT_DIR/env.log" && ! grep -q '^token-set$' "$VAULT_DIR/env.log"
}
conventional_subject() {
  git -C "$WORK/repo" log -1 --format=%s | grep -qE '^chore\(control4-licenses\): '
}
pushed_to_branch() {
  [ "$(git -C "$WORK/origin.git" rev-parse "refs/heads/$BRANCH")" = "$(git -C "$WORK/repo" rev-parse HEAD)" ]
}
changed_owner() { [ "$(owner_line HEAD~1)" != "$(owner_line HEAD)" ]; }
same_lease() { [ "$(lease_line HEAD~1)" = "$(lease_line HEAD)" ]; }
same_other_lines() { [ "$(other_lines HEAD~1)" = "$(other_lines HEAD)" ]; }
new_password_shape() {
  [ "$1" != "$2" ] && printf %s "$1" | grep -qE '^[0-9a-f]{40}$'
}

# 1. A scratch clone with the working copy's scripts, the install and a throwaway
#    certificate committed in it, and a bare repository as its origin.
git clone -q "$REPO_ROOT" "$WORK/repo" || { echo "FAIL  clone the repository"; exit 1; }
cp "$REPO_ROOT/.pnp.cjs" "$REPO_ROOT/.pnp.loader.mjs" "$WORK/repo/"
rm -rf "$WORK/repo/.yarn"
cp -al "$REPO_ROOT/.yarn" "$WORK/repo/.yarn" 2>/dev/null \
  || { rm -rf "$WORK/repo/.yarn"; cp -a "$REPO_ROOT/.yarn" "$WORK/repo/.yarn"; }
cp "$REPO_ROOT/scripts/bin/rotate-control4-owner-password.sh" "$WORK/repo/scripts/bin/"
cp "$REPO_ROOT/tools/nx-secrets-generators/src/generators/"{secrets-seal.ts,kustomization-resource.js,kustomization-resource.d.ts} \
  "$WORK/repo/tools/nx-secrets-generators/src/generators/"
# The install is this machine's, not the repository's: its platform's packages
# are untracked here, so the scratch clone commits them to start clean. The
# deployment is copied from the working copy, which has the annotation this
# version adds.
cp "$REPO_ROOT/$DEPLOYMENT" "$WORK/repo/$DEPLOYMENT"
# The sealing key is a throwaway, so the test holds the private half.
openssl req -x509 -newkey rsa:2048 -nodes -keyout "$WORK/recovery.key" \
  -out "$WORK/repo/$PUBLIC_KEY" -subj /CN=rotate-test -days 1 >/dev/null 2>&1
git -C "$WORK/repo" checkout -q -B "$BRANCH"
git -C "$WORK/repo" add -A .yarn .pnp.cjs .pnp.loader.mjs scripts/bin "$DEPLOYMENT" "$PUBLIC_KEY" \
  tools/nx-secrets-generators/src/generators/secrets-seal.ts \
  tools/nx-secrets-generators/src/generators/kustomization-resource.js \
  tools/nx-secrets-generators/src/generators/kustomization-resource.d.ts
git -C "$WORK/repo" commit -q -m "test: install and scripts under test"
git clone -q --bare "$WORK/repo" "$WORK/origin.git"
git -C "$WORK/repo" remote set-url origin "$WORK/origin.git"
git -C "$WORK/repo" fetch -q origin
check "scratch clone starts clean" test -z "$(git -C "$WORK/repo" status --porcelain)"

cp "$WORK/repo/$SEALED" "$WORK/base-sealed.yaml"

RUN=(env ROTATE_BRANCH="$BRANCH" bash scripts/bin/rotate-control4-owner-password.sh)

# 2. Refusals leave the vault and the repository as they were.
before="$(item_hash)"

(cd "$WORK/repo" && env -u ROTATE_BRANCH bash scripts/bin/rotate-control4-owner-password.sh) >"$WORK/nobranch.out" 2>&1
nobranch_status=$?
check "a run without ROTATE_BRANCH is refused" test "$nobranch_status" -ne 0
check "a run without ROTATE_BRANCH writes nothing to the vault" test "$(item_hash)" = "$before"

(cd "$WORK/repo" && env ROTATE_BRANCH=main bash scripts/bin/rotate-control4-owner-password.sh) >"$WORK/main.out" 2>&1
main_status=$?
check "a run that would push to main is refused" test "$main_status" -ne 0
check "a run that would push to main writes nothing to the vault" test "$(item_hash)" = "$before"

printf '\n# local edit\n' >>"$WORK/repo/scripts/bin/rotate-control4-owner-password.sh"
(cd "$WORK/repo" && "${RUN[@]}") >"$WORK/dirty.out" 2>&1
dirty_status=$?
git -C "$WORK/repo" checkout -q -- scripts/bin/rotate-control4-owner-password.sh
check "a tree with a tracked change is refused" test "$dirty_status" -ne 0
check "a refused tracked change writes nothing to the vault" test "$(item_hash)" = "$before"

mkdir -p "$WORK/repo/infrastructure/extra"
touch "$WORK/repo/infrastructure/extra/untracked.yaml"
(cd "$WORK/repo" && "${RUN[@]}") >"$WORK/untracked.out" 2>&1
untracked_status=$?
rm -rf "$WORK/repo/infrastructure/extra"
check "untracked files under infrastructure are refused" test "$untracked_status" -ne 0
check "refused untracked files write nothing to the vault" test "$(item_hash)" = "$before"

git -C "$WORK/repo" commit -q --allow-empty -m "test: move HEAD off the branch tip"
(cd "$WORK/repo" && "${RUN[@]}") >"$WORK/notip.out" 2>&1
notip_status=$?
check "HEAD off the branch tip is refused" test "$notip_status" -ne 0
check "a refused run writes nothing to the vault after an off-tip HEAD" test "$(item_hash)" = "$before"
git -C "$WORK/repo" reset -q --hard "origin/$BRANCH"

# An unregistered seal cannot deploy, so the vault must remain unchanged.
index="infrastructure/production/secrets/kustomization.yaml"
tip_registered="$(git -C "$WORK/repo" rev-parse HEAD)"
sed '/^  - control4-licenses-sealed\.yaml$/d' "$WORK/repo/$index" >"$WORK/unregistered-index.yaml"
cp "$WORK/unregistered-index.yaml" "$WORK/repo/$index"
git -C "$WORK/repo" add "$index"
git -C "$WORK/repo" commit -q -m 'test: remove seal registration'
git clone -q --bare "$WORK/repo" "$WORK/unregistered.git"
git -C "$WORK/repo" remote set-url origin "$WORK/unregistered.git"
cp "$VAULT_DIR/item.json" "$WORK/vault-before-unregistered.json"
(cd "$WORK/repo" && "${RUN[@]}") >"$WORK/unregistered.out" 2>&1
unregistered_status=$?
check "an unregistered seal is refused" test "$unregistered_status" -ne 0
check "an unregistered seal leaves the vault unchanged" test "$(item_hash)" = "$before"
check "an unregistered seal leaves the kustomization unchanged" cmp "$WORK/unregistered-index.yaml" "$WORK/repo/$index"
cp "$WORK/vault-before-unregistered.json" "$VAULT_DIR/item.json"
git -C "$WORK/repo" reset -q --hard "$tip_registered"
git -C "$WORK/repo" remote set-url origin "$WORK/origin.git"
git -C "$WORK/repo" fetch -q origin

# A registered seal in a list the generator rejects must also leave the vault alone.
awk 'NR == 1 { printf "resources: ["; next } { sub(/^  - /, ""); printf "%s%s", sep, $0; sep = ", " } END { print "]" }' \
  "$WORK/repo/$index" >"$WORK/flow-index.yaml"
cp "$WORK/flow-index.yaml" "$WORK/repo/$index"
git -C "$WORK/repo" add "$index"
git -C "$WORK/repo" commit -q -m 'test: use flow-style seal registration'
git clone -q --bare "$WORK/repo" "$WORK/flow.git"
git -C "$WORK/repo" remote set-url origin "$WORK/flow.git"
(cd "$WORK/repo" && "${RUN[@]}") >"$WORK/flow.out" 2>&1
flow_status=$?
check "a flow-style registration is refused" test "$flow_status" -ne 0
check "a flow-style registration leaves the vault unchanged" test "$(item_hash)" = "$before"
check "a flow-style registration leaves the kustomization unchanged" cmp "$WORK/flow-index.yaml" "$WORK/repo/$index"
cp "$WORK/vault-before-unregistered.json" "$VAULT_DIR/item.json"
git -C "$WORK/repo" reset -q --hard "$tip_registered"
git -C "$WORK/repo" remote set-url origin "$WORK/origin.git"
git -C "$WORK/repo" fetch -q origin

# 2b. A generator that does not run is refused before the vault write, and so is
#     a vault that does not keep the new value.
mkdir -p "$WORK/badbin"
printf '#!/bin/sh\nexit 1\n' >"$WORK/badbin/yarn"
chmod +x "$WORK/badbin/yarn"
(cd "$WORK/repo" && env PATH="$WORK/badbin:$PATH" "${RUN[@]}") >"$WORK/badinstall.out" 2>&1
badinstall_status=$?
check "a generator that does not run is refused" test "$badinstall_status" -ne 0
check "a generator that does not run writes nothing to the vault" test "$(item_hash)" = "$before"

touch "$VAULT_DIR/ignore-edit"
(cd "$WORK/repo" && "${RUN[@]}") >"$WORK/ignored.out" 2>&1
ignored_status=$?
rm -f "$VAULT_DIR/ignore-edit"
check "a vault that keeps the old value is refused" test "$ignored_status" -ne 0
check "a refused vault write leaves the item as it was" test "$(item_hash)" = "$before"

# 3. A failed commit is refused, leaves the tree as it was, and a rerun succeeds.
hooks="$WORK/hooks"
mkdir -p "$hooks"
printf '#!/bin/sh\n[ ! -e "%s/fail-commit" ]\n' "$WORK" >"$hooks/pre-commit"
chmod +x "$hooks/pre-commit"
git -C "$WORK/repo" config core.hooksPath "$hooks"
tip_before="$(git -C "$WORK/repo" rev-parse HEAD)"
touch "$WORK/fail-commit" "$VAULT_DIR/create-unrelated"
(cd "$WORK/repo" && "${RUN[@]}") >"$WORK/commit-fail.out" 2>&1
commit_fail_status=$?
rm -f "$WORK/fail-commit" "$VAULT_DIR/create-unrelated"
check "a failed rotation preserves a concurrently created infrastructure file" test -f "$WORK/repo/infrastructure/extra/unrelated.yaml"
rm -rf "$WORK/repo/infrastructure/extra"
check "a failed commit is refused" test "$commit_fail_status" -ne 0
check "a failed commit makes no commit" test "$(git -C "$WORK/repo" rev-parse HEAD)" = "$tip_before"
check "a failed commit leaves the tree as it was" test -z "$(git -C "$WORK/repo" status --porcelain)"

# 4. A tracked edit made after the initial check is preserved on failure.
touch "$VAULT_DIR/change-tracked"
(cd "$WORK/repo" && "${RUN[@]}") >"$WORK/tracked-race.out" 2>&1
tracked_race_status=$?
rm -f "$VAULT_DIR/change-tracked"
check "a concurrent tracked edit stops the rotation" test "$tracked_race_status" -ne 0
check "a failed rotation preserves a concurrently edited tracked file" \
  grep -q '# concurrent edit' "$WORK/repo/infrastructure/production/tailscale-operator/kustomization.yaml"
git -C "$WORK/repo" restore -- infrastructure/production/tailscale-operator/kustomization.yaml

# 5. The rotation itself.
touch "$VAULT_DIR/create-unrelated" "$VAULT_DIR/stage-tracked"
(cd "$WORK/repo" && "${RUN[@]}") >"$WORK/run.out" 2>&1
run_status=$?
rm -f "$VAULT_DIR/create-unrelated" "$VAULT_DIR/stage-tracked"
check "a successful rotation preserves a concurrently created infrastructure file" test -f "$WORK/repo/infrastructure/extra/unrelated.yaml"
rm -rf "$WORK/repo/infrastructure/extra"
check "the rotation exits 0" test "$run_status" -eq 0
[ "$run_status" -eq 0 ] || tail -20 "$WORK/run.out" | sed 's/^/      /'

NEW_PASSWORD="$(owner_value)"
check "the vault holds a new 40-character owner password" \
  new_password_shape "$NEW_PASSWORD" "$OLD_PASSWORD"

# The password appears in no argument the stand-in op saw, and in no output.
check "the new password is in no op argument" absent_in "$NEW_PASSWORD" "$VAULT_DIR/argv.log"
check "the new password is in no script output" absent_in "$NEW_PASSWORD" "$WORK/run.out"
check "the old password is in no script output" absent_in "$OLD_PASSWORD" "$WORK/run.out"
check "the service account token is unset for every op call" token_cleared
check "the rotation reads no 1Password item but control4-licenses" reads_only_control4_licenses

# 6. One commit, touching only the Control4 sealed file and the deployment,
#    pushed to the branch.
check "the commit changes only the Control4 sealed file and the deployment" only_sealed_and_deployment_changed
check "a concurrently staged edit remains staged" unrelated_edit_staged
check "the commit's subject is a conventional one" conventional_subject
check "the push moved the remote branch to the commit" pushed_to_branch
check "the sealed file holds no plaintext of the new password" \
  absent_in "$NEW_PASSWORD" "$WORK/repo/$SEALED"

# 7. The sealed owner password decrypts to the vault's new value, and only the
#    owner-password ciphertext changed.
check "the sealed owner password decrypts to the new vault value" sealed_owner_is_new
check "the owner-password ciphertext changed" changed_owner
check "the lease-private-key ciphertext is unchanged" same_lease
check "the rest of the sealed file is unchanged" same_other_lines
check "the annotation holds the digest of the new ciphertext" committed_annotation_matches_new_ciphertext
check "the deployment changes only the annotation line" deployment_changed_by_one_line

echo "$pass passed, $fail failed"
[ "$fail" -eq 0 ]
