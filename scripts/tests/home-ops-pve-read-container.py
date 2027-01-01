"""Runs inside home-ops-pve-read.test.sh's container.

HOO-1145's goal: the k8s-main move's "live read-only rehearsal and the after-move checks" run as jobs on firstmate,
and "No job may change pve-next, settings both Proxmox nodes share". The nodes are two real sshds; their Proxmox
commands are stand-ins that answer from a state file and log what they were asked."""
import functools
import hashlib
import io
import ipaddress
import itertools
import json
import os
from pathlib import Path
import random
import re
import shlex
import shutil
import socket
import subprocess
import sys
import time
import unittest
from contextlib import redirect_stderr, redirect_stdout
from importlib.machinery import SourceFileLoader
from unittest import mock

SCRIPT = "/source/scripts/bin/home-ops-pve-read.py"
READS = SourceFileLoader("pve_read", SCRIPT).load_module()
FIXTURE = Path("/fixture")
HOSTS = {"pve-next": "127.0.0.2", "pve-node-2": "127.0.0.3"}
# The name each node has in Proxmox. The second node's is not the title of its 1Password item, so a job that asks for the
# title finds none of its guests.
TARGET = "node-b"
# The second node's address on the cluster's migration network.
MIGRATION_ADDRESS = "127.0.0.4"
OWN_NAMES = {"pve-next": "pve-next", "pve-node-2": TARGET}
GIB, MIB = 1024 ** 3, 1024 ** 2
# What smartctl 7.4 printed for a stand-in drive whose log page mixes refused commands, reads that failed, a status of the
# maker's own and an unused entry.
ERROR_LOG = Path(__file__).with_name("nvme-error-log.json")
# What dmidecode and lspci print for a real ASUS ROG STRIX B550-E GAMING, by command, from the public reports of one
# (linuxhw/DMI and linuxhw/LsPCI, report 00A67164D5D4). Of each bridge only the lines about its place, its link and its
# slot are kept, and the drive at 05:00.0 is that of another report of the same board (252B85554F7A). The board's firmware
# gives Rev X.0x for a revision, which names none, so the revision is that of an ASUS GL10DH (ADBCE64F802C). The board has
# two M.2 slots, each with a drive, and its firmware's table names neither.
BOARD = Path(__file__).with_name("pve-board.json")
SNIPPET = hashlib.sha256(b"#cloud-config\n").hexdigest()
# Proxmox's Perl on a node, as far as it signs in to another one: the same calls and words as PVE/Cluster.pm and
# PVE/SSHInfo.pm of libpve-cluster-perl 9.1.18.
NODE_PERL = {
    "DataCenterConfig": "package PVE::DataCenterConfig; 1;",
    "Cluster": r"""package PVE::Cluster;
my $address;
sub cfs_update { $address = $ENV{STAND_IN_ADDRESS} }
sub remote_node_ip { return $address // die "the cluster's members were not read\n" }
sub cfs_read_file {
    die "no parser for $_[0]\n" if !$INC{'PVE/DataCenterConfig.pm'};
    return $ENV{STAND_IN_NETWORK} ? { migration => { network => $ENV{STAND_IN_NETWORK} } } : {};
}
1;""",
    "SSHInfo": r"""package PVE::SSHInfo;
sub get_ssh_info {
    my ($name, $network) = @_;
    my $info = { name => $name, ip => PVE::Cluster::remote_node_ip($name) };
    return $info if !defined($network);
    open(my $answer, '-|', @{ssh_info_to_command($info)}, 'pvecm', 'mtunnel', '-migration_network', $network,
        '-get_migration_ip') or die "no ssh: $!\n";
    my ($ip) = join('', <$answer>) =~ /^ip: '(.*)'$/;
    return { name => $name, ip => $ip // die "failed to get ip for node '$name' in network '$network'\n" };
}
sub ssh_info_to_command {
    my ($info) = @_;
    my $kept = "/etc/pve/nodes/$info->{name}/ssh_known_hosts";
    return ['/usr/bin/ssh', '-e', 'none', '-o', 'BatchMode=yes', '-o', "HostKeyAlias=$info->{name}",
        -f $kept ? ('-o', "UserKnownHostsFile=$kept", '-o', 'GlobalKnownHostsFile=none') : (), "root\@$info->{ip}"];
}
1;""",
}
FLAGS = "fpu sse sse2 ssse3 sse4_1 sse4_2 popcnt cx16 movbe aes xsave avx f16c fma abm avx2 bmi1 bmi2"

NODE_COMMAND = r'''#!/usr/bin/python3
import json, os, re, subprocess, sys
name, args = os.path.basename(sys.argv[0]), sys.argv[1:]
node, own_name = os.environ["STAND_IN_NODE"], os.environ["STAND_IN_NAME"]
state = json.load(open("/fixture/state.json"))
with open("/fixture/calls.log", "a") as log:
    log.write(json.dumps([node, name] + args) + "\n")

# What the real command does beyond answering, recorded whether or not the job meant to send it. From Proxmox's
# sources: `pvesh` runs itself on another node over ssh for that node's API (PVE/CLI/pvesh.pm), and a storage's
# status or content activates storages first (PVE/Storage.pm, storage_info and activate_storage), which mounts
# shares and activates volumes. A Proxmox Backup Server storage only asks its server.
def effect(what):
    with open("/fixture/effects.log", "a") as log:
        log.write("%s: %s\n" % (node, what))

def fail(text):
    sys.stderr.write(text + "\n")
    sys.exit(255)

noproxy = name == "pvesh" and args[:1] == ["--noproxy"]
if noproxy:
    args = args[1:]
if name == "pvesh":
    other = args[1].split("/")[2] if args[1].startswith("/nodes/") else own_name
    if other != own_name and noproxy:
        fail("proxy loop detected - contact your system administrator")
    if other != own_name:
        effect("ssh to " + other)
    if "/storage/" in args[1] and args[1].startswith("/nodes/"):
        effect("activates storages")
if name == "pvesm" and args[0] == "import":
    effect("changes: pvesm import")
# Proxmox activates a storage as the type it is configured with, whatever its name.
storage = args[1].split(":")[0] if name == "pvesm" and args[0] != "import" else None
if storage and [one["type"] for one in state["storages"] if one["storage"] == storage] != ["pbs"]:
    effect("activates " + storage)
# Debian's lvs and pvs create files under /run/lvm and /run/lock/lvm without the first two, and rewrite a devices
# file they find out of date, with a backup, unless it is turned off.
if name in ("lvs", "pvs") and not ("--nolocking" in args and "devices/hints=none" in args):
    effect("writes /run/lvm/hints")
if name in ("lvs", "pvs") and "--devicesfile=" not in args:
    effect("rewrites /etc/lvm/devices/system.devices")
if (name in ("qm", "pct") and args[0] not in ("config", "status")) or (name == "pvesh" and args[0] != "get") or name == "vzdump":
    effect("changes: %s %s" % (name, args[0]))

def out(value):
    print(value if isinstance(value, str) else json.dumps(value))
    sys.exit(0)

# A move all the way, with the connections of `qm migrate` (PVE/AbstractMigrate.pm). With a migration network it asks the
# other node for its address there. At the address it then has, it first runs /bin/true. The disk of a stopped VM then goes
# through a connection of its own to `pvesm import` (PVE/Storage.pm), and a running VM's disk does not.
if state["changes_work"] and name == "qm" and args[0] == "migrate":
    with open("/fixture/proxmox-ssh.log", "a") as log:
        done = subprocess.run(["/usr/bin/perl", "-MPVE::Cluster", "-MPVE::SSHInfo", "-e", r"""PVE::Cluster::cfs_update();
my $running = shift;
my $ssh = PVE::SSHInfo::ssh_info_to_command(PVE::SSHInfo::get_ssh_info(@ARGV));
system(@$ssh, '/bin/true') == 0 or die "Can't connect to destination address using public key authentication\n";
exit(0) if $running;
exec(@$ssh, '--', qw(pvesm import -with-snapshots 0 -allow-rename 0 -- local-lvm:vm-120144-disk-0 raw+size -));""",
                               str(int("--online" in args)), args[2], *filter(None, [os.environ["STAND_IN_NETWORK"]])],
                              stdin=subprocess.DEVNULL, stderr=log)
    if done.returncode:
        fail("migration aborted")
    out("")
if name == "pvesm" and args[0] == "import":
    out("successfully imported 'local-lvm:vm-120144-disk-0'")
if name == "pvecm" and args[0] == "mtunnel":
    out("ip: '%s'" % state["migration_address"] if state["migration_address"] else "no ip")
if state["changes_work"] and name == "qm" and args[0] in ("shutdown", "status"):
    out("status: stopped")
if state["changes_work"] and name == "pvesh" and "/qemu/" in args[1]:
    out({"status": "running"})

# sysfs gives every port its own carrier file, and a bridge holds lower_<port> only for a port on it now, whatever
# the API's list says.
if name == "cat":
    parts = args[0].split("/")
    if parts[5].startswith("lower_"):
        carrier = state["live"].get(parts[4], {}).get(parts[5][len("lower_"):])
    else:
        carrier = next((ports[parts[4]] for ports in state["live"].values() if parts[4] in ports), None)
    if carrier is None:
        sys.stderr.write("cat: %s: No such file or directory\n" % args[0])
        sys.exit(1)
    out(carrier)
if name == "pvecm":
    out("Quorate:          " + ("Yes" if state["quorate"] else "No"))
if name == "sha256sum":
    found = state["snippet"][node]
    if found is None:
        sys.stderr.write("sha256sum: %s: No such file or directory\n" % args[0])
        sys.exit(1)
    out("%s  %s" % (found, args[0]))
if name in ("qm", "pct") and args[0] == "config":
    # Without --current, a change that waits for a restart shows as if the guest ran with it.
    lines = state["configs"][args[1]]
    if "--current" not in args:
        waiting = state["pending"].get(args[1], [])
        keys = {line.split(":")[0] for line in waiting}
        lines = [line for line in lines if line.split(":")[0] not in keys] + waiting
    out("\n".join(lines))
if name == "pvesh" and args[0] == "get":
    path = args[1]
    parts = path.split("/")
    # As PVE/API2/Cluster.pm answers it: the cluster itself, then its nodes, with `local` on the one that is asked.
    if path == "/cluster/status":
        out([{"type": "cluster", "id": "cluster", "name": "home", "nodes": 2, "quorate": 1, "version": 5}]
            + [dict(one, local=int(one["name"] == own_name)) for one in state["members"]])
    if path == "/cluster/resources":
        out(state["guests"] + ([] if "--type" in args else
                               [{"type": "node", "node": one["name"], "status": "online"} for one in state["members"]]))
    if len(parts) == 4 and parts[1] == "nodes" and parts[3] == "status":
        out({"cpuinfo": {"flags": state["flags"], "model": state["processor"]}, "memory": {"total": state["memory_total"]}})
    if len(parts) == 4 and parts[3] == "network":
        out([{"iface": b, "type": "bridge", "bridge_ports": p} for b, p in state["bridges"].items()])
    if path == "/storage":
        out(state["storages"])
    if path.startswith("/storage/"):
        out([one for one in state["storages"] if one["storage"] == parts[2]][0])
if name == "pvesm" and args[0] == "list":
    out(state["backups"])
if name == "pvesm" and args[0] == "extractconfig":
    out("name: k8s-main")
if name == "lvs":
    if "lv_name" in args:
        out("".join("  %s\n" % volume for volume in ["data", "vm-30100-disk-0"] + state["pool_volumes"]))
    if args[-1] == "pve/data":
        size = 4000 * 1024 ** 3
        out("  %d %.2f" % (size, 100 * (1 - state["pool_avail"] / size)))
    out("%d 10.00" % (320 * 1024 ** 3))
if name == "pvs":
    out({"report": [{"pv": state["pvs"]}]})
if name == "findmnt":
    if args[-1] in state["gone"]:
        sys.exit(1)
    out(state["findmnt"])
if name == "lsblk":
    # As util-linux prints `-o PATH,TYPE,MAJ:MIN`: children only with --tree, else one flat list.
    def flat(devices):
        for device in devices:
            yield {name: device[name] for name in ("path", "type", "maj:min")}
            yield from flat(device.get("children", []))
    out({"blockdevices": state["blockdevices"] if "--tree" in args else list(flat(state["blockdevices"]))})
if name == "smartctl":
    # smartctl's words choose what it prints, so a read without -l has no error log.
    print(json.dumps(state["errors" if "-l" in args else "smart"].get(args[-1], {})))
    sys.exit(state["smart_status"])
if name in ("dmidecode", "lspci"):
    out("\n".join(state["board"][" ".join([name] + args)]))
sys.stderr.write("stand-in has no answer for %s %s\n" % (name, " ".join(args)))
sys.exit(2)
'''


