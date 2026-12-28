"""Runs src/provision/pve-prepare.yml with ansible-playbook against stand-in Proxmox commands.

`pvesh`, `qm`, `xorriso` and `apt-get` are stand-ins on PATH that record every call. The
GPU is a fake sysfs tree. The playbook runs on localhost, so the tests check which
commands it issues, that a second run changes nothing, that nothing it must not do
happens (no change to an existing mapping, no reboot) and that the Windows password
never reaches the output. Needs `ansible-playbook` (skipped without it). Run with
`python3 -m unittest discover -s tests` from resources/windows-dev.
"""

import base64
import json
import re
import os
import pathlib
import shutil
import subprocess
import sys
import tempfile
import unittest
from xml.etree import ElementTree

from fake_sysfs import FakeSysfs
import leftovers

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
if name == "xorriso":
    open(argv[argv.index("-o") + 1], "w").write("iso built from " + argv[-1])
    sys.exit(0)
if name == "apt-get":
    sys.exit(0)
answers = json.load(open(os.environ["STUB_ANSWERS"]))
for length in range(len(argv), -1, -1):
    answer = answers.get(" ".join([name] + argv[:length]))
    if answer is not None:
        break
answer = answer or {{}}
sys.stdout.write(answer.get("stdout", ""))
sys.exit(answer.get("rc", 0))
"""

SECRET = "pa$$ w0rd<&>'\""
WINDOWS_ISO = "nas-iso:iso/Win11_24H2_English_x64.iso"
VIRTIO_ISO = "nas-iso:iso/virtio-win-0.1.266.iso"
OTHER_ISO = "nas-iso:iso/ubuntu-24.04.iso"


@unittest.skipUnless(ANSIBLE and os.name != "nt", "ansible-playbook needs a POSIX control machine")
class PvePrepareTests(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.TemporaryDirectory()
        self.addCleanup(self.dir.cleanup)
        self.root = pathlib.Path(self.dir.name)
        bin_dir = self.root / "bin"
        bin_dir.mkdir()
        for command in ("pvesh", "qm", "xorriso", "apt-get"):
            stub = bin_dir / command
            stub.write_text(STUB)
            stub.chmod(0o755)
        self.calls_file = self.root / "calls.jsonl"
        self.storage = self.root / "vz"
        (self.storage / "template" / "iso").mkdir(parents=True)
        self.staging = self.root / "staging"
        self.tfvars = self.root / "windows-dev.auto.tfvars.json"
        self.sysfs = FakeSysfs(self.root / "sys")
        self.sysfs.card()
        self.sysfs.kvm()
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
        # No guest 30000 yet: `qm config` fails for a guest that does not exist.
        self.answer("qm config 30000", rc=2)
        self.listing([WINDOWS_ISO, VIRTIO_ISO, OTHER_ISO])
        self.mappings([])
        self.answer(
            "pvesh get /storage/local",
            json.dumps({"storage": "local", "type": "dir", "path": str(self.storage), "content": "iso,vztmpl,backup"}),
        )

    def answer(self, command, stdout="", rc=0):
        self.answers[command] = {"stdout": stdout, "rc": rc}

    def listing(self, volumes):
        self.answer(
            "pvesh get /nodes/pve-next/storage/nas-iso/content",
            json.dumps([{"volid": volume, "content": "iso"} for volume in volumes]),
        )

    def mappings(self, existing):
        self.answer("pvesh get /cluster/mapping/pci", json.dumps(existing))

    def calls(self):
        if not self.calls_file.exists():
            return []
        return [json.loads(line) for line in self.calls_file.read_text().splitlines()]

    def writes(self):
        return [c for c in self.calls() if c[:2] == ["pvesh", "create"] or c[0] in ("xorriso", "apt-get")]

    def run_play(self, variables=None):
        import pwd

        extra = self.root / "vars.json"
        extra.write_text(
            json.dumps(
                {
                    "ansible_python_interpreter": sys.executable,
                    "ansible_connection": "local",
                    "ansible_become": False,
                    "unattend_owner": pwd.getpwuid(os.getuid()).pw_name,
                    "unattend_group": str(os.getgid()),
                    "sysfs_root": str(self.sysfs.root),
                    "unattend_staging_dir": str(self.staging),
                    "tfvars_path": str(self.tfvars),
                    "vm_id": "30000",
                    "vm_in_state": False,
                    "windows_username": "dev",
                    "windows_password": SECRET,
                    "authorized_ssh_keys": ["ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIGMMsM+WlZcz8sWFxxyioi0EhuFQUwUPHTC6y3qPyJto dev'key"],
                    **(variables or {}),
                }
            )
        )
        (self.root / "answers.json").write_text(json.dumps(self.answers))
        if self.calls_file.exists():
            self.calls_file.unlink()
        return subprocess.run(
            [ANSIBLE, "-i", "localhost,", "-e", f"@{extra}", str(PLAYBOOK)],
            env=self.env,
            capture_output=True,
            text=True,
            cwd=str(self.root), stdin=subprocess.DEVNULL)

    def assertSucceeded(self, result):
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)

    def assertNoSecret(self, result):
        output = result.stdout + result.stderr
        self.assertNotIn(SECRET, output)
        self.assertNotIn("pa$$", output)

    def test_a_fresh_run_creates_both_mappings_builds_the_iso_and_writes_the_tfvars(self):
        result = self.run_play()
        self.assertSucceeded(result)
        creates = [c for c in self.calls() if c[:2] == ["pvesh", "create"]]
        self.assertEqual(
            creates,
            [
                [
                    "pvesh", "create", "/cluster/mapping/pci", "--id", "rtx5080-gpu", "--map",
                    "node=pve-next,path=0000:01:00.0,id=10de:2c02,subsystem-id=1043:89f1,iommugroup=14",
                ],
                [
                    "pvesh", "create", "/cluster/mapping/pci", "--id", "rtx5080-audio", "--map",
                    "node=pve-next,path=0000:01:00.1,id=10de:22e9,subsystem-id=1043:89f1,iommugroup=14",
                ],
            ],
        )
        iso = self.storage / "template" / "iso" / "windows-dev-autounattend.iso"
        self.assertTrue(iso.exists())
        self.assertEqual(iso.stat().st_mode & 0o777, 0o600)
        (build,) = [c for c in self.calls() if c[0] == "xorriso"]
        self.assertEqual(build[-1], str(self.staging))
        self.assertIn("AUTOUNATTEND", build)
        self.assertEqual(
            json.loads(self.tfvars.read_text()),
            {"windowsIso": WINDOWS_ISO, "virtioIso": VIRTIO_ISO, "unattendIso": "local:iso/windows-dev-autounattend.iso"},
        )
        self.assertNoSecret(result)

    # HOO-217: Terraform gives no error for an empty or wrong place for the state, so the play
    # stops before it puts the autounattend ISO (with the Windows password) on the host.
    def test_a_guest_that_exists_and_is_not_in_the_state_stops_the_play_before_any_write(self):
        self.answer("qm config 30000", stdout="name: windows-dev\n")
        result = self.run_play()
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("does not hold it", result.stdout + result.stderr)
        self.assertEqual(self.writes(), [])
        self.assertFalse(self.tfvars.exists())

    def test_a_guest_that_exists_and_is_in_the_state_goes_on(self):
        self.answer("qm config 30000", stdout="name: windows-dev\n")
        self.assertSucceeded(self.run_play({"vm_in_state": True}))

    def test_the_answer_file_installs_windows_11_without_bypasses(self):
        self.assertSucceeded(self.run_play({"windows_product_key": "AAAAA-BBBBB-CCCCC-DDDDD-EEEEE"}))
        answer = (self.staging / "autounattend.xml").read_text()
        ElementTree.fromstring(answer)  # well-formed, including the escaped password
        self.assertEqual((self.staging / "autounattend.xml").stat().st_mode & 0o777, 0o600)
        # UEFI-safe GPT layout on the first disk.
        for part in ("<Type>EFI</Type>", "<Type>MSR</Type>", "<Type>Primary</Type>", "<Format>FAT32</Format>"):
            self.assertIn(part, answer)
        self.assertIn("<PartitionID>3</PartitionID>", answer)
        # The virtio storage and network drivers, from the virtio-win ISO's layout.
        self.assertIn(r"<Path>E:\vioscsi\w11\amd64</Path>", answer)
        self.assertIn(r"<Path>E:\NetKVM\w11\amd64</Path>", answer)
        self.assertIn("<Value>Windows 11 Pro</Value>", answer)
        self.assertIn("<Key>AAAAA-BBBBB-CCCCC-DDDDD-EEEEE</Key>", answer)
        # Requirements are met by the VM, not bypassed.
        for hack in ("LabConfig", "BypassTPMCheck", "BypassSecureBootCheck", "BypassRAMCheck", "BypassNRO"):
            self.assertNotIn(hack, answer)
        # The password is written XML-escaped, so special characters survive.
        self.assertIn("pa$$ w0rd&lt;&amp;&gt;&#39;&#34;", answer)
        # The script keeps the key as one PowerShell string even with a quote in it.
        script = (self.staging / "enable-ssh.ps1").read_text()
        payload = re.search(r"\$encoded = '([A-Za-z0-9+/=]*)'", script).group(1)
        self.assertEqual(base64.b64decode(payload).decode(), "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIGMMsM+WlZcz8sWFxxyioi0EhuFQUwUPHTC6y3qPyJto dev'key")
        self.assertNotIn("pa$$", script)
        self.assertNotIn("pa$$", (self.staging / "firstlogon.ps1").read_text())
        # SSH is set up first, in its own command, before the guest tools.
        self.assertLess(answer.index("enable-ssh.ps1"), answer.index("firstlogon.ps1"))

    # A run killed while Ansible stages a file leaves it on the computer that ran it.
    def test_no_file_ansible_stages_holds_the_password_or_the_product_key(self):
        staged = self.root / "staged"
        staged.mkdir()
        self.env["STAGED_FILES"] = str(staged)
        self.env["ANSIBLE_CONNECTION_PLUGINS"] = str(APP.parent.parent / "packages" / "ansible" / "testing" / "connection_plugins")
        key = "PKEYA-BBBBB-CCCCC-DDDDD-EEEEE"
        self.assertSucceeded(self.run_play({"ansible_connection": "staging", "windows_product_key": key}))
        answer = (self.staging / "autounattend.xml").read_text()
        self.assertIn("pa$$ w0rd&lt;&amp;&gt;&#39;&#34;", answer)
        self.assertIn(f"<Key>{key}</Key>", answer)
        # The other tasks still stage their modules and the first-logon scripts, so the copies work.
        self.assertNotEqual(list(staged.iterdir()), [])
        self.assertEqual(
            [path.name for path in staged.iterdir()
             if any(secret in path.read_text(errors="replace") for secret in ("pa$$", "pa$$ w0rd&lt;", key))],
            [])

    def test_without_a_product_key_the_answer_file_uses_the_generic_install_key(self):
        self.assertSucceeded(self.run_play())
        answer = (self.staging / "autounattend.xml").read_text()
        # Setup stops on the Product key page unless a key is always supplied.
        self.assertIn("<Key>VK7JG-NPHTM-C97JM-9MPGT-3V66T</Key>", answer)
        self.assertIn("<WillShowUI>Never</WillShowUI>", answer)
        self.assertEqual(answer.count("<ProductKey>"), 1)

    def test_a_second_run_changes_nothing(self):
        self.assertSucceeded(self.run_play())
        existing = [
            {"id": "rtx5080-gpu", "map": ["node=pve-next,path=0000:01:00.0,id=10de:2c02,iommugroup=14"]},
            {"id": "rtx5080-audio", "map": ["node=pve-next,path=0000:01:00.1,id=10de:22e9,iommugroup=14"]},
        ]
        self.mappings(existing)
        result = self.run_play()
        self.assertSucceeded(result)
        self.assertEqual(self.writes(), [])
        self.assertIn("changed=0", result.stdout)

    def test_a_changed_answer_file_rebuilds_the_iso(self):
        self.assertSucceeded(self.run_play())
        self.mappings(
            [
                {"id": "rtx5080-gpu", "map": ["node=pve-next,path=0000:01:00.0,id=10de:2c02"]},
                {"id": "rtx5080-audio", "map": ["node=pve-next,path=0000:01:00.1,id=10de:22e9"]},
            ]
        )
        self.assertSucceeded(self.run_play({"windows_timezone": "UTC"}))
        self.assertEqual([c[0] for c in self.writes()], ["xorriso"])

    def test_a_mapping_that_points_at_another_device_is_not_touched(self):
        self.mappings([{"id": "rtx5080-gpu", "map": ["node=pve-next,path=0000:09:00.0,id=10de:2c02"]}])
        result = self.run_play()
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("does not map 0000:01:00.0", result.stdout + result.stderr)
        self.assertEqual(self.writes(), [])

    def test_a_card_that_is_not_bound_to_vfio_stops_the_play_before_any_change(self):
        shutil.rmtree(self.sysfs.root)
        self.sysfs = FakeSysfs(self.root / "sys")
        self.sysfs.card(driver="nouveau")
        self.sysfs.kvm()
        result = self.run_play()
        self.assertNotEqual(result.returncode, 0)
        output = result.stdout + result.stderr
        self.assertIn("not ready to be passed through", output)
        self.assertIn("not vfio-pci", output)
        self.assertEqual(self.writes(), [])
        self.assertFalse(self.tfvars.exists())

    def test_nested_virtualization_on_amd_passes_too(self):
        shutil.rmtree(self.sysfs.root / "module")
        self.sysfs.kvm("kvm_amd", "1")
        self.assertSucceeded(self.run_play())

    def test_nested_virtualization_off_stops_the_play_before_any_change(self):
        for module, value in (("kvm_intel", "N"), ("kvm_amd", "0")):
            shutil.rmtree(self.sysfs.root / "module", ignore_errors=True)
            self.sysfs.kvm(module, value)
            result = self.run_play()
            self.assertNotEqual(result.returncode, 0)
            output = result.stdout + result.stderr
            self.assertIn("nested virtualization off", output)
            self.assertIn("Hyper-V and nested virtualization", output)
            self.assertEqual(self.writes(), [])
            self.assertFalse(self.tfvars.exists())

    def test_no_kvm_module_stops_the_play(self):
        shutil.rmtree(self.sysfs.root / "module")
        result = self.run_play()
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("nested virtualization off", result.stdout + result.stderr)

    def test_the_nested_check_is_skipped_once_windows_is_installed(self):
        shutil.rmtree(self.sysfs.root / "module")
        self.assertSucceeded(self.run_play({"install_media": False}))

    def test_two_virtio_isos_stop_the_play_and_name_both(self):
        self.listing([WINDOWS_ISO, VIRTIO_ISO, "nas-iso:iso/virtio-win-0.1.285.iso"])
        result = self.run_play()
        self.assertNotEqual(result.returncode, 0)
        output = result.stdout + result.stderr
        self.assertIn("found 2", output)
        self.assertIn("virtio-win-0.1.285.iso", output)
        self.assertFalse(self.tfvars.exists())

    def test_a_volume_chosen_by_hand_settles_an_ambiguous_listing(self):
        self.listing([WINDOWS_ISO, VIRTIO_ISO, "nas-iso:iso/virtio-win-0.1.285.iso"])
        self.assertSucceeded(self.run_play({"virtio_iso_volume": "nas-iso:iso/virtio-win-0.1.285.iso"}))
        self.assertEqual(json.loads(self.tfvars.read_text())["virtioIso"], "nas-iso:iso/virtio-win-0.1.285.iso")

    def test_a_missing_windows_iso_stops_the_play(self):
        self.listing([VIRTIO_ISO, OTHER_ISO])
        result = self.run_play()
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("Expected one Windows 11 ISO", result.stdout + result.stderr)

    def test_xorriso_is_installed_only_when_missing(self):
        result = self.run_play({"iso_builder": "windows-dev-no-such-builder"})
        # The stand-in is gone, so the install runs and the build then fails: the
        # point is the install was attempted exactly once.
        self.assertEqual([c for c in self.calls() if c[0] == "apt-get"], [["apt-get", "install", "--yes", "xorriso"]])
        self.assertNotEqual(result.returncode, 0)

    def test_after_the_install_the_iso_and_the_staged_files_are_removed(self):
        self.assertSucceeded(self.run_play())
        result = self.run_play({"install_media": False})
        self.assertSucceeded(result)
        self.assertFalse((self.storage / "template" / "iso" / "windows-dev-autounattend.iso").exists())
        self.assertFalse(self.staging.exists())
        self.assertEqual([c for c in self.calls() if c[:2] == ["pvesh", "create"]], [])

    def test_the_removal_is_a_no_op_when_nothing_is_left(self):
        result = self.run_play({"install_media": False})
        self.assertSucceeded(result)
        self.assertIn("changed=0", result.stdout)

    def test_the_password_stays_out_of_the_output_even_when_a_task_fails(self):
        self.listing([])
        result = self.run_play()
        self.assertNotEqual(result.returncode, 0)
        self.assertNoSecret(result)


if __name__ == "__main__":
    unittest.main()
