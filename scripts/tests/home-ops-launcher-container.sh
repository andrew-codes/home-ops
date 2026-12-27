#!/bin/sh
set -eu
mkdir -p /opt/homebrew/bin /fixture/bin
ssh-keygen -q -t ed25519 -N '' -f /fixture/test-key
ssh-keygen -q -t ed25519 -N '' -f /fixture/other-key
cat > /fixture/bin/git <<'EOF'
#!/bin/sh
[ -z "${OP_SERVICE_ACCOUNT_TOKEN+x}" ] || exit 9
case "$1 $2" in
'rev-parse --show-toplevel') if [ -e /fixture/git-root ]; then cat /fixture/git-root; else printf '%s\n' /source; fi;;
'rev-parse HEAD') if [ -e /fixture/git-head ]; then cat /fixture/git-head; else printf '%s\n' 0123456789012345678901234567890123456789; fi;;
'status --porcelain') if [ -e /fixture/git-dirty ]; then printf '%s\n' ' M script'; fi;;
*) exit 1;;
esac
EOF
cat > /fixture/bin/node <<'EOF'
#!/bin/sh
[ -z "${OP_SERVICE_ACCOUNT_TOKEN+x}" ] || exit 9
if [ "${1:-}" = --version ]; then if [ -e /fixture/bad-node ]; then echo v26.13.1; else echo v26.15.1; fi; exit 0; fi
[ -S "$SSH_AUTH_SOCK" ] && [ "${OP_VAULT:-}" = home-ops ] && [ "${NX_DAEMON:-}" = false ] || exit 1
[ "${NX_LOAD_DOT_ENV_FILES:-}" = false ] && [ "${YARN_INJECT_ENVIRONMENT_FILES:-}" = /dev/null ] || exit 1
printf '%s\n' "$SSH_AGENT_PID" > /fixture/agent-pid
printf '%s\n' invoked > /fixture/child-ran
EOF
cat > /opt/homebrew/bin/op <<'EOF'
#!/bin/sh
[ "${OP_SERVICE_ACCOUNT_TOKEN:-}" = disposable-token-marker ] || exit 9
case "$*" in *' read '*) printf read >> /fixture/item-reads;; esac
case "$*" in
*'vault list'*) cat /fixture/scope;;
*'op://home-ops/pihole/ip'*) printf '%s\n' 192.0.2.10;;
*'op://home-ops/pihole-phone-ssh/host-key'*|*'op://home-ops/pihole-phone-ssh/public key'*) cat /fixture/test-key.pub;;
*'op://home-ops/pihole-phone-ssh/private key'*) cat /fixture/test-key;;
*) exit 1;;
esac
EOF
chmod +x /fixture/bin/git /fixture/bin/node /opt/homebrew/bin/op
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
        /source/scripts/bin/with-home-ops-secrets --revision 0123456789012345678901234567890123456789 --receipt /fixture/untrusted-receipt --node /fixture/bin/node; then exit 1; fi
      [ ! -e /fixture/untrusted-imported ]
      [ ! -e /fixture/startup-injected ]
      grep -qx 'STAGE=WORKTREE' /fixture/untrusted-receipt
      printf 'Unverified root=%s head=%s clean=%s: no worktree code imported\n' "$root_matches" "$head_matches" "$clean"
    done
  done
done
rm -f /fixture/git-root /fixture/git-head /fixture/git-dirty
mkdir -p /fixture/reviewed/scripts/bin /fixture/reviewed/scripts/lib
cp /source/scripts/bin/with-home-ops-secrets /fixture/reviewed/scripts/bin/
cp /fixture/untrusted/scripts/lib/home_ops_scope.py /fixture/reviewed/scripts/lib/
printf '%s\n' /fixture/reviewed > /fixture/git-root
printf '%s\n' '[{"name":"home-ops"},{"name":"agents"}]' > /fixture/scope
cd /fixture/reviewed
env -i HOME=/fixture TMPDIR=/fixture PATH=/fixture/bin:/usr/bin:/bin OP_SERVICE_ACCOUNT_TOKEN=disposable-token-marker \
  scripts/bin/with-home-ops-secrets --revision 0123456789012345678901234567890123456789 --receipt /fixture/reviewed-receipt --node /fixture/bin/node
