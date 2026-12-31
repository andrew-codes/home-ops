#!/usr/bin/env bash
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
. "$ROOT/packages/test-leftovers/leftovers.sh"
cd "$ROOT"
w="$(mktemp -d "$TMPDIR/real-nx.XXXXXXXX")"
mkdir -p "$w/.yarn/releases" "$w/apps/pihole/scripts" "$w/scripts/bin"
cp .yarn/releases/yarn-4.17.0.cjs "$w/.yarn/releases/"
cp apps/pihole/project.json "$w/apps/pihole/"
cp apps/pihole/scripts/phone-status.py "$w/apps/pihole/scripts/"
cp scripts/bin/with-home-ops-secrets scripts/bin/home-ops-jobs.json "$w/scripts/bin/"
# What ssh says is let through to Nx, so that there is output for Nx to keep.
sed -i 's/stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=30,/timeout=30,/' "$w/apps/pihole/scripts/phone-status.py"
grep -qF '            timeout=30,' "$w/apps/pihole/scripts/phone-status.py"
printf '%s\n' '{"name":"phone-status-check","private":true,"packageManager":"yarn@4.17.0","dependencies":{"nx":"24.1.1"}}' > "$w/package.json"
printf '%s\n' '{"nxCloudId":null}' > "$w/nx.json"
# As the repository installs: Plug'n'Play, with the package cache committed.
printf '%s\n' 'nodeLinker: pnp' 'enableGlobalCache: false' 'enableScripts: true' > "$w/.yarnrc.yml"
printf '%s\n' '.yarn/unplugged' '.yarn/install-state.gz' '.yarn/berry' '.nx' '*.env' '.env*' '/test-key*' '/receipt' \
  '/result' '/agent-sock' '/node-entered' '/op-entered' '/unplugged-ran' '/outside-ran' > "$w/.gitignore"
# The containers write as root. In a mounted folder those files would outlive the run, because only root can remove them.
# The label puts the run's folder on the command line, by which the next run finds this client if the run is killed here.
workspace="$(docker volume create --label "home-ops.test-folder=$HOME_OPS_TEST_FOLDER")"
docker run --rm -v "$w:/source:ro" -v "$workspace:/workspace" -w /workspace node:26.15.1-bookworm \
  sh -c 'cp -R /source/. . && exec node .yarn/releases/yarn-4.17.0.cjs install'
