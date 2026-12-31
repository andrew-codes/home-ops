"""Runs src/provision/pve-prepare.yml with ansible-playbook against stand-in Proxmox commands.

`qm`, `pvesh` and `pvesm` are stand-ins on PATH that record every call and answer from a
table. The playbook runs on localhost, so the tests check what it decides (a re-run is
fine, the VM must fit, nothing else may be touched), which commands it issues (reads
only, apart from enabling snippets), that a second run changes nothing, and that no
password and no template change can happen. Needs `ansible-playbook`.
Run with `python3 -m unittest discover -s tests` from resources/firstmate-vm.
"""

import base64
import json
import os
import pathlib
import shutil
import subprocess
import sys
import tempfile
import unittest

import leftovers
from needs_ansible import needs_ansible

leftovers.begin()

APP = pathlib.Path(__file__).resolve().parent.parent
PLAYBOOK = APP / "src" / "provision" / "pve-prepare.yml"
ANSIBLE = shutil.which("ansible-playbook")

STUB = f"""#!{sys.executable}
import json, os, sys
argv = sys.argv[1:]
name = os.path.basename(sys.argv[0])
with open(os.environ["STUB_CALLS"], "a") as log:
    log.write(json.dumps([name] + argv) + "\\n")
answers = json.load(open(os.environ["STUB_ANSWERS"]))
for length in range(len(argv), -1, -1):
    answer = answers.get(" ".join([name] + argv[:length]))
    if answer is not None:
        break
answer = answer or {{}}
sys.stdout.write(answer.get("stdout", ""))
sys.stderr.write(answer.get("stderr", ""))
sys.exit(answer.get("rc", 0))
"""

GIB = 1024**3
MIB = 1024**2
KEY = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIGMMsM+WlZcz8sWFxxyioi0EhuFQUwUPHTC6y3qPyJto operator"
SECOND_KEY = "ecdsa-sha2-nistp256 AAAAE2VjZHNhLXNoYTItbmlzdHAyNTYAAAAIbmlzdHAyNTYAAABBBOPcCi7TXorFYSCuKiM/NcqDNNszgMqc2Thy4E0vkdYNsW0U5WTpBRWQsm0+o56+0hPS/LJbbQeGvEMRCZEnxh4= laptop's: second"
TEMPLATE = "qm config 9000"
KEYRING_PASSWORD = "invented {{ keyring }} pa$$word ü"
KEYRING_BASE64 = base64.b64encode(KEYRING_PASSWORD.encode()).decode()


def guest(vmid, name, mib, status="running", kind="qemu", node="pve-next"):
    return {"vmid": vmid, "name": name, "maxmem": mib * MIB, "status": status, "type": kind, "node": node}


# pve-next after k8s-main (24 GiB) and windows-dev (32 GiB) are resized.
RESIZED = [
    guest(120144, "k8s-main", 24576),
    guest(30000, "windows-dev", 32768),
    guest(20130, "pihole1", 4096, kind="lxc"),
    guest(20170, "tailscale", 1024, kind="lxc"),
    guest(20131, "pihole2", 4096, "stopped", "lxc"),
    guest(20144, "k8s-main", 65536, "stopped", "lxc"),
]
HOST_MIB = 126456  # 123.5 GiB, what pve-next reports


