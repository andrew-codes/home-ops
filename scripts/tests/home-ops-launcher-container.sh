#!/bin/sh
set -eu
node=/root/.volta/tools/image/node/26.15.1/bin/node
op=/nix/store/stand-in/bin/op
mkdir -p /opt/homebrew/bin /fixture/bin "$(dirname "$node")" "$(dirname "$op")" /root/.nix-profile/bin
ssh-keygen -q -t ed25519 -N '' -f /fixture/test-key
ssh-keygen -q -t ed25519 -N '' -f /fixture/other-key
rm /usr/bin/git
cat > /usr/bin/git <<'EOF'
#!/bin/sh
[ -z "${OP_SERVICE_ACCOUNT_TOKEN+x}" ] || exit 9
case "$1 $2" in
'rev-parse --show-toplevel') if [ -e /fixture/git-root ]; then cat /fixture/git-root; else printf '%s\n' /source; fi;;
'rev-parse HEAD') if [ -e /fixture/git-head ]; then cat /fixture/git-head; else printf '%s\n' 0123456789012345678901234567890123456789; fi;;
'--no-replace-objects cat-file') cat scripts/bin/home-ops-jobs.json;;
'--no-replace-objects archive') tar -cf "${4#--output=}" scripts;;
'status --porcelain') if [ -e /fixture/git-dirty ]; then printf '%s\n' ' M script'; fi;;
*) exit 1;;
esac
EOF
cat > "$node" <<'EOF'
#!/bin/sh
[ -z "${OP_SERVICE_ACCOUNT_TOKEN+x}" ] || exit 9
if [ "${1:-}" = --version ]; then if [ -e /fixture/bad-node ]; then echo v26.13.1; else echo v26.15.1; fi; exit 0; fi
[ "${2:-}" != install ] || exit 0
[ -S "$SSH_AUTH_SOCK" ] && [ "${OP_VAULT:-}" = home-ops ] && [ "${NX_DAEMON:-}" = false ] || exit 1
[ "${NX_LOAD_DOT_ENV_FILES:-}" = false ] && [ "${YARN_INJECT_ENVIRONMENT_FILES:-}" = /dev/null ] || exit 1
printf '%s\n' "$SSH_AUTH_SOCK" > /fixture/agent-sock
printf '%s\n' "$PATH" > /fixture/child-path
printf '%s\n' invoked > /fixture/child-ran
EOF
cat > /opt/homebrew/bin/op <<'EOF'
#!/bin/sh
[ "${OP_SERVICE_ACCOUNT_TOKEN:-}" = disposable-token-marker ] || exit 9
printf op >> /fixture/op-ran
case "$*" in *' read '*) printf read >> /fixture/item-reads;; esac
case "$*" in
*'vault list'*) cat /fixture/scope;;
*'item list --vault vhomeops '*) printf '%s\n' '[{"id":"ipihole","title":"pihole"},{"id":"iphonessh","title":"pihole-phone-ssh"}]';;
*'op://vhomeops/ipihole/ip'*) printf '%s\n' 192.0.2.10;;
*'op://vhomeops/ipihole/ssh-host-key'*) echo "[ERROR] item 'vhomeops/ipihole' does not have a field 'ssh-host-key'" >&2; exit 1;;
*'op://vhomeops/iphonessh/host-key'*|*'op://vhomeops/iphonessh/public key'*) cat /fixture/test-key.pub;;
*'op://vhomeops/iphonessh/private key'*) cat /fixture/test-key;;
*) exit 1;;
esac
EOF
chmod 755 /usr/bin/git "$node" /opt/homebrew/bin/op
cp -p /opt/homebrew/bin/op "$op"
ln -s "$op" /root/.nix-profile/bin/op
# HOO-1132: the documented command starts under a one-time approval and under a task approval.
revision=0123456789012345678901234567890123456789
printf '%s\n' '[{"name":"home-ops","id":"vhomeops"},{"name":"agents","id":"vagents"}]' > /fixture/scope
# What Infinitary 0.8.22 does for a one-time approval (src/core/secrets/recipient.ts): the script runs from a
# private 0500 copy through its #! interpreter, and each argument naming a file becomes a private 0400 copy.
one_time() {
  rm -rf /fixture/private
  mkdir -p /fixture/private/program
  cp scripts/bin/with-home-ops-secrets /fixture/private/program/
  chmod 500 /fixture/private/program/with-home-ops-secrets
  count=$#
  index=0
  for arg; do
    index=$((index + 1))
    if [ -f "$arg" ]; then
      mkdir "/fixture/private/$index"
      cp "$arg" "/fixture/private/$index/"
      arg="/fixture/private/$index/$(basename "$arg")"
      chmod 400 "$arg"
    fi
    set -- "$@" "$arg"
  done
  shift "$count"
  env -i HOME=/fixture TMPDIR=/fixture PATH=/usr/bin:/bin OP_SERVICE_ACCOUNT_TOKEN=disposable-token-marker \
    /usr/bin/python3 -I /fixture/private/program/with-home-ops-secrets "$@"
}
in_place() {
  env -i HOME=/fixture TMPDIR=/fixture PATH=/usr/bin:/bin OP_SERVICE_ACCOUNT_TOKEN=disposable-token-marker \
    scripts/bin/with-home-ops-secrets "$@"
}
cd /source
# A documented --node is filled in too, so a command that names a program again is tried as written.
arguments="$(sed -n 's|^scripts/bin/with-home-ops-secrets \(--revision .*\)$|\1|p' apps/pihole/README.md |
  sed -e "s|<full-commit-id>|$revision|" -e "s|<absolute-receipt-path>|/fixture/receipt|" -e "s|<absolute-node-26.15.1-path>|$node|")"
