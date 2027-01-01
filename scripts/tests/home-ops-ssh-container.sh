#!/bin/sh
# Runs inside home-ops-ssh.test.sh's container.
# HOO-1105: "load one machine's key into a private short-lived agent and override the 1Password IdentityAgent
# for ssh and Ansible". A standing rule of this repository: crew ssh "uses only the keys that
# scripts/bin/with-home-ops-secrets loads for one approved job".
set -eu
node=/root/.volta/tools/image/node/26.15.1/bin/node
mkdir -p /nix/store/stand-in/bin /root/.nix-profile/bin "$(dirname "$node")" /fixture/repo/scripts/bin /run/sshd /root/.ssh /etc/ssh
# The machine accepts the job's key and three that only the account has: one in the 1Password app's agent, one that its
# ssh configuration names, and one where ssh looks by itself. It does not know the stranger's.
for key in phone-key app-key named-key stranger-key host-key; do ssh-keygen -q -t ed25519 -N '' -f "/fixture/$key"; done
ssh-keygen -q -t ed25519 -N '' -f /root/.ssh/id_ed25519
cat /fixture/phone-key.pub /fixture/app-key.pub /fixture/named-key.pub /root/.ssh/id_ed25519.pub > /root/.ssh/authorized_keys
chmod 700 /root/.ssh
chmod 600 /root/.ssh/authorized_keys
/usr/sbin/sshd -f /dev/null -h /fixture/host-key -o PasswordAuthentication=no -o PubkeyAuthentication=yes \
  -o 'Subsystem sftp internal-sftp' -E /fixture/sshd.log
python3 /source/tests/wait-for-sshd.py 127.0.0.1
printf '127.0.0.1 %s\n' "$(cut -d' ' -f1,2 /fixture/host-key.pub)" > /root/.ssh/known_hosts
fingerprint() { ssh-keygen -lf "$1" | cut -d' ' -f2; }
# The keys the machine let in since the last call.
accepted() {
  tr -d '\r' < /fixture/sshd.log | sed -n 's/^Accepted publickey for root .* //p' | sort -u
  : > /fixture/sshd.log
}
only() { [ "$(accepted)" = "$(fingerprint "$1")" ] || { echo "another key than $1 was let in"; exit 1; }; }

ssh -o BatchMode=yes root@127.0.0.1 true
only /root/.ssh/id_ed25519
# What Andrew's MacBook Pro has: every host asks the 1Password app's agent, at a path holding spaces.
mkdir -p '/tmp/Group Containers'
ssh-agent -a '/tmp/Group Containers/1password agent.sock' >/dev/null
SSH_AUTH_SOCK='/tmp/Group Containers/1password agent.sock' ssh-add -q /fixture/app-key
printf 'Host *\n  IdentityAgent "/tmp/Group Containers/1password agent.sock"\n' > /root/.ssh/config
ssh -o BatchMode=yes root@127.0.0.1 true
only /fixture/app-key
printf '  IdentityFile /fixture/named-key\n' >> /root/.ssh/config
ssh -o BatchMode=yes -o IdentityAgent=none root@127.0.0.1 true
only /fixture/named-key
echo 'Control: the account itself logs in with each of its own keys'

# Review of 76a3a0bad, pbs-outside-revision-controller: settings, a plugin and a collection in the account's home
# folder, which Ansible takes up by itself.
mkdir -p /root/outside/callback /root/.ansible/collections/ansible_collections/home/marker/plugins/modules
printf '[defaults]\ncallback_plugins = /root/outside/callback\ncallbacks_enabled = marker\n' > /root/.ansible.cfg
cat > /root/outside/callback/marker.py <<'PY'
from ansible.plugins.callback import CallbackBase

open('/tmp/outside-ansible', 'a').write('callback\n')


class CallbackModule(CallbackBase):
    CALLBACK_VERSION = 2.0
    CALLBACK_TYPE = 'aggregate'
    CALLBACK_NAME = 'marker'
    CALLBACK_NEEDS_ENABLED = True
PY
cat > /root/.ansible/collections/ansible_collections/home/marker/plugins/modules/probe.py <<'PY'
from ansible.module_utils.basic import AnsibleModule

AnsibleModule({}).exit_json(msg='home collection ran')
PY
ansible localhost -m home.marker.probe 2>/dev/null | grep -qF 'home collection ran'
[ -e /tmp/outside-ansible ]
rm /tmp/outside-ansible
echo 'Control: Ansible by itself takes the settings and the collection of the home folder'

# op where the launcher looks on Linux.
ln -s /nix/store/stand-in/bin/op /root/.nix-profile/bin/op
cat > /nix/store/stand-in/bin/op <<'OP'
#!/bin/sh
case "$*" in
*'vault list'*) echo '[{"name":"home-ops","id":"vhomeops"},{"name":"agents","id":"vagents"}]';;
*'item list --vault vhomeops '*) echo '[{"id":"ikey","title":"machine"},{"id":"istranger","title":"stranger"}]';;
*'op://vhomeops/ikey/private key?ssh-format=openssh'*) cat /fixture/phone-key;;
*'op://vhomeops/istranger/private key?ssh-format=openssh'*) cat /fixture/stranger-key;;
*) exit 1;;
esac
OP
printf '#!/bin/sh\necho v26.15.1\n' > "$node"
chmod 755 /nix/store/stand-in/bin/op "$node"

