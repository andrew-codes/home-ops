"""The approved update plan forbids downgrades or reinstalling a current package."""

import itertools
import json
import pathlib
import shutil
import subprocess
import tempfile
import unittest

COMPARE = pathlib.Path(__file__).resolve().parent.parent / "src/update/compare.yml"
ANSIBLE = shutil.which("ansible-playbook")
DPKG = shutil.which("dpkg")


@unittest.skipUnless(ANSIBLE and DPKG, "ansible-playbook and dpkg are required")
class UpdateVersionTests(unittest.TestCase):
    def test_only_a_newer_stable_version_selects_an_upgrade(self):
        # These stable releases were reported by the approved inventory.
        versions = ("1.104.7", "1.106.5", "1.106.6")
        plays = []
        for (installed_index, installed), (stable_index, stable) in itertools.product(
            enumerate(versions), repeat=2
        ):
            plays.append({
                "hosts": "localhost",
                "connection": "local",
                "gather_facts": False,
                "vars": {
                    "installed_tailscale": {"stdout": f"installed {installed}"},
                    "stable_versions": {"stdout_lines": [
                        f"tailscale | {stable} | https://pkgs.tailscale.com/stable/ubuntu noble/main arm64 Packages"
                    ]},
                },
                "tasks": [
                    {"import_tasks": str(COMPARE)},
                    {"assert": {"that": [f"needs_update.rc == {0 if installed_index < stable_index else 1}"]}},
                ],
            })
        with tempfile.TemporaryDirectory() as directory:
            play = pathlib.Path(directory) / "versions.json"
            play.write_text(json.dumps(plays))
            result = subprocess.run(
                [ANSIBLE, "-i", "localhost,", str(play)],
                text=True, capture_output=True, check=False,
            )
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
