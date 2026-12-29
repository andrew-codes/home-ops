"""Runs scripts/qdevice.yml's removal of a leftover setup key, on this computer.

The key line is built from the settings the cluster join of apps/pve writes it with, so a marker
that changes on one side only fails here. The tasks before it (package, firewall, service) need a
real Debian system. Needs `ansible-playbook`.
Run with `python3 -m unittest discover -s tests` from resources/pbs.
"""

import json
import os
import pathlib
import subprocess
import sys
import tempfile
import unittest

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))

import leftovers  # noqa: E402
from needs_ansible import needs_ansible  # noqa: E402
from test_deploy_playbook import ANSIBLE, ANSIBLE_PLAYBOOK, ROOT, plays_of  # noqa: E402

leftovers.begin()

JOIN_SETTINGS = ROOT.parent.parent / "apps" / "pve" / "src" / "deploy" / "vars" / "cluster.yml"
OWN_KEY = "ssh-ed25519 AAAAown admin@laptop"


@needs_ansible
@unittest.skipIf(ANSIBLE_PLAYBOOK and not ANSIBLE, "ansible is not installed")
class LeftoverSetupKeyTests(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = pathlib.Path(folder.name)
        self.keys = self.root / "authorized_keys"

    def run_removal(self):
        variables = {"ansible_connection": "local", "ansible_become": False, "ansible_python_interpreter": sys.executable, "pbs_root_authorized_keys": str(self.keys)}
        return subprocess.run(
            [ANSIBLE_PLAYBOOK, "--inventory", "localhost,", "--extra-vars", json.dumps(variables), "--start-at-task", "Take away a setup key a cluster join left behind", str(ROOT / "scripts" / "qdevice.yml")],
            env={**os.environ, "ANSIBLE_HOME": str(self.root / "home"), "ANSIBLE_LOCAL_TEMP": str(self.root / "tmp"), "ANSIBLE_NOCOLOR": "1", "ANSIBLE_LOCALHOST_WARNING": "False"},
            capture_output=True,
            text=True,
            stdin=subprocess.DEVNULL,
        )

    def test_the_line_a_join_left_is_gone_and_every_other_key_stays(self):
        marker = plays_of(JOIN_SETTINGS)["cluster_grant_marker"]
        self.keys.write_text('%s\nrestrict,from="192.0.2.5",expiry-time="20990101000000Z" ssh-rsa AAAAsetup %s\n' % (OWN_KEY, marker))

        result = self.run_removal()

        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertEqual(self.keys.read_text(), OWN_KEY + "\n")

    def test_a_vm_whose_root_has_no_key_file_stays_without_one(self):
        result = self.run_removal()

        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertIn("changed=0", result.stdout)
        self.assertFalse(self.keys.exists())


if __name__ == "__main__":
    unittest.main()
