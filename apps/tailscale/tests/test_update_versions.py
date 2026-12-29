"""The approved update plan forbids downgrades or reinstalling a current package."""

import itertools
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

TASKS = pathlib.Path(__file__).resolve().parent.parent / "src/update"
ANSIBLE = shutil.which("ansible-playbook")
DPKG = shutil.which("dpkg")


@needs_ansible
@unittest.skipUnless(DPKG, "dpkg is not installed")
class UpdateVersionTests(unittest.TestCase):
    def test_only_a_newer_stable_version_invokes_the_package_update(self):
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
                    {"import_tasks": str(TASKS / "compare.yml")},
                    {"import_tasks": str(TASKS / "install.yml")},
                    {"assert": {"that": [f"needs_update.rc == {0 if installed_index < stable_index else 1}"]}},
                ],
            })
        with tempfile.TemporaryDirectory() as directory:
            root = pathlib.Path(directory)
            play = root / "versions.json"
            play.write_text(json.dumps(plays))
            record = root / "packages.jsonl"
            standin = root / "apt-get"
            standin.write_text(
                f"#!{sys.executable}\n"
                "import json, os, sys\n"
                "with open(os.environ['PACKAGE_RECORD'], 'a') as out:\n"
                "    out.write(json.dumps(sys.argv[1:]) + '\\n')\n"
            )
            standin.chmod(0o755)
            result = subprocess.run(
                [ANSIBLE, "-i", "localhost,", str(play)],
                text=True, capture_output=True, check=False, stdin=subprocess.DEVNULL,
                env={**os.environ, "PATH": f"{root}:{os.environ['PATH']}",
                     "PACKAGE_RECORD": str(record)},
            )
            self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
            calls = [json.loads(line) for line in record.read_text().splitlines()]
        self.assertEqual([call[-1] for call in calls], [
            "tailscale=1.106.5", "tailscale=1.106.6", "tailscale=1.106.6"
        ])
        for call in calls:
            self.assertIn("--only-upgrade", call)
            self.assertIn("--no-install-recommends", call)
            self.assertIn("Dpkg::Options::=--force-confold", call)