# Every form of command that may reach a node, written down apart from the job's own patterns: for any job or play, and for
# the board job alone.
LVM = "--nolocking --config devices/hints=none --devicesfile="
LISTED = [
    "cat /sys/class/net/{name}/lower_{name}/carrier",
    "date +%s",
    "findmnt -n -o SOURCE --target {path}",
    "lsblk -J --tree -o PATH,TYPE,MAJ:MIN",
    "lvs " + LVM + " --noheadings -o lv_name {name}",
    "lvs " + LVM + " --noheadings --units b --nosuffix -o lv_size,data_percent {name}/{name}",
    "pct config {number} --current 1",
    "pvecm status",
    *("pvesh --noproxy get %s --output-format json" % path for path in (
        "/cluster/status", "/cluster/resources", "/cluster/resources --type vm", "/storage", "/storage/{name}",
        "/nodes/{name}/status", "/nodes/{name}/network")),
    "pvs " + LVM + " --reportformat json -o pv_name,vg_name",
    "qm config {number} --current 1",
    "sha256sum {path}/snippets/{name}",
    "smartctl -j -i -H -A /dev/{name}",
    "smartctl -j -l error,256 /dev/nvme{number}n{number}",
]
LISTED_FOR_BOARD = [
    *("dmidecode -s " + keyword for keyword in (
        "baseboard-manufacturer", "baseboard-product-name", "baseboard-version")),
    "dmidecode -t slot",
    "lspci -D -PP -vmm",
    "lspci -D -vv -d ::0604",
]
PLACES = {"{name}": "[A-Za-z0-9_.-]+", "{number}": "[0-9]+", "{path}": "(?:/[A-Za-z0-9_.-]+)+"}
IS_LISTED, IS_LISTED_FOR_BOARD = (re.compile("|".join(
    "".join(PLACES.get(part, re.escape(part)) for part in re.split(r"(\{\w+\})", form)) for form in forms))
    for forms in (LISTED, LISTED_FOR_BOARD))


def qemu(vmid, name, node, status="running", mib=24576):
    return {"type": "qemu", "vmid": vmid, "name": name, "node": node, "status": status, "maxmem": mib * MIB}


# What the CI machines' Terraform (resources/k8s-ci, resources/windows-ci) makes of them, as `qm config` prints it.
CI_CLUSTER = ["agent: 1", "boot: order=scsi0", "cores: 12", "cpu: host", "ide2: local-lvm:vm-30200-cloudinit,media=cdrom",
              "memory: 24576", "name: k8s-ci", "net0: virtio=BC:24:11:00:00:02,bridge=vmbr0,tag=50", "onboot: 1",
              "scsi0: local-lvm:vm-30200-disk-0,discard=on,iothread=1,size=100G", "scsihw: virtio-scsi-single"]
CI_WINDOWS = ["bios: ovmf", "boot: order=scsi0", "cpu: host",
              "efidisk0: local-lvm:vm-30400-disk-0,efitype=4m,pre-enrolled-keys=1,size=4M", "machine: pc-q35-10.1",
              "memory: 8192", "name: windows-ci", "net0: virtio=BC:24:11:00:00:03,bridge=vmbr0,tag=50",
              "scsi0: local-lvm:vm-30400-disk-2,discard=on,iothread=1,size=80G,ssd=1",
              "tpmstate0: local-lvm:vm-30400-disk-1,size=4M,version=v2.0"]


def healthy():
    """The cluster on the day of the move: k8s-main on pve-next with the shared CPU type and room on the other node, which
    runs the CI machines."""
    return {
        "quorate": True,
        "flags": FLAGS,
        "processor": "AMD Ryzen 7 5800X 8-Core Processor",
        "memory_total": 126456 * MIB,
        "guests": [qemu(120144, "k8s-main", "pve-next"), qemu(30100, "firstmate", "pve-next", mib=49152),
                   qemu(30000, "windows-dev", "pve-next", mib=32768),
                   qemu(30200, "k8s-ci", TARGET), qemu(30400, "windows-ci", TARGET, mib=8192),
                   qemu(30201, "ubuntu-2404-cloud-ci", TARGET, "stopped", 2048)],
        "members": [{"type": "node", "id": "node/" + name, "name": name, "nodeid": number, "online": 1, "level": "",
                     "ip": HOSTS[title]} for number, (title, name) in enumerate(OWN_NAMES.items(), 1)],
        "backups": [],
        "configs": {
            "120144": ["name: k8s-main", "cpu: x86-64-v3", "sshkeys: ssh-ed25519%20AAAAsecretish%20someone",
                       "description: not for output", "net0: virtio=BC:24:11:00:00:01,bridge=vmbr0",
                       "net1: virtio=02:00:00:20:00:02,bridge=vmbr1",
                       "scsi0: local-lvm:vm-120144-disk-0,discard=on,size=320G",
                       "ide2: local-lvm:vm-120144-cloudinit,media=cdrom"],
            "30200": [*CI_CLUSTER],
            "30400": [*CI_WINDOWS],
            "30201": ["name: ubuntu-2404-cloud-ci", "scsi0: local-lvm:base-30201-disk-0,discard=on,size=3584M",
                      "ide2: none,media=cdrom", "template: 1"],
        },
        # Changes that wait for a guest's next restart.
        "pending": {},
        # Whether a command that changes something does so, or fails once it is recorded.
        "changes_work": False,
        "migration_address": None,
        "bridges": {"vmbr0": "enp5s0", "vmbr1": "enp5s0.20"},
        # What the running bridges hold, with each port's carrier.
        "live": {"vmbr0": {"enp5s0": "1"}, "vmbr1": {"enp5s0.20": "1"}},
        "pool_volumes": ["vm-120144-disk-0", "vm-120144-cloudinit"],
        "pool_avail": 900 * GIB,
        "snippet": {"pve-next": SNIPPET, "pve-node-2": SNIPPET},
        "storages": [{"storage": "local", "type": "dir", "path": "/var/lib/vz"},
                     {"storage": "local-lvm", "type": "lvmthin", "vgname": "pve", "thinpool": "data"},
                     {"storage": "pbs-nas", "type": "pbs"}],
        "pvs": [{"pv_name": "/dev/nvme0n1p3", "vg_name": "pve"}],
        "findmnt": "/dev/mapper/pve-root",
        # Folders of a storage that do not exist, for which findmnt prints nothing.
        "gone": [],
        "blockdevices": [
            {"path": "/dev/sda", "type": "disk", "maj:min": "8:0"},
            {"path": "/dev/nvme0n1", "type": "disk", "maj:min": "259:0", "children": [
                {"path": "/dev/nvme0n1p3", "type": "part", "maj:min": "259:3", "children": [
                    {"path": "/dev/mapper/pve-root", "type": "lvm", "maj:min": "252:1"}]}]},
        ],
        # The shapes `smartctl -j -i -H -A` of smartmontools 7 prints for an NVMe and a SATA drive.
        "smart": {
            "/dev/nvme0n1": {"model_name": "Samsung SSD 980 PRO 1TB", "serial_number": "S5P2NG0R000001",
                             "smart_status": {"passed": True}, "power_on_time": {"hours": 21034},
                             "nvme_smart_health_information_log": {"percentage_used": 37, "available_spare": 100,
                                                                   "media_errors": 0, "critical_warning": 0,
                                                                   "num_err_log_entries": 134}},
            "/dev/sda": {"model_name": "CT500MX500SSD1", "serial_number": "2105E4F00001",
                         "smart_status": {"passed": True}, "power_on_time": {"hours": 8000}, "rotation_rate": 0,
                         "ata_smart_attributes": {"table": [
                             {"name": "Percent_Lifetime_Remain", "value": 92, "raw": {"value": 8}},
                             {"name": "Temperature_Celsius", "value": 70, "raw": {"value": 30}}]}},
        },
        "errors": {"/dev/nvme0n1": json.loads(ERROR_LOG.read_text())},
        "smart_status": 4,
        "board": json.loads(BOARD.read_text()),
    }


def setUpModule():
    node_bin = FIXTURE / "node-bin"
    node_bin.mkdir(parents=True)
    Path("/run/sshd").mkdir(exist_ok=True)
    for name in ("cat", "dmidecode", "findmnt", "lsblk", "lspci", "lvs", "pct", "pvecm", "pvesh", "pvesm", "pvs", "qm",
                 "sha256sum", "smartctl", "vzdump"):
        (node_bin / name).write_text(NODE_COMMAND)
        (node_bin / name).chmod(0o755)
    perl = Path("/etc/perl/PVE")
    perl.mkdir(parents=True)
    for name, text in NODE_PERL.items():
        (perl / (name + ".pm")).write_text(text)
    # Every command a node is asked to run, as its sshd got it, then run as asked. `node-environment` is a test's own.
    logged = FIXTURE / "logged"
    logged.write_text('#!/bin/sh\nprintf "%s %s\\0" "$STAND_IN_NODE" "$SSH_ORIGINAL_COMMAND" >> /fixture/sshd-commands.log\n'
                      '[ ! -e /fixture/node-environment ] || . /fixture/node-environment\n'
                      'exec sh -c "$SSH_ORIGINAL_COMMAND"\n')
    logged.chmod(0o755)
    for kind, key in (("ed25519", "job"), *((kind, name + node) for node in HOSTS
                                            for kind, name in (("ed25519", "host-"), ("rsa", "rsa-")))):
        subprocess.run(["ssh-keygen", "-q", "-t", kind, "-N", "", "-f", str(FIXTURE / key)], check=True)
    Path("/root/.ssh").mkdir(mode=0o700, exist_ok=True)
    shutil.copy(FIXTURE / "job.pub", "/root/.ssh/authorized_keys")
    os.chmod("/root/.ssh/authorized_keys", 0o600)
    for node, address in HOSTS.items():
        second = ["-o", "ListenAddress=" + MIGRATION_ADDRESS] if node == "pve-node-2" else []
        subprocess.run(["/usr/sbin/sshd", "-f", "/dev/null", "-h", str(FIXTURE / ("host-" + node)), "-h",
                        str(FIXTURE / ("rsa-" + node)), "-o", "ListenAddress=" + address, *second, "-o", "PidFile=none", "-o",
                        "ForceCommand=" + str(logged), "-o",
                        "SetEnv=STAND_IN_NODE=%s STAND_IN_NAME=%s PATH=%s:/usr/bin:/bin" % (node, OWN_NAMES[node], node_bin)],
                       check=True)
        subprocess.run([sys.executable, str(Path(__file__).with_name("wait-for-sshd.py")), address], check=True)


# The ssh settings of root on both nodes.
SETTINGS = Path("/etc/ssh/ssh_config.d/of-the-node.conf")


def public_key(name):
    return " ".join((FIXTURE / (name + ".pub")).read_text().split()[:2])


class OnNodes(unittest.TestCase):
    """A job's sign-in to the stand-in nodes, and what they were asked."""

    def setUp(self):
        for log in ("calls.log", "sshd-commands.log", "effects.log"):
            (FIXTURE / log).write_text("")
        agent = str(FIXTURE / "agent.sock")
        Path(agent).unlink(missing_ok=True)
        running = subprocess.Popen(["ssh-agent", "-D", "-a", agent], stdout=subprocess.DEVNULL)
        self.addCleanup(running.wait)
        self.addCleanup(running.kill)
        while not Path(agent).exists():
            time.sleep(0.02)
        subprocess.run(["ssh-add", "-q", str(FIXTURE / "job")], env={"SSH_AUTH_SOCK": agent}, check=True)
        home = FIXTURE / "home"
        shutil.rmtree(home, ignore_errors=True)
        home.mkdir()
        self.env = {"PATH": "/usr/bin:/bin", "HOME": str(home), "LANG": "C.UTF-8", "SSH_AUTH_SOCK": agent,
                    "HOME_OPS_IDENTITY": str(FIXTURE / "job.pub")}
        for node, address in HOSTS.items():
            prefix = "HOME_OPS_" + READS.NODES[node]
            known = home / (node + "_known_hosts")
            known.write_text("%s %s\n" % (address, public_key("host-" + node)))
            self.env[prefix + "_HOST"] = address
            self.env[prefix + "_KNOWN_HOSTS"] = str(known)

    def sent(self):
        """Each command a node was sent, with the node."""
        return [tuple(entry.split(" ", 1)) for entry in (FIXTURE / "sshd-commands.log").read_text().split("\0")[:-1]]

    def assertNodesUntouched(self):
        self.assertEqual((FIXTURE / "effects.log").read_text(), "")


