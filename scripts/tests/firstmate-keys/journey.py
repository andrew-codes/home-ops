"""The rehearsals of scripts/bin/set-up-firstmate-keys and scripts/bin/save-host-key: what each is meant to do, run
against stand-ins.

One container per machine, on a network with no route off it. `mac` is Andrew's computer; `firstmate`
holds the one address the installed keys may be used from.
"""
import json
import os
import pathlib
import subprocess
import sys
import tempfile
import time

IMAGE, REPOSITORY = sys.argv[1], sys.argv[2]
RUN = f'fk{os.getpid()}'
STAND_INS = '/repo/scripts/tests/firstmate-keys'
BEGIN = '# home-ops begin: Infinitary crew commit signing'
END = '# home-ops end: Infinitary crew commit signing'
WORK = '/root/Library/Application Support/infinitary/work'
LINUX = ['pve-next', 'pve-node-2', 'k8s-ci', 'k8s-main', 'tailscale', 'mac-mini', 'pihole2', 'pbs', 'truenas']
WINDOWS = ['windows-ci', 'windows-dev', 'gaming-pc']
HOSTS = ['mac', 'firstmate', *LINUX, *WINDOWS]
# Where each guest runs: (node, vmid, tool). k8s-main's and Tailscale's numbers are the ones their provisioning gives
# the addresses in LAN: 1 and the last three octets for the VM, the last three octets alone for the container.
LAN = {'k8s-main': '10.2.0.144', 'tailscale': '10.2.0.170'}
GUESTS = {'windows-dev': ('pve-next', '30000', 'qm'), 'k8s-main': ('pve-next', '120144', 'qm'),
          'tailscale': ('pve-next', '20170', 'pct'), 'k8s-ci': ('pve-node-2', '30200', 'qm'),
          'windows-ci': ('pve-node-2', '30400', 'qm'),
          # firstmate is a guest too: it gets no key, and its own host key is read through its agent.
          'firstmate': ('pve-next', '30100', 'qm')}
# machine -> [(account, the file its sshd reads that account's keys from)]
ACCOUNTS = {
    'pve-next': [('root', '/etc/pve/priv/authorized_keys'), ('andrew', '/home/andrew/.ssh/authorized_keys')],
    'pve-node-2': [('root', '/etc/pve/priv/authorized_keys'), ('andrew', '/home/andrew/.ssh/authorized_keys')],
    'k8s-ci': [('root', '/root/.ssh/authorized_keys')],
    'windows-ci': [('ciadmin', '/programdata/ssh/administrators_authorized_keys')],
    'windows-dev': [('developer', '/programdata/ssh/administrators_authorized_keys')],
    'mac-mini': [('andrew', '/home/andrew/.ssh/authorized_keys')],
    'k8s-main': [('root', '/root/.ssh/authorized_keys'), ('ubuntu', '/home/ubuntu/.ssh/authorized_keys')],
    'tailscale': [('root', '/root/.ssh/authorized_keys')],
    'truenas': [('admin', '/home/admin/.ssh/authorized_keys')],
    'pihole2': [('root', '/root/.ssh/authorized_keys')],
    'gaming-pc': [('gamer', '/users/Gamer/.ssh/authorized_keys')],
    'pbs': [('pbsadmin', '/home/pbsadmin/.ssh/authorized_keys')],
}
ITEMS = {machine: f"{'proxmox' if machine.startswith('pve-') else machine}-firstmate-ssh" for machine in ACCOUNTS}
address = {}
failures = []
# Where the TrueNAS stand-in holds the files of the Pi-hole 2 container, readable by root alone, as on the NAS.
DATASET = 'fast/.truenas_containers/containers/pihole2'
ROOTFS = '/mnt/.truenas_containers/fast/containers/pihole2'
HOST_KEY = '/etc/ssh/ssh_host_ed25519_key.pub'
SSHD_LOG = '/var/log/sshd.log'
# Every start is followed by a wait: a sign-in right after `sshd` returns can be refused.
WAIT_FOR_SSHD = '/repo/scripts/tests/wait-for-sshd.py 127.0.0.1'


def docker(*words, data=None, check=True):
    done = subprocess.run(['docker', *words], input=data, capture_output=True, text=True)
    if check and done.returncode:
        raise SystemExit(f'docker {words[:4]} failed: {done.stderr}{done.stdout}')
    return done


def name(host):
    return f'{RUN}-{host}'


def sh(host, script, check=True, user=None, environment=()):
    words = ['exec', '-i']
    for pair in environment:
        words += ['-e', pair]
    if user:
        words += ['-u', user]
    return docker(*words, name(host), 'sh', '-s', data=script, check=check)


def write(host, path, text, mode='644'):
    sh(host, f"mkdir -p \"$(dirname '{path}')\"\ncat > '{path}' <<'STAND_IN_EOF'\n{text.rstrip(chr(10))}\nSTAND_IN_EOF\nchmod {mode} '{path}'\n")


def read(host, path):
    return sh(host, f"cat '{path}' 2>/dev/null", check=False).stdout


def expect(what, condition, detail=''):
    print(f"{'ok  ' if condition else 'FAIL'} {what}", flush=True)
    if not condition:
        failures.append(what)
        if detail:
            print(str(detail)[-3000:])


def start_network():
    docker('network', 'create', '--internal', RUN)
    # The two Proxmox nodes hold root's keys in one file, on the cluster filesystem.
    docker('volume', 'create', f'{RUN}-cluster')
    for host in HOSTS:
        cluster = ['-v', f'{RUN}-cluster:/etc/pve/priv'] if host.startswith('pve-') else []
        # The Mac stand-in takes its direct route to the Mac mini away.
        routes = ['--cap-add', 'NET_ADMIN'] if host == 'mac' else []
        docker('run', '-d', '--init', '--name', name(host), '--network', RUN, '--hostname', host, *routes,
               '-v', f'{REPOSITORY}:/repo:ro', *cluster, IMAGE, 'sleep', '3600')
    for host in HOSTS:
        address[host] = docker('inspect', '-f', '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}',
                               name(host)).stdout.strip()


def container_holds(key):
    """The host key in the Pi-hole 2 container's own files on the NAS."""
    write('truenas', f'{ROOTFS}/etc/os-release', 'ID=debian')
    write('truenas', f'{ROOTFS}{HOST_KEY}', f'{key} root@pihole2')


def public_key(host, path):
    return ' '.join(read(host, path).split()[:2])


def start_sshd(host):
    accounts = ' '.join(account for account, _ in ACCOUNTS.get(host, []) if account != 'root')
    home = '/users' if host in WINDOWS else '/home'
    for account in accounts.split():
        folder = '/users/Gamer' if account == 'gamer' else f'{home}/{account}'
        sh(host, f"mkdir -p '{home}'; useradd -m -d '{folder}' -s /bin/bash {account}; usermod -p '*' {account}")
    files = '.ssh/authorized_keys'
    if host == 'gaming-pc':
        files = '/users/Gamer/.ssh/authorized_keys'
    if host in ('windows-ci', 'windows-dev'):
        files = '/programdata/ssh/administrators_authorized_keys'
    if host in GUESTS:
        files += ' /etc/agent-channel.pub'
    config = f'HostKey /etc/ssh/ssh_host_ed25519_key\nStrictModes no\nUsePAM no\nLogLevel VERBOSE\nSubsystem sftp internal-sftp\nAuthorizedKeysFile {files}\n'
    if host == 'mac-mini':
        config += 'Port 22\nPort 2222\n'
    config += f"PasswordAuthentication {'yes' if host == 'pbs' else 'no'}\nKbdInteractiveAuthentication no\n"
    if host in WINDOWS:
        config += 'SetEnv ProgramData=/programdata PUBLIC=/users/Public DOTNET_MultiCoreJitMinNumCpus=7fffffff\n'
    if host == 'truenas':
        # The account the Mac signs in to as a jump host only forwards, and to one destination on each port.
        config += ''.join(f'Match User relay LocalPort {port}\n    MaxSessions 0\n    PermitOpen {destination}\n'
                          for port, destination in ((22, f"{address['gaming-pc']}:22"),
                                                    (2200, f"{address['mac-mini']}:2222")))
        config = config.replace('Subsystem', 'Port 22\nPort 2200\nSubsystem')
        sh(host, "useradd -m -s /bin/sh relay; usermod -p '*' relay; mkdir -p /home/relay/.ssh")
        config = config.replace('AuthorizedKeysFile .ssh/authorized_keys', 'AuthorizedKeysFile .ssh/authorized_keys /etc/relay-%u')
    sh(host, "ssh-keygen -q -t ed25519 -N '' -f /etc/ssh/ssh_host_ed25519_key")
    write(host, '/etc/ssh/sshd_config', config)
    if host in WINDOWS:
        # What sshd on Windows reads and what the command looks for in it.
        match = 'Match Group administrators\n    AuthorizedKeysFile __PROGRAMDATA__/ssh/administrators_authorized_keys'
        write(host, '/programdata/ssh/sshd_config', '# no shared file' if host == 'gaming-pc' else match)
        sh(host, 'mkdir -p /users/Public; cp /etc/ssh/ssh_host_ed25519_key.pub /programdata/ssh/; '
                 'printf "export ProgramData=/programdata PUBLIC=/users/Public\\n" > /etc/stand-in-env')
    run_sshd(host, f'-E {SSHD_LOG}')


