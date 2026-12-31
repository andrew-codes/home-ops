"""HOO-1558: "The storage for the new drive is a setting both Proxmox nodes share ... prepare the one exact command",
"chosen in a way that cannot hit the Sabrent or any drive that holds data".

Runs vm-drive.yml with ansible-playbook on this computer. The commands of the node are stand-ins that answer from a state
file. Proxmox's create does what its own does (PVE/API2/Disks/LVMThin.pm): it adds the storage for the one node, and makes
the pool on the drive it is given. What the program that finds the drive answers, and what it does before it runs a command,
is tested with the kernel's own block devices in scripts/tests/home-ops-disk-sync-container.py."""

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
PATH = "/dev/nvme0n1"
LOOK = {"state": "eui.e8238fa6bf530001 163840 0", "path": PATH}
SENT = ["python3", "-I", "-c", PROGRAM.read_text().rstrip("\n")]
CREATE = ["pvesh", "create", "/nodes/node-b/disks/lvmthin", "--device", PATH, "--name", "nvme-vm", "--add_storage", "1"]
GIVE = SENT + ["give", LOOK["state"], *("{}" if word == PATH else word for word in CREATE)]
# Every read the play may send. An LVM report with fewer words writes on the node, and pvesm starts every storage.
LVM = ["--nolocking", "--config", "devices/hints=none", "--devicesfile="]
READS = [
    SENT + ["measured"], SENT + ["which"],
    *(["pvesh", "get", path, "--output-format", "json"] for path in ("/cluster/status", "/storage", "/storage/nvme-vm")),
    ["pvs", *LVM, "--reportformat", "json", "-o", "pv_name,vg_name"],
    ["lvs", *LVM, "--noheadings", "-o", "lv_attr", "nvme-vm/nvme-vm"],
]
MADE = {"storage": "nvme-vm", "type": "lvmthin", "vgname": "nvme-vm", "thinpool": "nvme-vm", "nodes": "node-b",
        "content": "rootdir,images"}

