#!/usr/bin/python3 -I
"""The read jobs of the k8s-main move on the two Proxmox nodes (home-ops-jobs.md).

Every command these jobs send a node goes through `run_on`, which sends only the reads of READS, and for `board` those
of BOARD_READS. So a job cannot change a node, whatever a play it runs asks for. `move-plan` and `memory-guard` run the
project's own plays on this computer, with the node's commands answered that way, because Ansible itself writes
temporary files on a host it works on."""
import ipaddress
import json
import os
import re
import shlex
import subprocess
import sys
import tempfile
from pathlib import Path

REPOSITORY = Path(__file__).resolve().parents[2]
MOVE_PLAY = REPOSITORY / 'resources/k8s/src/provision/move-node.yml'
MEMORY_PLAY = REPOSITORY / 'resources/firstmate-vm/src/provision/memory-guard.yml'
PVE_PREPARE_PLAY = MEMORY_PLAY.with_name('pve-prepare.yml')
# The titles of the nodes' 1Password items, with the word for each in the variables of its sign-in. Proxmox can know a
# node by another name: own_name tells it.
NODES = {'pve-next': 'PVE_NEXT', 'pve-node-2': 'PVE_NODE_2'}

# What may reach a node: the arguments of each command, joined with one space. No argument holds a space or anything
# a shell reads, so the joined form says exactly what runs.
ARGUMENT = re.compile(r'[A-Za-z0-9/_.:,=+%-]+')
LVM_READ_ONLY = '--nolocking --config devices/hints=none --devicesfile='
READS = {
    # lower_<port> exists only while the port is on the running bridge.
    'cat': r'/sys/class/net/[A-Za-z0-9_.-]+/lower_[A-Za-z0-9_.-]+/carrier',
    'date': r'\+%s',
    'findmnt': r'-n -o SOURCE --target /[A-Za-z0-9/_.-]+',
    # Without --tree, lsblk lists a partition beside its drive rather than under it.
    'lsblk': r'-J --tree -o PATH,TYPE,MAJ:MIN',
    # Without LVM_READ_ONLY's words, an LVM report writes on the node: a hint file, lock files, and, where it finds the
    # devices file out of date, a new one and a backup of the old. An empty --devicesfile turns that file off.
    'lvs': LVM_READ_ONLY + r' --noheadings (--units b --nosuffix -o lv_size,data_percent [A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+'
           r'|-o lv_name [A-Za-z0-9_.-]+)',
    'pct': r'config [0-9]+ --current 1',
    'pvecm': r'status',
    # Not a storage's status or content: Proxmox activates storages to answer those.
    'pvesh': r'(--noproxy )?get /(cluster/(status|resources( --type vm)?)|storage(/[A-Za-z0-9_-]+)?'
             r'|nodes/[a-z0-9-]+/(status|network)) --output-format json',
    'pvs': LVM_READ_ONLY + r' --reportformat json -o pv_name,vg_name',
    'qm': r'config [0-9]+ --current 1',
    'sha256sum': r'/[A-Za-z0-9/_.-]+/snippets/[A-Za-z0-9_.-]+',
    'smartctl': r'-j (-i -H -A /dev/[a-z0-9]+|-l error,256 /dev/nvme[0-9]+n[0-9]+)',
}
# What `board` alone may send. A play is handed the whole answer and can print it, and these can hold a serial number.
BOARD_READS = {
    'dmidecode': r'-t slot|-s (baseboard-(manufacturer|product-name|version)|system-product-name)',
    # The details of the PCI bridges alone (class 0604), also of one on a card. Those of a network card hold its
    # hardware address.
    'lspci': r'-D -PP -vmm|-D -vv -d ::0604',
}
# The lines of a guest's configuration that name a disk. Nothing else of a configuration is printed: it also holds
# keys, a password mask and free text.
DISK_LINE = re.compile(r'(?:scsi|virtio|sata|ide|efidisk|tpmstate|rootfs|mp|unused)[0-9]*:.*')


class Refused(Exception):
    """A command that is not one of the reads."""


class Unread(Exception):
    """A read that did not answer."""


# The longest text of an address: an IPv6 address that ends in an IPv4 one.
LONGEST_ADDRESS = len('ffff:' * 6 + '255.255.255.255')


def is_network_address(text, start, end):
    """Whether this part of the text can be read as an address. A part of a longer row of numbers is no IPv4 address:
    disk-300.1.2.3 and 1.2.3.4.5 only hold the text of one."""
    try:
        version = ipaddress.ip_address(text[start:end]).version
    except ValueError:
        return False
    return version == 6 or not (re.search(r'[0-9]\.?$', text[max(start - 2, 0):start])
                                or re.match(r'\.?[0-9]', text[end:end + 2]))


