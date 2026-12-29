"""Runs inside home-ops-pve-read.test.sh's container.

HOO-1145's goal: the k8s-main move's "live read-only rehearsal and the after-move checks" run as jobs on firstmate,
and "No job may change pve-next, settings both Proxmox nodes share". The nodes are two real sshds; their Proxmox
commands are stand-ins that answer from a state file and log what they were asked."""
import hashlib
import json
import os
from pathlib import Path
import random
import shlex
import shutil
import subprocess
import sys
import time
import unittest
from importlib.machinery import SourceFileLoader

SCRIPT = "/source/scripts/bin/home-ops-pve-read.py"
READS = SourceFileLoader("pve_read", SCRIPT).load_module()
FIXTURE = Path("/fixture")
HOSTS = {"pve-next": "127.0.0.2", "pve-node-2": "127.0.0.3"}
GIB, MIB = 1024 ** 3, 1024 ** 2
SNIPPET = hashlib.sha256(b"#cloud-config\n").hexdigest()
FLAGS = "fpu sse sse2 ssse3 sse4_1 sse4_2 popcnt cx16 movbe aes xsave avx f16c fma abm avx2 bmi1 bmi2"

NODE_COMMAND = r'''#!/usr/bin/python3
import json, os, sys
name, args, node = os.path.basename(sys.argv[0]), sys.argv[1:], os.environ["STAND_IN_NODE"]
state = json.load(open("/fixture/state.json"))
with open("/fixture/calls.log", "a") as log:
    log.write(json.dumps([node, name] + args) + "\n")

def out(value):
    print(value if isinstance(value, str) else json.dumps(value))
    sys.exit(0)

if name == "pvecm":
    out("Quorate:          " + ("Yes" if state["quorate"] else "No"))
if name == "sha256sum":
    found = state["snippet"][node]
    if found is None:
        sys.stderr.write("sha256sum: %s: No such file or directory\n" % args[0])
        sys.exit(1)
    out("%s  %s" % (found, args[0]))
if name in ("qm", "pct") and args[0] == "config":
    out("\n".join(state["configs"][args[1]]))
if name == "pvesh" and args[0] == "get":
    path = args[1]
    parts = path.split("/")
    if path == "/cluster/resources":
        out(state["guests"] + ([] if "--type" in args else
                               [{"type": "node", "node": n, "status": "online"} for n in ("pve-next", "pve-node-2")]))
    if len(parts) == 4 and parts[1] == "nodes" and parts[3] == "status":
        out({"cpuinfo": {"flags": state["flags"]}, "memory": {"total": state["memory_total"]}})
    if len(parts) == 4 and parts[3] == "network":
        out([{"iface": b, "type": "bridge", "bridge_ports": p} for b, p in state["bridges"].items()])
    if path == "/storage":
        out(state["storages"])
    if path == "/storage/local":
        out({"storage": "local", "type": "dir", "path": "/var/lib/vz"})
    if path == "/nodes/pve-node-2/storage/local-lvm/status":
        out({"avail": state["pool_avail"]})
if name == "pvesm" and args[0] == "list":
    if args[1] == "local-lvm":
        out([{"volid": "local-lvm:" + volume} for volume in state["pool_volumes"]])
    out([])
if name == "lvs":
    out("%d 10.00" % (320 * 1024 ** 3))
if name == "pvs":
    out({"report": [{"pv": state["pvs"]}]})
if name == "findmnt":
    out(state["findmnt"])
if name == "lsblk":
    out({"blockdevices": state["blockdevices"]})
if name == "smartctl":
    print(json.dumps(state["smart"][args[-1]]))
    sys.exit(state["smart_status"])
sys.stderr.write("stand-in has no answer for %s %s\n" % (name, " ".join(args)))
sys.exit(2)
'''


def qemu(vmid, name, node, status="running", mib=24576):
    return {"type": "qemu", "vmid": vmid, "name": name, "node": node, "status": status, "maxmem": mib * MIB}


