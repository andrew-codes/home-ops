#!/bin/sh
set -eu
mkdir -p /opt/homebrew/bin /fixture/bin
ssh-keygen -q -t ed25519 -N '' -f /fixture/test-key
cat > /fixture/bin/git <<'EOF'
#!/bin/sh
[ -z "${OP_SERVICE_ACCOUNT_TOKEN+x}" ] || exit 9
case "$1 $2" in
'rev-parse --show-toplevel') printf '%s\n' /source;;
'rev-parse HEAD') printf '%s\n' 0123456789012345678901234567890123456789;;
'status --porcelain') :;;
*) exit 1;;
esac
EOF
cat > /fixture/bin/node <<'EOF'
#!/bin/sh
[ -z "${OP_SERVICE_ACCOUNT_TOKEN+x}" ] || exit 9
if [ "${1:-}" = --version ]; then echo v26.15.1; exit 0; fi
[ -S "$SSH_AUTH_SOCK" ] && [ "${OP_VAULT:-}" = home-ops ] && [ "${NX_DAEMON:-}" = false ] || exit 1
printf '%s\n' invoked > /fixture/child-ran
EOF
cat > /opt/homebrew/bin/op <<'EOF'
#!/bin/sh
[ "${OP_SERVICE_ACCOUNT_TOKEN:-}" = disposable-token-marker ] || exit 9
case "$*" in
*'vault list'*) cat /fixture/scope;;
*'op://home-ops/pihole/ip'*) printf '%s\n' 192.0.2.10;;
*'op://home-ops/pihole-phone-ssh/host-key'*|*'op://home-ops/pihole-phone-ssh/public key'*) cat /fixture/test-key.pub;;
*'op://home-ops/pihole-phone-ssh/private key'*) cat /fixture/test-key;;
*) exit 1;;
esac
EOF
chmod +x /fixture/bin/git /fixture/bin/node /opt/homebrew/bin/op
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
if env -i HOME=/fixture TMPDIR=/fixture PATH=/fixture/bin:/usr/bin:/bin OP_SERVICE_ACCOUNT_TOKEN=disposable-token-marker \
  /usr/bin/python3 /source/scripts/bin/with-home-ops-secrets --revision 0123456789012345678901234567890123456789 --receipt /fixture/untrusted-receipt --node /fixture/bin/node; then exit 1; fi
[ ! -e /fixture/untrusted-imported ]
grep -qx 'STAGE=WORKTREE' /fixture/untrusted-receipt
printf 'Unverified worktree: code not imported before revision check\n'
cd /source
printf '%s\n' '[{"name":"home-ops"},{"name":"agents"}]' > /fixture/scope
revision=0123456789012345678901234567890123456789
env -i HOME=/fixture TMPDIR=/fixture PATH=/fixture/bin:/usr/bin:/bin OP_SERVICE_ACCOUNT_TOKEN=disposable-token-marker \
  /usr/bin/python3 scripts/bin/with-home-ops-secrets --revision "$revision" --receipt /fixture/receipt --node /fixture/bin/node
[ "$(cat /fixture/child-ran)" = invoked ]
[ "$(stat -c %a /fixture/receipt)" = 600 ]
printf 'TARGET=pihole:phone-status\nREVISION=%s\nSTAGE=OK\nEXIT=0\n' "$revision" > /fixture/expected
cmp /fixture/receipt /fixture/expected
printf "Simulated allowed scope:\n"
cat /fixture/receipt
! grep -q 'disposable-token-marker' /fixture/receipt
rm /fixture/child-ran /fixture/receipt
printf '%s\n' '[{"name":"home-ops"},{"name":"agents"},{"name":"extra"}]' > /fixture/scope
if env -i HOME=/fixture TMPDIR=/fixture PATH=/fixture/bin:/usr/bin:/bin OP_SERVICE_ACCOUNT_TOKEN=disposable-token-marker \
  /usr/bin/python3 scripts/bin/with-home-ops-secrets --revision "$revision" --receipt /fixture/receipt --node /fixture/bin/node; then exit 1; fi