def say(text):
    """Prints a line with [address] in place of each part that can be read as a network address, because the name of a
    guest's disk or of a mount can hold its server's. ipaddress decides, so a PCI address (0000:01:00.0) stays.

    The letters a to f can belong to a word or to an IPv6 address, and nothing in a path tells which. They are hidden, so
    cache:2001:db8::1 becomes cach[address] and std::cache becomes st[address]he."""
    shown, done = '', 0
    for run in re.finditer('[0-9A-Fa-f:.]+', text):
        for start in range(*run.span()):
            last = min(run.end(), start + LONGEST_ADDRESS)
            end = next((end for end in range(last, max(start, done), -1) if is_network_address(text, start, end)), 0)
            if end and start >= done:
                shown += text[done:start] + '[address]'
            done = max(done, end)
    print(shown + text[done:])


def read_command(words, reads=READS):
    """The words as one line for the node's shell, when they are one of these reads."""
    name, arguments = words[0] if words else '', words[1:]
    pattern = reads.get(name)
    if (pattern is None or not all(ARGUMENT.fullmatch(word) for word in arguments)
            or not re.fullmatch(pattern, ' '.join(arguments))):
        raise Refused('%s is not a read a job may run on a node' % ' '.join(words))
    # Asked for another node's path, pvesh runs itself there over the cluster's root ssh, a login the job was not given.
    if name == 'pvesh' and arguments[0] != '--noproxy':
        words = [name, '--noproxy', *arguments]
    return ' '.join(shlex.quote(word) for word in words)


def named_node(words):
    """The node whose own API a pvesh read asks, if it asks one's."""
    found = [re.match(r'/nodes/([^/]+)', word) for word in words] if words[:1] == ['pvesh'] else []
    return next((match[1] for match in found if match), None)


def signed_in():
    """The nodes the job was handed a sign-in for."""
    return [node for node, name in NODES.items() if f'HOME_OPS_{name}_HOST' in os.environ]


def sign_in(node):
    """The ssh command that runs the word after it on a node, with the key and the host key the job was handed."""
    prefix = 'HOME_OPS_' + NODES[node]
    host = str(ipaddress.ip_address(os.environ[prefix + '_HOST']))
    identity, known_hosts, agent = (os.environ[name] for name in
                                    ('HOME_OPS_IDENTITY', prefix + '_KNOWN_HOSTS', 'SSH_AUTH_SOCK'))
    return ['/usr/bin/ssh', '-F', '/dev/null', '-i', identity, '-o', 'IdentitiesOnly=yes', '-o', 'BatchMode=yes',
            '-o', 'StrictHostKeyChecking=yes', '-o', 'UpdateHostKeys=no', '-o', 'GlobalKnownHostsFile=/dev/null',
            '-o', f'UserKnownHostsFile="{known_hosts}"', '-o', 'ConnectTimeout=20', '-o', f'IdentityAgent="{agent}"',
            '-l', 'root', host]


def own_name(node):
    """The name Proxmox has for a node, as the node itself says it. Its API paths, its guests and the storages limited to
    it carry that name. It stays in the environment, so a play's stand-in commands do not ask again."""
    kept = 'HOME_OPS_' + NODES[node] + '_OWN_NAME'
    if kept not in os.environ:
        here = [one.get('name', '') for one in api(node, '/cluster/status') if one.get('type') == 'node' and one.get('local') == 1]
        if len(here) != 1 or not re.fullmatch('[a-z0-9-]+', here[0]):
            raise Unread(f"{node}'s name in Proxmox was not read")
        os.environ[kept] = here[0]
    return os.environ[kept]


def run_on(node, words, reads=READS):
    """Runs one read on a node."""
    command = read_command(words, reads)
    named = named_node(words)
    if named and named != own_name(node):
        raise Refused('%s asks another node than %s' % (' '.join(words), node))
    return subprocess.run([*sign_in(node), command], stdin=subprocess.DEVNULL, capture_output=True, timeout=120)


def forward(node, words):
    """Stands in for a command of a play: the node's answer, its errors and its status."""
    # A play on pve-next asks pve-node-2's API too: the job asks that node itself.
    named = named_node(words)
    if named:
        node = next((one for one in signed_in() if own_name(one) == named), node)
    try:
        done = run_on(node, words)
    except Refused as refused:
        print(f'REFUSED  {refused}', file=sys.stderr)
        return 126
    sys.stdout.buffer.write(done.stdout)
    sys.stderr.buffer.write(done.stderr)
    return done.returncode


def forward_ssh(words):
    """The one hop a play makes itself, from pve-next to pve-node-2 as root. The job signs in to pve-node-2 directly:
    pve-next has no key of the job's, and no command runs through it."""
    name = own_name('pve-node-2')
    hop = ['-F', '/dev/null', '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes', '-o', 'UpdateHostKeys=no',
           '-o', f'HostKeyAlias={name}', '-o', f'UserKnownHostsFile=/etc/pve/nodes/{name}/ssh_known_hosts',
           '-o', 'GlobalKnownHostsFile=none', 'root@' + os.environ['HOME_OPS_PVE_NODE_2_HOST']]
    if words[:len(hop)] != hop:
        print('REFUSED  ssh ' + ' '.join(words), file=sys.stderr)
        return 126
    return forward('pve-node-2', words[len(hop):])


def play_setting(play, name):
    """A plain `name: value` of a play's vars, so the job and the play cannot disagree."""
    found = re.findall(r'(?m)^ +%s: "?([A-Za-z0-9_.-]+)"?$' % name, play.read_text())
    if len(found) != 1:
        raise Unread(f'{play.name} has no single {name}')
    return found[0]