def healthy():
    """The cluster on the day of the move: k8s-main on pve-next with the shared CPU type and room on pve-node-2."""
    return {
        "quorate": True,
        "flags": FLAGS,
        "memory_total": 126456 * MIB,
        "guests": [qemu(120144, "k8s-main", "pve-next"), qemu(30100, "firstmate", "pve-next", mib=49152),
                   qemu(30000, "windows-dev", "pve-next", mib=32768),
                   qemu(90001, "k8s-template", "pve-node-2", "stopped", 4096)],
        "configs": {
            "120144": ["name: k8s-main", "cpu: x86-64-v3", "sshkeys: ssh-ed25519%20AAAAsecretish%20someone",
                       "description: not for output", "net0: virtio=BC:24:11:00:00:01,bridge=vmbr0",
                       "net1: virtio=02:00:00:20:00:02,bridge=vmbr1",
                       "scsi0: local-lvm:vm-120144-disk-0,discard=on,size=320G",
                       "ide2: local-lvm:vm-120144-cloudinit,media=cdrom"],
            "90001": ["name: k8s-template", "scsi0: local-lvm:base-90001-disk-0,size=32G", "ide2: none,media=cdrom"],
        },
        # The port is the container's own loopback, the one interface with a carrier to read.
        "bridges": {"vmbr0": "lo", "vmbr1": "lo"},
        "pool_volumes": ["vm-120144-disk-0", "vm-120144-cloudinit"],
        "pool_avail": 900 * GIB,
        "snippet": {"pve-next": SNIPPET, "pve-node-2": SNIPPET},
        "storages": [{"storage": "local", "type": "dir", "path": "/var/lib/vz"},
                     {"storage": "local-lvm", "type": "lvmthin", "vgname": "pve"},
                     {"storage": "pbs-nas", "type": "pbs"}],
        "pvs": [{"pv_name": "/dev/nvme0n1p3", "vg_name": "pve"}],
        "findmnt": "/dev/mapper/pve-root",
        "blockdevices": [
            {"path": "/dev/sda", "type": "disk"},
            {"path": "/dev/nvme0n1", "type": "disk", "children": [
                {"path": "/dev/nvme0n1p3", "type": "part", "children": [
                    {"path": "/dev/mapper/pve-root", "type": "lvm"}]}]},
        ],
        # The shapes `smartctl -j -i -H -A` of smartmontools 7 prints for an NVMe and a SATA drive.
        "smart": {
            "/dev/nvme0n1": {"model_name": "Samsung SSD 980 PRO 1TB", "serial_number": "S5P2NG0R000001",
                             "smart_status": {"passed": True}, "power_on_time": {"hours": 21034},
                             "nvme_smart_health_information_log": {"percentage_used": 37, "available_spare": 100,
                                                                   "media_errors": 0, "critical_warning": 0}},
            "/dev/sda": {"model_name": "CT500MX500SSD1", "serial_number": "2105E4F00001",
                         "smart_status": {"passed": True}, "power_on_time": {"hours": 8000},
                         "ata_smart_attributes": {"table": [
                             {"name": "Percent_Lifetime_Remain", "value": 92, "raw": {"value": 8}},
                             {"name": "Temperature_Celsius", "value": 70, "raw": {"value": 30}}]}},
        },
        "smart_status": 4,
    }