case "$arguments" in ''|*'<'*) echo "unreadable documented command: $arguments"; exit 1;; esac
for approval in one_time in_place; do
  rm -f /fixture/receipt /fixture/child-ran
  # The documented arguments are plain words and paths without spaces.
  if ! $approval $arguments || ! grep -qx 'STAGE=OK' /fixture/receipt; then cat /fixture/receipt; exit 1; fi
  [ "$(cat /fixture/child-ran)" = invoked ]
  printf 'Documented command under %s: passed\n' "$approval"
done
rm /fixture/receipt /fixture/child-ran /fixture/item-reads /fixture/scope
mkdir -p /fixture/injected
cat > /fixture/injected/sitecustomize.py <<'EOF'
from pathlib import Path
Path('/fixture/startup-injected').write_text('startup code ran')
EOF
mkdir -p /fixture/untrusted/scripts/lib
cat > /fixture/untrusted/scripts/lib/home_ops_scope.py <<'EOF'
from pathlib import Path
Path('/fixture/untrusted-imported').write_text('untrusted code ran')
def child_environment(env):
    return dict(env)
def allowed_vaults(vaults):
    return True
EOF
cd /fixture/untrusted
for root_matches in yes no; do
  for head_matches in yes no; do
    for clean in yes no; do
      [ "$root_matches$head_matches$clean" != yesyesyes ] || continue
      rm -f /fixture/git-root /fixture/git-head /fixture/git-dirty /fixture/untrusted-receipt
      if [ "$root_matches" = yes ]; then printf '%s\n' /fixture/untrusted > /fixture/git-root; fi
      if [ "$head_matches" = no ]; then printf '%040d\n' 1 > /fixture/git-head; fi
      if [ "$clean" = no ]; then : > /fixture/git-dirty; fi
      if env -i HOME=/fixture TMPDIR=/fixture PATH=/fixture/bin:/usr/bin:/bin PYTHONPATH=/fixture/injected OP_SERVICE_ACCOUNT_TOKEN=disposable-token-marker \
        /source/scripts/bin/with-home-ops-secrets --revision 0123456789012345678901234567890123456789 --receipt /fixture/untrusted-receipt; then exit 1; fi
      [ ! -e /fixture/untrusted-imported ]
      [ ! -e /fixture/startup-injected ]
      grep -qx 'STAGE=WORKTREE' /fixture/untrusted-receipt
      printf 'Unverified root=%s head=%s clean=%s: no worktree code imported\n' "$root_matches" "$head_matches" "$clean"
    done
  done
done
rm -f /fixture/git-root /fixture/git-head /fixture/git-dirty
mkdir -p /fixture/reviewed/scripts/bin /fixture/reviewed/scripts/lib
cp /source/scripts/bin/with-home-ops-secrets /source/scripts/bin/home-ops-jobs.json /fixture/reviewed/scripts/bin/
cp /fixture/untrusted/scripts/lib/home_ops_scope.py /fixture/reviewed/scripts/lib/
printf '%s\n' /fixture/reviewed > /fixture/git-root
printf '%s\n' '[{"name":"home-ops","id":"vhomeops"},{"name":"agents","id":"vagents"}]' > /fixture/scope
cd /fixture/reviewed
env -i HOME=/fixture TMPDIR=/fixture PATH=/fixture/bin:/usr/bin:/bin OP_SERVICE_ACCOUNT_TOKEN=disposable-token-marker \
  scripts/bin/with-home-ops-secrets --revision 0123456789012345678901234567890123456789 --receipt /fixture/reviewed-receipt
[ ! -e /fixture/untrusted-imported ]
grep -qx 'STAGE=OK' /fixture/reviewed-receipt
rm /fixture/git-root /fixture/child-ran /fixture/item-reads
printf 'Clean pinned worktree: ignored helper code was not imported\n'
cd /source
printf '%s\n' '[{"name":"home-ops","id":"vhomeops"},{"name":"agents","id":"vagents"}]' > /fixture/scope
revision=0123456789012345678901234567890123456789
env -i HOME=/fixture TMPDIR=/fixture PATH=/fixture/bin:/usr/bin:/bin OP_SERVICE_ACCOUNT_TOKEN=disposable-token-marker \
  scripts/bin/with-home-ops-secrets --revision "$revision" --receipt /fixture/receipt
[ "$(cat /fixture/child-ran)" = invoked ]
[ ! -e "$(cat /fixture/agent-sock)" ]
[ "$(stat -c %a /fixture/receipt)" = 600 ]
printf 'TARGET=pihole:phone-status\nREVISION=%s\nCHANGES=no\nSTAGE=OK\nEXIT=0\n' "$revision" > /fixture/expected
cmp /fixture/receipt /fixture/expected
printf "Simulated allowed scope:\n"
cat /fixture/receipt
if grep -q 'disposable-token-marker' /fixture/receipt; then exit 1; fi
rm /fixture/child-ran /fixture/receipt /fixture/item-reads
rm /fixture/op-ran
: > /fixture/bad-node
if env -i HOME=/fixture TMPDIR=/fixture PATH=/fixture/bin:/usr/bin:/bin OP_SERVICE_ACCOUNT_TOKEN=disposable-token-marker \
  scripts/bin/with-home-ops-secrets --revision "$revision" --receipt /fixture/receipt; then exit 1; fi
