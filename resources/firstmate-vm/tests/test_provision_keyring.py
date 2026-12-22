"""Runs the two keyring tasks at the head of src/provision/provision.yml against a stand-in `qm`.

The intent is the brief's: the VM's args name the host's password file. Terraform only warns
when it could not change a running VM, so the playbook is what stops the run. Needs
`ansible-playbook` (skipped without it). Run with `python3 -m unittest discover -s tests`
from resources/firstmate-vm.
"""

import json
import os
import pathlib
import shutil
import subprocess
import sys
import tempfile
import unittest

APP = pathlib.Path(__file__).resolve().parent.parent
PLAYBOOK = APP / "src" / "provision" / "provision.yml"
ANSIBLE = shutil.which("ansible-playbook")
CREDENTIAL = "/var/lib/firstmate-vm/keyring.smbios"


@unittest.skipUnless(ANSIBLE, "ansible-playbook is not installed")
class ProvisionKeyringTests(unittest.TestCase):
    def run_play(self, config):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        root = pathlib.Path(directory.name)
        # `qm config` answers with the settings; the guest agent answers its ping.
        qm = root / "qm"
        qm.write_text(f"#!{sys.executable}\nimport sys\nif sys.argv[1] == 'config':\n    sys.stdout.write({config!r})\n")
        qm.chmod(0o755)
        extra = root / "vars.json"
        extra.write_text(json.dumps({
            "ansible_python_interpreter": sys.executable,
            "ansible_connection": "local",
            "ansible_become": False,
            "vm_id": "30100",
            "keyring_credential_file": CREDENTIAL,
        }))
        # Only the pve-next play: the other one waits for a real SSH port.
        env = dict(os.environ, PATH=f"{root}:{os.environ['PATH']}", ANSIBLE_LOCAL_TEMP=str(root / "tmp"),
                   ANSIBLE_HOME=str(root / "home"), ANSIBLE_NOCOLOR="1", ANSIBLE_LOCALHOST_WARNING="False",
                   ANSIBLE_INVENTORY_UNPARSED_WARNING="False")
        return subprocess.run(
            [ANSIBLE, "--inventory", "localhost,", "--extra-vars", f"@{extra}", str(PLAYBOOK)],
            env=env, capture_output=True, text=True, stdin=subprocess.DEVNULL)

    def test_goes_on_when_the_vm_settings_name_the_password_file(self):
        result = self.run_play(f"args: -smbios type=11,path={CREDENTIAL}\nname: firstmate\n")
        self.assertIn("Wait for the guest agent to answer", result.stdout)
        self.assertNotIn("do not name", result.stdout)

    def test_stops_when_the_vm_settings_do_not_name_the_password_file(self):
        self.fail("deliberate break for gate proof")
        for config in ("name: firstmate\n", "args: -smbios type=11,path=/tmp/other\nname: firstmate\n"):
            with self.subTest(config.splitlines()[0]):
                result = self.run_play(config)
                self.assertNotEqual(result.returncode, 0)
                self.assertIn("do not name", result.stdout)
                self.assertNotIn("Wait for the guest agent to answer", result.stdout)


if __name__ == "__main__":
    unittest.main()