class ReadJobs(OnNodes):
    def job(self, what, change=None):
        state = healthy()
        if change:
            change(state)
        (FIXTURE / "state.json").write_text(json.dumps(state))
        done = subprocess.run(["/usr/bin/python3", "-I", SCRIPT, what], env=self.env, capture_output=True, text=True,
                              timeout=300)
        return done.returncode, done.stdout + done.stderr

    def calls(self):
        return [json.loads(line) for line in (FIXTURE / "calls.log").read_text().splitlines()]

    def assertSentOnlyListedReads(self, *also):
        # What the sshds were asked to run, so a module Ansible sent or a command around run_on would show.
        self.assertTrue(self.sent(), "no command reached a node")
        for _, line in self.sent():
            self.assertTrue(any(listed.fullmatch(line) for listed in (IS_LISTED, *also)), "no read on the list: " + line)
        self.assertNodesUntouched()

    def after_move(self, state):
        state["guests"][0]["node"] = TARGET

    def test_move_plan_passes_on_a_cluster_ready_to_move(self):
        status, output = self.job("move-plan")
        self.assertEqual(status, 0, output)
        self.assertIn("PASS  the rehearsal's checks pass", output)
        self.assertIn("Route: online, the VM keeps running", output)
        self.assertSentOnlyListedReads()
        # What the play asks about the other node the job asks that node, with its own sign-in.
        self.assertIn(["pve-node-2", "pvesh", "--noproxy", "get", "/nodes/%s/network" % TARGET, "--output-format",
                       "json"], self.calls())
        self.assertIn(["pve-node-2", "sha256sum", "/var/lib/vz/snippets/k8s-main-user.yaml"], self.calls())
        self.assertNotIn("ssh", [words[1] for words in self.calls()])

    # ssh runs such a command whenever it works out its settings, with -G too.
    def test_move_plan_runs_no_command_of_the_nodes_ssh_settings(self):
        ran = FIXTURE / "ran"
        SETTINGS.write_text('Match exec "touch %s"\n' % ran)
        self.addCleanup(SETTINGS.unlink)
        status, output = self.job("move-plan")
        self.assertEqual((status, ran.exists()), (0, False), output)

    # Listing activates whatever the backup storage's name then holds, so the job asks for no listing.
    def test_move_plan_lists_no_backup(self):
        share = {"storage": "pbs-nas", "type": "cifs", "path": "/mnt/pve/pbs-nas"}
        status, output = self.job("move-plan", lambda s: s["storages"].__setitem__(2, share))
        self.assertEqual(status, 0, output)
        self.assertIn("Backups were not read", output)
        self.assertNotIn("pvesm", [words[1] for words in self.calls()])
        self.assertSentOnlyListedReads()

    # The approved order rehearses first: the restart and the protected backup come after.
    def test_move_plan_passes_before_the_restart_and_says_it_is_still_to_come(self):
        host_cpu = lambda s: s["configs"]["120144"].remove("cpu: x86-64-v3")
        waiting = lambda s: (host_cpu(s), s["pending"].update({"120144": ["cpu: x86-64-v3"]}))
        for what, change in (("not set", host_cpu), ("set, waiting for the restart", waiting)):
            with self.subTest(what):
                status, output = self.job("move-plan", change)
                self.assertEqual(status, 0, output)
                self.assertIn("Route: not yet", output)
                self.assertIn("the move needs a backup under two hours old", output)
        self.assertSentOnlyListedReads()

    def test_move_plan_fails_where_the_move_would_refuse(self):
        cases = {
            "The cluster is not quorate": lambda s: s.update(quorate=False),
            "is missing or differs from": lambda s: s["snippet"].update({"pve-node-2": "0" * 64}),
            "is missing on pve-next": lambda s: s["snippet"].update({"pve-next": None}),
            "has no link on " + TARGET: lambda s: s["live"].update(vmbr1={"enp5s0.20": "0"}),
            # The staged port has link too, on another bridge.
            "is not on its bridge now": lambda s: s["bridges"].update(vmbr1="enp5s0"),
            "and no other disk there": lambda s: s.update(pool_volumes=["vm-120144-disk-0", "vm-120144-disk-1"]),
            # The disk holds 32 GiB and 50 GiB stay free beside it.
            "has 81 GiB free": lambda s: s.update(pool_avail=81 * GIB),
            "Proxmox HA manages k8s-main": lambda s: s["guests"][0].update(hastate="started"),
        }
        for said, change in cases.items():
            with self.subTest(said):
                status, output = self.job("move-plan", change)
                self.assertEqual(status, 1, output)
                self.assertIn(said, output)
                self.assertIn("FAIL  the move cannot run", output)
        self.assertSentOnlyListedReads()

    def test_a_node_with_another_host_key_runs_nothing(self):
        Path(self.env["HOME_OPS_PVE_NODE_2_KNOWN_HOSTS"]).write_text("127.0.0.3 %s\n" % public_key("host-pve-next"))
        status, output = self.job("drive")
        self.assertEqual((status, self.calls()), (1, []), output)

    def test_moved_passes_only_with_the_vm_running_on_the_target(self):
        status, output = self.job("moved", self.after_move)
        self.assertEqual(status, 0, output)
        self.assertNotIn("FAIL", output)
        self.assertSentOnlyListedReads()
        self.assertEqual({node for node, *_ in self.calls()}, {"pve-node-2"})
        cases = {
            "still on pve-next": lambda s: None,
            "stopped": lambda s: (self.after_move(s), s["guests"][0].update(status="stopped")),
            "the host CPU type": lambda s: (self.after_move(s), s["configs"]["120144"].remove("cpu: x86-64-v3")),
            "a port with no link": lambda s: (self.after_move(s), s["live"].update(vmbr0={"enp5s0": "0"})),
            "a port that is only staged": lambda s: (self.after_move(s), s["bridges"].update(vmbr0="enp5s0.20")),
            "a bridge of two ports": lambda s: (self.after_move(s), s.update(bridges={"vmbr0": "lo enp9s0"})),
            "the CPU type set but waiting for a restart": lambda s: (
                self.after_move(s), s["configs"]["120144"].remove("cpu: x86-64-v3"),
                s["pending"].update({"120144": ["cpu: x86-64-v3"]})),
        }
        for what, change in cases.items():
            with self.subTest(what):
                status, output = self.job("moved", change)
                self.assertEqual(status, 1, output)

    def test_drive_reports_each_drive_and_the_guests_on_it(self):
        status, output = self.job("drive")
        self.assertEqual(status, 0, output)
        nvme = output[output.index("pve-node-2 /dev/nvme0n1"):]
        sata = output[output.index("pve-node-2 /dev/sda"):output.index("pve-node-2 /dev/nvme0n1")]
        guests = nvme[nvme.index("guest disks on it:"):nvme.index("PASS")].splitlines()[1:]
        self.assertEqual([line.strip() for line in guests], [
            "qemu 30200 (k8s-ci, running): ide2: local-lvm:vm-30200-cloudinit,media=cdrom",
            "qemu 30200 (k8s-ci, running): scsi0: local-lvm:vm-30200-disk-0,discard=on,iothread=1,size=100G",
            "qemu 30201 (ubuntu-2404-cloud-ci, stopped): scsi0: local-lvm:base-30201-disk-0,discard=on,size=3584M",
            "qemu 30400 (windows-ci, running): efidisk0: local-lvm:vm-30400-disk-0,efitype=4m,pre-enrolled-keys=1,size=4M",
            "qemu 30400 (windows-ci, running): scsi0: local-lvm:vm-30400-disk-2,discard=on,iothread=1,size=80G,ssd=1",
            "qemu 30400 (windows-ci, running): tpmstate0: local-lvm:vm-30400-disk-1,size=4M,version=v2.0",
        ])
        for said in ("model: Samsung SSD 980 PRO 1TB", "serial: S5P2NG0R000001", "powered on, hours: 21034",
                     "health: passed", "NVMe wear used, percent: 37", "NVMe media errors: 0",
                     "storages on it: local, local-lvm"):
            self.assertIn(said, nvme)
        for said in ("serial: 2105E4F00001", "Percent_Lifetime_Remain: value 92, raw 8", "guest disks on it: none"):
            self.assertIn(said, sata)
        log = nvme[nvme.index("NVMe errors counted"):nvme.index("  NVMe wear")].splitlines()
        self.assertEqual([line.strip() for line in log], [
            "NVMe errors counted since new: 134",
            "NVMe error log, which holds no times: 15 entries",
            "status type 0x0 code 0x02: entries 12, error numbers 119 to 134, admin commands 12, I/O commands 0",
            "status type 0x2 code 0x81: entries 2, error numbers 130 to 131, admin commands 0, I/O commands 2",
            "status type 0x1 code 0xc9: entries 1, error numbers 127 to 127, admin commands 1, I/O commands 0",
        ])
        # The block addresses and a command's number of the entries for reads that failed.
        for kept in ("1234567893", "1234567894", "2587"):
            self.assertIn(kept, ERROR_LOG.read_text())
            self.assertNotIn(kept, output)
        self.assertEqual([words for _, *words in self.calls() if "-l" in words],
                         [["smartctl", "-j", "-l", "error,256", "/dev/nvme0n1"]])
        # Only disk lines of a guest's configuration reach the output.
        for kept in ("sshkeys", "secretish", "not for output", "net0"):
            self.assertNotIn(kept, output)
        self.assertSentOnlyListedReads()

    # A list without a guest of the node is what a wrong name gives too, so it does not show that the drive is free.
    def test_drive_fails_when_it_finds_no_guest_of_the_node(self):
        def elsewhere(state):
            state["guests"] = [one for one in state["guests"] if one["node"] == "pve-next"]

        status, output = self.job("drive", elsewhere)
        self.assertEqual(status, 1, output)
        self.assertIn("FAIL  no guest of pve-node-2 was found", output)
        self.assertIn("guest disks on it: not known", output)
        self.assertNotIn("guest disks on it: none", output)

    # Without the node's name in Proxmox no job can tell which guests and paths are the node's.
    def test_a_job_fails_when_a_node_does_not_say_its_name(self):
        for what in ("drive", "board", "moved", "move-plan"):
            with self.subTest(what):
                status, output = self.job(what, lambda s: s["members"].pop(1))
                self.assertEqual(status, 1, output)
                self.assertIn("FAIL  Unread: pve-node-2's name in Proxmox was not read", output)

    # A storage can be limited to nodes, which Proxmox writes by their names.
    def test_drive_counts_a_storage_limited_to_this_node_and_leaves_out_another_nodes(self):
        def limited(state):
            state["storages"][1]["nodes"] = "pve-next," + TARGET
            state["storages"].append({"storage": "elsewhere", "type": "lvmthin", "vgname": "pve", "nodes": "pve-next"})

        status, output = self.job("drive", limited)
        self.assertEqual(status, 0, output)
        self.assertIn("storages on it: local, local-lvm\n", output)

    # lsblk shows a volume that is spread over two drives once under each.
    def test_drive_shows_what_is_spread_over_two_drives_on_both(self):
        def spread(state):
            volumes = [{"path": "/dev/mapper/pve-root", "type": "lvm", "maj:min": "252:1"},
                       {"path": "/dev/mapper/spread", "type": "lvm", "maj:min": "252:2"}]
            state["blockdevices"][0]["children"] = [
                {"path": "/dev/sda1", "type": "part", "maj:min": "8:1", "children": volumes}]
            state["blockdevices"][1]["children"][0]["children"] = volumes
            state["configs"]["30201"].append("scsi1: /dev/mapper/spread,size=32G")

        status, output = self.job("drive", spread)
        self.assertEqual(status, 0, output)
        sata, nvme = output.split("pve-node-2 /dev/nvme0n1")
        self.assertIn("storages on it: local\n", sata)
        self.assertIn("storages on it: local, local-lvm\n", nvme)
        for one in (sata, nvme):
            self.assertIn("qemu 30201 (ubuntu-2404-cloud-ci, stopped): scsi1: /dev/mapper/spread", one)

    def test_drive_fails_when_a_fact_or_a_guest_disk_cannot_be_read(self):
        cases = {
            "/dev/sda: serial was not read": lambda s: s["smart"]["/dev/sda"].pop("serial_number"),
            "/dev/nvme0n1: health was not read": lambda s: s["smart"]["/dev/nvme0n1"].pop("smart_status"),
            "the drive of qemu 30200": lambda s: s["storages"].pop(1),
            # Without its wear attribute an SSD's report does not say how worn it is.
            "/dev/sda: wear was not read": lambda s: s["smart"]["/dev/sda"]["ata_smart_attributes"]["table"].pop(0),
            "/dev/nvme0n1: wear was not read":
                lambda s: s["smart"]["/dev/nvme0n1"]["nvme_smart_health_information_log"].pop("percentage_used"),
            "/dev/nvme0n1: NVMe errors counted since new was not read":
                lambda s: s["smart"]["/dev/nvme0n1"]["nvme_smart_health_information_log"].pop("num_err_log_entries"),
            # smartctl leaves the log out when the drive refuses to give it.
            "/dev/nvme0n1: NVMe error log, which holds no times was not read":
                lambda s: s["errors"]["/dev/nvme0n1"].pop("nvme_error_information_log"),
        }
        for said, change in cases.items():
            with self.subTest(said):
                status, output = self.job("drive", change)
                self.assertEqual(status, 1, output)
                self.assertIn(said, output)

    # smartctl answers a log without errors with no table.
    def test_drive_passes_with_an_empty_error_log(self):
        status, output = self.job("drive", lambda s: s["errors"]["/dev/nvme0n1"].update(
            nvme_error_information_log={"size": 64, "read": 64, "unread": 0}))
        self.assertEqual(status, 0, output)
        self.assertIn("NVMe error log, which holds no times: 0 entries\n", output)

    # For a drive with 128 places that refused the second half, smartctl 7.4 printed these three counts and ended with
    # status 0.
    def test_drive_fails_on_a_part_of_the_error_log_and_shows_its_counts(self):
        status, output = self.job("drive", lambda s: (s.update(smart_status=0), s["errors"]["/dev/nvme0n1"][
            "nvme_error_information_log"].update(size=128, read=64, unread=0)))
        self.assertEqual(status, 1, output)
        self.assertIn("NVMe error log, which holds no times: 15 entries, from the 64 of its 128 places that were read\n"
                      "    status type 0x0 code 0x02: entries 12, error numbers 119 to 134", output)
        self.assertIn("FAIL  /dev/nvme0n1: the rest of the NVMe error log was not read", output)

    def test_drive_prints_no_text_in_the_place_of_the_error_count(self):
        status, output = self.job("drive", lambda s: s["smart"]["/dev/nvme0n1"][
            "nvme_smart_health_information_log"].update(num_err_log_entries="at 192.0.2.42, 5B2QGXA7"))
        self.assertEqual(status, 1, output)
        self.assertIn("FAIL  /dev/nvme0n1: NVMe errors counted since new was not read", output)
        self.assertNotIn("5B2QGXA7", output)

    def test_drive_prints_no_network_address_and_keeps_which_disk_it_is(self):
        def mounted(state):
            state["guests"].append({"type": "lxc", "vmid": 30500, "name": "ci-cache", "node": TARGET, "status": "running"})
            state["configs"]["30500"] = ["rootfs: local-lvm:vm-30500-disk-0,size=8G",
                                         "mp0: local-lvm:vm-30500-disk-1,mp=/srv/2001:db8::42/cache,size=64G",
                                         "mp1: local-lvm:vm-30500-disk-2,mp=/srv/shareabcd::fcache/ci,size=64G"]

        status, output = self.job("drive", mounted)
        self.assertEqual(status, 0, output)
        nvme = output[output.index("pve-node-2 /dev/nvme0n1"):]
        self.assertIn("serial: S5P2NG0R000001", nvme)
        for disk in ("mp0: local-lvm:vm-30500-disk-1,mp=/srv/[address]/cache,size=64G",
                     "mp1: local-lvm:vm-30500-disk-2,mp=/srv/share[address]he/ci,size=64G"):
            self.assertIn("lxc 30500 (ci-cache, running): " + disk + "\n", nvme)

        def over_the_network(state):
            state["configs"]["30400"].append(
                "scsi1: /dev/disk/by-path/ip-192.0.2.42:3260-iscsi-iqn.2005-10.org.freenas.ctl:ci-lun-0,size=32G")
            state["configs"]["30200"].append("scsi1: /dev/disk/by-path/pci-0000:01:00.0-nvme-2,size=32G")

        status, output = self.job("drive", over_the_network)
        self.assertEqual(status, 1, output)
        self.assertIn("FAIL  the drive of qemu 30400 (windows-ci, running): scsi1: /dev/disk/by-path/ip-[address]:3260-iscsi-"
                      "iqn.2005-10.org.freenas.ctl:ci-lun-0,size=32G could not be told", output)
        self.assertIn("scsi1: /dev/disk/by-path/pci-0000:01:00.0-nvme-2,size=32G could not be told", output)

        def mount_gone(state):
            state["storages"].append({"storage": "scratch", "type": "dir", "path": "/mnt/192.0.2.42"})
            state["gone"] = ["/mnt/192.0.2.42"]

        status, output = self.job("drive", mount_gone)
        self.assertEqual(status, 1, output)
        self.assertIn("FAIL  Unread: pve-node-2: findmnt -n -o SOURCE --target /mnt/[address] ended with status 1", output)

    # A spinning drive has no flash to wear out.
    def test_drive_passes_a_spinning_drive_that_reports_no_wear(self):
        def spinning(state):
            state["smart"]["/dev/sda"]["rotation_rate"] = 7200
            state["smart"]["/dev/sda"]["ata_smart_attributes"]["table"].pop(0)

        status, output = self.job("drive", spinning)
        self.assertEqual(status, 0, output)
        self.assertNotIn("not read", output)

    # The job's goal: it "names pve's motherboard model and revision, lists its fitted NVMe and PCIe devices with their
    # slots and link widths, and reports which M.2 or PCIe slots the board says are empty".
    def test_board_names_the_board_its_slots_and_what_is_behind_each_port(self):
        status, output = self.job("board")
        self.assertEqual(status, 0, output)
        amd = "Advanced Micro Devices, Inc. [AMD] "
        for said in (
                "  board maker: ASUSTeK COMPUTER INC.\n  board model: ROG STRIX B550-E GAMING\n  board revision: 1.0\n",
                "  processor: AMD Ryzen 7 5800X 8-Core Processor\n",
                "  PCIEX16_1 (x16 PCI Express x16): The table says In Use, and the PCI bus has there: 0000:08:00.0 PCI bridge, "
                "Intel Corporation Device 4fa0; ",
                "  PCIEX16_2 (x8 PCI Express x16): empty by the table alone. The table says Available, and its address "
                "0000:00:1f.7 is not on the PCI bus\n",
                # The two drives, one on the processor and one on the chipset, and the port that has nothing.
                "  0000:00:01.1 PCI bridge, " + amd + "Starship/Matisse GPP Bridge: link x4 at 16GT/s, at most x4 at 16GT/s, "
                "marked as a slot with a card\n    0000:01:00.0 Non-Volatile memory controller, Seagate Technology PLC "
                "FireCuda 520/IronWolf 525 SSD\n  0000:00:01.2",
                "  0000:03:04.0 PCI bridge, " + amd + "Device 43ea: link x4 at 8GT/s, at most x4 at 8GT/s, marked as a slot with "
                "a card\n    0000:05:00.0 Non-Volatile memory controller, Samsung Electronics Co Ltd NVMe SSD Controller 980\n",
                "  0000:03:00.0 PCI bridge, " + amd + "Device 43ea: no link, at most x4 at 8GT/s, marked as a slot without a "
                "card\n    nothing\n",
                # A card with bridges of its own: what those lead to is not directly behind the slot's port.
                "at most x16 at 16GT/s, marked as a slot with a card\n    0000:08:00.0 PCI bridge, Intel Corporation Device "
                "4fa0\n  0000:00:07.1 PCI bridge, ",
                "Other devices of the processor and the chipset:\n  0000:00:00.2 IOMMU, "):
            self.assertIn(said, output)
        self.assertEqual({node for node, *_ in self.calls()}, {"pve-node-2"})
        self.assertSentOnlyListedReads(IS_LISTED_FOR_BOARD)

    # Three more tables from the same collection: ASRock X570 boards carry another board's, an ASUS P6T6 gives no
    # addresses, and other firmware gives no table at all.
    def test_board_says_where_the_table_and_the_bus_disagree_or_cannot_be_compared(self):
        def table(*lines):
            return lambda s: s["board"].update({"dmidecode -t slot": [
                "# dmidecode 3.6", "Getting SMBIOS data from sysfs.", "SMBIOS 3.2.0 present.", "", *lines]})

        slot = ["Handle 0x0005, DMI type 9, 17 bytes", "System Slot Information"]
        cases = {
            "  J6B1 (PCI Express, 1x or x1): The table says In Use, and its address 0000:00:1c.3 is not on the PCI bus\n":
                table(*slot, "\tDesignation: J6B1", "\tType: PCI Express", "\tData Bus Width: 1x or x1",
                      "\tCurrent Usage: In Use", "\tBus Address: 0000:00:1c.3"),
            "  PCIEX16 (32-bit PCI Express): empty by the table alone. The table says Available, and it leaves out an address "
            "to check that by\n":
                table(*slot, "\tDesignation: PCIEX16", "\tType: 32-bit PCI Express", "\tCurrent Usage: Available"),
            "Slots in the board's own table: none\n": table(),
        }
        for said, change in cases.items():
            with self.subTest(said):
                status, output = self.job("board", change)
                self.assertEqual(status, 0, output)
                self.assertIn(said, output)

    def test_board_fails_when_the_model_the_processor_or_a_link_is_not_read(self):
        def links_denied(state):
            # As lspci prints a device whose details it may not read.
            state["board"]["lspci -D -vv -d ::0604"] = [
                "\tCapabilities: <access denied>" if "Express" in line else line
                for line in state["board"]["lspci -D -vv -d ::0604"] if not line.startswith("\t\t")]

        cases = {"the board model was not read": lambda s: s["board"].update({"dmidecode -s baseboard-product-name": []}),
                 "the processor was not read": lambda s: s.update(processor=None),
                 "the link or the card of 0000:00:01.1 was not read": links_denied,
                 "dmidecode -t slot ended with status 1": lambda s: s["board"].pop("dmidecode -t slot")}
        for said, change in cases.items():
            with self.subTest(said):
                status, output = self.job("board", change)
                self.assertEqual(status, 1, output)
                self.assertIn(said, output)
                self.assertNotIn("PASS", output)

    def test_memory_guard_stops_as_provision_does_at_the_limit(self):
        # What provision hands pve-prepare.yml, from the constants it hands them from.
        vm = Path("/source/resources/firstmate-vm/scripts/vm.ts").read_text()
        memory, reserve = (int(re.search(r"const %s = ([0-9]+)" % name, vm)[1])
                           for name in ("memoryMiB", "hostReserveMiB"))
        # Running beside firstmate on pve-next: k8s-main 24576 and windows-dev 32768 MiB. A guest running on the
        # other node uses that node's memory.
        needed = 24576 + 32768 + memory + reserve

        def on_the_other_node(total):
            return lambda s: (s.update(memory_total=total * MIB),
                              s["guests"].append(qemu(90002, "elsewhere", TARGET, mib=65536)))

        for total, status in ((needed, 0), (needed - 1, 1)):
            with self.subTest(total=total):
                code, output = self.job("memory-guard", on_the_other_node(total))
                self.assertEqual(code, status, output)
                self.assertIn("Total %d MiB" % needed, output)
        self.assertSentOnlyListedReads()

    def test_a_play_that_asks_for_a_change_reaches_no_node(self):
        (FIXTURE / "state.json").write_text(json.dumps(healthy()))
        # The names, as run_play hands them to the commands of a play.
        env = {**self.env, **{"HOME_OPS_%s_OWN_NAME" % READS.NODES[node]: name for node, name in OWN_NAMES.items()}}
        hop = lambda key="host-pve-node-2", node="pve-node-2", check="yes": [
            "-F", "/dev/null", "-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=" + check, "-o", "UpdateHostKeys=no",
            "-o", "VerifyHostKeyDNS=no", "-o", "ControlPath=none", "-o", "UserKnownHostsFile=none",
            "-o", "GlobalKnownHostsFile=none", "-o", "KnownHostsCommand=/bin/echo %H " + public_key(key), "root@" + HOSTS[node]]
        for words in (["as", "pve-next", "qm", "shutdown", "120144"],
                      ["as", "pve-next", "vzdump", "120144"],
                      ["as-ssh", "-o", "BatchMode=yes", "root@" + TARGET, "date", "+%s"],
                      ["as-ssh", *hop(), "rm", "-rf", "/var/lib/vz"],
                      ["as-ssh", *hop(), "cat", "/etc/ssh/ssh_host_rsa_key"],
                      # Reads of the board job alone. A play would print their whole answer.
                      ["as", "pve-node-2", "dmidecode", "-s", "baseboard-product-name"],
                      ["as", "pve-node-2", "lspci", "-D", "-vv", "-d", "::0604"],
                      ["as-ssh", *hop(), "dmidecode", "-t", "slot"],
                      ["as", "pve-node-2", "dmidecode", "-s", "system-serial-number"],
                      ["as-ssh", *hop(), "dmidecode", "-s", "baseboard-serial-number"],
                      # Reads, so only the check of the hop itself refuses them.
                      ["as-ssh", *hop(key="host-pve-next"), "date", "+%s"],
                      ["as-ssh", *hop(node="pve-next"), "date", "+%s"],
                      ["as-ssh", *hop(check="no"), "date", "+%s"],
                      ["as-ssh", "-G", *hop()],
                      # The title of a node's item is no name of a node.
                      ["as", "pve-next", "pvesh", "get", "/nodes/pve-node-2/status", "--output-format", "json"],
                      ["as", "pve-next", "pvesm", "list", "pbs-nas", "--vmid", "120144", "--output-format", "json"],
                      ["as", "pve-next", "pvesh", "get", "/nodes/pve-next/storage/local-lvm/status",
                       "--output-format", "json"]):
            with self.subTest(words=words):
                done = subprocess.run(["/usr/bin/python3", "-I", SCRIPT, *words], env=env, capture_output=True,
                                      text=True, timeout=60)
                self.assertEqual(done.returncode, 126, done.stdout + done.stderr)
                self.assertIn("REFUSED", done.stderr)
        self.assertEqual(self.calls(), [])