def run_sshd(host, options=''):
    sh(host, f'/usr/sbin/sshd {options} && {WAIT_FOR_SSHD}')


def stop_sshd(host):
    sh(host, 'kill "$(cat /run/sshd.pid)"')


def prepare():
    start_network()
    sh('mac', "ssh-keygen -q -t ed25519 -N '' -C andrew-agent -f /root/agent_key; mkdir -p /root/.ssh; "
              "ssh-keygen -q -t ed25519 -N '' -C andrew-file -f /root/.ssh/id_ed25519; "
              "for name in second unused jump; do ssh-keygen -q -t ed25519 -N '' -C $name -f /root/${name}_key; done")
    agent = read('mac', '/root/agent_key.pub').strip()
    second = read('mac', '/root/second_key.pub').strip()
    jump = read('mac', '/root/jump_key.pub').strip()
    filekey = read('mac', '/root/.ssh/id_ed25519.pub').strip()
    # The private halves live only in the agent, which asks before a key signs, as 1Password does. The stand-in
    # approves, and records each key it was first asked about: 1Password then holds that key approved.
    write('mac', '/stand-ins/askpass', '''#!/bin/sh
key=$(printf '%s' "$1" | grep -o 'SHA256:[A-Za-z0-9+/]*')
echo "request $key" >> /tmp/requests
grep -qx "prompt $key" /tmp/approvals 2>/dev/null || { echo "prompt $key" >> /tmp/approvals; echo "prompt $key" >> /tmp/tools.log; }''', '755')
    sh('mac', 'SSH_ASKPASS=/stand-ins/askpass SSH_ASKPASS_REQUIRE=force DISPLAY=:0 ssh-agent -a /tmp/agent.sock >/dev/null; '
              'for name in unused second agent jump; do SSH_AUTH_SOCK=/tmp/agent.sock ssh-add -q -c /root/${name}_key; '
              'rm /root/${name}_key; done')
    # The Mac mini answers on another port, and only through a jump host, which needs the User this file gives it
    # and a key in the agent that nothing has signed with yet. The gaming PC goes through the same login on
    # another port, where the jump host forwards to the gaming PC alone. Every host is also offered a key the configuration
    # names, which only the gaming PC takes.
    write('mac', '/root/.ssh/config',
          f"Host {address['truenas']}\n    User relay\n"
          f"Host {address['gaming-pc']}\n    ProxyJump {address['truenas']}\n"
          f"Host {address['mac-mini']}\n    ProxyJump {address['truenas']}:2200\n    Port 2222\n"
          # The gamer's sign-in to the gaming PC is recorded under another name.
          f"Match host {address['gaming-pc']} user gamer\n    HostKeyAlias gaming-gamer\n"
          'Host *\n    IdentityAgent /tmp/agent.sock\n'
          '    IdentityFile /root/.ssh/id_ed25519\n    IdentityFile /root/second_key.pub')

    for host in [*LINUX, *WINDOWS, 'firstmate']:
        start_sshd(host)
    write('truenas', '/etc/relay-relay', jump)
    sh('mac', f"ip route add unreachable {address['mac-mini']}")
    trusted = {'truenas': jump, 'pihole2': filekey, 'pbs': None, 'gaming-pc': second}
    for host, accounts in ACCOUNTS.items():
        operator = trusted.get(host, agent)
        for account, path in accounts:
            if host.startswith('pve-') and account == 'root':
                sh(host, 'mkdir -p /etc/pve/priv /root/.ssh; : > /etc/pve/priv/authorized_keys; '
                         'ln -s /etc/pve/priv/authorized_keys /root/.ssh/authorized_keys')
            old = f'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOldLoginOfSomeoneElse000000000000000000 old-{account}'
            lines = [old] + ([operator] if operator else [])
            folder = str(pathlib.PurePosixPath(path).parent)
            sh(host, f"mkdir -p '{folder}'")
            # No newline at the end of one of them, as a hand-edited file can be.
            text = '\n'.join(lines) + ('' if host == 'mac-mini' else '\n')
            sh(host, f"printf '%s' '{text}' > '{path}'; chmod 644 '{path}'")
            if not path.startswith('/etc/pve') and not path.startswith('/programdata') and account != 'root':
                sh(host, f"chown -R {account}: '{folder}'")
    sh('pbs', "echo 'pbsadmin:stand-in-password' | chpasswd")

    # The guest agents.
    for node in ('pve-next', 'pve-node-2'):
        sh(node, "ssh-keygen -q -t ed25519 -N '' -f /etc/channel 2>/dev/null || true; mkdir -p /etc/stand-in; "
                 'mv /etc/channel /etc/stand-in/channel; mv /etc/channel.pub /etc/stand-in/channel.pub; '
                 f'cp {STAND_INS}/proxmox.py /usr/local/bin/qm; cp {STAND_INS}/proxmox.py /usr/local/bin/pct; '
                 'chmod +x /usr/local/bin/qm /usr/local/bin/pct')
    for guest, (node, _, _) in GUESTS.items():
        write(guest, '/etc/agent-channel.pub', read(node, '/etc/stand-in/channel.pub'))

    write('truenas', '/etc/stand-in/midclt.json', json.dumps({'users': [
        {'id': 70, 'username': 'admin', 'home': '/home/admin', 'sshpubkey': read('truenas', '/home/admin/.ssh/authorized_keys')}],
        'containers': [{'name': 'pihole2', 'dataset': DATASET}]}))
    container_holds(public_key('pihole2', HOST_KEY))
    sh('truenas', f'''cp {STAND_INS}/zfs.py /usr/local/bin/zfs; chmod +x /usr/local/bin/zfs
printf 'admin ALL=(ALL) NOPASSWD: ALL\\n' > /etc/sudoers.d/admin; chmod 700 /mnt/.truenas_containers''')
    sh('truenas', f'cp {STAND_INS}/midclt.py /usr/local/bin/midclt; chmod +x /usr/local/bin/midclt; '
                  'chown -R admin: /etc/stand-in')

    # The Mac mini already holds the crew's signing key.
    sh('mac-mini', "ssh-keygen -q -t ed25519 -N '' -C crew -f /home/andrew/.ssh/infinitary_crew_signing_ed25519; "
                   'chown andrew: /home/andrew/.ssh/infinitary_crew_signing_ed25519*')

    known = []
    for host in ('pve-node-2', 'truenas', 'pihole2', 'gaming-pc', 'pbs'):
        known_as = 'gaming-gamer' if host == 'gaming-pc' else address[host]
        known.append(f"{known_as} {public_key(host, '/etc/ssh/ssh_host_ed25519_key.pub')}")
    write('mac', f"/root/.ssh/mac-mini-{address['mac-mini']}.known_hosts",
          f"{address['mac-mini']} {public_key('mac-mini', '/etc/ssh/ssh_host_ed25519_key.pub')}")
    write('mac', '/root/.ssh/known_hosts', '\n'.join(known))

    def item(title, **fields):
        return {'id': 'seed' + title.replace('-', ''), 'title': title, 'category': 'SECURE_NOTE', 'fields': [
            {'id': key.replace('_', '-'), 'label': key.replace('_', '-'), 'type': 'STRING', 'value': value}
            for key, value in fields.items()]}

    vault = [
        item('firstmate-vm', ip=address['firstmate']),
        item('pve-next', host=address['pve-next'],
             ssh_host_key=public_key('pve-next', '/etc/ssh/ssh_host_ed25519_key.pub')),
        item('pve-node-2', host=address['pve-node-2']),
        item('windows-dev', ip=address['windows-dev'], username='developer'),
        item('mac-mini', ip=address['mac-mini'], username='andrew'),
        # The command reaches these two through their node's guest agent; the address only gives the guest's number.
        item('k8s', ip=LAN['k8s-main']),
        item('tailscale', ip=LAN['tailscale']),
        item('truenas', ip=address['truenas'], username='admin'),
        item('pihole2', ip=address['pihole2']),
        item('gaming-pc', ip=address['gaming-pc'], username='gamer', user='Gamer'),
        item('pbs', ip=address['pbs'], username='pbsadmin', password='stand-in-password', backup_username='backup-user',
             backup_password='stand-in-backup-password'),
        item('unifi', ip=address['firstmate'], tls_fingerprint='AA:BB'),
    ]
    private = item('andrew-mbp', public_key=agent)
    private['fields'][0].update(id='public key', label='public key')
    write('mac', '/tmp/vault.json', json.dumps({'home-ops': vault, 'Private': [private]}))
    write('mac', '/tmp/router.json', json.dumps([address['mac']]))

    sh('mac', f'''mkdir -p /stand-ins/bin
cp {STAND_INS}/op.py /stand-ins/bin/op; cp {STAND_INS}/yarn.py /stand-ins/bin/yarn
mkdir -p /stand-ins/op; cp {STAND_INS}/op.py /stand-ins/op/op; chmod +x /stand-ins/op/op
# Apple's ssh reports a jump that the configuration turns off, which Debian's leaves out of what -G prints.
cat > /stand-ins/bin/ssh <<'WRAPPER'
#!/bin/sh
echo "ssh $*" >> /tmp/tools.log
if [ "$1" = -G ]; then
  /usr/bin/ssh "$@" || exit
  eval "target=\\${{$#}}"
  ! grep -qxF "${{target#*@}}" /tmp/direct 2>/dev/null || echo "proxyjump none"
  exit 0
fi
exec /usr/bin/ssh "$@"
WRAPPER
# Each signing request the command itself makes, by key: a second one for a key shows here.
cat > /stand-ins/bin/ssh-keygen <<'WRAPPER'
#!/bin/sh
echo "ssh-keygen $*" >> /tmp/tools.log
if [ "$1 $2" = "-Y sign" ]; then
  previous=
  for word; do
    [ "$previous" != -f ] || /usr/bin/ssh-keygen -lf "$word" | awk '{{ print "explicit " $2 }}' >> /tmp/approvals
    previous=$word
  done
fi
exec /usr/bin/ssh-keygen "$@"
WRAPPER
printf '#!/bin/sh\\n' > /stand-ins/bin/node
chmod +x /stand-ins/bin/*''')

    # The crew's commit signing on this computer, beside Andrew's own.
    write('mac', '/root/.gitconfig.local', f'[user]\n\tsigningkey = ssh-ed25519 AAAAown\n{BEGIN}\n[includeIf "gitdir:{WORK}/"]\n'
          f'\tpath = ~/.config/infinitary/crew-signing.gitconfig\n{END}\n[gpg]\n\tformat = ssh')
    sh('mac', "mkdir -p /root/.config/infinitary /root/.ssh/.infinitary-crew-signing; "
              "for f in .ssh/infinitary_crew_signing_ed25519 .ssh/infinitary_crew_signing_ed25519.pub "
              ".ssh/.infinitary-crew-signing/key .config/infinitary/crew-signing.gitconfig "
              ".config/infinitary/crew-allowed-signers .config/infinitary/crew-ssh-keygen "
              ".ssh/.infinitary_crew_signing_ed25519.pending.pub .ssh/.crew-signing-half .config/infinitary/.crew-signing-half "
              ".config/infinitary/keep-me .ssh/own_signing_key; do echo x > /root/$f; done; "
              f"mkdir -p '{WORK}/worktrees/abc' '{WORK}/tasks' /root/.config/infinitary/worktrees/def")

    guests = {node: {} for node in ('pve-next', 'pve-node-2')}
    for guest, (node, vmid, tool) in GUESTS.items():
        guests[node][vmid] = {'host': address[guest], 'status': 'running', 'tool': tool}
    return guests


