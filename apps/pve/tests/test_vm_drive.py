"""HOO-1558: "The storage for the new drive is a setting both Proxmox nodes share ... prepare the one exact command",
"chosen in a way that cannot hit the Sabrent or any drive that holds data".

Runs vm-drive.yml with ansible-playbook on this computer. Proxmox's commands are stand-ins that answer from a state file.
Their create does what Proxmox's own does (PVE/API2/Disks/LVMThin.pm): it adds the storage for the one node."""

import json
import os
import pathlib
import subprocess
import tempfile
import unittest
from concurrent.futures import ThreadPoolExecutor

import leftovers
from needs_ansible import ANSIBLE, needs_ansible

leftovers.begin()

PLAY = pathlib.Path(__file__).resolve().parent.parent / "src" / "deploy" / "vm-drive.yml"
NEW, MODEL = "/dev/nvme0n1", "WD_BLACK SN850X 2000GB"
CREATE = ["pvesh", "create", "/nodes/node-b/disks/lvmthin", "--device", NEW, "--name", "nvme-vm", "--add_storage", "1"]
MADE = {"storage": "nvme-vm", "type": "lvmthin", "vgname": "nvme-vm", "thinpool": "nvme-vm", "nodes": "node-b",
        "content": "rootdir,images"}

STAND_IN = """#!/usr/bin/env python3
import json, os, sys
root = os.environ["STAND_IN"]
state = json.load(open(root + "/state.json"))
words = [os.path.basename(sys.argv[0]), *sys.argv[1:]]
with open(root + "/calls", "a") as calls:
    calls.write(json.dumps(words) + "\\n")
if words[:2] == ["pvesh", "create"]:
    if state["create_fails"]:
        sys.exit("device is already in use")
    state["storages"].append(state["made"])
    json.dump(state, open(root + "/state.json", "w"))
elif words[0] == "lsblk":
    print(json.dumps({"blockdevices": state["drives"]}))
elif words[0] == "pvesm":
    print("Name Type Status Total Used Available %")
    print("nvme-vm lvmthin %s 1900000000 0 1900000000 0.00%%" % state["pool"])
elif words[2] == "/cluster/status":
    print(json.dumps([{"type": "cluster", "name": "home"}, {"type": "node", "name": "pve-next", "local": 0},
                      {"type": "node", "name": state["name"], "local": 1}]))
elif words[2] == "/storage":
    print(json.dumps(state["storages"]))
else:
    print(json.dumps(next(one for one in state["storages"] if one["storage"] == words[2].split("/")[2])))
"""