def run_play(node, commands, play, variables):
    """Runs a play on this computer with those commands answered by `node`."""
    for one in signed_in():
        own_name(one)
    with tempfile.TemporaryDirectory() as folder:
        for name in [*commands, 'ssh']:
            stand_in = Path(folder, name)
            target = ['as-ssh'] if name == 'ssh' else ['as', node, name]
            stand_in.write_text('#!/bin/sh\nexec %s "$@"\n' % ' '.join(
                shlex.quote(word) for word in ['/usr/bin/python3', '-I', __file__, *target]))
            stand_in.chmod(0o700)
        variables = dict(variables, ansible_connection='local', ansible_become=False)
        return subprocess.run(
            ['ansible-playbook', '-i', 'localhost,', str(play), '-e', json.dumps(variables)],
            # To Ansible this computer is the host it works on, so its temporary files would go to the account's home.
            env=dict(os.environ, PATH=os.pathsep.join([folder, os.environ['PATH']]),
                     ANSIBLE_LOCALHOST_WARNING='False', ANSIBLE_REMOTE_TEMP=folder, ANSIBLE_LOCAL_TEMP=folder),
            stdin=subprocess.DEVNULL, timeout=480).returncode


def move_plan():
    """move-node.yml in its plan mode, with pve-next's commands run there and its hop to pve-node-2 made directly."""
    # No backup is read: `pvesm list` activates whatever storage the name then holds, which can mount a share, and
    # no read of the node's configuration before it holds for the listing's own.
    status = run_play('pve-next', ['date', 'lvs', 'pvecm', 'pvesh', 'qm', 'sha256sum'], MOVE_PLAY,
                      {'move_mode': 'plan', 'read_backups': False, 'to_node': own_name('pve-node-2'),
                       'to_address': os.environ['HOME_OPS_PVE_NODE_2_HOST']})
    print("PASS  the rehearsal's checks pass. Before the move: the Route line above says whether the restart is still "
          'to come, and the move needs a backup under two hours old, which this job does not list, make or check'
          if status == 0 else 'FAIL  the move cannot run: see the task that failed')
    return 1 if status else 0


def memory_guard():
    """The memory check pve-prepare.yml makes before it gives firstmate its memory, on pve-next as it is now."""
    variables = {name: play_setting(PVE_PREPARE_PLAY, name)
                 for name in ('pve_node', 'vm_id', 'memory_mib', 'balloon_mib', 'host_reserve_mib')}
    status = run_play('pve-next', ['pvesh'], MEMORY_PLAY, variables)
    print('PASS  firstmate and the running guests fit in pve-next' if status == 0 else
          'FAIL  the memory guard stops, or could not read pve-next: see the task that failed')
    return 1 if status else 0


def answer(node, words, reads=READS):
    done = run_on(node, words, reads)
    if done.returncode:
        raise Unread('%s: %s ended with status %d' % (node, ' '.join(words), done.returncode))
    return done.stdout.decode()


def api(node, path, *options):
    return json.loads(answer(node, ['pvesh', 'get', path, *options, '--output-format', 'json']))


def guest_config(node, guest):
    command = 'qm' if guest['type'] == 'qemu' else 'pct'
    return answer(node, [command, 'config', str(guest['vmid']), '--current', '1']).splitlines()


def moved():
    """What the move leaves behind: k8s-main running on pve-node-2, with the shared CPU type, and a link on the port
    of each bridge it uses."""
    node = 'pve-node-2'
    name = own_name(node)
    vm_id, vm_name = (play_setting(MOVE_PLAY, setting) for setting in ('vm_id', 'vm_name'))
    guests = [item for item in api(node, '/cluster/resources') if item.get('vmid') == int(vm_id)]
    config = answer(node, ['qm', 'config', vm_id, '--current', '1']).splitlines() if [g.get('node') for g in guests] == [name] else []
    bridges = sorted({found for line in config for found in re.findall(r'bridge=([^,]+)', line)})
    ports = {one['iface']: one.get('bridge_ports', '').split()
             for one in api(node, f'/nodes/{name}/network') if one.get('type') == 'bridge'}
    checks = [
        (f'{vm_name} ({vm_id}) is one VM on {node}',
         len(guests) == 1 and guests[0].get('node') == name and guests[0].get('name') == vm_name),
        (f'{vm_name} is running', len(guests) == 1 and guests[0].get('status') == 'running'),
        (f'{vm_name} has the CPU type x86-64-v3', 'cpu: x86-64-v3' in config),
        ('it has a network card on a bridge', bool(bridges)),
    ]
    for bridge in bridges:
        one_port = len(ports.get(bridge, [])) == 1
        # The network list can name a staged port; the read fails unless the port is on the running bridge.
        link = one_port and run_on(node, ['cat', f'/sys/class/net/{bridge}/lower_{ports[bridge][0]}/carrier'])
        checks.append((f'{bridge} on {node} has one port, on it now and with link',
                       bool(link) and link.returncode == 0 and link.stdout.strip() == b'1'))
    for text, passed in checks:
        print(f'{"PASS" if passed else "FAIL"}  {text}')
    return 0 if all(passed for _, passed in checks) else 1