[ ! -e /fixture/untrusted-imported ]
grep -qx 'STAGE=OK' /fixture/reviewed-receipt
rm /fixture/git-root /fixture/child-ran /fixture/item-reads
printf 'Clean pinned worktree: ignored helper code was not imported\n'
cd /source
printf '%s\n' '[{"name":"home-ops"},{"name":"agents"}]' > /fixture/scope
revision=0123456789012345678901234567890123456789
env -i HOME=/fixture TMPDIR=/fixture PATH=/fixture/bin:/usr/bin:/bin OP_SERVICE_ACCOUNT_TOKEN=disposable-token-marker \
  scripts/bin/with-home-ops-secrets --revision "$revision" --receipt /fixture/receipt --node /fixture/bin/node
[ "$(cat /fixture/child-ran)" = invoked ]
if kill -0 "$(cat /fixture/agent-pid)" 2>/dev/null; then exit 1; fi
[ "$(stat -c %a /fixture/receipt)" = 600 ]
printf 'TARGET=pihole:phone-status\nREVISION=%s\nSTAGE=OK\nEXIT=0\n' "$revision" > /fixture/expected
cmp /fixture/receipt /fixture/expected
printf "Simulated allowed scope:\n"
cat /fixture/receipt
if grep -q 'disposable-token-marker' /fixture/receipt; then exit 1; fi
rm /fixture/child-ran /fixture/receipt /fixture/item-reads
: > /fixture/bad-node
if env -i HOME=/fixture TMPDIR=/fixture PATH=/fixture/bin:/usr/bin:/bin OP_SERVICE_ACCOUNT_TOKEN=disposable-token-marker \
  scripts/bin/with-home-ops-secrets --revision "$revision" --receipt /fixture/receipt --node /fixture/bin/node; then exit 1; fi
[ ! -e /fixture/child-ran ]
[ ! -e /fixture/item-reads ]
if ! grep -qx 'STAGE=NODE_VERSION' /fixture/receipt; then cat /fixture/receipt; exit 1; fi
grep -qx 'EXIT=1' /fixture/receipt
rm /fixture/bad-node /fixture/receipt
printf 'Unsupported Node version: reported before vault reads\n'
for scope in '[{"name":"home-ops"},{"name":"agents"},{"name":"extra"}]' '[{"name":"home-ops"}]' '[{"name":"home-ops"},{"name":"home-ops"}]' '[null]' 'null'; do
  printf '%s\n' "$scope" > /fixture/scope
  rm -f /fixture/receipt
  if env -i HOME=/fixture TMPDIR=/fixture PATH=/fixture/bin:/usr/bin:/bin OP_SERVICE_ACCOUNT_TOKEN=disposable-token-marker \
    scripts/bin/with-home-ops-secrets --revision "$revision" --receipt /fixture/receipt --node /fixture/bin/node; then exit 1; fi
  [ ! -e /fixture/child-ran ]
  [ ! -e /fixture/item-reads ]
  grep -qx 'STAGE=VAULT_SCOPE' /fixture/receipt
  grep -qx 'EXIT=1' /fixture/receipt
  if grep -q 'disposable-token-marker' /fixture/receipt; then exit 1; fi
done
printf 'Simulated invalid vault scopes: refused before item reads\n'
cat > /usr/bin/ssh <<'EOF'
#!/bin/sh
[ -z "${OP_SERVICE_ACCOUNT_TOKEN+x}" ] || exit 9
[ "$*" = '-F /dev/null -i /fixture/identity.pub -o IdentitiesOnly=yes -o BatchMode=yes -o StrictHostKeyChecking=yes -o GlobalKnownHostsFile=/dev/null -o UserKnownHostsFile=/fixture/known_hosts -o IdentityAgent=/fixture/agent.sock root@192.0.2.10 /usr/bin/systemctl is-active --quiet pihole-FTL' ] || exit 8
[ "$(cat /fixture/ssh-result)" = active ]
EOF
chmod +x /usr/bin/ssh
printf active > /fixture/ssh-result
env -i HOME_OPS_PIHOLE_HOST=192.0.2.10 HOME_OPS_IDENTITY=/fixture/identity.pub \
  HOME_OPS_KNOWN_HOSTS=/fixture/known_hosts SSH_AUTH_SOCK=/fixture/agent.sock \
  /usr/bin/python3 apps/pihole/scripts/phone-status.py