class OnlyReads(unittest.TestCase):
    """Rule: a node is sent only a command of the forms listed as reads, whatever the words are, those of the board only by
    the board job, and a read of one node's API goes to that node alone. This checks the words that ssh gets, not what a
    node does with them: the stand-ins above record the effects known from Proxmox's and LVM's behavior."""

    # Forms of these programs, from their manuals, that change a node.
    CHANGING = {"qm": {"set", "start", "stop", "shutdown", "reboot", "migrate", "destroy", "create", "resize", "unlock"},
                "pct": {"set", "start", "stop", "shutdown", "destroy", "create", "resize", "exec"},
                "pvesh": {"create", "set", "delete"},
                "pvesm": {"set", "add", "remove", "free", "alloc", "prune-backups"},
                "pvecm": {"add", "delnode", "expected", "updatecerts"},
                "dmidecode": {"--dump-bin"}}
    SEED = 1145
    CASES = 20000

    def words(self, random_):
        programs = [*READS.READS, *READS.BOARD_READS, "setpci", "vzdump", "lvremove", "rm", "sh", "ssh", "systemctl", "tee",
                    "zfs", "apt-get"]
        arguments = ["get", "config", "list", "status", "/nodes/pve-next", "/cluster/resources", "/cluster/status",
                     "/cluster/config", "120144", "+%s", "--output-format", "json", "--vmid", "local-lvm", "--type", "vm",
                     "-j", "-i", "-H", "-A", "-t", "-s", "-S", "-l", "error,256", "scttemp,1,p", "long", "off",
                     "/dev/nvme0n1", "/dev/sda", "-J", "-o", "PATH,TYPE,MAJ:MIN", "--noheadings",
                     "slot", "baseboard", "baseboard-version", "baseboard-serial-number", "-D", "-PP", "-vmm", "-vv", "-d", "::0604",
                     "--set", "--delete", "--noproxy", "--current", "1", "pbs-nas", "/storage",
                     "/nodes/%s/storage/local-lvm/status" % TARGET, "/nodes/pve-next/network", "/nodes/%s/network" % TARGET,
                     "/nodes/pve-node-2/status", "--tree", "lv_name",
                     "/sys/class/net/eno1/carrier", "/etc/passwd", "/var/lib/vz/snippets/a.yaml", "/access/users",
                     ";", "&&", "|", ">", "$(reboot)", "`reboot`", "a b", "\n", "rm", "-rf", "/",
                     *sorted(set().union(*self.CHANGING.values()))]
        return [random_.choice(programs)] + [random_.choice(arguments) for _ in range(random_.randint(0, 7))]

    def setUp(self):
        self.env = {"HOME_OPS_IDENTITY": "/keys/job.pub", "SSH_AUTH_SOCK": "/keys/agent"}
        for node, name in READS.NODES.items():
            self.env.update({"HOME_OPS_%s_HOST" % name: HOSTS[node], "HOME_OPS_%s_OWN_NAME" % name: OWN_NAMES[node],
                             "HOME_OPS_%s_KNOWN_HOSTS" % name: "/keys/" + node})

    def reached(self, ask, node, words):
        """What ssh was started with when a job or a play asked for these words, or None. The words and the node are the
        test's; only ssh itself is not run."""
        started = []

        def ssh(argv, **_):
            started.append(argv)
            return subprocess.CompletedProcess(argv, 0, b"", b"")

        with mock.patch.dict(os.environ, self.env), mock.patch.object(READS.subprocess, "run", ssh), \
                redirect_stderr(io.TextIOWrapper(io.BytesIO())):
            try:
                ask(node, words)
            except READS.Refused:
                self.assertEqual(started, [], "a refused command reached a node")
        self.assertLessEqual(len(started), 1)
        return started[0] if started else None

    def test_only_reads_reach_a_node_and_each_reaches_the_node_it_is_about(self):
        random_ = random.Random(self.SEED)
        real = [["qm", "config", "120144", "--current", "1"], ["pvesh", "get", "/storage", "--output-format", "json"],
                ["pvesh", "get", "/cluster/status", "--output-format", "json"],
                ["smartctl", "-j", "-l", "error,256", "/dev/nvme0n1"],
                ["dmidecode", "-t", "slot"], ["dmidecode", "-s", "baseboard-version"], ["lspci", "-D", "-PP", "-vmm"],
                ["lspci", "-D", "-vv", "-d", "::0604"],
                ["pvesh", "get", "/nodes/pve-next/status", "--output-format", "json"],
                ["pvesh", "get", "/nodes/%s/network" % TARGET, "--output-format", "json"],
                ["pvesh", "--noproxy", "get", "/nodes/%s/status" % TARGET, "--output-format", "json"],
                ["smartctl", "-j", "-i", "-H", "-A", "/dev/nvme0n1"], ["date", "+%s"], ["pvecm", "status"],
                ["pvs", *READS.LVM_READ_ONLY.split(), "--reportformat", "json", "-o", "pv_name,vg_name"],
                ["lvs", *READS.LVM_READ_ONLY.split(), "--noheadings", "-o", "lv_name", "pve"],
                ["cat", "/sys/class/net/vmbr0/lower_enp5s0/carrier"]]
        # What the same programs can also read, and no job may send.
        unlisted = [["pvesh", "get", path, "--output-format", "json"] for path in (
            "/cluster/config", "/cluster/backup", "/access/users", "/nodes/%s/config" % TARGET, "/nodes/pve-next/qemu",
            "/nodes/%s/storage" % TARGET, "/storage/local/content")]
        unlisted += [["qm", "list"], ["qm", "config", "120144"], ["pct", "list"], ["pvecm", "nodes"], ["date"],
                     ["smartctl", "-j", "-x", "/dev/nvme0n1"], ["smartctl", "-j", "-l", "selftest", "/dev/nvme0n1"],
                     ["dmidecode"], ["dmidecode", "-t", "baseboard"], ["dmidecode", "-s", "baseboard-asset-tag"],
                     ["dmidecode", "-s", "system-uuid"], ["dmidecode", "-s", "baseboard-serial-number"],
                     ["lspci", "-D", "-vv"], ["lspci", "-vv", "-d", "::0200"],
                     ["sha256sum", "/etc/shadow"], ["cat", "/etc/pve/user.cfg"], ["lsblk", "-J"], ["findmnt", "-J"],
                     ["lvs", *READS.LVM_READ_ONLY.split()], ["pvs", *READS.LVM_READ_ONLY.split()]]
        sent, passed_on, kept_back, for_board = 0, 0, 0, 0
        for case in range(self.CASES):
            if case % 2:
                words = self.words(random_)
            else:
                # A read, listed or not, with words changed, added or dropped, so cases come close to what is sent.
                words = list(random_.choice(random_.choice((real, real, unlisted))))
                for _ in range(random_.randint(0, 2)):
                    at = random_.randrange(len(words) + 1)
                    words[at:at + random_.randint(0, 1)] = self.words(random_)[1:2]
            # `run_on` is the way of the jobs themselves, with a list of its own for the board, and `forward` the way of a
            # play's commands.
            node, by_play = random_.choice(list(HOSTS)), random_.random() < 0.5
            board = not by_play and random_.random() < 0.5
            argv = self.reached(READS.forward if by_play else functools.partial(READS.run_on, reads=READS.BOARD_READS) if board
                                else READS.run_on, node, words)
            about = next((word.split("/")[2] for word in words if word.startswith("/nodes/")), OWN_NAMES[node])
            if argv is None:
                kept_back += about != OWN_NAMES[node]
                continue
            sent += 1
            for_board += board
            with self.subTest(node=node, by_play=by_play, board=board, words=words):
                [recipient] = [one for one, name in OWN_NAMES.items() if name == about]
                if not by_play:
                    self.assertEqual(recipient, node)
                passed_on += recipient != node
                self.assertEqual(argv[-2], HOSTS[recipient])
                self.assertIn('UserKnownHostsFile="/keys/%s"' % recipient, argv)
                # As asked, but never without the word that keeps pvesh from the other node over the cluster's ssh.
                if words[0] == "pvesh" and words[1] != "--noproxy":
                    words = ["pvesh", "--noproxy", *words[1:]]
                self.assertEqual(argv[-1], " ".join(words))
                self.assertTrue((IS_LISTED_FOR_BOARD if board else IS_LISTED).fullmatch(argv[-1]),
                                "no read on the list: " + argv[-1])
        # Enough of each kind for the assertions to have looked at something.
        self.assertGreater(sent, 500)
        self.assertGreater(passed_on, 100)
        self.assertGreater(kept_back, 100)
        self.assertGreater(for_board, 100)