def walk(devices, disk=None):
    """Every block device of `lsblk -J` with a drive it sits on. One made of several devices comes once for each."""
    for device in devices:
        drive = disk or (device['path'] if device['type'] == 'disk' else None)
        yield device, drive
        yield from walk(device.get('children', []), drive)


def drives(devices, drives_of):
    """The drives under these block devices, with None among them when one's drive cannot be told."""
    return set().union(*(drives_of.get(device, {None}) for device in devices))


def smartctl(node, *words):
    """What smartctl says. It ends non-zero for a drive with something to report, so its answer is read whatever the
    status."""
    try:
        said = json.loads(run_on(node, ['smartctl', '-j', *words]).stdout)
    except ValueError:
        said = None
    return said if isinstance(said, dict) else {}


def whole(value):
    """A count as a drive gives it, or None when something else stands in its place."""
    return value if type(value) is int and value >= 0 else None


def error_log(said):
    """An NVMe drive's error log as lines of counts, error numbers and status codes, None when it was not read, and whether
    all of it was read. Nothing else of an entry is printed: it also holds the block address and bytes of the maker's
    own."""
    def number(value, end):
        if whole(value) is None or value >= end:
            raise ValueError
        return value

    log, groups = said.get('nvme_error_information_log'), {}
    try:
        size, read, unread = (number(log[field], 257) for field in ('size', 'read', 'unread'))
        # smartctl also says 0 unread when it read only a part and that part ends in an unused entry.
        missing = size - read
        if read < 1 or missing < 0 or unread not in (0, missing):
            raise ValueError
        # smartctl gives no table when no entry is used.
        table = log.get('table', [])
        if not isinstance(table, list) or len(table) > read:
            raise ValueError
        for entry in table:
            # smartctl keeps the place of an entry the drive has not used.
            if entry is None:
                continue
            # Without one when the drive filled its field with ones.
            status = entry.get('status_field')
            kind = 'no status' if status is None else 'status type 0x%x code 0x%02x' % (
                number(status['status_code_type'], 8), number(status['status_code'], 256))
            # Queue 0 takes the commands that manage the drive, and every other queue takes reads, writes and trims. An
            # error that belongs to no command has no queue.
            queue = number(entry.get('submission_queue_id', 65535), 65536)
            groups.setdefault(kind, []).append((number(entry['error_count'], 2 ** 64), queue))
    except (AttributeError, KeyError, TypeError, ValueError):
        return None, False
    lines = ['%d entries%s' % (sum(map(len, groups.values())),
                               ', from the %d of its %d places that were read' % (read, size) if missing else '')]
    for kind, found in sorted(groups.items(), key=lambda item: -len(item[1])):
        numbers, queues = zip(*found)
        lines.append('%s: entries %d, error numbers %d to %d, admin commands %d, I/O commands %d' % (
            kind, len(found), min(numbers), max(numbers), queues.count(0), sum(0 < one < 65535 for one in queues)))
    return lines, not missing


def smart(node, disk):
    """What the drive says of itself."""
    said = smartctl(node, '-i', '-H', '-A', disk)
    health = said.get('smart_status', {}).get('passed')
    nvme = said.get('nvme_smart_health_information_log', {})
    facts = {
        'model': said.get('model_name'),
        'serial': said.get('serial_number'),
        'powered on, hours': whole(said.get('power_on_time', {}).get('hours')),
        'health': None if health is None else 'passed' if health else 'FAILED',
    }
    if disk.startswith('/dev/nvme'):
        # smartctl reads the 16 newest entries unless told how many. No drive keeps more than 256.
        errors, complete = error_log(smartctl(node, '-l', 'error,256', disk))
        facts['NVMe errors counted since new'] = whole(nvme.get('num_err_log_entries'))
        facts['NVMe error log, which holds no times'] = errors and '\n    '.join(errors)
        if errors and not complete:
            facts['the rest of the NVMe error log'] = None
    wear = {
        'NVMe wear used, percent': whole(nvme.get('percentage_used')),
        'NVMe spare left, percent': whole(nvme.get('available_spare')),
        'NVMe media errors': whole(nvme.get('media_errors')),
        'NVMe critical warning': whole(nvme.get('critical_warning')),
    }
    # A SATA drive reports wear as attributes whose names and scales are the maker's own, so they are shown as read.
    for attribute in said.get('ata_smart_attributes', {}).get('table', []):
        if re.search(r'Wear|Life|Realloc|Pending|Uncorrect', attribute.get('name', '')):
            wear[attribute['name']] = 'value %s, raw %s' % (attribute.get('value'), attribute.get('raw', {}).get('value'))
    # A spinning drive does not wear as flash does. For any other, a report without a wear reading is not complete.
    if (not said.get('rotation_rate') and wear['NVMe wear used, percent'] is None
            and not any(re.search('Wear|Life', name) for name in wear if not name.startswith('NVMe'))):
        facts['wear'] = None
    return facts, {name: value for name, value in wear.items() if value is not None}