[ ! -e /fixture/child-ran ]
[ ! -e /fixture/op-ran ]
if ! grep -qx 'STAGE=NODE_VERSION' /fixture/receipt; then cat /fixture/receipt; exit 1; fi
grep -qx 'EXIT=1' /fixture/receipt
rm /fixture/bad-node /fixture/receipt
printf 'Unsupported Node version: reported before vault reads\n'
# HOO-1132: programs come from fixed locations, checked, never from PATH. Each decoy on PATH records its use.
for name in git node op python3 ssh-add ssh-agent; do
  printf '#!/bin/sh\nprintf %%s\\\\n %s >> /fixture/path-used\nexit 1\n' "$name" > "/fixture/bin/$name"
  chmod 755 "/fixture/bin/$name"
done
as_linux() {
  env -i HOME=/fixture TMPDIR=/fixture PATH=/fixture/bin:/usr/bin:/bin OP_SERVICE_ACCOUNT_TOKEN=disposable-token-marker \
    scripts/bin/with-home-ops-secrets "$@"
}
# The one exception to the write rule holds on macOS only, so here the launcher is told it runs there.
as_macos() {
  env -i HOME=/fixture TMPDIR=/fixture PATH=/fixture/bin:/usr/bin:/bin OP_SERVICE_ACCOUNT_TOKEN=disposable-token-marker \
    /usr/bin/python3 -I -c 'import runpy, sys
sys.platform, sys.argv[0] = "darwin", "scripts/bin/with-home-ops-secrets"
runpy.run_path(sys.argv[0], run_name="__main__")' "$@"
}
start=as_linux
refused() { # <stage> <what is wrong>
  rm -f /fixture/receipt /fixture/op-ran
  if $start --revision "$revision" --receipt /fixture/receipt; then echo "accepted: $2"; exit 1; fi
  [ ! -e /fixture/child-ran ] && [ ! -e /fixture/op-ran ] && [ ! -e /fixture/path-used ] || { echo "ran: $2"; exit 1; }
  grep -qx "STAGE=$1" /fixture/receipt || { echo "$2"; cat /fixture/receipt; exit 1; }
}
for case in 'NODE_VERSION:/root/.volta/tools/image/node/26.15.1/bin/node' 'START:/usr/bin/git' "START:$op"; do
  stage="${case%%:*}" program="${case#*:}"
  install -D -m 755 "$program" /root/elsewhere/kept
  chmod 775 "$program"; refused "$stage" "group-writable $program"; chmod 755 "$program"
  chmod 757 "$program"; refused "$stage" "world-writable $program"; chmod 755 "$program"
  chown nobody "$program"; refused "$stage" "foreign-owned $program"; chown root "$program"
  chmod 775 "$(dirname "$program")"; refused "$stage" "group-writable folder of $program"; chmod 755 "$(dirname "$program")"
  mv "$program" "$program.away"
  refused "$stage" "missing $program"
  # A sound program in a sound folder, so only where the link leads can refuse it.
  ln -s /root/elsewhere/kept "$program"; refused "$stage" "$program leading elsewhere"; rm "$program"
  # The system refuses to step back out of a file, so this link reaches nothing.
  ln -s "$(basename "$program").away/../$(basename "$program").away" "$program"
  refused "$stage" "$program linked through a file"; rm "$program"
  mv "$program.away" "$program"
  printf 'Refused at %s before any vault read: every unsafe state of %s\n' "$stage" "$program"
done
rm -r /root/elsewhere
# Every folder that decides which program is reached counts, not only the one holding it.
for folder in "$(dirname "$op")" /nix/store/stand-in /nix /root/.nix-profile /root/.volta/tools/image /root/.volta /root /usr; do
  case "$folder" in /root/.volta*) stage=NODE_VERSION;; *) stage=START;; esac
  mode="$(stat -c %a "$folder")"
  chmod o+w "$folder"; refused "$stage" "world-writable $folder"; chmod "$mode" "$folder"
  chmod g+w "$folder"; refused "$stage" "group-writable $folder"; chmod "$mode" "$folder"
done
printf 'Refused before any vault read: a loosely held folder anywhere above a program\n'
# A Homebrew cask as Homebrew installs it: op is a link into Caskroom, in folders the admin group (80) may write.
cask=/opt/homebrew/Caskroom/1password-cli/2.31.0
mkdir -p "$cask"
mv /opt/homebrew/bin/op "$cask/op"
ln -s ../Caskroom/1password-cli/2.31.0/op /opt/homebrew/bin/op
chgrp -R 80 /opt/homebrew
chmod 775 /opt/homebrew /opt/homebrew/bin /opt/homebrew/Caskroom /opt/homebrew/Caskroom/1password-cli "$cask"
rm -f /fixture/receipt
as_macos --revision "$revision" --receipt /fixture/receipt
grep -qx 'STAGE=OK' /fixture/receipt
rm /fixture/child-ran /fixture/item-reads
printf 'Homebrew cask link in admin-writable folders on macOS: accepted\n'
start=as_macos
# The link's folder decides where op leads, though the program it reaches is sound.
chgrp 0 /opt/homebrew/bin; refused START 'link folder writable by another group'; chgrp 80 /opt/homebrew/bin
chmod 775 "$cask/op"; refused START 'program writable by the admin group'; chmod 755 "$cask/op"
for folder in /opt/homebrew /opt; do
  mode="$(stat -c %a "$folder")"
  chmod o+w "$folder"; refused START "world-writable $folder on macOS"; chmod "$mode" "$folder"