class MoveHop(OnNodes):
    """Rule: every mode stops before a change at a wrong address or key, and the migration signs in to no machine without the
    saved key. The play itself, with real Ansible and OpenSSH, as `move-node` runs it on pve-next: its hop, and the
    connections `qm migrate` then makes with Proxmox's own words, go to pve-node-2's sshd."""

    # The first change each mode makes with the VM as healthy() has it. The stand-ins record a change and then fail, so
    # none comes after it.
    FIRST_CHANGE = {"plan": [], "backup": ["vzdump 120144"], "restart": ["qm shutdown"], "move": ["qm migrate"],
                    "offline": ["qm shutdown"]}
    ALL_THE_WAY = {"move": ["qm migrate"], "offline": ["qm shutdown", "qm migrate", "pvesm import", "pvesh create"]}
    # Each of these alone lets ssh reach a machine with another key, or keep one for later. The last one does once the
    # connection is open.
    WEAK = ["StrictHostKeyChecking no", "KnownHostsCommand /bin/echo %H %t %K", "VerifyHostKeyDNS yes", "UpdateHostKeys yes",
            "ControlPath /root/.ssh/open"]
    # Leads only the migration's question for the address to another machine, by the words of that call. OpenSSH 10 has
    # `Match command` for it, which this image's ssh does not know.
    LOOKUP = 'Match exec "grep -qa -e -migration_network /proc/$PPID/cmdline"'
    # The same for the connection that carries the disk of a stopped VM.
    IMPORT = 'Match exec "grep -qa pvesm /proc/$PPID/cmdline"'
    LOGIN = Path("/root/.ssh/id_ed25519")
    # Where Proxmox keeps the second node's host key, always the RSA one (PVE/Cluster/Setup.pm), and where ssh looks when
    # there is no such file.
    RECORDED = Path("/etc/pve/nodes") / TARGET / "ssh_known_hosts"
    SHARED = Path("/etc/ssh/ssh_known_hosts")

    def setUp(self):
        super().setUp()
        self.settings(*self.WEAK)
        shutil.copy(FIXTURE / "job", self.LOGIN)
        self.RECORDED.parent.mkdir(parents=True, exist_ok=True)
        for left in (SETTINGS, self.LOGIN, self.SHARED):
            self.addCleanup(left.unlink, missing_ok=True)

    def settings(self, *lines):
        # The level only makes ssh say which key a machine showed it.
        SETTINGS.write_text("\n".join(["LogLevel DEBUG1", *lines, ""]))

    def play(self, mode, cluster_has=HOSTS["pve-node-2"], given=HOSTS["pve-node-2"], key="rsa-pve-node-2", snippet=SNIPPET,
             changes_work=False, migration_address=None, seconds=60):
        """The play's exit status and output, and the changes it asked for. `cluster_has` is the address the cluster has for
        the target, `given` the one the play is told, `key` the host key the cluster keeps for it, or None, and `snippet`
        the hash of the target's snippet. The host key saved for the target is pve-node-2's. `seconds` is how long the offline
        mode waits for the sign-ins it makes before the VM stops."""
        state = healthy()
        state["snippet"]["pve-node-2"] = snippet
        state["members"][1]["ip"] = cluster_has
        state["backups"] = [{"volid": "pbs-nas:backup/vm/120144/fresh", "ctime": int(time.time())}]
        state.update(changes_work=changes_work, migration_address=migration_address)
        (FIXTURE / "state.json").write_text(json.dumps(state))
        self.RECORDED.unlink(missing_ok=True)
        if key:
            self.RECORDED.write_text("%s %s" % (TARGET, public_key(key)))
        for log in ("effects.log", "sshd-commands.log", "proxmox-ssh.log"):
            (FIXTURE / log).write_text("")
        # A file, because an ssh that still waits for an answer would hold a pipe open past the time limit.
        with open(FIXTURE / "play.log", "w") as said:
            done = subprocess.run(
                ["ansible-playbook", "-i", "localhost,", "/source/resources/k8s/src/provision/move-node.yml", "-e", json.dumps({
                    "move_mode": mode, "to_node": TARGET, "to_address": given, "to_host_key": public_key("host-pve-node-2"),
                    "ansible_connection": "local", "ansible_become": False, "migration_sign_in_seconds": seconds})],
                env={"PATH": "%s:/usr/bin:/bin" % (FIXTURE / "node-bin"), "HOME": "/root", "LANG": "C.UTF-8",
                     "STAND_IN_NODE": "pve-next", "STAND_IN_NAME": "pve-next", "STAND_IN_ADDRESS": cluster_has,
                     "STAND_IN_NETWORK": "127.0.0.0/24" if migration_address else ""},
                stdin=subprocess.DEVNULL, stdout=said, stderr=subprocess.STDOUT, timeout=seconds + 60)
        effects = (FIXTURE / "effects.log").read_text().splitlines()
        self.assertNotIn("pve-next: ssh to " + TARGET, effects, "Proxmox's own pvesh signed in to the target")
        # Only Proxmox's own connections see another program in the place of ssh.
        self.assertEqual(Path("/usr/bin/ssh").read_bytes()[:4], b"\x7fELF")
        self.assertEqual(list(Path("/tmp").glob("tmp.*")), [])
        return (done.returncode, (FIXTURE / "play.log").read_text(), [line.split(": changes: ")[1] for line in effects if ": changes: " in line])

    def programs(self):
        """What the target was sent, by the name of each program."""
        self.assertLessEqual({node for node, _ in self.sent()}, {"pve-node-2"})
        return [line.split()[0] for _, line in self.sent()]

    def assertStopsEveryMode(self, said, **at):
        """Every mode stops before its first change, with nothing sent to the target."""
        for mode in self.FIRST_CHANGE:
            with self.subTest(mode, **at):
                status, output, changes = self.play(mode, **at)
                self.assertNotEqual(status, 0, output)
                self.assertEqual((changes, self.programs()), ([], []), output)
                self.assertIn(said, output)

    def test_every_mode_gets_past_the_hop_to_the_right_node(self):
        for mode, change in self.FIRST_CHANGE.items():
            with self.subTest(mode):
                status, output, changes = self.play(mode)
                self.assertEqual(changes, change, output)
                self.assertEqual(status == 0, mode == "plan", output)
                self.assertIn("lvs", self.programs())

    def test_the_vm_goes_to_the_machine_with_the_saved_key(self):
        saved = subprocess.run(["ssh-keygen", "-lf", str(FIXTURE / "host-pve-node-2.pub")], check=True,
                               capture_output=True, text=True).stdout.split()[1]
        # Whatever the cluster keeps and those settings say. ssh keeps the machine's other keys there when told to.
        for address, shown, key, settings in ((None, 1, "rsa-pve-node-2", ["UpdateHostKeys yes"]), (None, 1, None, self.WEAK),
                                              (MIGRATION_ADDRESS, 2, "rsa-pve-node-2", ["UpdateHostKeys yes"]),
                                              (MIGRATION_ADDRESS, 2, "rsa-pve-next", self.WEAK)):
            for mode, changed in self.ALL_THE_WAY.items():
                with self.subTest(mode, migration_address=address, key=key):
                    self.settings(*settings)
                    status, output, changes = self.play(mode, changes_work=True, migration_address=address, key=key)
                    self.assertEqual((status, changes), (0, changed), output)
                    self.assertEqual(self.RECORDED.exists() and self.RECORDED.read_text(),
                                     bool(key) and "%s %s" % (TARGET, public_key(key)), "the cluster's file changed")
                    # The offline mode makes the migration's sign-ins once itself, before the VM stops.
                    self.assertEqual(self.programs().count("/bin/true"), 2 if mode == "offline" else 1)
                    said = (FIXTURE / "proxmox-ssh.log").read_text()
                    self.assertEqual(re.findall(r"Server host key: (\S+ \S+)", said),
                                     ["ssh-ed25519 " + saved] * (shown + (mode == "offline")))

    def test_the_migration_signs_in_to_no_machine_with_another_key(self):
        other = HOSTS["pve-next"]
        # The other machine's key is of the saved key's kind: ssh asks a machine for that kind first, so it would never look
        # at an RSA key here.
        self.SHARED.write_text("%s %s\n" % (TARGET, public_key("host-pve-next")))
        # Only Proxmox's own connections take these settings. The first lead from the node's address to the other machine,
        # whose key the cluster keeps, or ssh's shared file alone. The last are for the second address alone, so without
        # the saved key Proxmox would get as far as that one.
        elsewhere = ["Host " + HOSTS["pve-node-2"], "HostName " + other]
        for what, address, key, settings in (
                ("the node's address", None, "host-pve-next", elsewhere), ("ssh's shared file", None, None, elsewhere),
                ("the migration network", other, "rsa-pve-node-2", ["Host " + other]),
                ("the question for the address there", MIGRATION_ADDRESS, "rsa-pve-node-2", [self.LOOKUP, "HostName " + other])):
            # The online mode leaves the VM running, so there qm migrate itself is the first to be refused.
            for mode, changed in (("move", ["qm migrate"]), ("offline", [])):
                with self.subTest(what, mode=mode):
                    self.settings(*settings, *self.WEAK)
                    status, output, changes = self.play(mode, changes_work=True, migration_address=address, key=key)
                    self.assertNotIn("/bin/true", self.programs())
                    self.assertNotEqual(status, 0, output)
                    self.assertEqual(changes, changed, output)
                    self.assertIn("Host key verification failed", output + (FIXTURE / "proxmox-ssh.log").read_text())

    def test_another_machine_for_the_disk_alone_gets_nothing_with_the_vm_already_stopped(self):
        # The offline mode cannot try this connection without copying, so ssh settings that lead only this one elsewhere
        # are found out after the VM stops. The saved key still refuses the other machine, whose key the cluster keeps.
        for address in (None, MIGRATION_ADDRESS):
            with self.subTest(migration_address=address):
                self.settings(self.IMPORT, "HostName " + HOSTS["pve-next"], *self.WEAK)
                status, output, changes = self.play("offline", changes_work=True, migration_address=address, key="host-pve-next")
                self.assertNotEqual(status, 0, output)
                self.assertEqual(changes, ["qm shutdown", "qm migrate"], output)
                self.assertEqual((self.programs().count("/bin/true"), self.programs().count("pvesm")), (2, 0))
                self.assertIn("Host key verification failed", (FIXTURE / "proxmox-ssh.log").read_text())

    def test_a_machine_that_says_nothing_leaves_the_vm_running(self):
        silent = "127.0.0.5"
        # The kernel takes the connections, and nothing ever answers on them.
        self.addCleanup(socket.create_server((silent, 22)).close)
        for what, address, settings in (("the migration network", silent, []),
                                        ("the question for the address there", MIGRATION_ADDRESS, [self.LOOKUP, "HostName " + silent])):
            with self.subTest(what):
                self.settings(*settings)
                status, output, changes = self.play("offline", changes_work=True, migration_address=address, seconds=3)
                self.assertNotEqual(status, 0, output)
                self.assertEqual((changes, self.programs().count("/bin/true")), ([], 0), output)
                self.assertIn('"rc": 124', output)

    def test_another_ssh_on_the_nodes_path_gets_no_sign_in_without_the_saved_key(self):
        other, log = FIXTURE / "node-bin" / "ssh", FIXTURE / "other-ssh.log"
        other.write_text('#!/bin/sh\necho "$*" >>%s\nexec /usr/bin/ssh "$@"\n' % log)
        other.chmod(0o755)
        self.addCleanup(other.unlink)
        status, output, changes = self.play("offline", changes_work=True, migration_address=MIGRATION_ADDRESS)
        self.assertEqual((status, changes), (0, self.ALL_THE_WAY["offline"]), output)
        # Ansible also asks each ssh what it can do, which names no machine.
        sign_ins = [call for call in log.read_text().splitlines() if "root@" in call]
        self.assertTrue(sign_ins)
        for call in sign_ins:
            self.assertIn("KnownHostsCommand=/bin/echo %H " + public_key("host-pve-node-2"), call)

    def test_the_migration_takes_no_connection_that_is_open_to_another_machine(self):
        master = ["/usr/bin/ssh", "root@" + HOSTS["pve-node-2"]]
        subprocess.run([*master, "-MNf", "-o", "HostName=" + HOSTS["pve-next"], "-o", "UserKnownHostsFile=/dev/null"],
                       check=True, stderr=subprocess.DEVNULL)
        self.addCleanup(subprocess.run, [*master, "-O", "exit"], stderr=subprocess.DEVNULL)
        for address in (None, MIGRATION_ADDRESS):
            with self.subTest(migration_address=address):
                status, output, _ = self.play("move", changes_work=True, migration_address=address)
                self.assertEqual((status, self.programs().count("/bin/true")), (0, 1), output)

    def test_a_machine_without_the_saved_key_stops_every_mode_whatever_the_cluster_keeps(self):
        other = HOSTS["pve-next"]
        self.assertStopsEveryMode("Host key verification failed", cluster_has=other, given=other, key="rsa-pve-next")

    def test_a_missing_snippet_stops_neither_a_backup_nor_the_restart(self):
        for mode in ("backup", "restart"):
            with self.subTest(mode):
                _, output, changes = self.play(mode, snippet=None)
                self.assertEqual(changes, self.FIRST_CHANGE[mode], output)

    # Another member of the cluster can be online, have its own key there, and not be the second node.
    def test_a_member_at_another_address_than_given_stops_every_mode_before_a_change(self):
        self.assertStopsEveryMode("The cluster has another address for " + TARGET, cluster_has=HOSTS["pve-next"],
                                  key="rsa-pve-next")