def storage_devices(node, storage, volume_groups):
    """The block devices a storage keeps its files or volumes on, None when this cannot tell, and none for a network
    one."""
    kind = storage.get('type')
    if kind in ('lvm', 'lvmthin'):
        return volume_groups.get(storage.get('vgname'), [None])
    if kind == 'dir':
        source = answer(node, ['findmnt', '-n', '-o', 'SOURCE', '--target', storage['path']]).strip()
        return [source.split('[')[0]]
    return [] if kind in ('nfs', 'cifs', 'pbs', 'cephfs', 'rbd', 'iscsi', 'glusterfs') else [None]


def storage_map(node, names=None):
    """The node's drives, the drives under each of its block devices and that device's number, its storages, and the
    block devices under each storage that is on: under those of `names` alone when given, so no other storage is asked
    for."""
    tree = json.loads(answer(node, ['lsblk', '-J', '--tree', '-o', 'PATH,TYPE,MAJ:MIN']))['blockdevices']
    drives_of, numbers = {}, {}
    for device, drive_under in walk(tree):
        drives_of.setdefault(device['path'], set()).add(drive_under)
        numbers[device['path']] = device['maj:min']
    disks = [device['path'] for device in tree
             if device['type'] == 'disk' and not re.match(r'/dev/(zd|rbd|nbd|zram)', device['path'])]
    volume_groups = {}
    for pv in json.loads(answer(node, ['pvs', *LVM_READ_ONLY.split(), '--reportformat', 'json', '-o', 'pv_name,vg_name']))['report'][0]['pv']:
        volume_groups.setdefault(pv['vg_name'], []).append(pv['pv_name'])
    storages = {one['storage']: one for one in api(node, '/storage')
                if not one.get('nodes') or own_name(node) in one['nodes'].split(',')}
    devices = {name: storage_devices(node, one, volume_groups) for name, one in storages.items()
               if not one.get('disable') and (names is None or name in names)}
    return disks, drives_of, numbers, storages, devices


def drive():
    """pve-node-2's drives, and which guests keep a disk on each."""
    node = 'pve-node-2'
    disks, drives_of, _, _, devices = storage_map(node)
    used = {name: drives(found, drives_of) for name, found in devices.items()}
    problems = [] if disks else ['no drive was found']
    users, name = {}, own_name(node)
    guests = [one for one in api(node, '/cluster/resources') if one.get('type') in ('qemu', 'lxc') and one.get('node') == name]
    # The CI machines live on this node, so a list without a guest of it was not read right.
    if not guests:
        problems.append(f'no guest of {node} was found, so which guests share its drives is not known')
    for guest in sorted(guests, key=lambda item: item['vmid']):
        for line in guest_config(node, guest):
            found = DISK_LINE.fullmatch(line)
            if not found:
                continue
            volume = line.split(':', 1)[1].strip().split(',')[0].removeprefix('volume=')
            if volume == 'none' or ',media=cdrom' in line and ':' not in volume:
                continue
            on = drives([volume], drives_of) if volume.startswith('/') else used.get(volume.split(':')[0], {None})
            said = '%s %s (%s, %s): %s' % (guest['type'], guest['vmid'], guest.get('name'), guest.get('status'), line)
            if None in on:
                problems.append(f'the drive of {said} could not be told')
            for one in on - {None}:
                users.setdefault(one, []).append(said)

    for disk in disks:
        facts, wear = smart(node, disk)
        say(f'{node} {disk}')
        for name, value in {**facts, **wear}.items():
            say(f'  {name}: {"not read" if value is None else value}')
        problems += [f'{disk}: {name} was not read' for name, value in facts.items() if value is None]
        say('  storages on it: ' + (', '.join(sorted(name for name, found in used.items() if disk in found)) or 'none'))
        say('  guest disks on it:' + ('' if disk in users else ' none' if guests else ' not known'))
        for said in users.get(disk, []):
            say('    ' + said)
    for problem in problems:
        say('FAIL  ' + problem)
    if not problems:
        say(f"PASS  read every drive of {node}. A drive's health and wear are its own report, not a speed test")
    return 1 if problems else 0


def board_text(node, keyword):
    """A text of the board's firmware, None when it gives none. A remark of dmidecode's own starts with #."""
    lines = [line.strip() for line in answer(node, ['dmidecode', '-s', keyword], BOARD_READS).splitlines()]
    return ', '.join(line for line in lines if line and not line.startswith('#')) or None


# The forms in which a text of the firmware is printed. A maker can put a serial number or a hardware address into any
# of these texts and nothing marks one there, so a text is printed only when the whole of it is public names in such a
# form. In a form, ~ is a space or a hyphen, and white space only parts the lines.
MAKER = r"""
    ASUS | ASUSTeK~Computer~Inc\.? | ASRock~?(Rack)?(~Inc\.?)? | Gigabyte(~Technology~Co\.,~?Ltd\.?)? | MSI
    | Micro-Star~International~Co\.,~?Ltd\.? | Supermicro | Super~Micro~Computer,?~Inc\.? | Biostar(~Group)?
    | EVGA(~Corp\.?)? | Intel(\(R\))?(~Corporation)? | Dell(~Inc\.?)? | HPE?
    | Hewlett~Packard(~Company|~Enterprise)? | Lenovo | Acer | Fujitsu(~Siemens)? | ECS | Elitegroup | Foxconn
    | Pegatron(~Corporation)? | Tyan(~Computer~Corporation)? | AZW"""