printf 'Simulated fixed status: active accepted\n'
printf inactive > /fixture/ssh-result
if env -i HOME_OPS_PIHOLE_HOST=192.0.2.10 HOME_OPS_IDENTITY=/fixture/identity.pub \
  HOME_OPS_KNOWN_HOSTS=/fixture/known_hosts SSH_AUTH_SOCK=/fixture/agent.sock \
  /usr/bin/python3 apps/pihole/scripts/phone-status.py; then exit 1; fi
printf 'Simulated fixed status: inactive rejected\n'
cp /fixture/test-key.pub /fixture/admin.pub
cat > /usr/bin/ssh-keygen <<'EOF'
#!/bin/sh
case "$1" in
-F) if [ -e /fixture/missing-host-key ]; then exit 1; fi; printf '%s ' "$2"; cat /fixture/test-key.pub; if [ -e /fixture/revoked-host-key ]; then printf '@revoked %s ' "$2"; cat /fixture/test-key.pub; fi; if [ -e /fixture/revoked-other-key ]; then printf '@revoked %s ' "$2"; cat /fixture/other-key.pub; fi;;
-Y) [ "$2" = sign ] || exit 1; cat >/dev/null; printf signed > /fixture/admin-signed;;
*) exit 1;;
esac
EOF
cat > /usr/bin/ssh <<'EOF'
#!/bin/sh
[ -z "${OP_SERVICE_ACCOUNT_TOKEN+x}" ] || exit 9
if [ "$1" = -G ]; then echo 'identityagent /fixture/admin.sock'; exit 0; fi
case "$*" in *'-F /dev/null'*'StrictHostKeyChecking=yes'*'GlobalKnownHostsFile=/dev/null'*'IdentityAgent=/fixture/admin.sock'*'root@192.0.2.10'*) :;; *) exit 7;; esac
case "$*" in
*'root@192.0.2.10 true') [ "$(cat /fixture/admin-signed)" = signed ]; printf login > /fixture/admin-login;;
*'authorized_keys'*)
  IFS= read -r line
  key="$(cut -d' ' -f1,2 /fixture/test-key.pub)"
  [ "$line" = "restrict,command=\"/usr/bin/systemctl is-active --quiet pihole-FTL\" $key" ] || exit 2
  case "$*" in *'mkdir -p'*) printf 'install\n' >> /fixture/setup-order; printf installed > /fixture/installed;; *) [ "$(cat /fixture/installed)" = installed ] || exit 1; if [ -e /fixture/fail-verify ]; then exit 1; fi; printf verified > /fixture/verified;; esac;;
*) exit 1;;
esac
EOF
cat > /opt/homebrew/bin/op <<'EOF'
#!/bin/sh
if [ -n "${OP_SERVICE_ACCOUNT_TOKEN+x}" ]; then
  [ "$OP_SERVICE_ACCOUNT_TOKEN" = disposable-token-marker ] || exit 9
  [ "$1" = --cache=false ] && [ "$2" = --config ] && [ -d "$3" ] && [ "$4" = read ] &&
    [ "$5" = 'op://home-ops/pihole-phone-ssh/private key?ssh-format=openssh' ] && [ "$#" -eq 5 ] || exit 8
  [ "$(cat /fixture/item-created)" = created ] || exit 7
  printf 'token-read\n' >> /fixture/setup-order
  if [ -e /fixture/token-denied-data ]; then printf 'disposable-private-key-marker'; exit 1; fi
  if [ -e /fixture/token-denied-blank ]; then printf ' \n\t'; exit 1; fi
  if [ -e /fixture/token-denied ]; then printf 'disposable-token-marker disposable-private-key-marker\n' >&2; exit 1; fi
  if [ -e /fixture/token-blank ]; then printf ' \n\t'; exit 0; fi
  [ ! -e /fixture/token-empty ] || exit 0
  printf 'disposable-private-key-marker'
  exit 0