@needs_ansible
class VmDriveTest(unittest.TestCase):
    def play(self, change=lambda state: None, apply=True):
        """Whether the play passed, what it said and the calls that change something."""
        part = {"path": "/dev/nvme1n1p3", "type": "part", "model": None, "fstype": "LVM2_member", "pttype": "gpt"}
        # As lsblk shows them once the new drive took the name the first one had.
        state = {"name": "node-b", "create_fails": False, "made": dict(MADE), "pool": "active",
                 "drives": [{"path": NEW, "type": "disk", "model": MODEL, "fstype": None, "pttype": None},
                            {"path": "/dev/nvme1n1", "type": "disk", "model": "Sabrent Rocket 4.0 Plus", "fstype": None,
                             "pttype": "gpt", "children": [part]},
                            {"path": "/dev/sr0", "type": "rom", "model": None, "fstype": None, "pttype": None}],
                 "storages": [{"storage": "local", "type": "dir", "path": "/var/lib/vz"},
                              {"storage": "local-lvm", "type": "lvmthin", "vgname": "pve", "thinpool": "data"}]}
        change(state)
        with tempfile.TemporaryDirectory() as folder:
            root = pathlib.Path(folder)
            (root / "state.json").write_text(json.dumps(state))
            for name in ("pvesh", "pvesm", "lsblk"):
                (root / name).write_text(STAND_IN)
                (root / name).chmod(0o755)
            done = subprocess.run(
                [ANSIBLE, "-i", "localhost,", "-e", json.dumps({
                    "ansible_connection": "local", "ansible_remote_tmp": folder + "/remote", "pve_node_name": "node-b",
                    "vm_drive_apply": apply}), str(PLAY)],
                env=dict(os.environ, PATH=folder + os.pathsep + os.environ["PATH"], STAND_IN=folder,
                         ANSIBLE_HOME=folder + "/home", ANSIBLE_LOCAL_TEMP=folder + "/tmp", ANSIBLE_NOCOLOR="1"),
                capture_output=True, text=True)
            calls = [json.loads(line) for line in (root / "calls").read_text().splitlines()]
        reads = ("get", "status", "-J")
        return done.returncode == 0, done.stdout + done.stderr, [words for words in calls if words[1] not in reads]

    def play_each(self, changes):
        with ThreadPoolExecutor(4) as pool:
            return list(pool.map(self.play, changes))

    def test_the_new_drive_alone_gets_the_storage(self):
        passed, said, changes = self.play()
        self.assertTrue(passed, said)
        self.assertEqual(changes, [CREATE])
        self.assertIn("PASS  nvme-vm is an active thin pool", said)

    def test_without_the_setting_it_only_says_what_it_would_make(self):
        passed, said, changes = self.play(apply=False)
        self.assertTrue(passed, said)
        self.assertEqual(changes, [])
        self.assertIn("Would make the storage nvme-vm on the whole of " + NEW, said)

    def test_a_second_run_makes_nothing(self):
        def made(state):
            state["storages"].append(MADE)
            state["drives"][0]["children"] = [{"path": "/dev/mapper/nvme--vm-nvme--vm", "type": "lvm", "model": None}]

        passed, said, changes = self.play(made)
        self.assertTrue(passed, said)
        self.assertEqual(changes, [])

    def test_no_other_drive_and_no_other_machine_gets_it(self):
        def first(**facts):
            return lambda state: state["drives"][0].update(facts)

        cases = {
            "it is not fitted": lambda state: state["drives"].pop(0),
            "it has a partition": first(children=[{"path": NEW + "p1", "type": "part", "model": None}]),
            "it has a file system": first(fstype="btrfs"),
            "it has a partition table": first(pttype="gpt"),
            "it is another model": first(model="WD_BLACK SN850 2TB"),
            "it names no model": first(model=None),
            "it is on another bus": first(path="/dev/sda"),
            "two can be it": lambda state: state["drives"].append({**state["drives"][0], "path": "/dev/nvme2n1"}),
            "the machine is another node": lambda state: state.update(name="pve-next"),
        }
        for what, (passed, said, changes) in zip(cases, self.play_each(cases.values())):
            with self.subTest(what):
                self.assertFalse(passed, said)
                self.assertEqual(changes, [])
                self.assertIn("Nothing was changed.", " ".join(said.split()))

    def test_a_storage_that_is_not_the_one_it_makes_is_refused(self):
        def there(**facts):
            return lambda state: state["storages"].append({**MADE, **facts})

        cases = {
            "one of both nodes": (there(nodes="node-b,pve-next"), []),
            "one of another type": (there(type="lvm"), []),
            "one that a create left half way": (there(disable=1), []),
            "one that is not active": (lambda state: (there()(state), state.update(pool="inactive")), []),
            "Proxmox did not limit the new one": (lambda state: state["made"].pop("nodes"), [CREATE]),
            "Proxmox refused": (lambda state: state.update(create_fails=True), [CREATE]),
        }
        results = self.play_each(change for change, _ in cases.values())
        for (what, (_, made)), (passed, said, changes) in zip(cases.items(), results):
            with self.subTest(what):
                self.assertFalse(passed, said)
                self.assertEqual(changes, made)


if __name__ == "__main__":
    unittest.main()