SERIES = r"""(
    prime | rog | strix | tuf | gaming(~(x|g1|k?[1-9]))? | aorus(~m)? | crosshair | maximus | sabertooth | proart
    | creator | taichi | steel | legend | phantom | riptide | lightning | velocita | sonic | killer | pro4?s?
    | pro~(a|p|vdh|m2) | professional | plus | elite | ultra | ultimate | master | edge | tomahawk | mortar
    | bazooka | carbon | unify | torpedo | vision | aero | eagle | x?treme | extreme4? | hero | formula | deluxe
    | designare | dark | ace | sage | apex | impact | carrara | lite | aura | mark~[12] | wi-?fi[67]?e? | ax | ac
    | itx | stx | max | m[ap]g | meg | ex | d[su]?[23][hv]p? | s2[hpv]? | ud[1-9]? | hd[23v]p? | hg4 | hvs | dvs
    | dgs | rs | pg | csm | br | cf | lm | ws | sli | se | le | xe | i{2,3} | iv | vi{1,3} | x?i{1,3} | 2t | 2l2t
    | 10g | ddr[45] | d[345] | m\.2 | [rv][1-9](\.[0-9])? | [1-9]\.[0-9] | ms-7[0-9a-f]{3} )(?![a-z0-9])"""
CHIPSET = """(
    A[356]20 | B[3456]50 | B8[45]0 | X[34568]70 | X399 | [TW]RX[4589]0 | H61 | [BHQZ]7[57] | [BHQZ]8[157] | [HZ]97
    | X[29]?99 | H110 | [BHQZ][12][57]0 | H310 | B36[05] | [HQZ]370 | Z390 | [HQ]4[17]0 | B460 | Z490 | [HQ]5[17]0
    | B560 | Z590 | [HQ]6[17]0 | B660 | Z690 | [BH]7[67]0 | Z790 | H810 | B860 | Z890 )"""
# A board's name has its chipset, and only right after that a letter that is no word. A whole computer's has its series.
MODEL = rf"""
    ({SERIES}~)* (GA-)?A?{CHIPSET}[a-z]{{0,2}}(d4[ui]2?)? ([ /-][a-z](?![a-z0-9]))? (([ /_+-]\(?|\(){SERIES}\)?)*
    | nuc[0-9]{{1,2}}(i[3579])?[a-z]{{3}}(i[3579])?
    | ((HP|Dell)~)?(OptiPlex|Precision|PowerEdge|ProLiant|EliteDesk|ProDesk|ThinkCentre|ThinkStation|XPS|Inspiron|Vostro)(~Tower)?
      ~(R|T|M|DL|ML)?[0-9]{{2,4}}(xd|q|s|t)?(~G(en~?)?[0-9]{{1,2}})?(~(SFF|MT|DM|TWR|Mini|Tower|Plus))*"""
REVISION = r'(rev\.?~?|v:?)?[0-9]{1,2}\.[0-9]{1,2} | [a-z]([0-9]{2})?'
PROCESSOR_NUMBER = '[0-9]{4,5}(X3D|XT|XE|X|KF|KS|K|F|GE|GT|G|TE|T|HX|HS|HK|HQ|H|WX|S|U|P|E|R|L|M)?'
PROCESSOR = rf"""
    AMD~(Ryzen(~Threadripper)?|EPYC|Athlon(~Gold|~Silver)?)(~[3579])?(~PRO)?~{PROCESSOR_NUMBER}
      (~([0-9]{{1,2}}|Six|Eight)-Core)?(~Processor|~with~Radeon(~Vega)?~Graphics)
    | ([0-9]{{2}}th~Gen~)?Intel\(R\)~(Core\(TM\)~(i[3579]|Ultra~[3579])|(Xeon|Pentium|Celeron)\(R\))(~CPU)?(~Gold|~Silver)?
      ~([GJN]|[EDWX][357]?-)?{PROCESSOR_NUMBER}(~v[2-6])?(~CPU)?(~@~[0-9]\.[0-9]{{2}}GHz)?"""
# The name of a slot. A number stands only beside a word.
SLOT = r"""((
    pci | pci~?(e|express)([ _-]?(x?(1|2|4|8|12|16)|(1|4|8|16)x))? | x(1|2|4|8|12|16) | x(1|4|8|16)pciexp
    | m\.?2[a-z]? | 2280 | nvme | ssd | wi-?fi | wlan | bt | slot | card | mini | mxm | agp | isa | socket | cpu
    | sb | chipset | in | from | promontory | j[0-9]([0-9]{1,3}|[a-z][0-9])
    )([ _-]?\#?[0-9]([ _.-][0-9])?)?([ _/().,-]+|$|(?=\()))+"""