done
for folder in /opt /usr /usr/bin /root/.volta "$(dirname "$node")"; do
  case "$folder" in /root*) stage=NODE_VERSION;; *) stage=START;; esac
  mode="$(stat -c %a "$folder")"
  chgrp 80 "$folder"; chmod g+w "$folder"
  refused "$stage" "admin-writable $folder, outside Homebrew"
  chmod "$mode" "$folder"; chgrp 0 "$folder"
done
start=as_linux
rm /opt/homebrew/bin/op
mv "$cask/op" /opt/homebrew/bin/op
rm -r /opt/homebrew/Caskroom
chgrp -R 0 /opt/homebrew
chmod 755 /opt/homebrew /opt/homebrew/bin
printf 'Refused: a loose link folder or program, and the admin group outside Homebrew on macOS\n'
env -i HOME=/fixture TMPDIR=/fixture PATH=/fixture/bin:/usr/bin:/bin OP_SERVICE_ACCOUNT_TOKEN=disposable-token-marker \
  scripts/bin/with-home-ops-secrets --revision "$revision" --receipt /fixture/ok-receipt
[ ! -e /fixture/path-used ]
# The job's stand-ins come first, in its own folder.
case "$(cat /fixture/child-path)" in "/tmp/hop-"*"/job-"*"/bin:$(dirname "$node"):/usr/bin:/bin") :;; *) cat /fixture/child-path; exit 1;; esac
rm -r /fixture/child-ran /fixture/item-reads /fixture/bin
printf 'Programs on PATH: never used, and the target search path is fixed\n'
for scope in '[{"name":"home-ops"},{"name":"agents"},{"name":"extra"}]' '[{"name":"home-ops"}]' '[{"name":"home-ops"},{"name":"home-ops"}]' '[null]' 'null'; do
  printf '%s\n' "$scope" > /fixture/scope
  rm -f /fixture/receipt
  if env -i HOME=/fixture TMPDIR=/fixture PATH=/fixture/bin:/usr/bin:/bin OP_SERVICE_ACCOUNT_TOKEN=disposable-token-marker \
    scripts/bin/with-home-ops-secrets --revision "$revision" --receipt /fixture/receipt; then exit 1; fi
  [ ! -e /fixture/child-ran ]
  [ ! -e /fixture/item-reads ]
  grep -qx 'STAGE=VAULT_SCOPE' /fixture/receipt
  grep -qx 'EXIT=1' /fixture/receipt
  if grep -q 'disposable-token-marker' /fixture/receipt; then exit 1; fi
done
printf 'Simulated invalid vault scopes: refused before item reads\n'
# The bug: OpenSSH splits or refuses an unquoted option value holding a space, such as the 1Password agent
# socket. Only the connection is stood in below; real OpenSSH parses the options each script passes.
cp /usr/bin/ssh /fixture/real-ssh
cp /usr/bin/ssh-keygen /fixture/real-ssh-keygen
spaced='/fixture/Group Containers'
mkdir -p "$spaced"
cp /fixture/test-key.pub "$spaced/identity key.pub"
cat > /usr/bin/ssh <<'EOF'
#!/bin/sh
[ -z "${OP_SERVICE_ACCOUNT_TOKEN+x}" ] || exit 9
parsed="$(/fixture/real-ssh -G "$@")" || exit 255
for expected in 'hostname 192.0.2.10' 'user root' 'identitiesonly yes' 'batchmode yes' 'stricthostkeychecking true' \
  'globalknownhostsfile /dev/null' 'identityfile /fixture/Group Containers/identity key.pub' \
  "identityagent $SSH_AUTH_SOCK" "userknownhostsfile $HOME_OPS_KNOWN_HOSTS"; do
  printf '%s\n' "$parsed" | grep -qxF "$expected" || exit 8
done
for command; do :; done
[ "$command" = '/usr/bin/systemctl is-active --quiet pihole-FTL' ] || exit 8
[ "$(cat /fixture/ssh-result)" = active ]
EOF
chmod +x /usr/bin/ssh
phone_status() {
  env -i HOME_OPS_PIHOLE_HOST=192.0.2.10 HOME_OPS_IDENTITY="$spaced/identity key.pub" \
    HOME_OPS_KNOWN_HOSTS="$spaced/known hosts" SSH_AUTH_SOCK="$spaced/agent.sock" \
    /usr/bin/python3 apps/pihole/scripts/phone-status.py
}
printf active > /fixture/ssh-result
phone_status
printf 'Simulated fixed status with spaced paths: active accepted\n'
printf inactive > /fixture/ssh-result
if phone_status; then exit 1; fi
printf 'Simulated fixed status with spaced paths: inactive rejected\n'
# Rule: OpenSSH reads each path the script passes back whole. Every pair of these names, as socket and known hosts.
printf active > /fixture/ssh-result
set -- 'a b' 'a  b' ' lead and trail ' "it's here" 'no #comment' 'key = value'
for socket_name; do
  for hosts_name; do
    env -i HOME_OPS_PIHOLE_HOST=192.0.2.10 HOME_OPS_IDENTITY="$spaced/identity key.pub" \
      HOME_OPS_KNOWN_HOSTS="/fixture/$hosts_name/$hosts_name" SSH_AUTH_SOCK="/fixture/$socket_name/$socket_name" \
      /usr/bin/python3 apps/pihole/scripts/phone-status.py || { echo "split: [$socket_name] [$hosts_name]"; exit 1; }
  done