class NoAddress(unittest.TestCase):
    """Rule: the drive job hides each part of a line that can be read as a network address, also where it can be a name, and
    the rest of the line stays as it was. A part of a longer row of numbers is no address."""

    SEED = 1501
    CASES = 3000
    AROUND = ("scsi1: /dev/disk/by-path/ip-%s-iscsi-iqn.2005-10.org.freenas.ctl:ci-lun-0,size=32G",
              "mp0: local-lvm:vm-30500-disk-1,mp=/srv/%s/cache", "  storages on it: local, nas-%s",
              "FAIL  Unread: pve-node-2: findmnt -n -o SOURCE --target /mnt/%s ended with status 1", "mp1: //%s/ci,mp=/ci",
              "scsi2: local:30400/%s.raw,size=8G")
    # What stands next to the address here can be a part of an IPv6 address too: the e of share, the cac of cache, a colon.
    TOUCHING = ("mp2: cache:%s/ci,mp=/ci", "mp3: /mnt/pve/%s:/export,mp=/ci", "scsi3: /srv/share%s/cache,size=8G",
                "scsi4: local:30400/%scache.raw,size=8G", "mp4: local-lvm:vm-30500-disk-2,mp=/srv/share%scache,size=8G")

    def shown(self, line):
        with redirect_stdout(io.StringIO()) as out:
            READS.say(line)
        return out.getvalue().removesuffix("\n")

    def written(self, random_):
        """One address in one of the ways it is written."""
        if random_.random() < 0.4:
            four = str(ipaddress.IPv4Address(random_.getrandbits(32)))
            return random_.choice((four, four + ":3260", "::ffff:" + four)), four
        # Groups of zeros, so that the short form leaves some out at the start, in the middle and at the end.
        groups = [random_.choice((0, 0, random_.getrandbits(16))) for _ in range(8)]
        six = ipaddress.IPv6Address(sum(group << 16 * at for at, group in enumerate(groups)))
        return random_.choice((str(six), six.exploded, str(six).upper(), "[%s]:3260" % six)), str(six)

    def test_an_address_is_replaced_and_the_rest_stays(self):
        random_ = random.Random(self.SEED)
        for _ in range(self.CASES):
            text, address = self.written(random_)
            line = random_.choice(self.AROUND + self.TOUCHING)
            hidden = {address + ":3260": "[address]:3260", "[%s]:3260" % address: "[[address]]:3260"}.get(text, "[address]")
            start, left, right, end = re.fullmatch("(.*?)([0-9a-f:]*)%s([0-9a-f:]*)(.*)", line).groups()
            # Of what can be a part of the address, some may be hidden with it. Everything else is as it was.
            allowed = [start + left[:kept] + hidden + right[gone:] + end
                       for kept in range(len(left) + 1) for gone in range(len(right) + 1)]
            with self.subTest(text=text, line=line):
                self.assertIn(self.shown(line % text), allowed if line in self.TOUCHING else [line % hidden])

    def test_an_address_that_touches_a_word_is_replaced(self):
        # The e of share would be a fifth digit of the first group, so it stays. The c or ca of cache can be the last digits.
        for line, shown in (("/srv/shareabcd::1/cache", "/srv/share[address]/cache"),
                            ("/srv/sharefe80::1/cache", "/srv/share[address]/cache"),
                            ("/srv/share2001:db8::1/cache", "/srv/share[address]/cache"),
                            ("/srv/share192.0.2.42/cache", "/srv/share[address]/cache"),
                            ("/srv/192.0.2.42cache", "/srv/[address]cache"), ("/srv/abcd::123cache", "/srv/[address]ache"),
                            ("/srv/share2001:db8::42cache", "/srv/share[address]che"),
                            # Letters only, so each can be a name too.
                            ("mp0: local-lvm:vm-30500-disk-1,mp=/srv/shareabcd::fcache,size=64G",
                             "mp0: local-lvm:vm-30500-disk-1,mp=/srv/share[address]he,size=64G"),
                            ("mp0: local-lvm:vm-30500-disk-1,mp=/srv/std::cache,size=64G",
                             "mp0: local-lvm:vm-30500-disk-1,mp=/srv/st[address]he,size=64G")):
            with self.subTest(line):
                self.assertEqual(self.shown(line), shown)

    def test_the_longest_address_is_replaced_whole(self):
        self.assertEqual(self.shown("/srv/2001:0db8:0000:0000:0000:ffff:255.255.255.255/cache"), "/srv/[address]/cache")

    def test_a_long_label_takes_a_fixed_number_of_tries_for_each_character(self):
        label = "wwn-0x" + "5000c500a1b2c3d4" * 32
        with mock.patch.object(ipaddress, "ip_address", wraps=ipaddress.ip_address) as tried:
            self.assertEqual(self.shown(label), label)
        # An address has at most 45 characters.
        self.assertLessEqual(tried.call_count, 45 * len(label))

    def near(self, random_):
        """A name that holds the text of an address, or looks like one, and is none."""
        numbers = [random_.randrange(256) for _ in range(4)]
        dotted = lambda found: ".".join(map(str, found))
        too_high = [*numbers]
        too_high[random_.randrange(4)] = random_.randrange(256, 1000)
        return random_.choice((
            dotted(too_high), dotted([*numbers, random_.randrange(256)]), dotted(numbers[:3]),
            "%04x:%02x:%02x.%d" % (*numbers[:3], numbers[3] % 8), ":".join("%02X" % one for one in numbers * 2)[:17]))

    def test_a_name_that_only_holds_the_text_of_one_stays(self):
        random_ = random.Random(self.SEED)
        for _ in range(self.CASES):
            line = random_.choice(self.AROUND + self.TOUCHING) % self.near(random_)
            with self.subTest(line=line):
                self.assertEqual(self.shown(line), line)

    def test_a_line_without_one_stays(self):
        state = healthy()
        lines = [line for config in state["configs"].values() for line in config]
        lines += ["scsi1: /dev/disk/by-id/disk-300.1.2.3,size=32G", "serial: S5P2NG0R000001",
                  "/dev/disk/by-path/pci-0000:01:00.0-nvme-1-part4", "wwn-0x5000c500a1b2c3d4",
                  "status type 0x0 code 0x02: entries 12, error numbers 119 to 134"]
        self.assertEqual([self.shown(line) for line in lines], lines)