WITHHELD = 'withheld, because this job does not know it as a public name'
# What a maker leaves in a text it did not fill in, and dmidecode's own words for none. For a revision, ASUS leaves
# Rev X.0x or Rev 1.xx, and Gigabyte x.x.
PLACEHOLDER = r"""
    [^a-z1-9]* | to~be~filled(~by~o\.?e\.?m\.?)? | o\.?e\.?m\.? | default~string | not~[a-z]+ | none | n/a | unknown
    | undefined | unspecified | invalid | empty | <?(bad~index|out~of~spec)>?
    | ((system|base~?board)~)?(manufacturer|product~name|version) | (rev\.?~?|v:?)?[0-9x]*\.[0-9]*x+ | x+"""


def has_form(text, form):
    return re.fullmatch(form.replace('~', '[ -]'), text, re.VERBOSE | re.IGNORECASE | re.ASCII)


def named(text, form):
    """A text of the maker or the firmware when it has that form, None when it is a placeholder, and WITHHELD when it is
    anything else."""
    if not text or has_form(text, PLACEHOLDER):
        return None
    return text if has_form(text, form) else WITHHELD


def pci_devices(text):
    """Each device of `lspci -D -PP -vmm` by its address, with its way: the addresses of the bridges it is behind, then
    its own. lspci names the domain only at the start of a way."""
    devices = {}
    for entry in filter(str.strip, text.split('\n\n')):
        device = dict(re.findall(r'(?m)^(\w+):\t(.*)', entry))
        first, *rest = device['Slot'].split('/')
        way = [first, *(first.split(':')[0] + ':' + one for one in rest)]
        devices[way[-1]] = dict(device, way=way)
    return devices


def pci_ports(text):
    """What `lspci -D -vv -d ::0604` says of each bridge's link, and of the slot when the bridge leads to one. What it does
    not say is None, so that it does not pass for no link or no card."""
    ports = {}
    for entry in filter(str.strip, text.split('\n\n')):
        kind = re.search(r'Express (?:\(v\d+\) )?(Root|Downstream) Port \(Slot([+-])\)', entry)
        most, now = (re.search(r'\t%s:.*?Speed ([0-9.]+GT/s|unknown).*?Width x([0-9]+)' % name, entry)
                     for name in ('LnkCap', 'LnkSta'))
        card = re.search(r'\tSltSta:.*PresDet([+-])', entry)
        port = {'port': bool(kind), 'slot': bool(kind) and kind[2] == '+', 'card': card and card[1] == '+',
                'most': most and most.groups(), 'now': now and now.groups(),
                # A bridge of the older PCI has no Express among its capabilities, or no capabilities at all.
                'older': bool(re.search(r'\tCapabilities: \[|\tStatus: Cap-', entry))
                and 'Express' not in entry and '<access denied>' not in entry}
        port['read'] = port['older'] or bool(most and now and (card or not port['slot']))
        ports[entry.split(maxsplit=1)[0]] = port
    return ports


def pci_name(device):
    """A device by the names that lspci has for its numbers in the public list of PCI IDs."""
    return '%s %s, %s %s' % (device['way'][-1], device.get('Class'), device.get('Vendor'), device.get('Device'))


def slot_state(said, addresses, devices, ports):
    """What the board's own table says of a slot, beside what the PCI bus has at the addresses the table gives, None for
    one it leaves out. A maker can leave another board's table in, or an address that is none, so the two can disagree. A
    slot is called empty only when the table calls it available and no address shows a device, a link or a card. The words
    tell whether the bus could show it."""
    there, taken, unseen, clear = {}, [], [], []
    for address in addresses:
        port = ports.get(address)
        if address not in devices:
            unseen.append(f'its address {address} is not on the PCI bus' if address else
                          'it leaves out an address to check that by')
            continue
        # The address can be the port's own or that of the card behind it. A port is part of the board, not in the slot.
        is_port = bool(port) and port['port']
        found = {at: one for at, one in devices.items() if address in one['way'] and not (at == address and is_port)}
        there.update(found)
        if found:
            continue
        # A card that does not answer is not on the bus, but its port can still show it.
        if port['card'] and port['slot']:
            taken.append(f'its port {address} detects a card that is not on the PCI bus')
        if port['now'] and port['now'][1] != '0':
            taken.append(f'its port {address} has a link to something that is not on the PCI bus')
        if not port['read']:
            unseen.append(f'the link or the card of its port {address} was not read')
        clear.append(f'the PCI bus has nothing behind its port {address}')
    if there:
        taken.insert(0, 'the PCI bus has there: ' + '; '.join(pci_name(one) for one in there.values()))
    empty = '' if taken or said != 'Available' else 'empty by the table alone. ' if unseen else 'empty. '
    return f'{empty}The table says {said or "nothing of its use"}, and ' + ', and '.join(taken + unseen or clear)


def port_state(port):
    """A port's link and slot in words. A link of no lanes means that nothing answers behind the port."""
    if port['older']:
        return 'no PCIe link'
    if not port['most'] or not port['now']:
        return 'link not read'
    (most_speed, most), (speed, width) = port['most'], port['now']
    link = f'link x{width} at {speed}' if width != '0' else 'no link'
    # Firmware can mark the port of a soldered chip as a slot too.
    slot = {True: ' with a card', False: ' without a card', None: ', its card not read'}[port['card']]
    return f'{link}, at most x{most} at {most_speed}' + (', marked as a slot' + slot if port['slot'] else '')