done
printf 'Simulated fixed status: every pair of awkward path names read back whole\n'

# The setup, with the Pi-hole as a disposable home directory the real remote commands run in.
admin="$spaced/admin key.pub"
agent="$spaced/admin.sock"
cp /fixture/test-key.pub "$admin"
printf 'IdentityAgent "%s"\n' "$agent" > /fixture/ssh_config
keys=/fixture/pihole/.ssh/authorized_keys
original="$(cat /fixture/other-key.pub)"
installed="restrict,command=\"/usr/bin/systemctl is-active --quiet pihole-FTL\" $(cut -d' ' -f1,2 /fixture/test-key.pub)"
start_agent() {
  # ssh-agent prints the socket path unquoted, so only its pid can be taken from the output.
  SSH_AGENT_PID="$(ssh-agent -a "$agent" | sed -n 's/^SSH_AGENT_PID=\([0-9]*\);.*/\1/p')"
  export SSH_AGENT_PID
  SSH_AUTH_SOCK="$agent" ssh-add -q /fixture/test-key
}
start_agent
/usr/bin/python3 - <<'EOF'
import importlib.machinery, importlib.util
loader = importlib.machinery.SourceFileLoader('setup', '/source/scripts/bin/prepare-pihole-phone-ssh')
module = importlib.util.module_from_spec(importlib.util.spec_from_loader('setup', loader))
loader.exec_module(module)
for name in ('APPEND', 'VERIFY'):
    with open('/fixture/command-' + name, 'w') as out:
        out.write(getattr(module, name))
EOF
cat > /usr/bin/ssh-keygen <<'EOF'
#!/bin/sh
case "$1" in
-F) if [ -e /fixture/missing-host-key ]; then exit 1; fi; printf '%s ' "$2"; cat /fixture/test-key.pub; if [ -e /fixture/revoked-host-key ]; then printf '@revoked %s ' "$2"; cat /fixture/test-key.pub; fi; if [ -e /fixture/revoked-other-key ]; then printf '@revoked %s ' "$2"; cat /fixture/other-key.pub; fi;;
-Y) printf signed > /fixture/admin-signed; exec /fixture/real-ssh-keygen "$@";;
*) exit 1;;
esac
EOF
# The failure lines are OpenSSH's own words for each refusal.
cat > /usr/bin/ssh <<'EOF'
#!/bin/sh
[ -z "${OP_SERVICE_ACCOUNT_TOKEN+x}" ] || exit 9
if [ "$1" = -G ]; then exec /fixture/real-ssh -F /fixture/ssh_config "$@"; fi
parsed="$(/fixture/real-ssh -G "$@")" || exit 255
for expected in 'hostname 192.0.2.10' 'user root' 'identitiesonly yes' 'batchmode yes' 'stricthostkeychecking true' \
  'globalknownhostsfile /dev/null' 'identityfile /fixture/Group Containers/admin key.pub' \
  'identityagent /fixture/Group Containers/admin.sock'; do
  printf '%s\n' "$parsed" | grep -qxF "$expected" || exit 7
done
printf '%s\n' "$parsed" | grep -qx 'userknownhostsfile /tmp/hop-setup-[^ ]*/known_hosts' || exit 7
for command; do :; done
pihole() { HOME=/fixture/pihole sh -c "$command"; }
step=login
for name in APPEND VERIFY; do
  [ "$command" != "$(cat /fixture/command-$name)" ] || step=$name
done
[ "$step" != login ] || [ "$command" = true ] || { printf 'other\n' >> /fixture/setup-order; exit 7; }
case "$step" in
login)
  [ "$(cat /fixture/admin-signed)" = signed ] || exit 1
  if [ -e /fixture/fail-login ]; then cat /fixture/fail-login >&2; exit 255; fi
  printf 'login\n' >> /fixture/setup-order;;
APPEND)
  printf 'install\n' >> /fixture/setup-order
  if [ -e /fixture/fail-install-unsent ]; then echo 'Connection closed by 192.0.2.10 port 22' >&2; exit 255; fi
  pihole || exit $?
  if [ -e /fixture/fail-install ]; then echo 'Connection to 192.0.2.10 closed by remote host.' >&2; exit 255; fi;;
VERIFY)
  printf 'read-back\n' >> /fixture/setup-order
  [ ! -e /fixture/fail-verify ] || exit 1
  pihole;;
