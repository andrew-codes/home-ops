"""HOO-1558: "The storage for the new drive is a setting both Proxmox nodes share ... prepare the one exact command",
"chosen in a way that cannot hit the Sabrent or any drive that holds data".

Runs vm-drive.yml with ansible-playbook on this computer. The commands of the node are stand-ins that answer from a state
file. Proxmox's create does what its own does (PVE/API2/Disks/LVMThin.pm): it adds the storage for the one node, and makes
the pool on the drive it is given. What the program that finds the drive answers, for which drive, is tested with the
kernel's own block devices in scripts/tests/home-ops-disk-sync-container.py."""

import json
import os
import pathlib
import subprocess
import sys
import tempfile
import unittest
from concurrent.futures import ThreadPoolExecutor

import leftovers
from needs_ansible import ANSIBLE, needs_ansible

leftovers.begin()

ROOT = pathlib.Path(__file__).resolve().parents[3]
PLAY = ROOT / "apps/pve/src/deploy/vm-drive.yml"
PROGRAM = ROOT / "scripts/bin/home-ops-disk-sync-node.py"
NEW = {"name": "/dev/disk/by-id/nvme-eui.e8238fa6bf530001", "path": "/dev/nvme0n1"}
LOOK = ["python3", "-I", "-c", PROGRAM.read_text().rstrip("\n")]
CREATE = ["pvesh", "create", "/nodes/node-b/disks/lvmthin", "--device", NEW["name"], "--name", "nvme-vm", "--add_storage",
          "1"]
# Every read the play may send. An LVM report with fewer words writes on the node, and pvesm starts every storage.
LVM = ["--nolocking", "--config", "devices/hints=none", "--devicesfile="]
READS = [
    LOOK + ["measured"], LOOK + ["which"],
    *(["pvesh", "get", path, "--output-format", "json"] for path in ("/cluster/status", "/storage", "/storage/nvme-vm")),
    ["pvs", *LVM, "--reportformat", "json", "-o", "pv_name,vg_name"],
    ["lvs", *LVM, "--noheadings", "-o", "lv_attr", "nvme-vm/nvme-vm"],
]
MADE = {"storage": "nvme-vm", "type": "lvmthin", "vgname": "nvme-vm", "thinpool": "nvme-vm", "nodes": "node-b",
        "content": "rootdir,images"}

STAND_IN = "#!" + sys.executable + """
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
    state["volume_groups"].append(["/dev/nvme0n1", "nvme-vm"])
    json.dump(state, open(root + "/state.json", "w"))
elif words[0] == "python3":
    print(json.dumps(state["look"]) if state["look"] else "")
    sys.exit(0 if "path" in (state["look"] or {}) else 1)
elif words[0] == "pvs":
    print(json.dumps({"report": [{"pv": [{"pv_name": drive, "vg_name": name} for drive, name in state["volume_groups"]]}]}))
elif words[0] == "lvs":
    print("  " + state["pool"])
elif words[2] == "/cluster/status":
    print(json.dumps([{"type": "cluster", "name": "home"}, {"type": "node", "name": "pve-next", "local": 0},
                      {"type": "node", "name": state["name"], "local": 1}]))
elif words[2] == "/storage":
    print(json.dumps(state["storages"]))
else:
    print(json.dumps(next(one for one in state["storages"] if one["storage"] == words[2].split("/")[2])))
"""


def there(entry=None, **facts):
    """The storage exists, with this changed in its entry and in the node."""
    def change(state):
        state["storages"].append({**MADE, **(entry or {})})
        state["volume_groups"].append(["/dev/nvme0n1", "nvme-vm"])
        state.update(facts)
    return change