def place_guests(guests):
    for node, table in guests.items():
        write(node, '/etc/stand-in/guests.json', json.dumps(table))


def agent_key(name):
    listed = read_command('mac', 'SSH_AUTH_SOCK=/tmp/agent.sock ssh-add -L')
    return next(' '.join(line.split()[:2]) for line in listed.splitlines() if line.split()[2:] == [name])


def read_command(host, script):
    return sh(host, script).stdout


def set_up(*environment):
    started = time.monotonic()
    done = docker('exec', '-e', 'HOME=/root', '-e', 'OP_SERVICE_ACCOUNT_TOKEN=a-job-token',
                  *(word for pair in environment for word in ('-e', pair)),
                  '-e', 'PATH=/stand-ins/bin:/usr/local/bin:/usr/bin:/bin', name('mac'),
                  '/repo/scripts/bin/set-up-firstmate-keys', check=False)
    output = done.stdout + done.stderr
    print(output)
    print(f'     ran in {time.monotonic() - started:.0f} seconds, exit {done.returncode}', flush=True)
    return done.returncode, output


def vault():
    return json.loads(read('mac', '/tmp/vault.json'))['home-ops']


def field(title, label):
    return next((f['value'] for i in vault() if i['title'] == title for f in i['fields'] if f['label'] == label), None)


def key_files():
    return {(host, account): read(host, path) for host, accounts in ACCOUNTS.items() for account, path in accounts}


def firstmate_lines(text, machine):
    marker = 'home-ops-firstmate:' + ('proxmox' if machine.startswith('pve-') else machine)
    return [line for line in text.splitlines() if line.split()[-1:] == [marker]]


def installed(machine):
    public = field(ITEMS[machine], 'public key') or 'none'
    wanted = f"restrict,from=\"{address['firstmate']}\" {public} home-ops-firstmate:" \
             f"{'proxmox' if machine.startswith('pve-') else machine}"
    return all(firstmate_lines(read(machine, path), machine) == [wanted] for _, path in ACCOUNTS[machine])


def not_installed(machine):
    return not any(firstmate_lines(read(machine, path), machine) for _, path in ACCOUNTS[machine])


# HOO-1506, the user's choice in review: the Windows CI probe's login on k8s-main is one of its own,
# whose key runs one installed command.
STORAGE_ITEM = 'k8s-main-storage-firstmate-ssh'


def storage_login():
    agent = '/usr/local/lib/storage-check/agent.py'
    wanted = f"restrict,from=\"{address['firstmate']}\",command=\"/usr/bin/python3 -I {agent}\" " \
             f"{field(STORAGE_ITEM, 'public key')} home-ops-firstmate:k8s-main-storage"
    held = read('k8s-main', '/home/storage-check/.ssh/authorized_keys')
    expect('the storage check account holds one line, restricted to its one command',
           held.splitlines() == [wanted], held)
    owners = read_command('k8s-main', f'stat -c %U {agent} {os.path.dirname(agent)}').split()
    expect('the account cannot change what its key runs', owners == ['root', 'root'], owners)
    expect("its host key is k8s-main's, which is saved once",
           field(ITEMS['k8s-main'], 'host-key') == public_key('k8s-main', HOST_KEY) and field(STORAGE_ITEM, 'host-key') is None)


