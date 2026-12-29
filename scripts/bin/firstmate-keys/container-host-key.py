# Prints the SSH host key in the files of a TrueNAS container, and changes nothing. The caller sets name above
# this text.
import json
import subprocess
import sys


def output(*command):
    done = subprocess.run(command, capture_output=True, text=True)
    if done.returncode:
        sys.exit(done.stderr.strip() or f'{command[0]} ended with status {done.returncode}')
    return done.stdout


found = json.loads(output('midclt', 'call', 'container.query', json.dumps([['name', '=', name]])))
if not found:
    sys.exit(f'TrueNAS has no container named {name}')
# The middleware's dataset queries leave a container's dataset out, so ZFS is asked, as the container play does.
mountpoint = output('sudo', '-n', 'zfs', 'get', '-H', '-p', '-o', 'value', 'mountpoint', found[0]['dataset']).strip()
# Where that play looks for the guest's root, in its order.
for root in (f'{mountpoint}/rootfs', mountpoint):
    if subprocess.run(['sudo', '-n', 'test', '-e', f'{root}/etc/os-release']).returncode == 0:
        print(output('sudo', '-n', 'cat', f'{root}/etc/ssh/ssh_host_ed25519_key.pub'), end='')
        break
else:
    sys.exit(f'no root filesystem of {name} is under {mountpoint}')