@needs_ansible
class VmDriveTest(unittest.TestCase):
    def play(self, change=lambda state: None, apply=True):
        """Whether the play passed, what it said, and the calls that are none of the reads."""
        state = {"name": "node-b", "create_fails": False, "made": dict(MADE), "pool": "twi-a-tz--", "look": NEW,
                 "volume_groups": [["/dev/nvme1n1p3", "pve"]],
                 "storages": [{"storage": "local", "type": "dir", "path": "/var/lib/vz"},
                              {"storage": "local-lvm", "type": "lvmthin", "vgname": "pve", "thinpool": "data"}]}
        change(state)
        with tempfile.TemporaryDirectory() as folder:
            root = pathlib.Path(folder)
            (root / "state.json").write_text(json.dumps(state))
            for name in ("pvesh", "pvesm", "pvs", "lvs", "python3"):
                (root / name).write_text(STAND_IN)
                (root / name).chmod(0o755)
            done = subprocess.run(
                [ANSIBLE, "-i", "localhost,", "-e", json.dumps({
                    "ansible_connection": "local", "ansible_remote_tmp": folder + "/remote", "pve_node_name": "node-b",
                    "vm_drive_python": folder + "/python3", "vm_drive_apply": apply}), str(PLAY)],
                env=dict(os.environ, PATH=folder + os.pathsep + os.environ["PATH"], STAND_IN=folder,
                         ANSIBLE_HOME=folder + "/home", ANSIBLE_LOCAL_TEMP=folder + "/tmp", ANSIBLE_NOCOLOR="1"),
                capture_output=True, text=True)
            calls = [json.loads(line) for line in (root / "calls").read_text().splitlines()]
        self.looks = [words[-1] for words in calls if words[0] == "python3"]
        return done.returncode == 0, " ".join((done.stdout + done.stderr).split()), [
            words for words in calls if words not in READS]

    def test_the_drive_that_the_test_measured_gets_the_storage(self):
        passed, said, changes = self.play()
        self.assertTrue(passed, said)
        self.assertEqual(changes, [CREATE])
        self.assertIn("PASS nvme-vm is an active thin pool for VM disks on the new drive", said)

    # "one exact command": whoever starts it without its setting changes nothing.
    def test_without_the_setting_it_only_says_what_it_would_make(self):
        passed, said, changes = self.play(apply=False)
        self.assertTrue(passed, said)
        self.assertEqual(changes, [])
        self.assertIn("Would make the storage nvme-vm on the whole of /dev/nvme0n1", said)

    def test_once_it_is_made_it_is_only_checked(self):
        for apply in (True, False):
            with self.subTest(apply=apply):
                passed, said, changes = self.play(there(), apply)
                self.assertTrue(passed, said)
                # A pool holds data, so nothing asks whether its drive is still blank.
                self.assertEqual((changes, self.looks), ([], ["which"]))
                self.assertIn("PASS nvme-vm is an active thin pool for VM disks on the new drive", said)

    def test_what_is_refused_and_what_was_done_until_then(self):
        nothing, unlike = "Nothing was changed.", "This run did not change what was there."
        cases = {
            "the drive holds something": (lambda state: state.update(look={"stopped": "the drive is not blank"}), [],
                                          "nvme-vm: the drive is not blank. " + nothing),
            "the look did not end": (lambda state: state.update(look=None), [], "gave no answer. " + nothing),
            "the machine is another node": (lambda state: state.update(name="pve-next"), [], nothing),
            "there, and the new drive is not": (there(look={"stopped": "0 drives can be the new one"}), [],
                                                "nvme-vm: 0 drives can be the new one. " + nothing),
            "there for both nodes": (there({"nodes": "node-b,pve-next"}), [], unlike),
            "there as another type": (there({"type": "lvm"}), [], unlike),
            "there from a create that stopped half way": (there({"disable": 1}), [], unlike),
            "there, and not active": (there(pool="twi---tz--"), [], unlike),
            "there as a volume that is no pool": (there(pool="-wi-a-----"), [], unlike),
            "there on another drive": (there(volume_groups=[["/dev/nvme1n1p4", "nvme-vm"]]), [], unlike),
            "there on the new drive and another": (
                there(volume_groups=[["/dev/nvme0n1", "nvme-vm"], ["/dev/sda", "nvme-vm"]]), [], unlike),
            "there without its pool": (there(volume_groups=[]), [], unlike),
            "Proxmox did not limit the new one": (lambda state: state["made"].pop("nodes"), [CREATE], unlike),
            "Proxmox refused": (lambda state: state.update(create_fails=True), [CREATE], "device is already in use"),
        }
        with ThreadPoolExecutor(4) as pool:
            results = pool.map(self.play, (change for change, *_ in cases.values()))
            for (what, (_, made, why)), (passed, said, changes) in zip(cases.items(), results):
                with self.subTest(what):
                    self.assertFalse(passed, said)
                    self.assertEqual(changes, made)
                    self.assertIn(why, said)


if __name__ == "__main__":
    unittest.main()