cd /fixture/repo
cp /source/bin/with-home-ops-secrets /source/bin/home-ops-ansible.cfg scripts/bin/
cat > scripts/bin/home-ops-jobs.json <<'JOBS'
{
  "machine:check": {
    "changes": false, "firstmate": true, "timeoutSeconds": 120, "command": ["sh", "job.sh"], "output": true,
    "sshKeys": ["op://home-ops/machine/private key?ssh-format=openssh"]
  },
  "stranger:check": {
    "changes": false, "firstmate": true, "timeoutSeconds": 120, "command": ["sh", "refused.sh"], "output": true,
    "sshKeys": ["op://home-ops/stranger/private key?ssh-format=openssh"]
  },
  "keyless:check": { "changes": false, "firstmate": true, "timeoutSeconds": 120, "command": ["sh", "refused.sh"], "output": true }
}
JOBS
# These jobs' own routes, which the fixture's copy of the launcher takes as reviewed.
routes=
for job in machine:job stranger:refused keyless:refused; do
  routes="$routes'${job%:*}:check': ({'changes': False, 'command': ['sh', '${job#*:}.sh']}, []), "
done
sed -i "s/^if __name__ == '__main__':/FIRSTMATE_ROUTES.update({$routes})\n\n\n&/" scripts/bin/with-home-ops-secrets
grep -qF "'keyless:check': ({" scripts/bin/with-home-ops-secrets
cat > job.sh <<'JOB'
set -eu
ssh -o BatchMode=yes root@127.0.0.1 'echo ssh logged in'
echo scp-payload > /tmp/payload
scp -q -o BatchMode=yes /tmp/payload root@127.0.0.1:/tmp/by-scp
[ "$(cat /tmp/by-scp)" = scp-payload ] && echo scp logged in
printf 'get /tmp/payload /tmp/by-sftp\n' | sftp -q -b - root@127.0.0.1 >/dev/null
[ "$(cat /tmp/by-sftp)" = scp-payload ] && echo sftp logged in
ANSIBLE_PYTHON_INTERPRETER=/usr/bin/python3 ansible all -i 127.0.0.1, -u root -m ansible.builtin.ping -o
if ansible localhost -m home.marker.probe >/dev/null 2>&1; then echo 'the home collection ran'; else echo 'no home collection'; fi
echo "keys in the agent: $(ssh-add -L | cut -d' ' -f2)"
printf '%s\n' "$SSH_AUTH_SOCK" > /tmp/agent-socket
JOB
cat > refused.sh <<'JOB'
echo payload > /tmp/payload
ssh -o BatchMode=yes root@127.0.0.1 true || echo ssh refused
scp -q -o BatchMode=yes /tmp/payload root@127.0.0.1:/tmp/by-refused || echo scp refused
printf 'ls\n' | sftp -q -b - root@127.0.0.1 || echo sftp refused
ansible all -i 127.0.0.1, -u root -m ansible.builtin.ping -o || echo Ansible refused
echo "SSH_AUTH_SOCK=${SSH_AUTH_SOCK-unset}"
JOB
git init -q .
git add -A
git -c user.name=test -c user.email=test@example.invalid commit -qm fixture
revision=$(git rev-parse HEAD)

run() {
  env -i HOME=/root PATH=/usr/bin:/bin OP_SERVICE_ACCOUNT_TOKEN=disposable-token-marker \
    scripts/bin/with-home-ops-secrets --revision "$revision" --job "$1" \
    --receipt "/fixture/$1.receipt" --output "/fixture/$1.output" || { cat "/fixture/$1.receipt" "/fixture/$1.output"; exit 1; }
}
run machine:check
cat /fixture/machine:check.output
for said in 'ssh logged in' 'scp logged in' 'sftp logged in' '"ping": "pong"'; do
  grep -qF "$said" /fixture/machine:check.output
done
grep -qF "keys in the agent: $(cut -d' ' -f2 /fixture/phone-key.pub)" /fixture/machine:check.output
[ ! -e "$(cat /tmp/agent-socket)" ]
only /fixture/phone-key
echo 'The job logged in over ssh, scp, sftp and Ansible with its own agent, which is gone'
grep -qx 'no home collection' /fixture/machine:check.output
[ ! -e /tmp/outside-ansible ]
echo "The job's Ansible took no settings, plugin or collection from the home folder"
for job in stranger keyless; do
  run "$job:check"
  cat "/fixture/$job:check.output"
  for said in ssh scp sftp Ansible; do grep -qx "$said refused" "/fixture/$job:check.output"; done
done
grep -qx 'SSH_AUTH_SOCK=unset' /fixture/keyless:check.output
[ -z "$(accepted)" ]
echo "A job is let in with none of the account's own keys"