def setUpModule():
    node_bin = FIXTURE / "node-bin"
    node_bin.mkdir(parents=True)
    Path("/run/sshd").mkdir(exist_ok=True)
    for name in ("findmnt", "lsblk", "lvs", "pct", "pvecm", "pvesh", "pvesm", "pvs", "qm", "sha256sum", "smartctl"):
        (node_bin / name).write_text(NODE_COMMAND)
        (node_bin / name).chmod(0o755)
    # Every command a node is asked to run, as its sshd got it, then run as asked.
    logged = FIXTURE / "logged"
    logged.write_text('#!/bin/sh\nprintf "%s\\n" "$SSH_ORIGINAL_COMMAND" >> /fixture/sshd-commands.log\n'
                      'exec sh -c "$SSH_ORIGINAL_COMMAND"\n')
    logged.chmod(0o755)
    for key in ("job", "host"):
        subprocess.run(["ssh-keygen", "-q", "-t", "ed25519", "-N", "", "-f", str(FIXTURE / key)], check=True)
    Path("/root/.ssh").mkdir(mode=0o700, exist_ok=True)
    shutil.copy(FIXTURE / "job.pub", "/root/.ssh/authorized_keys")
    os.chmod("/root/.ssh/authorized_keys", 0o600)
    for node, address in HOSTS.items():
        subprocess.run(["/usr/sbin/sshd", "-f", "/dev/null", "-h", str(FIXTURE / "host"), "-o",
                        "ListenAddress=" + address, "-o", "PidFile=none", "-o",
                        "ForceCommand=" + str(logged), "-o",
                        "SetEnv=STAND_IN_NODE=%s PATH=%s:/usr/bin:/bin" % (node, node_bin)], check=True)