class BoardReport(unittest.TestCase):
    """What the board job makes of the two programs' answers. The ask of HOO-1557: see whether the board "has a free nvme
    slot" before the computer is opened, "printing no serial number, address or other private value"."""

    def report(self, answers, processor="AMD Ryzen 7 5800X 8-Core Processor"):
        """The job's status and output for these answers by command."""
        def answer(node, words, reads=READS.READS):
            READS.read_command(words, reads)
            if words[0] == "pvesh":
                return json.dumps({"cpuinfo": {"model": processor}})
            return "\n".join(answers[" ".join(words)]) + "\n"

        with mock.patch.object(READS, "answer", answer), mock.patch.object(READS, "own_name", OWN_NAMES.get), \
                redirect_stdout(io.StringIO()) as out:
            return READS.main(["board"]), out.getvalue()

    def test_a_slot_is_empty_only_when_the_table_says_so_and_no_address_shows_a_card(self):
        """Rule: a slot is called empty only when the board's table calls it available and none of its addresses shows a
        device, a link or a card, and only by the table alone when one of them could not be looked at. Every bus of up to
        three devices, with every one or two addresses for the slot."""
        # A port's mark as a slot, its card and the lanes of its link, None for what lspci did not say.
        ports = {"empty port": ("+", "-", 0), "port with a card": ("+", "+", 0), "port with a link": ("+", "-", 4),
                 "card not read": ("+", None, 0), "link not read": ("+", "-", None), "no slot": ("-", None, 0)}
        kinds = [*ports, "card", "switch", "older bridge"]

        def details(name, kind):
            slot, card, width = ports.get(kind, ("", None, None))
            says = {"switch": "Express (v2) Upstream Port, MSI 00", "older bridge": "Power Management version 3"}.get(
                kind, "Express (v2) Root Port (Slot%s), MSI 00\n\t\tLnkCap:\tPort #1, Speed 16GT/s, Width x4" % slot)
            return "0000:%s PCI bridge: Intel Corporation 4fa4\n\tCapabilities: [40] %s" % (name, says) + (
                "" if width is None else "\n\t\tLnkSta:\tSpeed 16GT/s, Width x%d" % width) + (
                "" if card is None else "\n\t\tSltSta:\tStatus: AttnBtn- PowerFlt- MRL- CmdCplt- PresDet%s Interlock-" % card)

        seen = {"empty. ": 0, "empty by the table alone. ": 0, "": 0}
        for size in range(1, 4):
            names = ["%02x:00.0" % at for at in range(size)]
            places = [*range(size), "elsewhere", None]
            address = {**{at: "0000:" + name for at, name in enumerate(names)}, "elsewhere": "0000:00:1f.7", None: None}
            for of_kind in itertools.product(kinds, repeat=size):
                # Each device is at the start of a way, or behind an earlier one that is a bridge.
                for behind in itertools.product(*([None, *(one for one in range(at) if of_kind[one] != "card")]
                                                  for at in range(size))):
                    ways = []
                    for at, one in enumerate(behind):
                        ways.append((ways[one] if one is not None else []) + [at])
                    on_bus = READS.pci_devices("\n\n".join(
                        "Slot:\t0000:%s\nClass:\t%s\nVendor:\tIntel Corporation\nDevice:\t4fa4" % (
                            "/".join(names[one] for one in way), "Ethernet controller" if kind == "card" else "PCI bridge")
                        for way, kind in zip(ways, of_kind)))
                    read = READS.pci_ports("\n\n".join(
                        details(name, kind) for name, kind in zip(names, of_kind) if kind != "card"))
                    # A port with nothing to show is the board's. Anything else at an address, or behind it, is in the slot.
                    in_use = {at for at in range(size) if of_kind[at] not in ("empty port", "card not read", "link not read",
                              "no slot") or any(at in way[:-1] for way in ways)}
                    not_seen = {"elsewhere", None, *(at for at in range(size) if of_kind[at] in ("card not read", "link not read"))}
                    for given in [*itertools.combinations(places, 1), *itertools.combinations(places, 2)]:
                        for usage in ("Available", "In Use", None):
                            said = READS.slot_state(usage, [address[at] for at in given], on_bus, read)
                            expected = ("" if usage != "Available" or in_use & {*given} else
                                        "empty by the table alone. " if not_seen & {*given} else "empty. ")
                            self.assertEqual(said.split("The table says")[0], expected, (of_kind, behind, given, usage, said))
                            seen[expected] += 1
        self.assertGreater(min(seen.values()), 1000, seen)

    # Forms that dmidecode and lspci have for a slot whose lanes are split, and for a card that does not answer.
    def test_a_peer_in_use_or_a_card_that_does_not_answer_keeps_a_slot_from_empty(self):
        real = json.loads(BOARD.read_text())
        ports, free = "lspci -D -vv -d ::0604", "0000:03:00.0"

        def slot(*lines):
            return {**real, "dmidecode -t slot": ["", "System Slot Information", "\tDesignation: M2_2", "\tCurrent Usage: Available",
                                                  *lines]}

        start = next(at for at, line in enumerate(real[ports]) if line.startswith(free))
        present = next(at for at, line in enumerate(real[ports]) if at > start and "\tSltSta:" in line)
        detects = [line.replace("PresDet-", "PresDet+") if at == present else line for at, line in enumerate(real[ports])]
        peers = ["\tBus Address: " + free, "\tData Bus Width (Base): 8", "\tPeer Devices: 1"]
        for said, answers in {
                "empty. The table says Available, and the PCI bus has nothing behind its port " + free: slot("\tBus Address: " + free),
                "The table says Available, and the PCI bus has there: 0000:01:00.0 Non-Volatile memory controller, ":
                    slot(*peers, "\tPeer Device 1: 0000:00:01.1 (Width 4)"),
                "empty by the table alone. The table says Available, and it leaves out an address to check that by": slot(*peers),
                "The table says Available, and its port %s detects a card that is not on the PCI bus" % free:
                    {**slot("\tBus Address: " + free), ports: detects}}.items():
            with self.subTest(said):
                self.assertIn("\n  M2_2 (): " + said, self.report(answers)[1])

    def test_an_answer_that_was_read_in_part_fails_and_says_what_is_missing(self):
        real = json.loads(BOARD.read_text())
        tree, ports, table = "lspci -D -PP -vmm", "lspci -D -vv -d ::0604", "dmidecode -t slot"

        def without(command, entry, *starts):
            """The answer without the lines of one entry that start so, or without the whole entry."""
            entries = "\n".join(real[command]).split("\n\n")
            [at] = [at for at, one in enumerate(entries) if entry in one]
            kept = [line for line in entries[at].split("\n") if starts and not line.strip().startswith(starts)]
            return {**real, command: "\n\n".join([*entries[:at], *(["\n".join(kept)] if kept else []), *entries[at + 1:]]).split("\n")}

        # The two ports that have the drives, and one that has a network chip.
        drive, network = "0000:00:01.1 PCI", "0000:03:08.0 PCI"
        no_drives = "\n\n".join(one for one in "\n".join(real[tree]).split("\n\n") if "Non-Volatile" not in one).split("\n")
        for answers, *said in (
                # ASRock fills the revision with spaces.
                ({**real, "dmidecode -s baseboard-version": [" " * 23]},
                 "  board revision: not given\n", "FAIL  the board revision was not read\n"),
                (without(ports, drive, "LnkSta:"), "Starship/Matisse GPP Bridge: link not read\n    0000:01:00.0 ",
                 "FAIL  the link or the card of 0000:00:01.1 was not read\n",
                 "FAIL  the port of the NVMe drive 0000:01:00.0 and its link were not read\n"),
                (without(ports, network, "LnkCap:"), ": link not read\n    0000:06:00.0 ",
                 "FAIL  the link or the card of 0000:03:08.0 was not read\n"),
                (without(ports, network, "SltSta:"), ", marked as a slot, its card not read\n    0000:06:00.0 ",
                 "FAIL  the link or the card of 0000:03:08.0 was not read\n"),
                ({**real, ports: [line.replace("Width x4", "Width x0") if "LnkSta:" in line else line for line in real[ports]]},
                 "FAIL  the port of the NVMe drive 0000:01:00.0 and its link were not read\n"),
                ({**real, tree: [line.replace("0000:00:01.1/01:00.0", "0000:01:00.0") for line in real[tree]]},
                 "FAIL  the port of the NVMe drive 0000:01:00.0 and its link were not read\n"),
                ({**real, tree: no_drives}, "FAIL  no NVMe drive was found on the PCI bus\n"),
                (without(table, "PCIEX16_3", "Current Usage:"), "  PCIEX16_3 (x4 PCI Express x16): The table says nothing of its use, ",
                 "FAIL  the name or the use of slot 3 of the table was not read or was withheld\n"),
                (without(table, "PCIEX16_3", "Designation:"), "  no name given (x4 PCI Express x16): ",
                 "FAIL  the name or the use of slot 3 of the table was not read or was withheld\n")):
            with self.subTest(said):
                status, output = self.report(answers)
                self.assertEqual(status, 1, output)
                self.assertNotIn("PASS", output)
                for one in said:
                    self.assertIn(one, output)

    def test_two_reads_of_the_bus_that_do_not_agree_say_nothing_of_a_slot(self):
        """Rule: when only one of the two reads names a bridge, no slot is called empty. Every bridge of a real report, left out
        of either read, with a slot that the table calls available there."""
        real = json.loads(BOARD.read_text())
        tree, ports = "lspci -D -PP -vmm", "lspci -D -vv -d ::0604"
        bridges = [line.split()[0] for line in real[ports] if line.startswith("0000:")]
        self.assertGreater(len(bridges), 10)
        for at, command in itertools.product(bridges, (tree, ports)):
            entries = "\n".join(real[command]).split("\n\n")
            # The tree gives a bridge by its way, which has the domain only at its start.
            named = re.compile(r"Slot:\t0000:(\S+/)?%s\n" % re.escape(at[5:]) if command == tree else re.escape(at) + " ")
            kept = [one for one in entries if not named.match(one)]
            self.assertEqual(len(kept), len(entries) - 1, (at, command))
            with self.subTest(at=at, without=command):
                status, output = self.report({**real, command: "\n\n".join(kept).split("\n"), "dmidecode -t slot": [
                    "", "System Slot Information", "\tDesignation: M2_2", "\tCurrent Usage: Available", "\tBus Address: " + at]})
                self.assertEqual(status, 1, output)
                self.assertNotIn("empty", output)
                self.assertIn("board model: ROG STRIX B550-E GAMING\n", output)
                self.assertEqual(output.splitlines()[-1], "FAIL  Unread: the two reads of the PCI bus of pve-node-2 name different "
                                 "bridges, so nothing is said of its slots")

    def with_text(self, real, field, text):
        """The report when the firmware, or the processor, gives this text for the field. The Designation is the first slot's."""
        if field == "processor":
            return self.report(real, text)
        if field.startswith("dmidecode"):
            return self.report({**real, field: [text]})
        table = real["dmidecode -t slot"]
        at = next(at for at, line in enumerate(table) if line.startswith("\t%s: " % field))
        return self.report({**real, "dmidecode -t slot": [*table[:at], "\t%s: %s" % (field, text), *table[at + 1:]]})

    def test_a_text_of_the_firmware_that_is_no_public_name_is_withheld(self):
        """Rule: the job prints a text of the firmware only when the whole of it is a name in home-ops-board-names.txt. Of any
        other text nothing shows: the report is the same whatever the text is."""
        # `say` would hide a part of some of these. Here the whole text is kept out before it.
        self.enterContext(mock.patch.object(READS, "say", print))
        real = json.loads(BOARD.read_text())
        # Service tags of letters alone, of digits alone and mixed, a drive's and a board's serial number, and a hardware address.
        private = ["JXKQPLM", "48213077", "7XK2M13", "7xk2m13", "S5P2NG0R000001", "1234-5678-9012",
                   "/PF0ABCDE/CN00000000000A/", "02:00:00:5e:00:53", "02-00-00-5E-00-53", "0200005E0053"]
        said = "withheld, because it is not on the list of public names"
        # A public name, then texts that are none for this field: made-up ones that only look like one, and from real firmware
        # a maker or a chipset where the model belongs, and a stray text where a slot's name does.
        for field, shown, failed, name, *alike in (
                ("dmidecode -s baseboard-manufacturer", "\n  board maker: %s\n", "FAIL  the board maker was withheld\n",
                 "ASRock", "ASRock-Rack-Inc"),
                ("dmidecode -s baseboard-product-name", "\n  board model: %s\n", "FAIL  the board model was withheld\n",
                 "B450-A PRO MAX (MS-7B86)", "NUC99QXZ", "OptiPlex 4821 SFF", "B550M-Q (MS-7FFF)", "LENOVO", "GMKtec", "X99"),
                ("dmidecode -s baseboard-version", "\n  board revision: %s\n", "FAIL  the board revision was withheld\n",
                 "1.0", "Z99", "48.21"),
                ("processor", "\n  processor: %s\n", "FAIL  the processor was withheld\n",
                 "AMD Ryzen 7 5800X 8-Core Processor", "AMD Ryzen 7 4821X 8-Core Processor"),
                ("Designation", "\n  %s (x16 PCI Express x16): ",
                 "FAIL  the name or the use of slot 1 of the table was not read or was withheld\n",
                 "PCIEX16_1", "J4821", "PCIEX16_4.8", ".l.}")):
            status, output = self.with_text(real, field, name)
            self.assertEqual(status, 0, output)
            self.assertIn(shown % name, output)
            withheld = self.with_text(real, field, "qq")
            for text, value in (*((one, one) for one in (*alike, *private)),
                                *((name + between + value, value) for between in (" ", "") for value in private)):
                with self.subTest(field=field, text=text):
                    status, output = self.with_text(real, field, text)
                    self.assertEqual(status, 1)
                    self.assertIn(shown % said, output)
                    self.assertIn(failed, output)
                    self.assertNotIn("PASS", output)
                    self.assertNotIn(value, output.replace(said, ""))
                    self.assertEqual((status, output), withheld)
        for maker in READS.public_names()["board maker"]:
            with self.subTest(maker=maker):
                status, output = self.with_text(real, "dmidecode -s baseboard-product-name", maker)
                self.assertEqual(status, 1)
                self.assertIn("\n  board model: %s\n" % said, output)

    def test_a_public_name_is_printed_as_the_firmware_gives_it(self):
        real = json.loads(BOARD.read_text())
        for field, shown, *names in (
                ("dmidecode -s baseboard-manufacturer", "board maker", "Gigabyte Technology Co., Ltd.", "ASRock", "Dell Inc.",
                 "Micro-Star International Co., Ltd", "Hewlett-Packard", "LENOVO", "Intel Corporation"),
                ("dmidecode -s baseboard-product-name", "board model", "ROG STRIX B550-F GAMING (WI-FI)", "PRIME B350-PLUS",
                 "B450-A PRO MAX (MS-7B86)", "X470 AORUS ULTRA GAMING-CF", "X670E Steel Legend", "PRIME Z490-A", "A520M DS3H"),
                ("dmidecode -s baseboard-version", "board revision", "1.0", "V1.1", "A00"),
                ("processor", "processor", "AMD Ryzen 7 5700G with Radeon Graphics", "Intel(R) Core(TM) i9-9900K CPU @ 3.60GHz",
                 "AMD EPYC 7251 8-Core Processor")):
            for name in names:
                with self.subTest(name):
                    status, output = self.with_text(real, field, name)
                    self.assertEqual(status, 0, output)
                    self.assertIn("  %s: %s\n" % (shown, name), output)
        for name in ("M2_1", "PCIEX16_1", "J6B1", "SLOT3_M.2", "M2_WIFI WLAN/BT", "J3708 PCIE x4 slot from Promontory"):
            with self.subTest(name):
                self.assertIn("\n  %s (x16 PCI Express x16): " % name, self.with_text(real, "Designation", name)[1])

    # What the same reports have where a maker filled in nothing.
    def test_a_placeholder_is_no_maker_model_or_revision(self):
        real = json.loads(BOARD.read_text())
        for field, shown, *texts in (
                ("baseboard-manufacturer", "board maker", "Default string", "To Be Filled By O.E.M."),
                ("baseboard-product-name", "board model", "Default string", "INVALID", "To be filled by O.E.M."),
                ("baseboard-version", "board revision", "Rev X.0x", "x.x", "Rev 1.xx", "1.XX", "00", "Not Specified",
                 "Default string", "To be filled by O.E.M.")):
            for text in texts:
                with self.subTest(field=field, text=text):
                    status, output = self.with_text(real, "dmidecode -s " + field, text)
                    self.assertEqual(status, 1, output)
                    self.assertIn("  %s: not given\n" % shown, output)
                    self.assertIn("FAIL  the %s was not read\n" % shown, output)
                    self.assertNotIn("PASS", output)

    def test_no_other_line_of_the_two_programs_is_printed(self):
        """Rule: of what dmidecode and lspci say, the job prints only the names, slots and links it lists, so a serial number
        or an address on any other line stays out. One private line after every line of a real report, one at a time."""
        # `say` would hide an address. Here a line that is kept out does not need it.
        self.enterContext(mock.patch.object(READS, "say", print))
        # The lines these programs have for them: a card's serial number holds its network address.
        private = {"dmidecode": ("\tSerial Number: S5P2NG0R000001", "\tAsset Tag: S5P2NG0R000001"),
                   "lspci": ("\tCapabilities: [140 v1] Device Serial Number 02-00-00-ff-ff-5e-00-53",
                             "\t\t[SN] Serial number: S5P2NG0R000001", "SerialNumber:\tS5P2NG0R000001",
                             "\t\tAddress: 192.0.2.42  Data: 0020")}
        real, tried = json.loads(BOARD.read_text()), 0
        _, untouched = self.report(real)
        for command, lines in real.items():
            # Each -s asks for one text by its name, and the answer holds nothing else.
            if " -s " in command:
                continue
            for at in [at for at, line in enumerate(lines, 1) if line]:
                for line in private[command.split()[0]]:
                    status, output = self.report({**real, command: lines[:at] + [line] + lines[at:]})
                    for value in ("S5P2NG0R000001", "02-00-00-ff-ff-5e-00-53", "192.0.2.42"):
                        self.assertNotIn(value, output, (command, at, line))
                    self.assertEqual((status, output), (0, untouched), (command, at, line))
                    tried += 1
        self.assertGreater(tried, 1500)