def rehearse():
    guests = prepare()
    before = key_files()
    # Off: a machine, a guest. Refusing: TrueNAS's middleware. Waiting: Windows CI behind its snapshot, the crew.
    guests['pve-node-2']['30200']['status'] = 'stopped'
    guests['pve-node-2']['30400']['snapshots'] = ['clean-20261101']
    place_guests(guests)
    stop_sshd('pihole2')
    write('truenas', '/etc/stand-in/refuse', '1')
    # pve-node-2 refuses the key for its second account, after both nodes have taken it for root: its file there
    # reads, and cannot be written.
    sh('pve-node-2', 'f=/home/andrew/.ssh/authorized_keys; mv $f /tmp/held; ln -s /repo/README.md $f')
    docker('exec', '-d', '-w', f'{WORK}/worktrees/abc', name('mac'), 'sh', '-c', 'echo $$ > /tmp/crew.pid; exec sleep 3000')

    print('\n=== first run ===')
    code, output = set_up()
    expect('first run ends with DONE', code == 0 and output.rstrip().endswith('DONE'), output)
    reached = ['windows-dev', 'mac-mini', 'k8s-main', 'tailscale', 'gaming-pc', 'pbs']
    for machine in reached:
        expect(f'{machine}: one restricted line per account', installed(machine),
               [read(machine, path) for _, path in ACCOUNTS[machine]])
    storage_login()
    for machine, why in (('pihole2', 'off or unreachable'), ('k8s-ci', 'it is off'), ('windows-ci', 'snapshot clean-20261101'),
                         ('truenas', 'refused the restricted key'),
                         ('pve-node-2', 'installing for andrew on pve-node-2'), ('pve-next', 'refused the restricted key')):
        expect(f'{machine}: left without a key and named', not_installed(machine) and why in output, output)
    expect('the accounts written before the refusal have their old keys back, byte for byte',
           all(read(node, path) == before[node, account] for node, account, path in
               (('pve-next', 'andrew', '/home/andrew/.ssh/authorized_keys'),
                ('pve-node-2', 'root', '/etc/pve/priv/authorized_keys'))),
           read('pve-node-2', '/etc/pve/priv/authorized_keys'))
    expect('the crew signing key stays while a crew task works here',
           read('mac', '/root/.ssh/infinitary_crew_signing_ed25519') != '' and 'a crew task still works' in output, output)
    titles = [i['title'] for i in vault()]
    keys = [i for i in vault() if i['category'] == 'SSH_KEY']
    # HOO-1426: 1Password's CLI edits no SSH Key item, so none is made for a machine that is off and whose host key a
    # later run would have to add.
    off = {ITEMS['pihole2'], ITEMS['k8s-ci']}
    expect('ten SSH keys are saved, none for firstmate and none for a machine that is off',
           sorted(i['title'] for i in keys) == sorted(set(ITEMS.values()) - off | {STORAGE_ITEM}) and len(keys) == 10,
           titles)
    expect("a host key its machine's own item holds is not saved a second time",
           field('pve-next', 'ssh-host-key') == public_key('pve-next', HOST_KEY)
           and field('proxmox-firstmate-ssh', 'host-key-pve-next') is None)
    expect('each other key that can be read has its host key',
           field('proxmox-firstmate-ssh', 'host-key-pve-node-2') == public_key('pve-node-2', '/etc/ssh/ssh_host_ed25519_key.pub')
           and field('windows-dev-firstmate-ssh', 'host-key') == public_key('windows-dev', '/etc/ssh/ssh_host_ed25519_key.pub')
           and field('windows-ci-firstmate-ssh', 'host-key') == public_key('windows-ci', '/etc/ssh/ssh_host_ed25519_key.pub')
           and field('pbs', 'ssh-host-key') == public_key('pbs', '/etc/ssh/ssh_host_ed25519_key.pub'))
    expect("firstmate's own host key is saved, as its guest agent reports it",
           field('firstmate-vm', 'ssh-host-key') == public_key('firstmate', HOST_KEY), vault())
    expect("this computer's public key is saved for the PBS deploy",
           field('andrew-mbp', 'public-key') == public_key('mac', '/root/agent_key.pub'))
    crew_key = read('mac-mini', '/home/andrew/.ssh/infinitary_crew_signing_ed25519')
    expect("the Mac mini's own crew key is the one saved",
           field('mac-mini-crew-signing', 'private-key').strip() == crew_key.strip()
           and field('mac-mini-crew-signing', 'public-key') == public_key('mac-mini', '/home/andrew/.ssh/infinitary_crew_signing_ed25519.pub'))
    op_log = read('mac', '/tmp/op.log')
    expect('no private key reaches the output or an argument', 'PRIVATE KEY' not in output
           and 'PRIVATE KEY' not in op_log and 'PRIVATE KEY' not in read('mac', '/tmp/tools.log'))
    expect('1Password is asked without the job token', '"token": true' not in op_log)
    tools = read('mac', '/tmp/tools.log').splitlines()
    logged = [line.split() for line in read('mac', '/tmp/approvals').splitlines()]
    asked = [key for kind, key in logged if kind == 'prompt']
    explicit = [key for kind, key in logged if kind == 'explicit']
    used = [read_command('mac', f"echo '{agent_key(name)}' | ssh-keygen -lf -").split()[1]
            for name in ('andrew-agent', 'second', 'jump')]
    requests = len(read('mac', '/tmp/requests').splitlines())
    print(f'     {len(asked)} approvals held, {len(explicit)} signing requests made, '
          f'{requests} signatures by the stand-in agent')
    expect('one signing request for each key that signs in, and no second one', sorted(explicit) == sorted(used),
           explicit)
    expect('an approval is asked for each agent key that signs in somewhere, and for no other', sorted(asked) == sorted(used),
           asked)
    expect('each approval is asked by a signing request, before the sign-in that would wait on it',
           asked and all(tools[tools.index(f'prompt {key}') - 1].startswith('ssh-keygen -Y sign') for key in asked),
           '\n'.join(tools[:60]))
    router = json.loads(read('mac', '/tmp/router.json'))
    expect('the CI network admits firstmate beside this computer',
           router == sorted([address['mac'], address['firstmate']]), router)

    print('\n=== second run: everything is on ===')
    guests['pve-node-2']['30200']['status'] = 'running'
    del guests['pve-node-2']['30400']['snapshots']
    place_guests(guests)
    run_sshd('pihole2')
    sh('truenas', 'rm /etc/stand-in/refuse')
    sh('pve-node-2', 'f=/home/andrew/.ssh/authorized_keys; rm $f; mv /tmp/held $f')
    # The first task ends, and another works under the second folder that signs with the crew key.
    sh('mac', 'kill "$(cat /tmp/crew.pid)"')
    docker('exec', '-d', '-w', '/root/.config/infinitary/worktrees/def', name('mac'), 'sh', '-c',
           'echo $$ > /tmp/crew.pid; exec sleep 3000')
    ids = sorted(i['id'] for i in vault())
    code, output = set_up()
    expect('second run ends with DONE', code == 0 and output.rstrip().endswith('DONE'), output)
    expect('the crew signing key stays for a task under the other folder too',
           read('mac', '/root/.ssh/infinitary_crew_signing_ed25519') != '' and 'a crew task still works' in output, output)
    for machine in ACCOUNTS:
        expect(f'{machine}: one restricted line per account', installed(machine),
               [read(machine, path) for _, path in ACCOUNTS[machine]])
    added = [i['title'] for i in vault() if i['id'] not in ids]
    expect('the rerun saves no second item, only the first of each machine that was off',
           sorted(added) == sorted([ITEMS['pihole2'], ITEMS['k8s-ci']]) and len(vault()) == len(ids) + 2, vault())
    after = key_files()
    expect('every old line is still there, in order', all(
        after[key].splitlines()[:len(before[key].splitlines())] == before[key].splitlines() for key in before),
        {key: after[key] for key in before if not after[key].startswith(before[key].rstrip())})
    expect("Proxmox's key file is still its link",
           all(sh(node, 'test -L /root/.ssh/authorized_keys', check=False).returncode == 0 for node in ('pve-next', 'pve-node-2')))
    print('\n=== third run: only the removal is left ===')
    sh('mac', 'kill "$(cat /tmp/crew.pid)"')
    code, output = set_up()
    expect('third run leaves nothing for later',
           code == 0 and output.rstrip().endswith('DONE') and 'Left for a later run' not in output, output)
    left = sh('mac', 'cd /root && ls -A .ssh .config/infinitary', check=False).stdout
    expect('the crew key, its files and its block are gone', 'crew' not in left and 'keep-me' in left and 'own_signing_key' in left
           and read('mac', '/root/.gitconfig.local') == '[user]\n\tsigningkey = ssh-ed25519 AAAAown\n[gpg]\n\tformat = ssh\n',
           left + read('mac', '/root/.gitconfig.local'))

    print('\n=== Windows CI has a clean snapshot, and its running guest has the key ===')
    guests['pve-node-2']['30400']['snapshots'] = ['clean-20261101']
    place_guests(guests)
    code, output = set_up()
    expect("the running guest's key is not taken for the snapshot's",
           code == 0 and installed('windows-ci') and 'which was not read' in output
           and 'which running this again does not do' in output and 'Left for a later run' not in output
           and 'resource-windows-ci:refresh' in output and 'ciadmin already has the key' not in output, output)
    del guests['pve-node-2']['30400']['snapshots']
    place_guests(guests)

    print('\n=== fourth run: nothing is left ===')
    stored, files = read('mac', '/tmp/vault.json'), key_files()
    sh('mac', 'rm /tmp/yarn.log')
    code, output = set_up()
    expect('fourth run changes nothing', code == 0 and output.rstrip().endswith('DONE') and read('mac', '/tmp/vault.json') == stored
           and key_files() == files and 'ci-apply' not in read('mac', '/tmp/yarn.log'), output)

    lost_answers()
    failed_read()
    pihole_unchecked()
    pihole_rebuilt()
    another_firstmate_key()
    infinitary_running()
    proxy_command()
    revoked_under_the_other_name()
    wrong_router_address()
    every_stop_at_once()
    no_crew_key()
    node_off()
    # The checks of what the installed keys allow connect from here to every machine directly.
    sh('mac', f"ip route del unreachable {address['mac-mini']}")
    options()
    pbs_deploy()
    job_checks()


def lost_answers():
    print('\n=== the guest agent loses answers ===')
    path = ACCOUNTS['windows-dev'][0][1]
    held = read('windows-dev', path)
    without = f"sed -i '/home-ops-firstmate:windows-dev/d' '{path}'"
    sh('windows-dev', without)
    write('pve-next', '/etc/stand-in/lose-30000', 'read write')
    code, output = set_up()
    expect('one lost answer on a read and one on a write are asked again, and the key is installed once',
           code == 0 and installed('windows-dev') and read('windows-dev', path).split() == held.split()
           and read('pve-next', '/etc/stand-in/lose-30000').strip() == '', output)
    for lose, what in (('every-read', 'reading'), ('every-write', 'installing')):
        sh('windows-dev', without)
        before = read('windows-dev', path)
        write('pve-next', '/etc/stand-in/lose-30000', lose)
        code, output = set_up()
        expect(f'with every answer lost when {what}, the run is not done and names the guest agent',
               code == 1 and 'NOT DONE' in output and 'guest agent' in output and 'got timeout' in output
               and 'old-developer' in read('windows-dev', path), output)
        if lose == 'every-read':
            expect('nothing is written where the keys could not be read', read('windows-dev', path) == before, output)
    write('pve-next', '/etc/stand-in/lose-30000', '')

    # A write sent again after a lost answer can run beside the first, which still holds its staging file open.
    sh('windows-dev', without)
    docker('exec', '-d', name('windows-dev'), 'pwsh', '-NoProfile', '-Command',
           f"$held = [IO.File]::Open('{path}.firstmate', 'Create', 'Write', 'None'); "
           "Set-Content /tmp/holder $PID; Start-Sleep 600")
    sh('windows-dev', 'i=0; until [ -s /tmp/holder ]; do i=$((i+1)); [ $i -lt 60 ] || exit 1; sleep 1; done')
    code, output = set_up()
    expect('a write is not stopped by the staging file of another still running',
           code == 0 and installed('windows-dev'), output)
    sh('windows-dev', f"kill \"$(cat /tmp/holder)\"; rm /tmp/holder; rm -f '{path}.firstmate'")
    write('windows-dev', path, held)