@needs_ansible
class PvePrepareTests(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.TemporaryDirectory()
        self.addCleanup(self.dir.cleanup)
        self.root = pathlib.Path(self.dir.name)
        bin_dir = self.root / "bin"
        bin_dir.mkdir()
        for command in ("qm", "pvesh", "pvesm"):
            stub = bin_dir / command
            stub.write_text(STUB)
            stub.chmod(0o755)
        self.calls_file = self.root / "calls.jsonl"
        self.storage = self.root / "vz"
        self.storage.mkdir()
        self.env = dict(
            os.environ,
            PATH=f"{bin_dir}:{os.environ['PATH']}",
            STUB_CALLS=str(self.calls_file),
            STUB_ANSWERS=str(self.root / "answers.json"),
            ANSIBLE_LOCAL_TEMP=str(self.root / "tmp"),
            ANSIBLE_HOME=str(self.root / "home"),
            ANSIBLE_NOCOLOR="1",
            ANSIBLE_LOCALHOST_WARNING="False",
            ANSIBLE_INVENTORY_UNPARSED_WARNING="False",
        )
        self.answers = {}
        self.host(HOST_MIB)
        self.guests(RESIZED)
        self.pool(avail_gib=900)
        self.template(True)
        self.answer("qm config 30100", rc=2, stderr="Configuration file does not exist")
        self.answer(
            "pvesh get /storage/local",
            json.dumps({"storage": "local", "type": "dir", "path": str(self.storage), "content": "iso,vztmpl,backup,snippets"}),
        )

    def answer(self, command, stdout="", rc=0, stderr=""):
        self.answers[command] = {"stdout": stdout, "rc": rc, "stderr": stderr}

    def host(self, mib):
        self.answer("pvesh get /nodes/pve-next/status", json.dumps({"memory": {"total": mib * MIB}}))

    def guests(self, listing):
        self.answer("pvesh get /cluster/resources", json.dumps(listing))

    def pool(self, avail_gib):
        self.answer(
            "pvesh get /nodes/pve-next/storage/local-lvm/status",
            json.dumps({"total": 1700 * GIB, "avail": avail_gib * GIB}),
        )

    def template(self, ok):
        self.answer(TEMPLATE, "name: ubuntu-2404-cloud\ntemplate: 1\n" if ok else "name: something\n")

    def calls(self):
        if not self.calls_file.exists():
            return []
        return [json.loads(line) for line in self.calls_file.read_text().splitlines()]

    def run_play(self, variables=None):
        extra = self.root / "vars.json"
        extra.write_text(
            json.dumps(
                {
                    "ansible_python_interpreter": sys.executable,
                    "ansible_connection": "local",
                    "ansible_become": False,
                    "snippet_owner": pwd_user(),
                    "snippet_group": str(os.getgid()),
                    "template_id": "9000",
                    "admin_username": "dev",
                    "ssh_public_keys": [KEY],
                    "keyring_password_base64": KEYRING_BASE64,
                    "keyring_credential_file": str(self.credential()),
                    "keyring_credential_owner": pwd_user(),
                    "keyring_credential_group": str(os.getgid()),
                    **(variables or {}),
                }
            )
        )
        (self.root / "answers.json").write_text(json.dumps(self.answers))
        return subprocess.run(
            [ANSIBLE, "--inventory", "localhost,", "--extra-vars", f"@{extra}", str(PLAYBOOK)],
            env=self.env,
            capture_output=True,
            text=True, stdin=subprocess.DEVNULL)

    def credential(self):
        return self.root / "firstmate-vm" / "keyring.smbios"

    def snippet(self):
        return self.storage / "snippets" / "firstmate-user.yaml"

    def test_prepares_when_the_vm_fits_after_the_resizes(self):
        result = self.run_play()
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        # Intent: the selected Windows-dev size fits with both running LXC limits and the reserve.
        self.assertIn("Total 119808 MiB.", result.stdout)
        text = self.snippet().read_text()
        self.assertIn("hostname: firstmate", text)
        self.assertIn("name: dev", text)
        self.assertIn(KEY, text)
        self.assertIn("lock_passwd: true", text)
        self.assertIn("NOPASSWD:ALL", text)
        self.assertNotIn("passwd:", text.replace("lock_passwd", ""))

    def test_every_key_reaches_the_snippet_as_one_complete_yaml_line(self):
        # Intent: HOO-3. A comment such as "laptop's: second" holds a quote and a
        # colon-space that a bare YAML scalar would split into a mapping, and a character
        # outside the basic plane must reach the snippet whole, not as a surrogate escape.
        keys = [KEY, SECOND_KEY, SECOND_KEY.split(" ")[0] + " " + SECOND_KEY.split(" ")[1] + " {{ 7 * 7 }} {% if x %} caf\u00e9 \U0001F600"]
        result = self.run_play({"ssh_public_keys": [{"__ansible_unsafe": k} for k in keys]})
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        check = self.root / "check.yml"
        check.write_text(
            "- hosts: localhost\n  gather_facts: no\n  tasks:\n"
            "    - ansible.builtin.assert:\n"
            "        that: (lookup('file', snippet) | from_yaml).users[0].ssh_authorized_keys == keys\n"
        )
        extra = self.root / "check-vars.json"
        extra.write_text(json.dumps({"snippet": str(self.snippet()), "keys": [{"__ansible_unsafe": k} for k in keys],
                                     "ansible_python_interpreter": sys.executable}))
        verdict = subprocess.run(
            [ANSIBLE, "--inventory", "localhost,", "--extra-vars", f"@{extra}", str(check)],
            env=self.env, capture_output=True, text=True, stdin=subprocess.DEVNULL)
        self.assertEqual(verdict.returncode, 0, verdict.stdout + verdict.stderr)

    def test_stops_while_k8s_main_still_has_64_gib(self):
        self.guests([guest(120144, "k8s-main", 65536)] + RESIZED[1:4])
        result = self.run_play()
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("Not enough host memory", result.stdout + result.stderr)
        self.assertFalse(self.snippet().exists())

    def test_the_budget_is_read_live_so_a_smaller_windows_dev_makes_room(self):
        # If windows-dev were still 48 GiB, 24+48+4+1+48+8 = 133 GiB and the guard must stop.
        self.guests([guest(120144, "k8s-main", 24576), guest(30000, "windows-dev", 49152)] + RESIZED[2:4])
        self.assertNotEqual(self.run_play().returncode, 0)
        # Once windows-dev is 32 GiB the same host fits (see RESIZED).
        self.guests(RESIZED)
        self.assertEqual(self.run_play().returncode, 0)

    def test_stopped_guests_do_not_count(self):
        self.guests(RESIZED)
        result = self.run_play()
        self.assertIn("pihole1", result.stdout)
        self.assertNotIn("pihole2", result.stdout.split("Running guests:")[1].split("=")[0])

    def test_a_guest_on_another_node_of_the_cluster_does_not_count(self):
        # Intent: HOO-543. The cluster listing holds every node's guests; k8s-main on
        # pve-node-2 uses that node's memory, not pve-next's. 64 GiB here would stop the play.
        self.guests(RESIZED[1:4] + [guest(120144, "k8s-main", 65536, node="pve-node-2")])
        result = self.run_play()
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertNotIn("k8s-main", result.stdout.split("Running guests:")[1].split("=")[0])

    def test_windows_dev_keeps_its_32_gib_in_the_budget(self):
        # Intent: the selected Windows-dev maximum stays in the budget when guests on other nodes are excluded.
        # windows-dev 32768 + pihole1 4096 + tailscale 1024 = 37888 MiB; k8s-main on pve-node-2 is excluded.
        self.guests(
            [guest(30000, "windows-dev", 32768), guest(120144, "k8s-main", 65536, node="pve-node-2")] + RESIZED[2:4]
        )
        result = self.run_play()
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertIn("windows-dev", result.stdout.split("Running guests:")[1].split("=")[0])
        self.assertIn("= 37888 MiB configured", result.stdout)

    def test_a_rerun_with_the_vm_already_there_does_not_count_it_twice(self):
        self.answer("qm config 30100", "name: firstmate\nmemory: 49152\n")
        self.guests(RESIZED + [guest(30100, "firstmate", 49152)])
        result = self.run_play({"vm_in_state": True})
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)

    def test_says_when_the_disk_of_the_vm_that_exists_has_another_size(self):
        # Intent, from the request for the 1 TiB disk: provision declares the size and leaves the disk of a VM that
        # exists to resize-disk, so somebody has to hear that the two differ.
        self.guests(RESIZED + [guest(30100, "firstmate", 49152)])
        for size, says in (
            ("500G", "is 500 GiB and this project declares 1024 GiB. provision leaves the disk of a VM that exists as it is. yarn nx run firstmate-vm:resize-disk grows it."),
            ("2T", "is 2048 GiB and this project declares 1024 GiB. provision leaves the disk of a VM that exists as it is. Nothing here makes a disk smaller"),
            ("1T", None),
        ):
            with self.subTest(size):
                self.answer("qm config 30100", f"name: firstmate\nscsi0: local-lvm:vm-30100-disk-0,discard=on,replicate=0,size={size}\nscsihw: virtio-scsi-pci\n")
                result = self.run_play({"vm_in_state": True})
                self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
                if says:
                    self.assertIn(says, result.stdout)
                else:
                    self.assertNotIn("The system disk of", result.stdout)

    def test_stops_before_writing_when_the_state_does_not_hold_the_existing_vm(self):
        # Intent: HOO-194. A run whose Terraform state does not hold the VM must not change the host.
        self.answer("qm config 30100", "name: firstmate\nmemory: 49152\n")
        self.guests(RESIZED + [guest(30100, "firstmate", 49152)])
        result = self.run_play()
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("Terraform state", result.stdout + result.stderr)
        self.assertFalse(self.snippet().exists())
        self.assertFalse(self.credential().exists())

    def test_refuses_a_guest_id_that_belongs_to_something_else(self):
        self.answer("qm config 30100", "name: other-vm\n")
        result = self.run_play()
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("is not named firstmate", result.stdout + result.stderr)
        self.assertFalse(self.snippet().exists())

    def test_refuses_a_missing_template_and_never_builds_one(self):
        self.answer(TEMPLATE, rc=2, stderr="does not exist")
        result = self.run_play()
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("missing or is not a template", result.stdout + result.stderr)
        self.assertEqual([c for c in self.calls() if c[:2] in (["qm", "create"], ["qm", "template"])], [])

    def test_refuses_a_guest_that_is_not_a_template(self):
        self.template(False)
        self.assertNotEqual(self.run_play().returncode, 0)

    def test_stops_when_the_thin_pool_is_nearly_full(self):
        self.pool(avail_gib=100)
        result = self.run_play()
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("has 100 GiB free", result.stdout + result.stderr)

    def test_a_second_run_changes_nothing(self):
        self.assertEqual(self.run_play().returncode, 0)
        second = self.run_play()
        self.assertEqual(second.returncode, 0)
        recap = [line for line in second.stdout.splitlines() if "changed=" in line][0]
        self.assertIn("changed=0", recap)

    # Intent: the brief, "a root-only 0600 file on the Proxmox host as a systemd credential string".
    def test_writes_the_keyring_password_as_one_credential_string_only_its_owner_can_read(self):
        result = self.run_play()
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertEqual(
            self.credential().read_bytes(),
            b"io.systemd.credential.binary:firstmate.keyring=aW52ZW50ZWQge3sga2V5cmluZyB9fSBwYSQkd29yZCDDvA==",
        )
        self.assertEqual(self.credential().stat().st_mode & 0o7777, 0o600)
        self.assertEqual(self.credential().parent.stat().st_mode & 0o7777, 0o700)
        for secret in (KEYRING_PASSWORD, KEYRING_BASE64):
            self.assertNotIn(secret, result.stdout + result.stderr)
            self.assertNotIn(secret, self.snippet().read_text())
            self.assertNotIn(secret, self.calls_file.read_text())

    # A run killed while Ansible stages a file leaves it on the computer that ran it.
    def test_no_file_ansible_stages_holds_the_keyring_password(self):
        staged = self.root / "staged"
        staged.mkdir()
        self.env["STAGED_FILES"] = str(staged)
        self.env["ANSIBLE_CONNECTION_PLUGINS"] = str(APP.parent.parent / "packages" / "ansible" / "testing" / "connection_plugins")
        result = self.run_play({"ansible_connection": "staging"})
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertEqual(
            self.credential().read_bytes(),
            b"io.systemd.credential.binary:firstmate.keyring=aW52ZW50ZWQge3sga2V5cmluZyB9fSBwYSQkd29yZCDDvA==",
        )
        # The other tasks still stage their modules, so the copies work.
        self.assertNotEqual(list(staged.iterdir()), [])
        self.assertEqual(
            [path.name for path in staged.iterdir()
             if any(secret.encode() in path.read_bytes() for secret in (KEYRING_PASSWORD, KEYRING_BASE64))],
            [])

    def test_closes_a_keyring_password_file_that_others_could_read(self):
        self.credential().parent.mkdir(mode=0o755)
        self.credential().write_text("old")
        self.credential().chmod(0o644)
        self.assertEqual(self.run_play().returncode, 0)
        self.assertEqual(self.credential().stat().st_mode & 0o7777, 0o600)
        self.assertEqual(self.credential().parent.stat().st_mode & 0o7777, 0o700)

    def test_stops_before_anything_without_the_keyring_password(self):
        result = self.run_play({"keyring_password_base64": ""})
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(self.calls(), [])
        self.assertFalse(self.snippet().exists())
        self.assertFalse(self.credential().exists())

    def test_it_only_reads_proxmox(self):
        self.assertEqual(self.run_play().returncode, 0)
        allowed = {
            ("qm", "config"),
            ("pvesh", "get"),
        }
        for call in self.calls():
            self.assertIn(tuple(call[:2]), allowed, call)

    def test_enables_snippets_only_when_missing(self):
        self.answer(
            "pvesh get /storage/local",
            json.dumps({"storage": "local", "type": "dir", "path": str(self.storage), "content": "iso,vztmpl,backup"}),
        )
        self.assertEqual(self.run_play().returncode, 0)
        enabled = [c for c in self.calls() if c[:2] == ["pvesm", "set"]]
        self.assertEqual(enabled, [["pvesm", "set", "local", "--content", "iso,vztmpl,backup,snippets"]])


def pwd_user():
    import pwd

    return pwd.getpwuid(os.getuid()).pw_name


if __name__ == "__main__":
    unittest.main()
