"""Runs src/provision/resize-disk.yml with ansible-playbook against a stand-in Proxmox host and guest.

Intent, from the request for this play: a one-time resize of the VM that exists, which checks that it
has the right VM and disk, only ever grows, changes nothing when a check fails and is safe to run again.
From the review of it: it never goes on, nor starts again, while a command of a run that was cut off still
changes the guest, and two runs that both passed the checks never change the guest at the same time.
A decision on that review: a run that finishes a cut-short one keeps the pool's reserve too.

Each case is one host of a single ansible-playbook run, with its own stand-in commands (`qm`, `pvesh`,
`pvesm`, `lvs`, `hostname`) that read and change that case's state file: the sizes of the volume, the
guest's disk, its partition and its filesystem. The outputs have the shape of real ones, read on a
Proxmox VE 9 host with an Ubuntu 24.04 guest. Needs `ansible-playbook` (skipped without it).
"""

import json
import os
import pathlib
import re
import shutil
import subprocess
import sys
import tempfile
import time
import unittest

import leftovers

leftovers.begin()

APP = pathlib.Path(__file__).resolve().parent.parent
PLAYBOOK = APP / "src" / "provision" / "resize-disk.yml"
STAND_IN = APP / "tests" / "fixtures" / "stand_in_proxmox.py"
ANSIBLE = shutil.which("ansible-playbook")

GIB = 1024**3
SECTOR = 512
# The live VM's layout: / starts behind the BIOS, EFI and /boot partitions, and the last 33 sectors
# of the disk hold the second partition table.
ROOT_START = 2099200
TAIL_SECTORS = 33


def root_bytes(disk_gib):
    """How large the root partition is when it fills a disk of disk_gib."""
    return disk_gib * GIB - (ROOT_START + TAIL_SECTORS) * SECTOR


def state(volume=500, disk=None, partition=None, filesystem=None):
    """A host and guest whose layers have these sizes in GiB, each as large as the one below it by default."""
    disk = disk or volume
    partition = partition or disk
    filesystem = filesystem or partition
    return {
        "node": "pve-next",
        "vm": {"name": "firstmate", "status": "running"},
        "config": {"scsi0": "local-lvm:vm-30100-disk-0,discard=on,size=500G", "digest": "6f1e"},
        "volume_bytes": volume * GIB,
        "written_gib": 451.85,
        "pool_free_gib": 923,
        "backup_ages_hours": [23, 47],
        "guest": {
            "name": "firstmate",
            "disk_bytes": disk * GIB,
            "root_bytes": root_bytes(partition),
            "filesystem_blocks": root_bytes(filesystem) // 4096,
            "errors": 0,
            "root": {},
            "disk": {},
        },
    }


def put(*path_and_value):
    *path, value = path_and_value

    def change(case):
        for key in path[:-1]:
            case = case[key]
        case[path[-1]] = value

    return change


# Where the VM can be when the play starts: before the resize, where a run cut short leaves it, and after it.
STATES = {
    "not-grown": lambda: state(500),
    "volume-and-disk-grown": lambda: state(1024, partition=500),
    "grown": lambda: state(1024),
}

# What must stop every run, whatever the size: this is not the VM or the disk the play is for.
WRONG_TARGET = {
    "other-host": (put("node", "pve-node-2"), "This host is pve-node-2, not pve-next"),
    "no-vm": (put("vm", None), "Guest 30100 must be the VM firstmate"),
    "other-vm-name": (put("vm", "name", "windows-dev"), "Guest 30100 must be the VM firstmate"),
    "template": (put("vm", "template", 1), "Guest 30100 must be the VM firstmate"),
    "stopped": (put("vm", "status", "stopped"), "Guest 30100 must be the VM firstmate"),
    "locked": (put("vm", "lock", "backup"), "Guest 30100 must be the VM firstmate"),
    "disk-elsewhere": (put("config", "scsi0", "tank:vm-30100-disk-0,size=500G"), "must be its own volume on local-lvm"),
    "disk-of-another-vm": (put("config", "scsi0", "local-lvm:vm-30000-disk-0,size=500G"), "must be its own volume on local-lvm"),
    "no-disk": (put("config", {"digest": "6f1e"}), "must be its own volume on local-lvm"),
    "silent-guest": (put("guest", "silent", True), "The QEMU guest agent of firstmate did not say"),
    "other-guest-name": (put("guest", "name", "k8s-main"), "does not call itself firstmate"),
    "root-on-another-disk": (put("guest", "disk", {"serial": "drive-scsi1"}), "must be ext4 on the last partition"),
    "root-not-ext4": (put("guest", "root", {"fstype": "xfs"}), "must be ext4 on the last partition"),
    "root-on-lvm": (put("guest", "root", {"pkname": None}), "must be ext4 on the last partition"),
    "mbr": (put("guest", "disk", {"pttype": "dos"}), "must be ext4 on the last partition"),
    "root-not-last": (put("guest", "root", {"start": 4096}), "must be ext4 on the last partition"),
}