esac
EOF
cat > /opt/homebrew/bin/op <<'EOF'
#!/bin/sh
refuse() { echo '[ERROR] disposable-token-marker disposable-private-key-marker 192.0.2.10' >&2; exit 1; }
if [ -n "${OP_SERVICE_ACCOUNT_TOKEN+x}" ]; then
  [ "$OP_SERVICE_ACCOUNT_TOKEN" = disposable-token-marker ] || exit 9
  [ "$1" = --cache=false ] && [ "$2" = --config ] && [ -d "$3" ] && [ "$4" = read ] &&
    [ "$5" = 'op://home-ops/madeitem/private key?ssh-format=openssh' ] && [ "$#" -eq 5 ] || exit 8
  printf 'token-read\n' >> /fixture/setup-order
  if [ -e /fixture/token-denied-data ]; then printf 'disposable-private-key-marker'; exit 1; fi
  if [ -e /fixture/token-denied-blank ]; then printf ' \n\t'; exit 1; fi
  if [ -e /fixture/token-denied ]; then refuse; fi
  if [ -e /fixture/token-blank ]; then printf ' \n\t'; exit 0; fi
  [ ! -e /fixture/token-empty ] || exit 0
  printf 'disposable-private-key-marker'
  exit 0
fi
case "$*" in
*'item list'*) cat /fixture/setup-list;;
*'item create'*)
  case "$*" in *'--vault home-ops'*'--title pihole-phone-ssh'*'--ssh-generate-key ed25519'*'host-key[text]=ssh-ed25519 '*) :;; *) exit 7;; esac
  printf 'create\n' >> /fixture/setup-order
  [ ! -e /fixture/fail-create ] || refuse
  printf '{"id":"madeitem","title":"pihole-phone-ssh","category":"SSH_KEY","fields":[{"id":"public_key","type":"STRING","label":"public key","value":"%s"}]}\n' "$(cut -d' ' -f1,2 /fixture/test-key.pub)";;
*'op://home-ops/pihole/ip'*) echo 192.0.2.10;;
*'op://home-ops/dev-ssh-key/public'*) cat /fixture/test-key.pub;;
*'op://home-ops/madeitem/host-key'*) if [ -e /fixture/other-host-key ]; then cat /fixture/other-key.pub; else cat /fixture/test-key.pub; fi;;
*'op://home-ops/madeitem/public key'*)
  [ ! -e /fixture/fail-public-read ] || refuse
  if [ -e /fixture/other-public-half ]; then cat /fixture/other-key.pub; exit 0; fi
  if [ -e /fixture/rsa-public-half ]; then sed 's/^ssh-ed25519/ssh-rsa/' /fixture/test-key.pub; else cat /fixture/test-key.pub; fi;;
*) exit 1;;
esac
EOF
chmod +x /usr/bin/ssh-keygen /usr/bin/ssh /opt/homebrew/bin/op
mkdir -p /fixture/.ssh
touch /fixture/.ssh/known_hosts
fresh() {
  rm -rf /fixture/pihole /fixture/setup-receipt /fixture/setup-order /fixture/admin-signed
  rm -f /fixture/.ssh/pihole-phone-ssh.item
  rm -f /fixture/fail-* /fixture/token-* /fixture/missing-host-key /fixture/revoked-* /fixture/other-host-key /fixture/rsa-public-half /fixture/other-public-half
  mkdir -p /fixture/pihole/.ssh
  printf '%s\n' "$original" > "$keys"
  chmod 600 "$keys"
  printf '[]' > /fixture/setup-list
}
# run_setup <STAGE> <CLASS> [env assignments]
run_setup() {
  stage="$1" class="$2"
  shift 2
  rm -f /fixture/setup-receipt
  status=0
  env -i HOME=/fixture PATH=/usr/bin:/bin OP_SERVICE_ACCOUNT_TOKEN=disposable-token-marker "$@" \
    scripts/bin/prepare-pihole-phone-ssh --admin-public-key "${key:-$admin}" --receipt /fixture/setup-receipt > /fixture/setup-output 2>&1 || status=$?
  if ! { grep -qx "STAGE=$stage" /fixture/setup-receipt && grep -qx "CLASS=$class" /fixture/setup-receipt; }; then
    echo "expected STAGE=$stage CLASS=$class"; cat /fixture/setup-receipt /fixture/setup-output; exit 1
  fi
  if [ "$stage" = OK ]; then [ "$status" -eq 0 ]; else [ "$status" -eq 1 ]; fi
  [ ! -s /fixture/setup-output ]
  [ "$(stat -c %a /fixture/setup-receipt)" = 600 ]
  if grep -Eq 'disposable|192\.0\.2\.10|fixture|ssh-ed25519' /fixture/setup-receipt; then cat /fixture/setup-receipt; exit 1; fi
}
order() {
  if [ "$(cat /fixture/setup-order 2>/dev/null | tr '\n' ' ')" != "$1" ]; then echo "expected order: $1"; cat /fixture/setup-order; exit 1; fi
}
no_key() {
  if [ "$(cat "$keys")" != "$original" ] || [ "$(stat -c %a "$keys")" != 600 ]; then cat "$keys"; exit 1; fi
}
key_installed() { [ "$(grep -cxF "$installed" "$keys")" -eq 1 ] && grep -qxF "$original" "$keys"; }

fresh
run_setup OK none
order 'login create token-read install read-back '
key_installed
printf 'Simulated bootstrap: every stage in order, token read before key installation\n'

for refusal in 'root@192.0.2.10: Permission denied (publickey).=key-refused' 'Host key verification failed.=host-key' \
  'ssh: connect to host 192.0.2.10 port 22: Connection timed out=timeout' 'ssh: connect to host 192.0.2.10 port 22: Connection refused=unreachable'; do
  fresh
  printf '%s\n' "${refusal%=*}" > /fixture/fail-login
  run_setup ADMIN_LOGIN "${refusal##*=}"
  order ''
  no_key