def board():
    """pve-node-2's board: its model, the slots of its firmware's table, and its PCIe ports with what is behind each."""
    node = 'pve-node-2'
    facts = {name: named(board_text(node, keyword), form) for name, keyword, form in (
        ('board maker', 'baseboard-manufacturer', MAKER), ('board model', 'baseboard-product-name', MODEL),
        ('board revision', 'baseboard-version', REVISION), ('computer model', 'system-product-name', MODEL))}
    # The processor decides how many lanes some slots get.
    facts['processor'] = named(api(node, f'/nodes/{own_name(node)}/status').get('cpuinfo', {}).get('model'), PROCESSOR)
    slots = [entry for entry in answer(node, ['dmidecode', '-t', 'slot'], BOARD_READS).split('\n\n') if 'System Slot Information' in entry]
    devices = pci_devices(answer(node, ['lspci', '-D', '-PP', '-vmm'], BOARD_READS))
    ports = pci_ports(answer(node, ['lspci', '-D', '-vv', '-d', '::0604'], BOARD_READS))
    problems = [f'the {name} was ' + ('withheld' if facts[name] else 'not read')
                for name in ('board maker', 'board model', 'board revision', 'processor') if facts[name] in (None, WITHHELD)]

    say(node)
    for name, value in facts.items():
        say(f'  {name}: {value or "not given"}')
    # lspci looks at the bus anew each time. What only one of the two reads shows could be left out of a slot's state.
    if {*ports} != {at for at, one in devices.items() if one.get('Class') == 'PCI bridge'}:
        raise Unread(f'the two reads of the PCI bus of {node} name different bridges, so nothing is said of its slots')
    say("Slots in the board's own table:" + ('' if slots else ' none'))
    for number, entry in enumerate(slots, 1):
        fields = dict(re.findall(r'(?m)^\t([^\t:]+): *(.*\S)', entry))
        # Only the name is a text of the firmware. For the others dmidecode has words of its own.
        name, said = named(fields.get('Designation'), SLOT), fields.get('Current Usage')
        kind = filter(None, (fields.get('Type'), fields.get('Data Bus Width')))
        # A slot whose lanes are split has an address for each part: its own, and those of its peers.
        addresses = re.findall(r'(?m)^\t(?:Bus Address|Peer Device [0-9]+): ([0-9a-f]{4}:[0-9a-f]{2}:[0-9a-f]{2}\.[0-7])\b', entry)
        addresses += [None] * (1 + int(fields.get('Peer Devices', 0)) - len(addresses))
        say(f'  {name or "no name given"} ({", ".join(kind)}): {slot_state(said, addresses, devices, ports)}')
        if {name, said} & {None, WITHHELD}:
            problems.append(f'the name or the use of slot {number} of the table was not read or was withheld')
    say('PCI bridges and ports, and what is directly behind each:')
    for at, port in ports.items():
        behind = [one for one in devices.values() if one['way'][-2:-1] == [at]]
        say(f'  {pci_name(devices[at])}: {port_state(port)}')
        for one in behind:
            say('    ' + pci_name(one))
        if not behind:
            say('    nothing')
        if not port['read']:
            problems.append(f'the link or the card of {at} was not read')
    say('Other devices of the processor and the chipset:')
    for at, one in devices.items():
        if len(one['way']) == 1 and at not in ports and one.get('Class') != 'Host bridge':
            say('  ' + pci_name(one))

    # Which port the fitted drive has tells which M.2 slot is taken.
    drives = [one for one in devices.values() if one.get('Class') == 'Non-Volatile memory controller']
    for one in drives:
        port = ports.get(one['way'][-2]) if len(one['way']) > 1 else None
        if not port or not port['now'] or port['now'][1] == '0':
            problems.append(f'the port of the NVMe drive {one["way"][-1]} and its link were not read')
    if not drives:
        problems.append('no NVMe drive was found on the PCI bus')
    for problem in problems:
        say('FAIL  ' + problem)
    if not problems:
        say(f"PASS  read the board of {node}. Its table can be wrong or leave slots out, and a board can hide a port "
            "that nothing uses: check both against the maker's manual")
    return 1 if problems else 0


JOBS = {'move-plan': move_plan, 'memory-guard': memory_guard, 'moved': moved, 'drive': drive, 'board': board}


def main(argv):
    if argv[:1] == ['as']:
        return forward(argv[1], argv[2:])
    if argv[:1] == ['as-ssh']:
        return forward_ssh(argv[1:])
    try:
        return JOBS[argv[0]]()
    except (KeyError, ValueError, OSError, Refused, Unread, subprocess.TimeoutExpired) as error:
        # The type and, for a read, which one failed: an error's own text can carry what a node or a tool said.
        detail = f': {error}' if isinstance(error, (Refused, Unread)) else ''
        say(f'FAIL  {type(error).__name__}{detail}')
        return 1


if __name__ == '__main__':
    sys.exit(main(sys.argv[1:]))