class ReadJobs(unittest.TestCase):
    def setUp(self):
        for log in ("calls.log", "sshd-commands.log"):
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
        host_key = " ".join((FIXTURE / "host.pub").read_text().split()[:2])
        for node, address in HOSTS.items():
            prefix = "HOME_OPS_" + READS.NODES[node]
            known = home / (node + "_known_hosts")
            known.write_text("%s %s\n" % (address, host_key))
            self.env[prefix + "_HOST"] = address
            self.env[prefix + "_KNOWN_HOSTS"] = str(known)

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

    def assertOnlyReads(self):
        # What the sshds were asked to run, so a module Ansible sent or a command around run_on would show.
        sent = (FIXTURE / "sshd-commands.log").read_text().splitlines()
        self.assertTrue(sent, "no command reached a node")
        for line in sent:
            self.assertEqual(READS.read_command(shlex.split(line)), line)

    def after_move(self, state):
        state["guests"][0]["node"] = "pve-node-2"

    def test_move_plan_passes_on_a_cluster_ready_to_move(self):
        status, output = self.job("move-plan")
        self.assertEqual(status, 0, output)
        self.assertIn("PASS  the move can run", output)
        self.assertIn("Route: online, the VM keeps running", output)
        self.assertOnlyReads()
        # The hop to pve-node-2 is the job's own sign-in, not a command pve-next runs.
        self.assertIn(["pve-node-2", "sha256sum", "/var/lib/vz/snippets/k8s-main-user.yaml"], self.calls())
        self.assertNotIn("ssh", [words[1] for words in self.calls()])

    def test_move_plan_fails_where_the_move_would_refuse(self):
        cases = {
            "The cluster is not quorate": lambda s: s.update(quorate=False),
            "is missing or differs from": lambda s: s["snippet"].update({"pve-node-2": "0" * 64}),
            "is missing on pve-next": lambda s: s["snippet"].update({"pve-next": None}),
            "has no link on pve-node-2": lambda s: s.update(bridges={"vmbr0": "lo", "vmbr1": "enp9s0"}),
            "and no other disk there": lambda s: s.update(pool_volumes=["vm-120144-disk-0", "vm-120144-disk-1"]),
        }
        for said, change in cases.items():
            with self.subTest(said):
                status, output = self.job("move-plan", change)
                self.assertEqual(status, 1, output)
                self.assertIn(said, output)
                self.assertIn("FAIL  the move cannot run", output)
        self.assertOnlyReads()

    def test_a_node_with_another_host_key_runs_nothing(self):
        other = " ".join((FIXTURE / "job.pub").read_text().split()[:2])
        Path(self.env["HOME_OPS_PVE_NODE_2_KNOWN_HOSTS"]).write_text("127.0.0.3 %s\n" % other)
        status, output = self.job("drive")
        self.assertEqual((status, self.calls()), (1, []), output)

    def test_moved_passes_only_with_the_vm_running_on_the_target(self):
        status, output = self.job("moved", self.after_move)
        self.assertEqual(status, 0, output)
        self.assertNotIn("FAIL", output)
        self.assertOnlyReads()
        self.assertEqual({node for node, *_ in self.calls()}, {"pve-node-2"})
        cases = {
            "still on pve-next": lambda s: None,
            "stopped": lambda s: (self.after_move(s), s["guests"][0].update(status="stopped")),
            "the host CPU type": lambda s: (self.after_move(s), s["configs"]["120144"].remove("cpu: x86-64-v3")),
            "a port with no link": lambda s: (self.after_move(s), s.update(bridges={"vmbr0": "enp9s0"})),
            "a bridge of two ports": lambda s: (self.after_move(s), s.update(bridges={"vmbr0": "lo enp9s0"})),
        }
        for what, change in cases.items():
            with self.subTest(what):
                status, output = self.job("moved", change)
                self.assertEqual(status, 1, output)

    def test_drive_reports_each_drive_and_the_guests_on_it(self):
        status, output = self.job("drive", self.after_move)
        self.assertEqual(status, 0, output)
        nvme = output[output.index("pve-node-2 /dev/nvme0n1"):]
        sata = output[output.index("pve-node-2 /dev/sda"):output.index("pve-node-2 /dev/nvme0n1")]
        for said in ("model: Samsung SSD 980 PRO 1TB", "serial: S5P2NG0R000001", "powered on, hours: 21034",
                     "health: passed", "NVMe wear used, percent: 37", "NVMe media errors: 0",
                     "storages on it: local, local-lvm", "qemu 120144 (k8s-main, running): scsi0: local-lvm",
                     "qemu 90001 (k8s-template, stopped): scsi0: local-lvm"):
            self.assertIn(said, nvme)
        for said in ("serial: 2105E4F00001", "Percent_Lifetime_Remain: value 92, raw 8", "guest disks on it: none"):
            self.assertIn(said, sata)
        # Only disk lines of a guest's configuration reach the output.
        for kept in ("sshkeys", "secretish", "not for output", "net0"):
            self.assertNotIn(kept, output)
        self.assertOnlyReads()

    def test_drive_fails_when_a_fact_or_a_guest_disk_cannot_be_read(self):
        cases = {
            "/dev/sda: serial was not read": lambda s: s["smart"]["/dev/sda"].pop("serial_number"),
            "/dev/nvme0n1: health was not read": lambda s: s["smart"]["/dev/nvme0n1"].pop("smart_status"),
            "the drive of qemu 120144": lambda s: (self.after_move(s), s["storages"].pop(1)),
        }
        for said, change in cases.items():
            with self.subTest(said):
                status, output = self.job("drive", change)
                self.assertEqual(status, 1, output)
                self.assertIn(said, output)

    def test_memory_guard_stops_as_provision_does_at_the_limit(self):
        # Running beside firstmate: k8s-main 24576 and windows-dev 32768 MiB. With firstmate's 49152 MiB and the
        # 8192 MiB kept for the host that is 114688 MiB.
        for total, status in ((114688, 0), (114687, 1)):
            with self.subTest(total=total):
                code, output = self.job("memory-guard", lambda s: s.update(memory_total=total * MIB))
                self.assertEqual(code, status, output)
                self.assertIn("Total 114688 MiB", output)
        self.assertOnlyReads()

    def test_a_play_that_asks_for_a_change_reaches_no_node(self):
        (FIXTURE / "state.json").write_text(json.dumps(healthy()))
        for words in (["as", "pve-next", "qm", "shutdown", "120144"],
                      ["as", "pve-next", "vzdump", "120144"],
                      ["as-ssh", "-o", "BatchMode=yes", "root@pve-node-2", "rm", "-rf", "/var/lib/vz"],
                      # A read, so only the check of the hop itself refuses it.
                      ["as-ssh", "-o", "BatchMode=yes", "root@pve-next", "date", "+%s"]):
            with self.subTest(words=words):
                done = subprocess.run(["/usr/bin/python3", "-I", SCRIPT, *words], env=self.env, capture_output=True,
                                      text=True, timeout=60)
                self.assertEqual(done.returncode, 126, done.stdout + done.stderr)
                self.assertIn("REFUSED", done.stderr)
        self.assertEqual(self.calls(), [])