fi
case "$*" in
*'item list'*) cat /fixture/setup-list;;
*'item create'*) [ "$(cat /fixture/admin-login)" = login ] || exit 8; case "$*" in *'--vault home-ops'*'--title pihole-phone-ssh'*'--ssh-generate-key ed25519'*'host-key[text]=ssh-ed25519 '*) :;; *) exit 7;; esac; printf created > /fixture/item-created;;
*'op://home-ops/pihole/ip'*) echo 192.0.2.10;;
*'op://home-ops/dev-ssh-key/public'*|*'op://home-ops/pihole-phone-ssh/public key'*) cat /fixture/test-key.pub;;
*) exit 1;;
esac
EOF
chmod +x /usr/bin/ssh-keygen /usr/bin/ssh /opt/homebrew/bin/op
mkdir -p /fixture/.ssh
touch /fixture/.ssh/known_hosts
printf '[]' > /fixture/setup-list
env -i HOME=/fixture PATH=/usr/bin:/bin OP_SERVICE_ACCOUNT_TOKEN=disposable-token-marker \
  scripts/bin/prepare-pihole-phone-ssh --admin-public-key /fixture/admin.pub --receipt /fixture/setup-receipt > /fixture/setup-output 2>&1
[ ! -s /fixture/setup-output ]
[ "$(cat /fixture/item-created)" = created ]
[ "$(cat /fixture/setup-order)" = "$(printf 'token-read\ninstall')" ]
[ "$(cat /fixture/installed)" = installed ]
[ "$(cat /fixture/verified)" = verified ]
grep -qx 'STAGE=OK' /fixture/setup-receipt
[ "$(stat -c %a /fixture/setup-receipt)" = 600 ]
if grep -Eq 'disposable-(token|private-key)-marker' /fixture/setup-receipt; then exit 1; fi
printf 'Simulated bootstrap: token read precedes restricted key installation and verification\n'
rm /fixture/item-created /fixture/installed /fixture/verified /fixture/setup-receipt /fixture/admin-signed /fixture/admin-login /fixture/setup-order
for result in denied empty denied-data blank denied-blank; do
  : > "/fixture/token-$result"
  if env -i HOME=/fixture PATH=/usr/bin:/bin OP_SERVICE_ACCOUNT_TOKEN=disposable-token-marker \
    scripts/bin/prepare-pihole-phone-ssh --admin-public-key /fixture/admin.pub --receipt /fixture/setup-receipt > /fixture/setup-output 2>&1; then exit 1; fi
  [ ! -s /fixture/setup-output ]
  [ "$(cat /fixture/item-created)" = created ]
  [ ! -e /fixture/installed ]
  [ "$(cat /fixture/setup-order)" = token-read ]
  grep -qx 'STAGE=TOKEN_READ' /fixture/setup-receipt
  if grep -Eq 'disposable-(token|private-key)-marker' /fixture/setup-receipt; then exit 1; fi
  rm "/fixture/token-$result" /fixture/item-created /fixture/setup-receipt /fixture/admin-signed /fixture/admin-login /fixture/setup-order
done
printf 'Simulated bootstrap: failed, empty and blank token reads stop before key installation\n'
printf '[{"title":"pihole-phone-ssh"}]' > /fixture/setup-list
if env -i HOME=/fixture PATH=/usr/bin:/bin OP_SERVICE_ACCOUNT_TOKEN=disposable-token-marker \
  scripts/bin/prepare-pihole-phone-ssh --admin-public-key /fixture/admin.pub --receipt /fixture/setup-receipt; then exit 1; fi