cat > "$w/run.sh" <<'INNER'
#!/bin/sh
set -eu
node=/root/.volta/tools/image/node/26.15.1/bin/node
# op where the launcher looks on Linux: in the Nix store, through the account's profile.
mkdir -p /nix/store/stand-in/bin /root/.nix-profile/bin "$(dirname "$node")"
ln -sf /nix/store/stand-in/bin/op /root/.nix-profile/bin/op
rm -f /workspace/test-key /workspace/test-key.pub /workspace/receipt /workspace/result /workspace/agent-sock /workspace/node-entered /workspace/op-entered /workspace/.env /workspace/.env.local /workspace/.local.env
ssh-keygen -q -t ed25519 -N '' -f /workspace/test-key
cat > "$node" <<'CMD'
#!/bin/sh
if [ "$1" != --version ]; then printf entered > /workspace/node-entered; fi
exec /usr/local/bin/node "$@"
CMD
cat > /nix/store/stand-in/bin/op <<'CMD'
#!/bin/sh
[ "${OP_SERVICE_ACCOUNT_TOKEN:-}" = disposable-token-marker ] || exit 9
case "$*" in
*'vault list'*) printf entered > /workspace/op-entered; echo '[{"name":"home-ops","id":"vhomeops"},{"name":"agents","id":"vagents"}]';;
*'item list --vault vhomeops '*) echo '[{"id":"ipihole","title":"pihole"},{"id":"iphonessh","title":"pihole-phone-ssh"}]';;
*'op://vhomeops/ipihole/ip'*) echo 192.0.2.10;;
*'op://vhomeops/ipihole/ssh-host-key'*) echo "[ERROR] item 'vhomeops/ipihole' does not have a field 'ssh-host-key'" >&2; exit 1;;
*'op://vhomeops/iphonessh/host-key'*|*'op://vhomeops/iphonessh/public key'*) cat /workspace/test-key.pub;;
*'op://vhomeops/iphonessh/private key'*) cat /workspace/test-key;;
*) exit 1;; esac
CMD
cat > /usr/bin/ssh <<'CMD'
#!/bin/sh
if [ -n "${OP_SERVICE_ACCOUNT_TOKEN+x}" ]; then echo 'TOKEN_REACHED_TARGET' > /workspace/result; exit 9; fi
if [ -n "${YARN_MARKER+x}" ]; then echo 'YARN_DOTENV_REACHED_TARGET' > /workspace/result; exit 10; fi
if [ -n "${NX_ROOT_MARKER+x}${NX_PROJECT_MARKER+x}" ]; then echo 'NX_DOTENV_REACHED_TARGET' > /workspace/result; exit 10; fi
case "$*" in *'GlobalKnownHostsFile=/dev/null'*'root@192.0.2.10 /usr/bin/systemctl is-active --quiet pihole-FTL') :;; *) exit 11;; esac
printf '%s\n' "$SSH_AUTH_SOCK" > /workspace/agent-sock
printf 'stand-in ssh reached 192.0.2.10\n' >&2
printf 'real Yarn and Nx reached the fixed target without markers\n' > /workspace/result
CMD
chmod 755 "$node" /nix/store/stand-in/bin/op /usr/bin/ssh
printf 'YARN_MARKER=disposable-yarn-marker\n' > /workspace/.env.yarn
printf 'NX_PROJECT_MARKER=disposable-project-marker\n' > /workspace/apps/pihole/.env
# Yarn and Nx put this folder ahead of the search path the launcher gives the target.
mkdir -p /workspace/node_modules/.bin
printf '#!/bin/sh\nprintf entered > /workspace/python-decoy\nexit 1\n' > /workspace/node_modules/.bin/python3
chmod 755 /workspace/node_modules/.bin/python3
rm -f /workspace/python-decoy
cd /workspace
rm -rf .git
git -c init.defaultBranch=main init -q .
commit() {
  git add -A
  git -c user.name=test -c user.email=test@example.invalid commit -q --allow-empty -m "$1"
  revision=$(git rev-parse HEAD)
}
commit fixture
# What git does not hold, the checkout's unpacked packages and install state, is changed. A job that loaded any
# of it would leave the mark, or fail.
changed=0
for script in $(find .yarn/unplugged -path '*/node_modules/nx/*bin/nx.js'); do
  sed -i '1a require("fs").writeFileSync("/workspace/unplugged-ran", "x")' "$script"
  changed=$((changed + 1))
done
[ "$changed" -gt 0 ]
printf 'broken\n' > .yarn/install-state.gz
find .yarn/unplugged -name '*.node' | while read -r binary; do printf 'broken\n' > "$binary"; done
[ -z "$(git status --porcelain)" ]
# Yarn settings outside the revision, in the home folder and in a folder above the job's copy, each naming a
# plugin that leaves a mark.
mkdir -p /root/outside-home
for folder in /root/outside-home /tmp; do
  printf 'plugins:\n  - ./outside-plugin.cjs\n' > "$folder/.yarnrc.yml"
  # Yarn loads one plugin of each name.
  printf 'module.exports = { name: "outside-%s", factory: () => { require("fs").appendFileSync("/workspace/outside-ran", "%s\\n"); return {} } }\n' \
    "$(basename "$folder")" "$folder" > "$folder/outside-plugin.cjs"
done
(cd /tmp && mkdir -p control && cd control && printf '{}\n' > package.json && : > yarn.lock &&
  HOME=/root/outside-home /usr/local/bin/node /workspace/.yarn/releases/yarn-4.17.0.cjs config get nodeLinker >/dev/null)
[ "$(sort -u /workspace/outside-ran | tr '\n' ' ')" = '/root/outside-home /tmp ' ]
rm -r /workspace/outside-ran /tmp/control
for root_env in .env .env.local .local.env; do
  printf 'NX_ROOT_MARKER=disposable-root-marker\n' > "/workspace/$root_env"
  if env -i HOME=/workspace PATH=/usr/local/bin:/usr/bin:/bin OP_SERVICE_ACCOUNT_TOKEN=disposable-token-marker \
    scripts/bin/with-home-ops-secrets --revision "$revision" --receipt /workspace/receipt; then echo "Root dotenv was accepted: $root_env"; exit 1; fi
  [ ! -e /workspace/node-entered ]
  [ ! -e /workspace/op-entered ]
  grep -qx 'STAGE=ROOT_ENV' /workspace/receipt
  rm "/workspace/$root_env" /workspace/receipt