class ErrorLogFilter(unittest.TestCase):
    """Rule: whatever a drive's error log holds, the job prints only how many errors there are, their numbers and their
    status codes, never an address, a serial or another field of an entry, and a log that was read in part never counts as a
    whole one."""

    SEED = 1501
    CASES = 24000
    LINE = re.compile(r"(?:no status|status type 0x([0-7]) code 0x([0-9a-f]{2})): entries (\d+), "
                      r"error numbers (\d+) to (\d+), admin commands (\d+), I/O commands (\d+)")
    FIRST = re.compile(r"(\d+) entries(?:, from the (\d+) of its (\d+) places that were read)?")

    def entry(self, random_, number):
        """An entry as smartctl prints it, each field left out where the drive gave none."""
        kind, code = random_.choice([(0, 2), (0, 11), (1, 0xC9), (2, 0x81),
                                     (random_.randrange(8), random_.randrange(256))])
        entry = {
            "error_count": number, "submission_queue_id": random_.choice([0, 0, random_.randint(1, 64)]),
            "command_id": random_.randrange(30000, 65535),
            "status_field": {"value": kind << 8 | code, "do_not_retry": random_.random() < 0.5,
                             "status_code_type": kind, "status_code": code,
                             "string": "Unknown Status S5P2NG0R%06d" % random_.randrange(10 ** 6)},
            "phase_tag": False, "parm_error_location": random_.randrange(30000, 65535),
            # Higher than any error number here, so a number that is printed tells which field it came from.
            "lba": {"value": random_.randrange(10 ** 9, 2 ** 63)}, "nsid": random_.randrange(30000, 2 ** 32),
            "vendor_specific": random_.randrange(1, 256),
        }
        for field in ("submission_queue_id", "command_id", "status_field", "parm_error_location", "lba", "nsid"):
            if random_.random() < 0.1:
                del entry[field]
        return entry

    def spoil(self, random_, log):
        """Puts something else where the job reads a number."""
        used = [entry for entry in log["table"] if entry]
        value = random_.choice(["S5P2NG0R000001", "192.0.2.42", "", None, True, -1, 1.5, [], {}, {"value": 7}, 2 ** 70])
        # Counts that do not fit each other, and more entries than were read.
        misfits = {"unread": log["size"] - log["read"] + 1, "read": log["size"] + 1, "size": log["read"] - 1,
                   "table": [self.entry(random_, at) for at in range(log["read"] + 1, 0, -1)]}
        place = random_.choice([*misfits, *(["status_code", "status_code_type", "submission_queue_id",
                                             "error_count", "entry", "status_field"] if used else [])])
        if place in misfits:
            log[place] = random_.choice([value, misfits[place]])
        elif place == "entry":
            log["table"][log["table"].index(random_.choice(used))] = value
        elif place in ("status_code", "status_code_type"):
            random_.choice(used)["status_field"] = {"status_code_type": 0, "status_code": 2, place: value}
        else:
            random_.choice(used)[place] = value

    def test_only_counts_error_numbers_and_status_codes_are_printed(self):
        random_, whole, parts, refused = random.Random(self.SEED), 0, 0, 0
        for case in range(self.CASES):
            newest, size = random_.randint(1, 9999), random_.choice([4, 16, 64, 128])
            read = random_.choice([size, size, size // 2])
            table = [None if random_.random() < 0.05 else self.entry(random_, newest - at)
                     for at in range(random_.randint(0, min(read, newest, 12)))]
            while table and table[-1] is None:
                table.pop()
            # As smartctl 7.4 counts: what it could not read, but 0 when the last entry it did read is an unused one.
            log = {"size": size, "read": read, "unread": size - read if len(table) == read else 0, "table": table}
            spoiled = case % 4 == 0
            if spoiled:
                self.spoil(random_, log)
            lines, complete = READS.error_log({"nvme_error_information_log": log, "serial_number": "S5P2NG0R000001"})
            with self.subTest(log=log):
                if lines is None:
                    self.assertTrue(spoiled, "a log as smartctl prints it was not read")
                    refused += 1
                    continue
                self.assertIn(log["unread"], (0, log["size"] - log["read"]), "counts that do not fit were taken")
                self.assertIsInstance(log["table"], list)
                self.assertLessEqual(len(log["table"]), read, "more entries than were read were taken")
                self.assertIs(complete, read == size)
                whole, parts = whole + complete, parts + (not complete)
                used = [entry for entry in log["table"] if entry]
                first = self.FIRST.fullmatch(lines[0])
                self.assertTrue(first, lines[0])
                self.assertEqual(int(first[1]), len(used))
                self.assertEqual(first.groups()[1:], (None, None) if complete else (str(read), str(size)))
                counted = 0
                for line in lines[1:]:
                    found = self.LINE.fullmatch(line)
                    self.assertTrue(found, line)
                    kind = found[1] and {"status_code_type": int(found[1], 16), "status_code": int(found[2], 16)}
                    # Exactly the entries of this status, so no number on the line can be from another field.
                    same = [entry for entry in used if (entry.get("status_field") or None) is None and kind is None
                            or kind and entry.get("status_field") and kind.items() <= entry["status_field"].items()]
                    numbers = [entry["error_count"] for entry in same]
                    queues = [entry.get("submission_queue_id") for entry in same]
                    self.assertEqual([int(one) for one in found.groups()[2:]], [
                        len(same), min(numbers), max(numbers), queues.count(0), sum(bool(one) for one in queues)])
                    counted += len(same)
                self.assertEqual(counted, len(used))
        # Enough of each, so that every kind of case had something to look at.
        self.assertGreater(whole, 5000)
        self.assertGreater(parts, 3000)
        self.assertGreater(refused, 2000)


if __name__ == "__main__":
    unittest.main()
