#!/bin/sh
# Runs inside home-ops-ssh.test.sh's container.
# HOO-1105: "load one machine's key into a private short-lived agent and override the 1Password IdentityAgent
# for ssh and Ansible".
set -eu
node=/root/.volta/tools/image/node/26.15.1/bin/node
mkdir -p /nix/store/stand-in/bin /root/.nix-profile/bin "$(dirname "$node")" /fixture/repo/scripts/bin /run/sshd /root/.ssh /etc/ssh
ssh-keygen -q -t ed25519 -N '' -f /fixture/phone-key
ssh-keygen -q -t ed25519 -N '' -f /fixture/host-key
cp /fixture/phone-key.pub /root/.ssh/authorized_keys
chmod 700 /root/.ssh
chmod 600 /root/.ssh/authorized_keys
# Login is by the key in the agent only: no password, and no key file where ssh looks by itself.
/usr/sbin/sshd -f /dev/null -h /fixture/host-key -o PasswordAuthentication=no -o PubkeyAuthentication=yes \
  -o 'Subsystem sftp internal-sftp' -E /fixture/sshd.log
printf '127.0.0.1 %s\n' "$(cut -d' ' -f1,2 /fixture/host-key.pub)" > /root/.ssh/known_hosts
# What Andrew's MacBook Pro has: every host asks the 1Password app's agent, at a path holding spaces.
printf 'Host *\n  IdentityAgent "/tmp/Group Containers/1password agent.sock"\n' > /root/.ssh/config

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
*'item list --vault vhomeops '*) echo '[{"id":"ikey","title":"machine"}]';;
*'op://vhomeops/ikey/private key?ssh-format=openssh'*) cat /fixture/phone-key;;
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
  "keyless:check": { "changes": false, "firstmate": true, "timeoutSeconds": 60, "command": ["sh", "keyless.sh"], "output": true }
}
JOBS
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
cat > keyless.sh <<'JOB'
ssh -G root@127.0.0.1 | grep '^identityagent '
echo "SSH_AUTH_SOCK=${SSH_AUTH_SOCK-unset}"
JOB
git init -q .
git add -A
git -c user.name=test -c user.email=test@example.invalid commit -qm fixture
revision=$(git rev-parse HEAD)

# Without the launcher's override the same key in an agent does not log in: ssh asks the 1Password socket.
eval "$(ssh-agent -s)" >/dev/null
ssh-add -q /fixture/phone-key
if ssh -o BatchMode=yes root@127.0.0.1 true 2>/dev/null; then echo 'the user ssh configuration did not apply'; exit 1; fi
ssh-agent -k >/dev/null
unset SSH_AUTH_SOCK SSH_AGENT_PID
echo 'Control: the user configuration alone cannot log in with the key in an agent'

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
echo 'The job logged in over ssh, scp, sftp and Ansible with its own agent, which is gone'
grep -qx 'no home collection' /fixture/machine:check.output
[ ! -e /tmp/outside-ansible ]
echo "The job's Ansible took no settings, plugin or collection from the home folder"
run keyless:check
grep -qx 'identityagent none' /fixture/keyless:check.output
grep -qx 'SSH_AUTH_SOCK=unset' /fixture/keyless:check.output
echo 'A job with no key reaches no agent'