[ ! -e /fixture/item-created ]
[ ! -e /fixture/installed ]
grep -qx 'STAGE=INPUTS' /fixture/setup-receipt
printf 'Simulated bootstrap: existing item rejected before writes\n'
rm /fixture/setup-receipt
printf '[]' > /fixture/setup-list
if env -i HOME=/fixture PATH=/usr/bin:/bin \
  scripts/bin/prepare-pihole-phone-ssh --admin-public-key /fixture/admin.pub --receipt /fixture/setup-receipt; then exit 1; fi
[ ! -e /fixture/item-created ]
[ ! -e /fixture/installed ]
grep -qx 'STAGE=AUTH_ROUTE' /fixture/setup-receipt
printf 'Simulated bootstrap: missing service token rejected before writes\n'

rm /fixture/setup-receipt
if env -i HOME=/fixture PATH=/usr/bin:/bin OP_SERVICE_ACCOUNT_TOKEN=disposable-token-marker \
  scripts/bin/prepare-pihole-phone-ssh --admin-public-key /fixture/other-key.pub --receipt /fixture/setup-receipt; then exit 1; fi
[ ! -e /fixture/item-created ]
[ ! -e /fixture/installed ]
grep -qx 'STAGE=INPUTS' /fixture/setup-receipt
printf 'Simulated bootstrap: unlisted admin key rejected before writes\n'
rm /fixture/setup-receipt
: > /fixture/missing-host-key
if env -i HOME=/fixture PATH=/usr/bin:/bin OP_SERVICE_ACCOUNT_TOKEN=disposable-token-marker \
  scripts/bin/prepare-pihole-phone-ssh --admin-public-key /fixture/admin.pub --receipt /fixture/setup-receipt; then exit 1; fi
[ ! -e /fixture/item-created ]
[ ! -e /fixture/installed ]
grep -qx 'STAGE=HOST_KEY' /fixture/setup-receipt
printf 'Simulated bootstrap: missing trusted host key rejected before writes\n'
rm /fixture/setup-receipt /fixture/missing-host-key
: > /fixture/fail-verify
if env -i HOME=/fixture PATH=/usr/bin:/bin OP_SERVICE_ACCOUNT_TOKEN=disposable-token-marker \
  scripts/bin/prepare-pihole-phone-ssh --admin-public-key /fixture/admin.pub --receipt /fixture/setup-receipt; then exit 1; fi
[ "$(cat /fixture/item-created)" = created ]
[ "$(cat /fixture/installed)" = installed ]
grep -qx 'STAGE=KEY_VERIFY' /fixture/setup-receipt
printf 'Simulated bootstrap: failed read-back reports possible partial setup\n'

rm /fixture/setup-receipt /fixture/fail-verify /fixture/item-created /fixture/installed /fixture/admin-signed /fixture/admin-login
: > /fixture/revoked-host-key
if env -i HOME=/fixture PATH=/usr/bin:/bin OP_SERVICE_ACCOUNT_TOKEN=disposable-token-marker \
  scripts/bin/prepare-pihole-phone-ssh --admin-public-key /fixture/admin.pub --receipt /fixture/setup-receipt; then exit 1; fi
[ ! -e /fixture/admin-signed ]
[ ! -e /fixture/item-created ]
[ ! -e /fixture/installed ]
grep -qx 'STAGE=HOST_KEY' /fixture/setup-receipt
printf 'Simulated bootstrap: revoked trusted key rejected before signing or writes\n'

rm /fixture/setup-receipt /fixture/revoked-host-key
: > /fixture/revoked-other-key
env -i HOME=/fixture PATH=/usr/bin:/bin OP_SERVICE_ACCOUNT_TOKEN=disposable-token-marker \
  scripts/bin/prepare-pihole-phone-ssh --admin-public-key /fixture/admin.pub --receipt /fixture/setup-receipt
[ "$(cat /fixture/verified)" = verified ]
grep -qx 'STAGE=OK' /fixture/setup-receipt
printf 'Simulated bootstrap: a different revoked key does not revoke the trusted pin\n'