def failed_read():
    print('\n=== a guest cannot read its keys ===')
    path = ACCOUNTS['k8s-ci'][0][1]
    sh('k8s-ci', f"mv '{path}' /tmp/held; mkdir '{path}'")
    code, output = set_up()
    expect("a failed read is a failure, with the guest's own words for it",
           code == 1 and 'NOT DONE' in output
           and any(line.startswith('FAIL') and 'reading the keys of root on CI cluster' in line and 'directory' in line.lower()
                   for line in output.splitlines()), output)
    sh('k8s-ci', f"rmdir '{path}'; mv /tmp/held '{path}'")


def rebuild_pihole():
    """A new host key, as a rebuild of the container makes, and no key for firstmate. Returns the host key."""
    sh('pihole2', "kill \"$(cat /run/sshd.pid)\"; rm /etc/ssh/ssh_host_ed25519_key*; "
                  "ssh-keygen -q -t ed25519 -N '' -f /etc/ssh/ssh_host_ed25519_key; sleep 1")
    run_sshd('pihole2')
    sh('pihole2', f"sed -i '/home-ops-firstmate:pihole2$/d' '{ACCOUNTS['pihole2'][0][1]}'")
    return public_key('pihole2', HOST_KEY)


def pihole_unchecked():
    """The saved host key is still right, but nothing can be compared with it."""
    print('\n=== Pi-hole 2 cannot be compared with its files ===')
    path = ACCOUNTS['pihole2'][0][1]
    sh('pihole2', f"sed -i '/home-ops-firstmate:pihole2$/d' '{path}'")
    stored, held = read('mac', '/tmp/vault.json'), read('pihole2', path)
    sh('truenas', f"mv {ROOTFS}{HOST_KEY} /tmp/container-key")
    code, output = set_up()
    expect("with its files unreadable, a saved key that still works installs nothing and fails the run",
           code == 1 and 'NOT DONE' in output and read('mac', '/tmp/vault.json') == stored
           and read('pihole2', path) == held, output)
    sh('truenas', f"mv /tmp/container-key {ROOTFS}{HOST_KEY}")
    stop_sshd('truenas')
    code, output = set_up()
    expect("with TrueNAS unreachable, Pi-hole 2 is a failure and nothing is written on it",
           code == 1 and any(line.startswith('FAIL') and 'Pi-hole 2' in line for line in output.splitlines())
           and read('mac', '/tmp/vault.json') == stored and read('pihole2', path) == held, output)
    run_sshd('truenas')
    code, output = set_up()
    expect('once its files can be read, the key is installed', code == 0 and installed('pihole2'), output)


def pihole_rebuilt():
    """The vault as the last real run left it: the host key from before the rebuild, in Pi-hole 2's SSH Key item."""
    print('\n=== Pi-hole 2 was rebuilt ===')
    title, path = ITEMS['pihole2'], ACCOUNTS['pihole2'][0][1]
    stored = json.loads(read('mac', '/tmp/vault.json'))
    items = {item['title']: item for item in stored['home-ops']}
    old = field('pihole2', 'ssh-host-key') or field(title, 'host-key')
    items['pihole2']['fields'] = [f for f in items['pihole2']['fields'] if f['label'] != 'ssh-host-key']
    items[title]['fields'] = [f for f in items[title]['fields'] if f['label'] != 'host-key']
    items[title]['fields'].append({'id': 'host-key', 'label': 'host-key', 'type': 'STRING', 'value': old})
    write('mac', '/tmp/vault.json', json.dumps(stored))
    new = rebuild_pihole()
    stored, held = read('mac', '/tmp/vault.json'), read('pihole2', path)

    # The container's files still hold the old key: whatever answers at the address is not that container.
    code, output = set_up()
    expect('a key the container does not hold is not trusted, and nothing changes',
           code == 1 and "does not present the key the container pihole2 on TrueNAS holds" in output
           and read('mac', '/tmp/vault.json') == stored and read('pihole2', path) == held, output)

    container_holds(new)
    sh('truenas', f"mv {ROOTFS}{HOST_KEY} /tmp/container-key")
    code, output = set_up()
    expect("with the container's own key unreadable, nothing changes",
           code == 1 and read('mac', '/tmp/vault.json') == stored and read('pihole2', path) == held, output)
    sh('truenas', f"mv /tmp/container-key {ROOTFS}{HOST_KEY}")

    saved = next(i for i in vault() if i['title'] == title)
    code, output = set_up()
    expect("the container's own key, presented by Pi-hole 2, is saved in its ordinary item and the key is installed",
           code == 0 and output.rstrip().endswith('DONE') and old != new
           and field('pihole2', 'ssh-host-key') == new and installed('pihole2'), output)
    expect('its SSH Key item is left as it was', next(i for i in vault() if i['title'] == title) == saved, vault())


def another_firstmate_key():
    print('\n=== another host key is saved for firstmate ===')
    stored = json.loads(read('mac', '/tmp/vault.json'))
    other = public_key('pihole2', HOST_KEY)
    for item in stored['home-ops']:
        if item['title'] == 'firstmate-vm':
            next(f for f in item['fields'] if f['label'] == 'ssh-host-key')['value'] = other
    write('mac', '/tmp/vault.json', json.dumps(stored))
    before = read('mac', '/tmp/vault.json')
    code, output = set_up()
    expect("a different saved key for firstmate is left as it is, and the run says so",
           code == 1 and 'firstmate-vm/ssh-host-key holds another key' in output
           and read('mac', '/tmp/vault.json') == before, output)
    for item in stored['home-ops']:
        if item['title'] == 'firstmate-vm':
            next(f for f in item['fields'] if f['label'] == 'ssh-host-key')['value'] = public_key('firstmate', HOST_KEY)
    write('mac', '/tmp/vault.json', json.dumps(stored))