[ ! -e /fixture/child-ran ]
grep -qx 'STAGE=VAULT_SCOPE' /fixture/receipt
grep -qx 'EXIT=1' /fixture/receipt
printf 'Simulated extra vault:\n'
cat /fixture/receipt
! grep -q 'disposable-token-marker' /fixture/receipt
cat > /usr/bin/ssh <<'EOF'
#!/bin/sh
[ -z "${OP_SERVICE_ACCOUNT_TOKEN+x}" ] || exit 9
[ "$*" = '-F /dev/null -i /fixture/identity.pub -o IdentitiesOnly=yes -o BatchMode=yes -o StrictHostKeyChecking=yes -o UserKnownHostsFile=/fixture/known_hosts -o IdentityAgent=/fixture/agent.sock root@192.0.2.10 /usr/bin/systemctl is-active --quiet pihole-FTL' ] || exit 8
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
-F) printf '%s ' "$2"; cat /fixture/test-key.pub;;
-Y) [ "$2" = sign ] || exit 1; cat >/dev/null; printf signed > /fixture/admin-signed;;
*) exit 1;;
esac
EOF
cat > /usr/bin/ssh <<'EOF'
#!/bin/sh
[ -z "${OP_SERVICE_ACCOUNT_TOKEN+x}" ] || exit 9
if [ "$1" = -G ]; then echo 'identityagent /fixture/admin.sock'; exit 0; fi
case "$*" in *'-F /dev/null'*'StrictHostKeyChecking=yes'*'IdentityAgent=/fixture/admin.sock'*'root@192.0.2.10'*) :;; *) exit 7;; esac
case "$*" in
*'root@192.0.2.10 true') [ "$(cat /fixture/admin-signed)" = signed ]; printf login > /fixture/admin-login;;
*'authorized_keys'*)
  IFS= read -r line
  key="$(cut -d' ' -f1,2 /fixture/test-key.pub)"
  [ "$line" = "restrict,command=\"/usr/bin/systemctl is-active --quiet pihole-FTL\" $key" ] || exit 2
  case "$*" in *'mkdir -p'*) printf installed > /fixture/installed;; *) [ "$(cat /fixture/installed)" = installed ];; esac;;
*) exit 1;;
esac
EOF
cat > /opt/homebrew/bin/op <<'EOF'
#!/bin/sh
[ -z "${OP_SERVICE_ACCOUNT_TOKEN+x}" ] || exit 9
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
env -i HOME=/fixture PATH=/usr/bin:/bin \
  /usr/bin/python3 scripts/bin/prepare-pihole-phone-ssh --admin-public-key /fixture/admin.pub --receipt /fixture/setup-receipt
[ "$(cat /fixture/item-created)" = created ]
[ "$(cat /fixture/installed)" = installed ]
grep -qx 'STAGE=OK' /fixture/setup-receipt
[ "$(stat -c %a /fixture/setup-receipt)" = 600 ]
! grep -q 'disposable-token-marker' /fixture/setup-receipt
printf 'Simulated bootstrap: restricted key installed and verified\n'
rm /fixture/item-created /fixture/installed /fixture/setup-receipt /fixture/admin-signed /fixture/admin-login
printf '[{"title":"pihole-phone-ssh"}]' > /fixture/setup-list
if env -i HOME=/fixture PATH=/usr/bin:/bin \
  /usr/bin/python3 scripts/bin/prepare-pihole-phone-ssh --admin-public-key /fixture/admin.pub --receipt /fixture/setup-receipt; then exit 1; fi
[ ! -e /fixture/item-created ] && [ ! -e /fixture/installed ]
grep -qx 'STAGE=INPUTS' /fixture/setup-receipt
printf 'Simulated bootstrap: existing item rejected before writes\n'
rm /fixture/setup-receipt
printf '[]' > /fixture/setup-list
if env -i HOME=/fixture PATH=/usr/bin:/bin OP_SERVICE_ACCOUNT_TOKEN=disposable-token-marker \
  /usr/bin/python3 scripts/bin/prepare-pihole-phone-ssh --admin-public-key /fixture/admin.pub --receipt /fixture/setup-receipt; then exit 1; fi
[ ! -e /fixture/item-created ] && [ ! -e /fixture/installed ]
grep -qx 'STAGE=AUTH_ROUTE' /fixture/setup-receipt
printf 'Simulated bootstrap: service-token route rejected without fallback\n'