STAND_IN = "#!" + sys.executable + """
import json, os, signal, subprocess, sys
root = os.environ["STAND_IN"]
state = json.load(open(root + "/state.json"))
words = [os.path.basename(sys.argv[0]), *sys.argv[1:]]
with open(root + "/calls", "a") as calls:
    calls.write(json.dumps(words) + "\\n")
if state["breaks_at"] in words:
    open(root + "/broken", "w").close()
if state["fails_at"] in words:
    sys.exit("no answer")
if words[:2] == ["pvesh", "create"]:
    if state["create_fails"]:
        sys.exit("device is already in use")
    state["storages"].append(state["made"])
    state["volume_groups"].append([state["made_on"] or words[4], "nvme-vm"])
    json.dump(state, open(root + "/state.json", "w"))
elif words[0] == "python3":
    answer = state[words[4]]
    if words[4] == "give" and "stopped" not in answer:
        command = [state["measured"]["path"] if word == "{}" else word for word in words[6:]]
        done = subprocess.run(command, stderr=subprocess.PIPE, text=True)
        answer.update(status=done.returncode, said=done.stderr.strip())
    if "killed" in answer:
        os.kill(os.getpid(), answer["killed"])
    print(state["prints"].get(words[4], json.dumps(answer)[:state["answer_ends_at"].get(words[4])]))
    sys.exit(state["exits"].get(words[4], "stopped" in answer))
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

# Runs the command here, and answers as ssh does when the connection broke meanwhile.
SSH = """#!/bin/sh
for command; do :; done
/bin/sh -c "$command"
status=$?
[ ! -e "$STAND_IN/broken" ] || exit 255
exit $status
"""


def there(entry=None, **facts):
    """The storage exists, with this changed in its entry and in the node."""
    def change(state):
        state["storages"].append({**MADE, **(entry or {})})
        state["volume_groups"].append([PATH, "nvme-vm"])
        state.update(facts)
    return change


@needs_ansible
class VmDriveTest(unittest.TestCase):
    def play(self, change=lambda state: None, apply=True):
        """Whether the play passed, what it said, and the calls that are none of the reads."""
        state = {"name": "node-b", "create_fails": False, "made": dict(MADE), "pool": "twi-a-tz--",
                 "measured": LOOK, "give": {}, "which": {"path": PATH}, "made_on": None, "fails_at": None, "breaks_at": None,
                 "answer_ends_at": {}, "prints": {}, "exits": {},
                 "volume_groups": [["/dev/nvme1n1p3", "pve"]],
                 "storages": [{"storage": "local", "type": "dir", "path": "/var/lib/vz"},
                              {"storage": "local-lvm", "type": "lvmthin", "vgname": "pve", "thinpool": "data"}]}
        change(state)
        with tempfile.TemporaryDirectory() as folder:
            root = pathlib.Path(folder)
            (root / "state.json").write_text(json.dumps(state))
            for name in ("pvesh", "pvesm", "pvs", "lvs", "python3", "ssh"):
                (root / name).write_text(SSH if name == "ssh" else STAND_IN)
                (root / name).chmod(0o755)
            done = subprocess.run(
                [ANSIBLE, "-i", "localhost,", "-e", json.dumps({
                    "ansible_ssh_executable": folder + "/ssh", "ansible_pipelining": True,
                    "ansible_python_interpreter": sys.executable, "pve_node_name": "node-b",
                    "vm_drive_python": folder + "/python3", "vm_drive_apply": apply}), str(PLAY)],
                env=dict(os.environ, PATH=folder + os.pathsep + os.environ["PATH"], STAND_IN=folder,
                         ANSIBLE_HOME=folder + "/home", ANSIBLE_LOCAL_TEMP=folder + "/tmp", ANSIBLE_NOCOLOR="1"),
                capture_output=True, text=True)
            calls = [json.loads(line) for line in (root / "calls").read_text().splitlines()]
        self.asked = [words[4] for words in calls if words[0] == "python3"]
        return done.returncode == 0, " ".join((done.stdout + done.stderr).split()), [
            words for words in calls if words not in READS]

    def test_the_drive_that_the_test_measured_gets_the_storage(self):
        passed, said, changes = self.play()
        self.assertTrue(passed, said)
        self.assertEqual(changes, [GIVE, CREATE])
        self.assertIn("PASS nvme-vm is an active thin pool for VM disks on the new drive", said)

    # "one exact command": whoever starts it without its setting changes nothing.
    def test_without_the_setting_it_only_says_what_it_would_make(self):
        passed, said, changes = self.play(apply=False)
        self.assertTrue(passed, said)
        self.assertEqual(changes, [])
        self.assertIn("Would make the storage nvme-vm on the whole of /dev/nvme0n1, for this node alone. This run changed "
                      "nothing.", said)

    def test_once_it_is_made_it_is_only_checked(self):
        for apply in (True, False):
            with self.subTest(apply=apply):
                passed, said, changes = self.play(there(), apply)
                self.assertTrue(passed, said)
                # A pool holds data, so nothing asks whether its drive is still blank.
                self.assertEqual((changes, self.asked), ([], ["which"]))
                self.assertIn("PASS nvme-vm is an active thin pool for VM disks on the new drive", said)

    def test_what_is_refused_and_what_was_done_until_then(self):
        nothing = "This run changed nothing."
        asked = "This run asked Proxmox to make the storage, so a part of it can be there."
        unlike = "is not the entry for VM disks of this node alone that this play makes. "
        elsewhere = "and on no other (the new drive is %s). "
        failed = 'The storage nvme-vm did not pass "%s". '
        stopped = lambda mode, why: lambda state: state.update({mode: {"stopped": why}})
        cut = lambda mode: lambda state: state.update(answer_ends_at={mode: 20})
        failed_after = lambda mode: lambda state: state.update(exits={mode: 1})
        cases = {
            "the drive holds something": (stopped("measured", "the drive is not blank"), [],
                                          "nvme-vm: the drive is not blank. ", nothing),
            "the look did not end in time": (lambda state: state.update(measured={"killed": 14}), [],
                                             "nvme-vm: the look at the drive took too long. ", nothing),
            "a part of the look's answer is missing": (cut("measured"), [], "gave no answer. ", nothing),
            "the look failed after its whole answer": (failed_after("measured"), [], "gave no answer. ", nothing),
            "the look was killed": (lambda state: state.update(measured={"killed": 9}), [], "gave no answer. ", nothing),
            "the machine is another node": (lambda state: state.update(name="pve-next"), [],
                                            "the name in the 1Password item of the selected node. ", nothing),
            "the drive changed after the look": (stopped("give", "something wrote on the drive since the look"), [GIVE],
                                                 "nvme-vm: something wrote on the drive since the look. ", nothing),
            "there, and the new drive is not": (there(which={"stopped": "0 drives can be the new one"}), [],
                                                "and on no other (0 drives can be the new one). ", nothing),
            "there for both nodes": (there({"nodes": "node-b,pve-next"}), [], unlike, nothing),
            "there as another type": (there({"type": "lvm"}), [], unlike, nothing),
            "there from a create that stopped half way": (there({"disable": 1}), [], unlike, nothing),
            "there, and not active": (there(pool="twi---tz--"), [], elsewhere % PATH, nothing),
            "there as a volume that is no pool": (there(pool="-wi-a-----"), [], elsewhere % PATH, nothing),
            "there on another drive": (
                there(volume_groups=[["/dev/nvme1n1p4", "nvme-vm"]]), [], elsewhere % PATH, nothing),
            "there on the new drive and another": (
                there(volume_groups=[[PATH, "nvme-vm"], ["/dev/sda", "nvme-vm"]]), [], elsewhere % PATH, nothing),
            "there without its pool": (there(volume_groups=[]), [], elsewhere % PATH, nothing),
            "Proxmox refused": (lambda state: state.update(create_fails=True), [GIVE, CREATE],
                                "nvme-vm: device is already in use. ", asked),
            "the program was killed as Proxmox made it": (lambda state: state.update(give={"killed": 9}), [GIVE, CREATE],
                                                          "nvme-vm: the program on the node gave no answer. ", asked),
            "a part of the answer is missing after Proxmox made it": (
                cut("give"), [GIVE, CREATE], "nvme-vm: the program on the node gave no answer. ", asked),
            "the answer is JSON and no answer after Proxmox made it": (
                lambda state: state.update(prints={"give": "null"}), [GIVE, CREATE],
                "nvme-vm: the program on the node gave no answer. ", asked),
            "the program failed after it said that Proxmox made it": (
                failed_after("give"), [GIVE, CREATE], "nvme-vm: the program on the node gave no answer. ", asked),
            "a part of the new drive's path is missing after that": (
                cut("which"), [GIVE, CREATE], elsewhere % "unknown", asked),
            "the program failed after it said that path": (
                failed_after("which"), [GIVE, CREATE], elsewhere % "unknown", asked),
            "Proxmox did not limit the new one": (lambda state: state["made"].pop("nodes"), [GIVE, CREATE], unlike, asked),
            "Proxmox made it on another drive": (lambda state: state.update(made_on="/dev/sda"), [GIVE, CREATE],
                                                 elsewhere % PATH, asked),
            "another drive has the path that was read": (lambda state: state.update(which={"path": "/dev/nvme1n1"}),
                                                         [GIVE, CREATE], elsewhere % "/dev/nvme1n1", asked),
            "the connection broke as Proxmox made it": (lambda state: state.update(breaks_at="give"), [GIVE, CREATE],
                                                        "nvme-vm: the program on the node gave no answer. ", asked),
            "the connection broke after that": (lambda state: state.update(breaks_at="pvs"), [GIVE, CREATE],
                                                failed % "Check the pool and the drives below it", asked),
            "the new entry could not be read": (lambda state: state.update(fails_at="/storage/nvme-vm"), [GIVE, CREATE],
                                                failed % "Read the storage's entry", asked),
            "the drives below the new pool could not be read": (
                lambda state: state.update(fails_at="pvs"), [GIVE, CREATE],
                failed % "Read the pool and the drives below it", asked),
            "the new pool could not be read": (lambda state: state.update(fails_at="lvs"), [GIVE, CREATE],
                                               failed % "Read the pool and the drives below it", asked),
            "there, and its entry could not be read": (there(fails_at="/storage/nvme-vm"), [],
                                                       failed % "Read the storage's entry", nothing),
        }
        with ThreadPoolExecutor(4) as pool:
            results = pool.map(self.play, (change for change, *_ in cases.values()))
            for (what, (_, made, why, done)), (passed, said, changes) in zip(cases.items(), results):
                with self.subTest(what):
                    self.assertFalse(passed, said)
                    self.assertEqual(changes, made)
                    self.assertIn(why, said)
                    self.assertEqual([one in said for one in (nothing, asked)], [done == nothing, done == asked])


if __name__ == "__main__":
    unittest.main()