def infinitary_running():
    print('\n=== Infinitary is running ===')
    sh('mac', 'cp /bin/sleep /tmp/infinitary; rm /tmp/op.log')
    docker('exec', '-d', name('mac'), 'sh', '-c', 'echo $$ > /tmp/app.pid; exec /tmp/infinitary 300')
    asked = subprocess.Popen(['docker', 'exec', '-i', '-e', 'HOME=/root', '-e',
                              'PATH=/stand-ins/bin:/usr/local/bin:/usr/bin:/bin', name('mac'),
                              '/repo/scripts/bin/set-up-firstmate-keys'],
                             stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
    said = ''
    while 'press Return' not in said:
        line = asked.stdout.readline()
        if not line:
            break
        said += line
    # Longer than a command that did not wait would take to call 1Password.
    time.sleep(3)
    waited = asked.poll() is None and read('mac', '/tmp/op.log') == '' and '1. Keys in the vault' not in said
    sh('mac', 'kill "$(cat /tmp/app.pid)"')
    rest, _ = asked.communicate('\n', timeout=600)
    print(said + rest)
    expect('a running Infinitary is named first, and nothing is read until Return', waited, said + rest)
    expect('after Return the run goes on', asked.returncode == 0 and rest.rstrip().endswith('DONE'), rest)

    docker('exec', '-d', name('mac'), 'sh', '-c', 'echo $$ > /tmp/app.pid; exec /tmp/infinitary 300')
    sh('mac', 'rm /tmp/op.log')
    # docker exec without -i gives the command a closed input.
    code, output = set_up()
    expect('with its input closed while Infinitary runs, it stops before reading anything',
           code == 1 and 'Nothing was changed' in output and read('mac', '/tmp/op.log') == '', output)
    sh('mac', 'kill "$(cat /tmp/app.pid)"')


def proxy_command():
    print('\n=== a ProxyCommand ===')
    config = read('mac', '/root/.ssh/config')
    # The helper's name does not say that it signs in with ssh.
    write('mac', '/usr/local/bin/relay-helper', f"#!/bin/sh\necho ran >> /tmp/proxied\nexec ssh -W \"$1:$2\" "
          f"relay@{address['truenas']}\n", '755')
    write('mac', '/root/.ssh/config', f"Host {address['pihole2']}\n    ProxyCommand relay-helper %h %p\n" + config)
    code, output = set_up()
    expect('a ProxyCommand is refused by name, and never run',
           code == 1 and 'through a ProxyCommand, which this command does not run' in output and 'NOT DONE' in output
           and read('mac', '/tmp/proxied') == '', output)
    write('mac', '/root/.ssh/config', f"Host {address['pihole2']}\n    ProxyJump none\n" + config)
    write('mac', '/tmp/direct', address['pihole2'])
    code, output = set_up()
    expect('a jump turned off for a machine is a direct route',
           code == 0 and 'Pi-hole 2: key installed for root' in output, output)
    sh('mac', 'rm /tmp/direct')
    write('mac', '/root/.ssh/config', config)


def revoked_under_the_other_name():
    """The Mac mini's deploy trusts its key under the address. A revocation under the configured name wins."""
    print('\n=== the key is revoked under the other name ===')
    path = dict(ACCOUNTS['mac-mini'])['andrew']
    stored, known, held = (read('mac', '/tmp/vault.json'), read('mac', '/root/.ssh/known_hosts'), read('mac-mini', path))
    unsaved = json.loads(stored)
    for item in unsaved['home-ops']:
        if item['title'] == ITEMS['mac-mini']:
            item['fields'] = [f for f in item['fields'] if f['label'] != 'host-key']
    write('mac', '/tmp/vault.json', json.dumps(unsaved))
    sh('mac-mini', f"sed -i '/home-ops-firstmate:mac-mini$/d' '{path}'")
    key = public_key('mac-mini', '/etc/ssh/ssh_host_ed25519_key.pub')
    # ssh looks this host up as [address]:2222, and the revocation names the address alone.
    write('mac', '/root/.ssh/known_hosts', f"{known.rstrip()}\n@revoked {address['mac-mini']} {key}")
    code, output = set_up()
    expect('a revoked key is not taken from the other store, and no key is written',
           code == 0 and not_installed('mac-mini') and field(ITEMS['mac-mini'], 'host-key') is None, output)
    expect('the refusal keeps the revocation and signs in to nothing',
           'is revoked here' in output and 'keep the @revoked line' in output
           and f'"[{address["mac-mini"]}]:2222" followed by that line' in output and 'run "ssh ' not in output, output)
    write('mac', '/tmp/vault.json', stored)
    write('mac', '/root/.ssh/known_hosts', known)
    write('mac-mini', path, held)


def wrong_router_address():
    print('\n=== an address the router does not admit ===')
    # The router holds another address of this computer than the one it reaches the router from.
    wired = '192.0.2.5'
    admitted = read('mac', '/tmp/router.json')
    write('mac', '/tmp/router.json', json.dumps([wired]))
    sh('mac', 'rm /tmp/yarn.log')
    code, output = set_up('CI_MACBOOK_IPS=192.0.2.99')
    expect('a wrong CI_MACBOOK_IPS changes no rule and fails the run',
           code == 1 and 'NOT DONE' in output and 'the CI rules do not match 192.0.2.99' in output
           and json.loads(read('mac', '/tmp/router.json')) == [wired] and 'ci-apply' not in read('mac', '/tmp/yarn.log'),
           output + read('mac', '/tmp/yarn.log'))
    files = key_files()
    code, output = set_up(f'CI_MACBOOK_IPS={wired}')
    expect("the router's own address for this computer finishes the rules, and no machine's keys change",
           code == 0 and json.loads(read('mac', '/tmp/router.json')) == sorted([wired, address['firstmate']])
           and key_files() == files, output)
    # The later steps run without CI_MACBOOK_IPS.
    write('mac', '/tmp/router.json', admitted)


def every_stop_at_once():
    """The four stops of the first real run together, then one rerun with nothing corrected by hand."""
    print('\n=== every stop of the first run at once ===')
    left = ('k8s-ci', 'k8s-main', 'windows-dev', 'pihole2')
    for machine in ('k8s-ci', 'k8s-main', 'windows-dev'):
        for _, path in ACCOUNTS[machine]:
            sh(machine, f"sed -i '/home-ops-firstmate:{machine}$/d' '{path}'")
    new = rebuild_pihole()
    container_holds(new)
    write('pve-next', '/etc/stand-in/lose-30000', 'read')
    wired = '192.0.2.5'
    admitted = read('mac', '/tmp/router.json')
    write('mac', '/tmp/router.json', json.dumps([wired]))

    def digests():
        """Each key file's bytes, which reading it as text would not keep: a changed line ending shows."""
        return {(host, account): sh(host, f"sha256sum < '{path}' 2>/dev/null", check=False).stdout
                for host, accounts in ACCOUNTS.items() for account, path in accounts}

    def others():
        return {account: digest for account, digest in digests().items() if account[0] not in left}

    before = others()
    code, output = set_up(f'CI_MACBOOK_IPS={wired}')
    expect('the wired command alone finishes every stop and ends DONE',
           code == 0 and output.rstrip().endswith('DONE') and all(installed(machine) for machine in left)
           and field('pihole2', 'ssh-host-key') == new and others() == before
           and json.loads(read('mac', '/tmp/router.json')) == sorted([wired, address['firstmate']]), output)
    files = digests()
    code, output = set_up(f'CI_MACBOOK_IPS={wired}')
    expect('a second run of it changes no key file', code == 0 and digests() == files, output)
    write('mac', '/tmp/router.json', admitted)


def no_crew_key():
    print('\n=== the Mac mini holds no crew key ===')
    sh('mac-mini', 'rm /home/andrew/.ssh/infinitary_crew_signing_ed25519*')
    stored = json.loads(read('mac', '/tmp/vault.json'))
    stored['home-ops'] = [i for i in stored['home-ops'] if i['title'] != 'mac-mini-crew-signing']
    write('mac', '/tmp/vault.json', json.dumps(stored))
    code, output = set_up()
    made = [i for i in vault() if i['title'] == 'mac-mini-crew-signing']
    fields = {f['label']: f['value'] for i in made for f in i['fields']}
    expect('a new key is saved where the Mac mini had none',
           code == 0 and len(made) == 1 and 'PRIVATE KEY' in fields.get('private-key', '')
           and fields.get('public-key', '').startswith('ssh-ed25519 ') and 'saved a new key' in output
           and 'PRIVATE KEY' not in output, output)
    code, output = set_up()
    expect('a rerun keeps that key and makes no other',
           code == 0 and [i for i in vault() if i['title'] == 'mac-mini-crew-signing'] == made, output)


def node_off():
    """The two nodes hold root's keys in one file, so neither is written while one does not answer."""
    print('\n=== one Proxmox node is off ===')
    for node in ('pve-next', 'pve-node-2'):
        for _, path in ACCOUNTS[node]:
            sh(node, f"sed -i '/home-ops-firstmate:proxmox$/d' '{path}'")
    stop_sshd('pve-node-2')
    code, output = set_up()
    expect('with one node off, neither node gets a key',
           code == 0 and not_installed('pve-next') and not_installed('pve-node-2') and 'neither was changed' in output, output)
    run_sshd('pve-node-2')
    code, output = set_up()
    expect('the rerun with both nodes on installs both',
           code == 0 and installed('pve-next') and installed('pve-node-2'), output)


def copy_repository():
    """The repository as it stands, in /work on Andrew's computer, with its packages installed."""
    with tempfile.TemporaryDirectory() as folder:
        tree = f'{folder}/tree/'
        subprocess.run(['git', '-C', REPOSITORY, 'checkout-index', '--all', f'--prefix={tree}'], check=True)
        # What is changed or new, over what git has staged.
        listed = subprocess.run(['git', '-C', REPOSITORY, 'ls-files', '-z', '--modified', '--others', '--exclude-standard'],
                                capture_output=True, check=True).stdout.split(b'\0')
        held = [path for path in listed if path and os.path.lexists(os.path.join(REPOSITORY.encode(), path))]
        subprocess.run(['xargs', '-0', '-r', 'cp', '-P', '--remove-destination', '--parents', '-t', tree],
                       input=b'\0'.join(held), cwd=REPOSITORY, check=True)
        sh('mac', 'mkdir /work')
        subprocess.run(['docker', 'cp', f'{tree}.', f'{name("mac")}:/work'], check=True, capture_output=True)
    done = sh('mac', '''cd /work && git init -q . && export HOME=/root PATH=/usr/local/bin:/usr/bin:/bin
node .yarn/releases/yarn-*.cjs install --immutable --immutable-cache --mode=skip-build >/tmp/install.log 2>&1 || { cat /tmp/install.log; exit 1; }''',
              check=False)
    expect('the packages install', done.returncode == 0, done.stdout + done.stderr)


def nx(target):
    """An Nx target as Andrew runs it on his computer, as (exit status, output)."""
    done = sh('mac', f'''cd /work && export OP_VAULT=home-ops HOME=/root PATH=/stand-ins/op:/usr/local/bin:/usr/bin:/bin NX_DAEMON=false NX_TUI=false
node .yarn/releases/yarn-*.cjs nx run {target} --output-style=stream''', check=False)
    return done.returncode, done.stdout + done.stderr


def pbs_deploy():
    """The backup server's deploy as Andrew runs it, on a copy of the repository whose play only says who signed in."""
    print('\n=== the PBS deploy from this computer, by key ===')
    copy_repository()
    write('mac', '/work/resources/pbs/scripts/deploy.yml', '''- hosts: all
  gather_facts: false
  tasks:
    - ansible.builtin.command: id -un
      register: who
    - ansible.builtin.copy:
        content: "{{ who.stdout }} {{ pbs_backup_username }}"
        dest: /tmp/pbs-probe''')
    code, output = nx('pbs:deploy')
    expect("pbs:deploy signs in with this computer's key and runs its play",
           code == 0 and read('pbs', '/tmp/pbs-probe') == 'pbsadmin backup-user', output)


def job_checks():
    """Each machine's read-only check, run by the real job launcher on firstmate from the committed job list."""
    print('\n=== the check of each machine, through the job launcher ===')
    copied = json.loads(read('mac', '/tmp/vault.json'))
    # The CI guests have fixed addresses on the CI network, which the command saves and a stand-in cannot hold.
    for machine, fixed in (('k8s-ci', '192.168.50.10'), ('windows-ci', '192.168.50.20')):
        entry = next(f for i in copied['home-ops'] if i['title'] == ITEMS[machine]
                     for f in i['fields'] if f['label'] == 'address')
        expect(f"{machine}: its fixed address is saved for its check", entry['value'] == fixed, entry)
        entry['value'] = address[machine]
    for title, guest in (('k8s', 'k8s-main'), ('tailscale', 'tailscale')):
        next(f for i in copied['home-ops'] if i['title'] == title for f in i['fields'] if f['label'] == 'ip')['value'] = address[guest]
    write('firstmate', '/tmp/vault.json', json.dumps(copied), '600')
    sh('firstmate', f'''mkdir -p /nix/store/stand-in/bin /root/.nix-profile/bin /fixture/repo/scripts
cp {STAND_INS}/op.py /nix/store/stand-in/bin/op; chmod 755 /nix/store/stand-in/bin/op
ln -s /nix/store/stand-in/bin/op /root/.nix-profile/bin/op
node=/root/.volta/tools/image/node/26.15.1/bin/node; mkdir -p "$(dirname "$node")"
printf '#!/bin/sh\\necho v26.15.1\\n' > "$node"; chmod 755 "$node"
cp -r /repo/scripts/bin /fixture/repo/scripts/
cd /fixture/repo && git init -q . && git add -A && git -c user.name=test -c user.email=test@example.invalid commit -qm fixture
''')
    jobs = json.loads(read('firstmate', '/fixture/repo/scripts/bin/home-ops-jobs.json'))
    checks = sorted(job for job in jobs if job.endswith(':ssh-check'))
    expect('there is one check per machine', checks == sorted(f'{machine}:ssh-check' for machine in ACCOUNTS), checks)
    files = key_files()
    for job in checks:
        done = sh('firstmate', f'''cd /fixture/repo && env -i HOME=/root PATH=/usr/bin:/bin OP_SERVICE_ACCOUNT_TOKEN=disposable \\
  scripts/bin/with-home-ops-secrets --revision "$(git rev-parse HEAD)" --job {job} \\
  --receipt /tmp/{job}.receipt --output /tmp/{job}.output; echo "exit $?"; cat /tmp/{job}.receipt /tmp/{job}.output''',
                  check=False)
        machine = job.split(':')[0]
        fingerprint = sh(machine, f'ssh-keygen -lf {HOST_KEY}').stdout.split()[1]
        expect(f'{job} signs in and names the host key the machine holds',
               'exit 0' in done.stdout and f'PASS  {machine}' in done.stdout and fingerprint in done.stdout,
               done.stdout + done.stderr)
    expect('the checks change nothing on any machine', key_files() == files)
    # The key installed here works from this address alone and the deploy stays Andrew's own command.
    done = sh('firstmate', '''cd /fixture/repo && env -i HOME=/root PATH=/usr/bin:/bin OP_SERVICE_ACCOUNT_TOKEN=disposable \\
  scripts/bin/with-home-ops-secrets --revision "$(git rev-parse HEAD)" --job pbs:deploy --input 0 \\
  --receipt /tmp/deploy.receipt; echo "exit $?"; cat /tmp/deploy.receipt''', check=False)
    expect('firstmate refuses to run the PBS deploy', 'STAGE=NOT_ON_FIRSTMATE' in done.stdout, done.stdout + done.stderr)
    # The host key is pinned: a machine that presents another one is not signed in to. After a rebuild the new key is in
    # the machine's own item, and the copy beside firstmate's login key still holds the old one.
    other, own = public_key('pihole2', HOST_KEY), public_key('k8s-main', HOST_KEY)
    for case, (machine, held, passes, what) in enumerate((
            ('mac-mini', {ITEMS['mac-mini']: ('host-key', other)}, False, 'a machine that presents another host key is refused'),
            ('k8s-main', {'k8s': ('ssh-host-key', own), ITEMS['k8s-main']: ('host-key', other)}, True,
             'the key a rebuild saved is the one a job checks'),
            ('k8s-main', {'k8s': ('ssh-host-key', other), ITEMS['k8s-main']: ('host-key', own)}, False,
             'the key from before the rebuild is trusted no more'))):
        stored = json.loads(json.dumps(copied))
        for item in stored['home-ops']:
            if item['title'] in held:
                label, value = held[item['title']]
                item['fields'] = [f for f in item['fields'] if f['label'] != label]
                item['fields'].append({'id': label, 'label': label, 'type': 'STRING', 'value': value})
        write('firstmate', '/tmp/vault.json', json.dumps(stored), '600')
        done = sh('firstmate', f'''cd /fixture/repo && env -i HOME=/root PATH=/usr/bin:/bin OP_SERVICE_ACCOUNT_TOKEN=disposable \\
  scripts/bin/with-home-ops-secrets --revision "$(git rev-parse HEAD)" --job {machine}:ssh-check \\
  --receipt /tmp/pinned-{case}.receipt --output /tmp/pinned-{case}.output; echo "exit $?"
cat /tmp/pinned-{case}.output''', check=False)
        expect(what, ('exit 0' in done.stdout) == passes and f"{'PASS' if passes else 'FAIL'}  {machine}" in done.stdout,
               done.stdout + done.stderr)


def options():
    """What the installed keys allow, asked of real sshd from firstmate's address and from another."""
    print('\n=== what the installed keys allow ===')
    for machine, accounts in ACCOUNTS.items():
        title = ITEMS[machine]
        for host in ('firstmate', 'mac'):
            write(host, f'/tmp/keys/{title}', field(title, 'private key'), '600')
        known = f"{address[machine]} {public_key(machine, '/etc/ssh/ssh_host_ed25519_key.pub')}"
        for account, _ in accounts:
            common = (f'ssh -F /dev/null -i /tmp/keys/{title} -o IdentitiesOnly=yes -o BatchMode=yes '
                      '-o StrictHostKeyChecking=yes -o GlobalKnownHostsFile=/dev/null -o UserKnownHostsFile=/tmp/known ')
            target = f'{account}@{address[machine]}'
            sh('firstmate', f"echo '{known}' > /tmp/known")
            sh('mac', f"echo '{known}' > /tmp/known")
            here = sh('firstmate', f'{common} {target} hostname', check=False)
            elsewhere = sh('mac', f'{common} {target} hostname', check=False)
            forwarded = sh('firstmate', f'{common} -W 127.0.0.1:22 {target} </dev/null', check=False)
            terminal = sh('firstmate', f'{common} -tt {target} tty </dev/null', check=False)
            expect(f"{machine} ({account}): signs in from firstmate's address only",
                   here.returncode == 0 and here.stdout.strip() == machine
                   and elsewhere.returncode == 255 and 'Permission denied' in elsewhere.stderr,
                   here.stderr + elsewhere.stderr)
            expect(f'{machine} ({account}): no forwarding and no terminal',
                   forwarded.returncode != 0 and 'SSH-2.0' not in forwarded.stdout
                   and ('not a tty' in terminal.stdout or 'PTY allocation request failed' in terminal.stderr),
                   forwarded.stdout + forwarded.stderr + terminal.stdout + terminal.stderr)
    # Ansible works with the options on: files, facts and a command, on a Linux, a macOS-like and a TrueNAS account.
    inventory = ''.join(
        f"{machine} ansible_host={address[machine]} ansible_user={ACCOUNTS[machine][0][0]} "
        f"ansible_ssh_private_key_file=/tmp/keys/{ITEMS[machine]}\n" for machine in ('k8s-main', 'mac-mini', 'truenas'))
    write('firstmate', '/tmp/inventory', inventory)
    known = ''.join(f"{address[m]} {public_key(m, '/etc/ssh/ssh_host_ed25519_key.pub')}\n" for m in ('k8s-main', 'mac-mini', 'truenas'))
    write('firstmate', '/tmp/known', known)
    # Ansible asks for a terminal by default, which the keys refuse; the jobs' own settings turn that off.
    command = ("ANSIBLE_SSH_ARGS='-o UserKnownHostsFile=/tmp/known -o StrictHostKeyChecking=yes' "
               'ansible -i /tmp/inventory all -m setup -a filter=ansible_hostname')
    ran = sh('firstmate', f'ANSIBLE_CONFIG=/repo/scripts/bin/home-ops-ansible.cfg {command}', check=False)
    expect("Ansible runs over the restricted keys with the jobs' settings",
           ran.returncode == 0 and ran.stdout.count('SUCCESS') == 3, ran.stdout + ran.stderr)


def new_host_key(host):
    """What a rebuild leaves: another host key. Returns it."""
    sh(host, "kill \"$(cat /run/sshd.pid)\"; rm /etc/ssh/ssh_host_ed25519_key*; "
             "ssh-keygen -q -t ed25519 -N '' -f /etc/ssh/ssh_host_ed25519_key; "
             "[ ! -d /programdata/ssh ] || cp /etc/ssh/ssh_host_ed25519_key.pub /programdata/ssh/; "
             f'sleep 1; /usr/sbin/sshd && {WAIT_FOR_SSHD}')
    return public_key(host, HOST_KEY)


SAVE = ['docker', 'exec', '-i', '-e', 'HOME=/root', '-e', 'OP_SERVICE_ACCOUNT_TOKEN=a-job-token',
        '-e', 'PATH=/stand-ins/bin:/usr/local/bin:/usr/bin:/bin']


def save(*words, typed=''):
    done = subprocess.run([*SAVE, name('mac'), '/repo/scripts/bin/save-host-key', *words], input=typed,
                          capture_output=True, text=True)
    output = done.stdout + done.stderr
    print(output)
    return done.returncode, output


def rehearse_saving():
    guests = prepare()
    place_guests(guests)
    old = {host: public_key(host, HOST_KEY) for host in ('k8s-main', 'gaming-pc')}
    stored = json.loads(read('mac', '/tmp/vault.json'))
    stored['home-ops'].append({'id': 'seedkey', 'title': 'k8s-main-firstmate-ssh', 'category': 'SSH_KEY', 'fields': [
        {'id': 'host-key', 'label': 'host-key', 'type': 'STRING', 'value': old['k8s-main']}]})
    write('mac', '/tmp/vault.json', json.dumps(stored))

    print('\n=== a guest was rebuilt ===')
    before = vault()
    code, output = save('k8s-main')
    expect('a guest that was not rebuilt changes nothing', code == 0 and 'already holds' in output and vault() == before, output)
    new = new_host_key('k8s-main')
    code, output = save('k8s-main')
    expect("a rebuilt guest's key is read through its node and saved without a question",
           code == 0 and new != old['k8s-main'] and field('k8s', 'ssh-host-key') == new and 'Type yes' not in output, output)
    expect('the copy beside the SSH key is left as it was',
           field('k8s-main-firstmate-ssh', 'host-key') == old['k8s-main'], output)

    print('\n=== a guest still starts ===')
    guests['pve-next']['30000']['status'] = 'stopped'
    place_guests(guests)
    waiting = subprocess.Popen([*SAVE, name('mac'), '/repo/scripts/bin/save-host-key', 'windows-dev', '--wait', '120'],
                               stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
    said = waiting.stdout.readline()
    guests['pve-next']['30000']['status'] = 'running'
    place_guests(guests)
    said += waiting.communicate(timeout=120)[0]
    print(said)
    expect('the command waits for it', waiting.returncode == 0 and 'Waiting up to 120 seconds' in said
           and field('windows-dev', 'ssh-host-key') == public_key('windows-dev', HOST_KEY), said)

    print('\n=== Pi-hole 2 was rebuilt ===')
    before = vault()
    code, output = save('pihole2')
    expect('a key this computer has learned for the NAS is not trusted',
           code == 1 and 'scripts/bin/save-host-key truenas' in output and vault() == before, output)
    code, output = save('truenas', typed='yes\n')
    expect("the NAS's own key is saved once it was compared", code == 0, output)
    new, before = rebuild_pihole(), vault()
    code, output = save('pihole2')
    expect("a key the container's own files do not hold is not saved", code == 1 and 'NOT SAVED' in output and vault() == before, output)
    container_holds(new)
    code, output = save('pihole2')
    expect("the container's own key is saved", code == 0 and field('pihole2', 'ssh-host-key') == new, output)

    print('\n=== a machine nothing else vouches for ===')
    new, before = new_host_key('gaming-pc'), vault()
    sh('mac', 'rm /tmp/tools.log')
    prints = [read_command('mac', f"echo '{key}' | /usr/bin/ssh-keygen -lf -").split()[1] for key in (new,)]
    for typed, what in (('no\n', 'a no'), ('', 'no terminal to answer at'), ('\n', 'an empty answer')):
        code, output = save('gaming-pc', typed=typed)
        expect(f'its key is shown, and {what} saves nothing',
               code == 1 and prints[0] in output and 'ssh-keygen -lf %ProgramData%' in output and vault() == before, output)
    asked = [line for line in read('mac', '/tmp/tools.log').splitlines()
             if line.startswith('ssh ') and ' -G ' not in f'{line} ' and f" {address['gaming-pc']} exit" in line]
    expect('nothing is offered to it', len(asked) == 3 and all('PubkeyAuthentication=no' in line for line in asked), asked)
    code, output = save('gaming-pc', typed='yes\n')
    expect('a yes saves it', code == 0 and field('gaming-pc', 'ssh-host-key') == new, output)

    print('\n=== a Proxmox node was rebuilt ===')
    new, before = new_host_key('pve-next'), vault()
    code, output = save('k8s-main')
    expect('a node with another key than its saved one is not asked for the key of its guest',
           code == 1 and 'did not present the host key saved for it' in output and vault() == before, output)
    code, output = save('pve-next', typed='yes\n')
    expect("the node's key is saved once it was compared", code == 0 and field('pve-next', 'ssh-host-key') == new, output)
    code, output = save('k8s-main')
    expect('its guests can be read again', code == 0 and 'already holds' in output, output)
    rebuilt_exit_node(guests)
    expect('1Password is asked without the job token', '"token": true' not in read('mac', '/tmp/op.log'))


def add_fields(title, **fields):
    stored = json.loads(read('mac', '/tmp/vault.json'))
    item = next((item for item in stored['home-ops'] if item['title'] == title), None)
    if not item:
        item = {'id': 'seed' + title.replace('-', ''), 'title': title, 'category': 'SECURE_NOTE', 'fields': []}
        stored['home-ops'].append(item)
    for label, value in fields.items():
        label = label.replace('_', '-')
        item['fields'] = [f for f in item['fields'] if f['label'] != label]
        item['fields'].append({'id': label, 'label': label, 'type': 'STRING', 'value': value})
    write('mac', '/tmp/vault.json', json.dumps(stored))


def rebuilt_exit_node(guests):
    """The exit node's own provision and deploy, whose plays only say where they ran. The other node holds another guest
    under the same number, and answers under its own saved key as well as the one that is checked."""
    print('\n=== a rebuild, from the provision to the next deploy ===')
    vmid = ''.join(address['tailscale'].split('.')[1:])
    guests['pve-next'][vmid] = {'host': address['tailscale'], 'status': 'running', 'tool': 'pct'}
    guests['pve-node-2'][vmid] = {'host': address['k8s-main'], 'status': 'running', 'tool': 'pct'}
    place_guests(guests)
    channels = {node: read(node, '/etc/stand-in/channel.pub') for node in ('pve-next', 'pve-node-2')}
    write('tailscale', '/etc/agent-channel.pub', channels['pve-next'])
    write('k8s-main', '/etc/agent-channel.pub', '\n'.join(channels.values()))
    add_fields('pve-node-2', ssh_host_key=public_key('pve-node-2', HOST_KEY))
    connections = lambda: read('pve-node-2', SSHD_LOG).count('Connection from')
    old = public_key('tailscale', HOST_KEY)
    agent = read('mac', '/root/agent_key.pub').strip()
    add_fields('tailscale', ip=address['tailscale'], ssh_host_key=old, auth_key='stand-in-key', subnet_routes='192.0.2.0/24')
    add_fields('pve-next', password='stand-in-password')
    for title, fields in (('proxmox-ssh-key', {'public': agent}),
                          ('dev-ssh-key', {'public': agent}), ('pihole', {'ip': '192.0.2.3'}),
                          ('terraform-state', {'bucket': 'stand-in-states', 'key-id': 'stand-in-id', 'application-key': 'stand-in-key',
                                               's3-url': 'https://s3.us-west-004.backblazeb2.com'})):
        add_fields(title, **fields)
    copy_repository()
    write('mac', '/stand-ins/op/terraform', '#!/bin/sh', '755')
    probe = '''- hosts: all
  remote_user: root
  gather_facts: false
  tasks:
    - ansible.builtin.shell: echo {} >> /tmp/probe'''
    for play in ('provision/provision', 'deployment/index', 'observability/index'):
        write('mac', f'/work/apps/tailscale/src/{play}.yml', probe.format(play.split('/')[0]))
    ran = lambda host: read(host, '/tmp/probe').split()
    code, output = nx('tailscale:deploy-observability')
    expect('the deploy signs in to the machine it knows', code == 0 and ran('tailscale') == ['observability'], output)
    new = new_host_key('tailscale')
    code, output = nx('tailscale:deploy-observability')
    expect('after the rebuild it signs in no more, and says which command saves the new key',
           code != 0 and len(ran('tailscale')) == 1 and 'scripts/bin/save-host-key tailscale' in output, output)
    earlier = connections()
    code, output = nx('tailscale:provision')
    expect("the provision saves the new key, read on the host it made the container on, and its deploy goes on",
           code == 0 and new != old and field('tailscale', 'ssh-host-key') == new and ran('pve-next') == ['provision']
           and ran('tailscale') == ['observability', 'deployment', 'observability'], output)
    expect('the provision asks no other node', connections() == earlier, read('pve-node-2', SSHD_LOG))
    code, output = nx('tailscale:deploy-observability')
    expect('the next deploy signs in', code == 0 and len(ran('tailscale')) == 4, output)
    code, output = save('tailscale')
    expect('with no node named, the command asks the other node too, so its log would have shown it',
           code == 0 and connections() > earlier, output)

    print('\n=== the named node does not answer ===')
    stop_sshd('pve-next')
    before, earlier = vault(), connections()
    code, output = save('tailscale', '--through', 'pve-next')
    expect("nothing is saved, though the other node has a guest under that number",
           code == 1 and 'NOT SAVED' in output and vault() == before and connections() == earlier, output)


started = time.monotonic()
WHAT = sys.argv[3]
{'set-up-firstmate-keys': rehearse, 'save-host-key': rehearse_saving}[WHAT]()
print(f'\nrehearsal took {(time.monotonic() - started) / 60:.1f} minutes')
if failures:
    print('failed: ' + '; '.join(failures))
    sys.exit(1)
print(f'{WHAT}: all checks passed')