done
fresh
mv /fixture/ssh_config /fixture/ssh_config.agent
: > /fixture/ssh_config
# A working agent whose path holds a double quote, which OpenSSH's quoting cannot carry.
quote_agent="$(ssh-agent -a '/fixture/a"quote.sock' | sed -n 's/^SSH_AGENT_PID=\([0-9]*\);.*/\1/p')"
SSH_AUTH_SOCK='/fixture/a"quote.sock' ssh-add -q /fixture/test-key
run_setup ADMIN_LOGIN options-refused SSH_AUTH_SOCK='/fixture/a"quote.sock'
kill "$quote_agent"
mv /fixture/ssh_config.agent /fixture/ssh_config
order ''
no_key
fresh
ssh-agent -k > /dev/null
run_setup ADMIN_SIGN no-agent
order ''
no_key
start_agent
printf 'Simulated bootstrap: a refused admin login names its class and writes nothing\n'
fresh
cp /fixture/ssh_config /fixture/ssh_config.agent
echo 'NoSuchOption yes' >> /fixture/ssh_config
run_setup SSH_CONFIG options-refused
: > /fixture/ssh_config
run_setup SSH_CONFIG check-failed
mv /fixture/ssh_config.agent /fixture/ssh_config
order ''
printf 'Simulated bootstrap: unreadable SSH settings or no agent setting report their own stage\n'
timeout 60 /usr/bin/python3 - <<'EOF'
import importlib.machinery, importlib.util, socket
loader = importlib.machinery.SourceFileLoader('setup', '/source/scripts/bin/prepare-pihole-phone-ssh')
module = importlib.util.module_from_spec(importlib.util.spec_from_loader('setup', loader))
loader.exec_module(module)
assert module.agent_class('/fixture/no-such.sock', 'key-refused') == 'no-agent'
busy = socket.socket(socket.AF_UNIX)
busy.bind('/fixture/busy.sock')
busy.listen(0)
waiting = []
for _ in range(3):
    client = socket.socket(socket.AF_UNIX)
    client.setblocking(False)
    client.connect_ex('/fixture/busy.sock')
    waiting.append(client)
assert module.agent_class('/fixture/busy.sock', 'key-refused') == 'timeout'
EOF
printf 'Simulated bootstrap: a busy agent socket cannot hold the receipt back\n'

fresh
: > /fixture/fail-create
run_setup ITEM_CREATE command-failed
order 'login create '
no_key
fresh
: > /fixture/fail-public-read
run_setup PUBLIC_KEY_READ command-failed
order 'login create '
no_key
printf 'Simulated bootstrap: item creation and public key read report their own stages\n'
# The key recorded is the one creation returned, so a different key read back is never installed.
fresh
: > /fixture/other-public-half
run_setup PUBLIC_KEY_READ check-failed
order 'login create '
no_key
[ "$(cat /fixture/.ssh/pihole-phone-ssh.item)" = "madeitem $(cut -d' ' -f1,2 /fixture/test-key.pub)" ]
printf 'Simulated bootstrap: a key that differs from the one created is refused before installation\n'

for result in denied:command-failed empty:check-failed denied-data:command-failed blank:check-failed denied-blank:command-failed; do
  fresh
  : > "/fixture/token-${result%:*}"
  run_setup TOKEN_READ "${result#*:}"
  order 'login create token-read '
  no_key
done
printf 'Simulated bootstrap: failed, empty and blank token reads stop before key installation\n'

# Rules: the key is installed only after the token read; a failed install or read-back says a key may be left;
# no run removes a line from authorized_keys; no run makes a second item. Every single failing step, with and
# without an item already recorded.
made='[{"id":"madeitem","title":"pihole-phone-ssh","category":"SSH_KEY"}]'
record=/fixture/.ssh/pihole-phone-ssh.item
have_item() {
  printf '%s' "$made" > /fixture/setup-list
  printf 'madeitem %s\n' "$(cut -d' ' -f1,2 /fixture/test-key.pub)" > "$record"
  chmod 600 "$record"
}
cases=0
for item in none made; do
  for fault in none login create public-read token install-unsent install-lost verify; do
    fresh
    [ "$item" = none ] || have_item
    case "$item" in none) before='login create ';; made) before='login ';; esac
    appended=no
    left=no
    case "$fault" in
    none) expected='OK none'; steps="${before}token-read install read-back "; appended=yes;;
    login) printf 'Host key verification failed.\n' > /fixture/fail-login; expected='ADMIN_LOGIN host-key'; steps='';;
    create)
      : > /fixture/fail-create
      if [ "$item" = none ]; then expected='ITEM_CREATE command-failed'; steps="$before"
      else expected='OK none'; steps="${before}token-read install read-back "; appended=yes; fi;;
    public-read) : > /fixture/fail-public-read; expected='PUBLIC_KEY_READ command-failed'; steps="$before";;
    token) : > /fixture/token-denied; expected='TOKEN_READ command-failed'; steps="${before}token-read ";;
    install-unsent) : > /fixture/fail-install-unsent; expected='KEY_INSTALL command-failed'; steps="${before}token-read install "; left=yes;;
    install-lost) : > /fixture/fail-install; expected='KEY_INSTALL command-failed'; steps="${before}token-read install "; appended=yes; left=yes;;
    verify) : > /fixture/fail-verify; expected='KEY_VERIFY remote-command-failed'; steps="${before}token-read install read-back "; appended=yes; left=yes;;
    esac
    run_setup "${expected% *}" "${expected#* }"
    order "$steps"
    if [ "$left" = yes ]; then grep -qx 'LEFTOVER=possible' /fixture/setup-receipt
    elif grep -q '^LEFTOVER=' /fixture/setup-receipt; then exit 1; fi
    if [ "$appended" = yes ]; then key_installed; else no_key; fi
    # A record holds the item and its public half, or does not exist.
    if [ "$item" = made ] || { [ "$fault" != login ] && [ "$fault" != create ]; }; then
      [ "$(cat "$record")" = "madeitem $(cut -d' ' -f1,2 /fixture/test-key.pub)" ]
      [ "$(stat -c %a "$record")" = 600 ]
    else [ ! -e "$record" ]; fi
    cases=$((cases + 1))
  done