# What must stop a run that would change something.
UNSAFE = {
    "old-backup": (put("backup_ages_hours", [27, 51]), "holds no finished backup of firstmate from the last 26 hours"),
    "no-backup": (put("backup_ages_hours", []), "holds no finished backup of firstmate from the last 26 hours"),
    "unfinished-backup": (put("unfinished_backup", True), "holds no finished backup of firstmate from the last 26 hours"),
    "backups-unreadable": (put("backup_ages_hours", None), "holds no finished backup of firstmate from the last 26 hours"),
    "filesystem-errors": (put("guest", "errors", 3), "root filesystem has recorded errors"),
    "growpart-missing": (put("guest", "growpart", "missing"), "growpart cannot work on the guest's disk"),
    "earlier-growpart-running": (put("guest", "running", ["growpart"]), "An earlier resize still runs in the guest"),
    "earlier-resize2fs-running": (put("guest", "running", ["resize2fs"]), "An earlier resize still runs in the guest"),
    "pool-too-full": (put("pool_free_gib", 722.19), "local-lvm has 722.19 GiB free"),
}

# What must stop no run: the disk is slow, so what changes the guest takes longer than any limited wait.
SLOW_GUEST = {"slow-guest": (put("guest", "slow", True), None)}


# The changes each state still needs, in order.
GROW_PARTITION = ["growpart /dev/sda 1", "resize2fs /dev/sda1"]
STEPS_LEFT = {
    "not-grown": ["qm disk resize 30100 scsi0 1024G --digest 6f1e", *GROW_PARTITION],
    "volume-and-disk-grown": GROW_PARTITION,
    "grown": [],
}


def sizes(case):
    """The four layers as the resize must leave them or find them."""
    guest = case["guest"]
    return (case["volume_bytes"], guest["disk_bytes"], guest["root_bytes"], guest["filesystem_blocks"])


FULL = sizes(state(1024))


def names(case, runs):
    """The hosts that run the play on this case's VM."""
    return [case, *(f"{case}-run-{run}" for run in range(2, runs + 1))]


class Outcome:
    def __init__(self, before, after, calls, text, recap):
        self.before, self.after, self.calls, self.text = before, after, calls, text
        self.succeeded = "failed=0" in recap and "unreachable=0" in recap
        self.ansible_changed = int(re.search(r"changed=(\d+)", recap)[1])

    def writes(self):
        """The commands that change the VM, as the stand-ins recorded them."""
        return [call for call in self.calls if call["changes"]]