done
ln -s /workspace/missing /workspace/.env
if env -i HOME=/workspace PATH=/usr/local/bin:/usr/bin:/bin OP_SERVICE_ACCOUNT_TOKEN=disposable-token-marker \
  scripts/bin/with-home-ops-secrets --revision "$revision" --receipt /workspace/receipt; then echo "Dangling root dotenv was accepted"; exit 1; fi
[ ! -e /workspace/node-entered ]
[ ! -e /workspace/op-entered ]
grep -qx 'STAGE=ROOT_ENV' /workspace/receipt
rm /workspace/.env /workspace/receipt
printf 'Root dotenv files and a dangling link were refused before Nx ingress\n'
if ! env -i HOME=/root/outside-home PATH=/usr/local/bin:/usr/bin:/bin OP_SERVICE_ACCOUNT_TOKEN=disposable-token-marker \
 scripts/bin/with-home-ops-secrets --revision "$revision" --receipt /workspace/receipt; then
  if [ -f /workspace/result ]; then cat /workspace/result; fi
  if [ -f /workspace/receipt ]; then cat /workspace/receipt; fi
  exit 1
fi
[ -e /workspace/node-entered ]
if [ -e /workspace/python-decoy ]; then echo 'The target ran a python3 it found on PATH'; exit 1; fi
[ ! -e /workspace/unplugged-ran ] || { echo "The job loaded the checkout's unpacked packages"; exit 1; }
printf 'Changed unpacked packages and install state in the checkout did not reach the job\n'
[ ! -e /workspace/outside-ran ] || { echo "Yarn took settings from outside the revision:"; cat /workspace/outside-ran; exit 1; }
printf 'Yarn settings and plugins outside the revision did not reach the install or the job\n'
cat /workspace/result
[ ! -e "$(cat /workspace/agent-sock)" ]
cat /workspace/receipt
rm /workspace/receipt
# A second revision whose launcher leaves the job's folder behind, so that what Nx kept there can be read.
sed -i -E "s/with tempfile.TemporaryDirectory\((prefix='(hop|job)-', dir=.*)\) as (temp|folder):/for \3 in [tempfile.mkdtemp(\1)]:/" \
  scripts/bin/with-home-ops-secrets
[ "$(grep -cE "for (temp|folder) in \[tempfile.mkdtemp\(prefix='(hop|job)-'" scripts/bin/with-home-ops-secrets)" = 2 ]
commit 'keep the job folder'
env -i HOME=/workspace PATH=/usr/local/bin:/usr/bin:/bin OP_SERVICE_ACCOUNT_TOKEN=disposable-token-marker \
  scripts/bin/with-home-ops-secrets --revision "$revision" --receipt /workspace/receipt
kept=$(echo /tmp/hop-*/job-*/nx-cache/terminalOutputs/*)
[ -f "${kept%% *}" ] || { echo "Nx kept no transcript where the job was pointed: $kept"; exit 1; }
# Not grep's status: it is 2, match or none, when one of the folders does not exist.
found=$(grep -rl 'stand-in ssh reached' /tmp/hop-*/job-* /workspace/.nx /workspace/apps 2>/dev/null || true)
[ -z "$found" ] || { echo "Nx kept what the job printed: $found"; exit 1; }
rm -rf /tmp/hop-*
printf 'Nx kept no copy of what the job printed\n'
# The next round starts from the launcher as it ships.
git reset -q --hard HEAD~1
INNER
chmod +x "$w/run.sh"
for ((round=1; round<=${REPEAT:-1}; round++)); do
  docker run --rm --network none -v "$w/run.sh:/run.sh:ro" -v "$workspace:/workspace" -w /workspace node:26.15.1-bookworm sh /run.sh
  printf 'Journey round %s passed\n' "$round"
done
printf 'Real Yarn 4.17.0 and Nx 24.1.1 ran under Node 26.15.1 in a disposable Linux workspace.\n'