done
[ "$cases" -eq 16 ]
printf 'Simulated bootstrap: all %s cases of a failing step keep the install, leftover and item rules\n' "$cases"

# A rerun finishes over a leftover line without adding it twice.
fresh
: > /fixture/fail-verify
run_setup KEY_VERIFY remote-command-failed
rm /fixture/fail-verify /fixture/admin-signed /fixture/setup-order
printf '%s' "$made" > /fixture/setup-list
run_setup OK none
order 'login token-read install read-back '
key_installed
if grep -q '^LEFTOVER=' /fixture/setup-receipt; then exit 1; fi
printf 'Simulated bootstrap: a rerun finishes over a leftover key without adding it twice\n'

# A rerun continues with the item an earlier run recorded, and only with that one.
fresh
: > /fixture/token-denied
run_setup TOKEN_READ command-failed
rm /fixture/token-denied /fixture/admin-signed /fixture/setup-order
printf '%s' "$made" > /fixture/setup-list
touch -d '2000-01-01' "$record"
written="$(stat -c '%i %Y' "$record")"
run_setup OK none
[ "$(stat -c '%i %Y' "$record")" = "$written" ]
order 'login token-read install read-back '
key_installed
printf 'Simulated bootstrap: a rerun reuses the recorded item without creating another\n'
# No record, another item's, and one without the public half.
for stale in '' "otheritem $(cut -d' ' -f1,2 /fixture/test-key.pub)" madeitem; do
  fresh
  printf '%s' "$made" > /fixture/setup-list
  [ -z "$stale" ] || printf '%s\n' "$stale" > "$record"
  run_setup INPUTS check-failed
  order ''
  no_key
done
fresh
have_item
printf 'madeitem %s\n' "$(cut -d' ' -f1,2 /fixture/other-key.pub)" > "$record"
run_setup PUBLIC_KEY_READ check-failed
order 'login '
no_key
printf 'Simulated bootstrap: an item this setup did not record, or with another public half, is refused\n'
for list in '[{"id":"madeitem","title":"renamed","category":"SSH_KEY"}]' '[]'; do
  fresh
  have_item
  printf '%s' "$list" > /fixture/setup-list
  run_setup INPUTS check-failed
  order ''
  no_key
done
printf 'Simulated bootstrap: a renamed or missing recorded item is never followed by a second one\n'
for list in '[{"title":"pihole-phone-ssh"}]' '[{"title":"pihole-phone-ssh","category":"LOGIN"}]' \
  '[{"id":"madeitem","title":"pihole-phone-ssh","category":"SSH_KEY"},{"id":"madeitem","title":"pihole-phone-ssh","category":"SSH_KEY"}]'; do
  fresh
  have_item
  printf '%s' "$list" > /fixture/setup-list
  run_setup INPUTS check-failed
  order ''
  no_key
done
fresh
have_item
: > /fixture/other-host-key
run_setup ITEM_CHECK check-failed
order ''
no_key
fresh
have_item
: > /fixture/rsa-public-half
run_setup PUBLIC_KEY_READ check-failed
order 'login '
no_key
printf 'Simulated bootstrap: a different item with the same title is never used or replaced\n'

fresh
rm -f /fixture/setup-receipt
if env -i HOME=/fixture PATH=/usr/bin:/bin \
  scripts/bin/prepare-pihole-phone-ssh --admin-public-key "$admin" --receipt /fixture/setup-receipt; then exit 1; fi
grep -qx 'STAGE=AUTH_ROUTE' /fixture/setup-receipt
grep -qx 'CLASS=check-failed' /fixture/setup-receipt
order ''
printf 'Simulated bootstrap: missing service token rejected before writes\n'

fresh
key=/fixture/other-key.pub
run_setup INPUTS check-failed
unset key
order ''
printf 'Simulated bootstrap: unlisted admin key rejected before writes\n'
fresh
: > /fixture/missing-host-key
run_setup HOST_KEY host-key
order ''
printf 'Simulated bootstrap: missing trusted host key rejected before writes\n'
fresh
: > /fixture/revoked-host-key
run_setup HOST_KEY check-failed
[ ! -e /fixture/admin-signed ]
order ''
printf 'Simulated bootstrap: revoked trusted key rejected before signing or writes\n'
fresh
: > /fixture/revoked-other-key
run_setup OK none
key_installed
printf 'Simulated bootstrap: a different revoked key does not revoke the trusted pin\n'
ssh-agent -k > /dev/null