@unittest.skipUnless(ANSIBLE, "ansible-playbook is not installed")
class ResizeDiskTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = pathlib.Path(directory.name)

    def run_play(self, cases, declared=None, runs=1):
        """Runs the play once with every case as a host of its own. Returns each case's Outcome.

        With runs=2 every case is the VM of two hosts, and an Outcome for each. Ansible ends a task on all
        hosts before it starts the next, so both pass every check before either changes anything.
        """
        hosts = {}
        for name, case in cases.items():
            folder = self.root / name
            if not folder.exists():
                (folder / "bin").mkdir(parents=True)
                for command in ("qm", "pvesh", "pvesm", "lvs", "hostname"):
                    (folder / "bin" / command).symlink_to(STAND_IN)
                # Ansible starts every module with the host's interpreter, so this is what gives
                # each host commands of its own.
                interpreter = folder / "python"
                interpreter.write_text(
                    f'#!/bin/sh\nPATH="{folder}/bin:$PATH" STAND_IN_FOLDER="{folder}" exec "{sys.executable}" "$@"\n'
                )
                interpreter.chmod(0o755)
            (folder / "state.json").write_text(json.dumps(case))
            (folder / "calls.jsonl").write_text("")
            hosts |= dict.fromkeys(names(name, runs), {
                "ansible_connection": "local",
                "ansible_become": False,
                "ansible_python_interpreter": str(folder / "python"),
                "pve_node": "pve-next",
                "vm_id": "30100",
                "vm_name": "firstmate",
                "disk_storage": "local-lvm",
                "disk_gib": (declared or {}).get(name, 1024),
                "pool_reserve_gib": 150,
            })
        inventory = self.root / "inventory.json"
        inventory.write_text(json.dumps({"all": {"hosts": hosts}}))
        result = subprocess.run(
            [ANSIBLE, "--inventory", str(inventory), "--forks", "4", str(PLAYBOOK)],
            env=dict(
                os.environ,
                ANSIBLE_LOCAL_TEMP=str(self.root / "tmp"),
                ANSIBLE_HOME=str(self.root / "home"),
                ANSIBLE_NOCOLOR="1",
                ANSIBLE_PIPELINING="1",
            ),
            capture_output=True, text=True, stdin=subprocess.DEVNULL)
        output = result.stdout + result.stderr
        recaps = dict(re.findall(r"^(\S+)\s+: (ok=.*)$", result.stdout, re.M))
        self.assertEqual(set(recaps), set(hosts), output[-3000:])
        outcomes = {}
        for host, name, case in ((host, name, case) for name, case in cases.items() for host in names(name, runs)):
            folder = self.root / name
            text = "\n".join(line for line in output.splitlines() if f"[{host}]" in line)
            text += "".join(re.findall(rf"\[{re.escape(host)}\][^\n]*=> {{\n.*?\n}}", output, re.S))
            outcomes[host] = Outcome(
                json.loads(json.dumps(case)),
                json.loads((folder / "state.json").read_text()),
                [json.loads(line) for line in (folder / "calls.jsonl").read_text().splitlines()],
                text,
                recaps[host],
            )
        return outcomes

    def assert_stopped_untouched(self, name, outcome, reason):
        self.assertFalse(outcome.succeeded, f"{name} did not stop")
        self.assertEqual(outcome.writes(), [], name)
        self.assertEqual(outcome.after, outcome.before, name)
        self.assertEqual(outcome.ansible_changed, 0, name)
        self.assertIn(reason, outcome.text, name)
        self.assertIn("Nothing was changed.", outcome.text, name)

    def assert_grown(self, name, outcome):
        self.assertTrue(outcome.succeeded, f"{name}: {outcome.text}")
        self.assertEqual(sizes(outcome.after), FULL, name)
        self.assertIn("no restart is needed", outcome.text, name)

    def check_state(self, where, what_can_fail):
        """A VM in this state with nothing wrong, and with each of these things wrong on its own."""
        cases = {}
        for what, (change, _) in what_can_fail.items():
            cases[what] = STATES[where]()
            change(cases[what])
        outcomes = self.run_play({"nothing-wrong": STATES[where](), **cases})
        for what, outcome in outcomes.items():
            with self.subTest(what):
                reason = dict(what_can_fail).get(what, (None, None))[1]
                if reason:
                    self.assert_stopped_untouched(what, outcome, reason)
                    continue
                self.assert_grown(what, outcome)
                self.assertEqual([call["command"] for call in outcome.writes()], STEPS_LEFT[where])
                self.assertEqual(outcome.ansible_changed, len(STEPS_LEFT[where]))

    def test_grows_a_disk_that_was_never_grown_or_stops_untouched(self):
        self.check_state("not-grown", {**WRONG_TARGET, **UNSAFE, **SLOW_GUEST})

    def test_finishes_a_run_that_stopped_halfway_or_stops_untouched(self):
        self.check_state("volume-and-disk-grown", {**WRONG_TARGET, **UNSAFE, **SLOW_GUEST})

    def test_changes_nothing_on_a_disk_that_has_its_size(self):
        # With nothing left to change, nothing that makes a change unsafe is a reason to stop.
        def everything_unsafe(case):
            for what in ("no-backup", "filesystem-errors", "growpart-missing", "pool-too-full"):
                UNSAFE[what][0](case)

        self.check_state("grown", {**WRONG_TARGET, "everything-unsafe": (everything_unsafe, None)})

    def test_only_ever_grows_and_keeps_its_limits(self):
        # Sizes around the declared 500 or 1024 GiB, the two far apart too, and both sides of the two limits:
        # 150 GiB kept free in the pool, and a backup of the last 26 hours.
        cases, declared, grows = {}, {}, {}
        for wanted, sizes_before in ((500, (499, 500, 501, 1024)), (1024, (1023, 1025, 2048))):
            for has in sizes_before:
                name = f"has-{has}-declared-{wanted}"
                cases[name], declared[name], grows[name] = state(has), wanted, has <= wanted
        # lvs rounds the written part to 0.01%, so the play counts 0.01% less. Of the 451.85 GiB written that is
        # 90.36% of 500 GiB: 572.200 GiB of the new disk are left to write, and 722.200 GiB must be free. On the
        # grown disk it is 44.12% of 1024 GiB: 572.211 GiB are left, and 722.211 GiB must be free.
        for name, before, change, allowed in (
            ("pool-keeps-150", state(500), put("pool_free_gib", 722.21), True),
            ("pool-keeps-less-than-150", state(500), put("pool_free_gib", 722.19), False),
            ("partition-left-pool-keeps-150", state(1024, partition=500), put("pool_free_gib", 722.22), True),
            ("partition-left-pool-keeps-less-than-150", state(1024, partition=500), put("pool_free_gib", 722.20), False),
            ("filesystem-left-pool-keeps-150", state(1024, filesystem=500), put("pool_free_gib", 722.22), True),
            ("filesystem-left-pool-keeps-less-than-150", state(1024, filesystem=500), put("pool_free_gib", 722.20), False),
            ("backup-under-26-hours", state(500), put("backup_ages_hours", [25.9]), True),
            ("backup-over-26-hours", state(500), put("backup_ages_hours", [26.1]), False),
        ):
            cases[name], grows[name] = before, allowed
            change(cases[name])
        for name, outcome in self.run_play(cases, declared).items():
            with self.subTest(name):
                self.assertEqual(outcome.succeeded, grows[name], outcome.text)
                self.assertGreaterEqual(outcome.after["volume_bytes"], outcome.before["volume_bytes"])
                if grows[name]:
                    self.assertEqual(sizes(outcome.after), sizes(state(declared.get(name, 1024))))
                else:
                    self.assertEqual(outcome.writes(), [])
                    self.assertEqual(outcome.after, outcome.before)

    def test_two_runs_that_both_passed_the_checks_never_change_the_guest_at_once(self):
        cases, steps = {}, {"growpart": GROW_PARTITION, "resize2fs": GROW_PARTITION[1:]}
        for command, layers in (("growpart", {"partition": 500}), ("resize2fs", {"filesystem": 500})):
            cases[command] = state(1024, **layers)
            cases[command]["guest"]["two_runs_meet_at"] = command
        outcomes = self.run_play(cases, runs=2)
        for command in cases:
            with self.subTest(command):
                goes_on, stops = sorted((outcomes[name] for name in names(command, 2)), key=lambda o: not o.succeeded)
                self.assertFalse(stops.succeeded)
                self.assertIn(f"{command} failed", stops.text)
                self.assertIn('"exitcode": 75', stops.text.replace("\\", ""))
                self.assertIn("Run this again: it goes on from here.", stops.text)
                self.assertEqual((stops.ansible_changed, goes_on.ansible_changed), (0, len(steps[command])))
                self.assert_grown(command, goes_on)
                self.assertEqual([call["command"] for call in goes_on.writes()], steps[command])

    def test_a_run_cut_short_says_what_is_left_and_the_next_run_finishes(self):
        faults = {
            "guest-misses-the-new-size": (put("guest", "needs_restart", True), "This VM needs a restart"),
            "growpart-fails": (put("guest", "growpart", "fails"), "FAILED: failed to resize"),
            "resize2fs-fails": (put("guest", "resize2fs", "fails"), "Permission denied to resize filesystem"),
            "resize2fs-ends-well-and-grows-nothing": (put("guest", "resize2fs", "sees-the-old-partition"), "Nothing to do!"),
            "growpart-out-of-sight": (put("guest", "agent_lost_during", "growpart"), "growpart failed, or did not say that it ended"),
            "resize2fs-out-of-sight": (put("guest", "agent_lost_during", "resize2fs"), "resize2fs failed, or did not say that it ended"),
        }
        cases = {}
        for name, (change, _) in faults.items():
            cases[name] = state(500)
            change(cases[name])
        cut_short = self.run_play(cases)
        for name, outcome in cut_short.items():
            with self.subTest(name):
                self.assertFalse(outcome.succeeded)
                self.assertIn(faults[name][1], outcome.text)
                self.assertIn("Run this again: it goes on from here.", outcome.text)
                self.assertNotIn("Nothing was changed.", outcome.text)
                if name.startswith("growpart"):
                    self.assertNotIn("resize2fs", " ".join(call["command"] for call in outcome.writes()))

        still_running = {name: outcome.after for name, outcome in cut_short.items() if name.endswith("out-of-sight")}
        self.assertEqual(len(still_running), 2)
        for name, outcome in self.run_play(still_running).items():
            with self.subTest(name + ", run again while it runs"):
                self.assert_stopped_untouched(name, outcome, "An earlier resize still runs in the guest")

        cleared = {}
        for name, outcome in cut_short.items():
            cleared[name] = outcome.after
            for fault in ("needs_restart", "growpart", "resize2fs", "agent_lost_during", "running"):
                cleared[name]["guest"].pop(fault, None)
        for name, outcome in self.run_play(cleared).items():
            with self.subTest(name + ", run again"):
                self.assert_grown(name, outcome)
                self.assertNotIn("qm disk resize", " ".join(call["command"] for call in outcome.writes()))