class OnlyReads(unittest.TestCase):
    """Rule: a node is sent only a command that reads, whatever the words are."""

    # Forms of these programs, from their manuals, that change a node.
    CHANGING = {"qm": {"set", "start", "stop", "shutdown", "reboot", "migrate", "destroy", "create", "resize", "unlock"},
                "pct": {"set", "start", "stop", "shutdown", "destroy", "create", "resize", "exec"},
                "pvesh": {"create", "set", "delete"},
                "pvesm": {"set", "add", "remove", "free", "alloc", "prune-backups"},
                "pvecm": {"add", "delnode", "expected", "updatecerts"}}
    SEED = 1145
    CASES = 20000

    def words(self, random_):
        programs = [*READS.READS, "vzdump", "lvremove", "rm", "sh", "ssh", "systemctl", "tee", "zfs", "apt-get"]
        arguments = ["get", "config", "list", "status", "/nodes/pve-next", "/cluster/resources", "120144", "+%s",
                     "--output-format", "json", "--vmid", "local-lvm", "--type", "vm", "-j", "-i", "-H", "-A",
                     "-t", "-s", "-S", "long", "off", "/dev/nvme0n1", "-J", "-o", "PATH,TYPE", "--noheadings",
                     "--set", "--delete", "/sys/class/net/eno1/carrier", "/etc/passwd", "/var/lib/vz/snippets/a.yaml",
                     ";", "&&", "|", ">", "$(reboot)", "`reboot`", "a b", "\n", "rm", "-rf", "/",
                     *sorted(set().union(*self.CHANGING.values()))]
        return [random_.choice(programs)] + [random_.choice(arguments) for _ in range(random_.randint(0, 7))]

    def test_no_words_that_change_a_node_or_reach_its_shell_are_sent(self):
        random_ = random.Random(self.SEED)
        real = [["qm", "config", "120144"], ["pvesh", "get", "/storage", "--output-format", "json"],
                ["smartctl", "-j", "-i", "-H", "-A", "/dev/nvme0n1"], ["date", "+%s"], ["pvecm", "status"]]
        sent = 0
        for case in range(self.CASES):
            if case % 2:
                words = self.words(random_)
            else:
                # A real read with words changed, added or dropped, so cases come close to what is sent.
                words = list(random_.choice(real))
                for _ in range(random_.randint(0, 2)):
                    at = random_.randrange(len(words) + 1)
                    words[at:at + random_.randint(0, 1)] = self.words(random_)[1:2]
            try:
                line = READS.read_command(words)
            except READS.Refused:
                continue
            sent += 1
            with self.subTest(words=words):
                program, arguments = words[0], words[1:]
                self.assertIn(program, ("cat", "date", "findmnt", "lsblk", "lvs", "pct", "pvecm", "pvesh", "pvesm",
                                        "pvs", "qm", "sha256sum", "smartctl"))
                if program in self.CHANGING:
                    self.assertNotIn(arguments[0], self.CHANGING[program])
                if program == "smartctl":
                    self.assertFalse({"-t", "-s", "-S", "--set"} & set(arguments))
                if program == "date":
                    self.assertEqual(arguments, ["+%s"])
                for mark in ";&|<>$`\n()":
                    self.assertNotIn(mark, line.replace("'", ""))
        # Enough of the cases were reads for the assertions to have looked at something.
        self.assertGreater(sent, 500)


if __name__ == "__main__":
    unittest.main()
