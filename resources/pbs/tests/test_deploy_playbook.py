"""Runs the backup user tasks of scripts/deploy.yml against a stand-in proxmox-backup-manager.

The tasks run on localhost with a stand-in Python interpreter that keeps a copy of
every module Ansible stages in a file on its way to the host. A killed deploy leaves
such files behind on the deploying computer, so the task that carries the backup
user's password must stage nothing. Needs `ansible-playbook` (skipped without it).
Run with `python3 -m unittest discover -s tests` from resources/pbs.
"""

import json
import os
import pathlib
import shutil
import subprocess
import sys
import tempfile
import unittest

ROOT = pathlib.Path(__file__).resolve().parent.parent
PLAYBOOK = ROOT / "scripts" / "deploy.yml"
ANSIBLE = shutil.which("ansible")
ANSIBLE_PLAYBOOK = shutil.which("ansible-playbook")
TASKS = ["List PBS users", "Create PBS backup user"]

# Plain letters, so it reads the same in every encoding Ansible writes it in.
PASSWORD = "StandInPbsBackupPassword"

STAND_IN_PBM = f"""#!{sys.executable}
import json, os, sys
with open(os.environ["PBM_CALLS"], "a") as calls:
    calls.write(json.dumps(sys.argv[1:]) + "\\n")
if sys.argv[1:3] == ["user", "list"]:
    print("[]")
"""

# Without pipelining, Ansible writes a module and its arguments to a temporary file,
# copies it to the host and runs `python <file>` there; this keeps a copy of each such
# file. A pipelined module comes on standard input and leaves none.
INTERPRETER = f"""#!{sys.executable}
import os, shutil, sys
if len(sys.argv) > 1 and os.path.isfile(sys.argv[1]):
    staged = os.environ["STAGED_MODULES"]
    shutil.copy(sys.argv[1], os.path.join(staged, f"{{len(os.listdir(staged)):03d}}-{{os.path.basename(sys.argv[1])}}"))
os.execv(sys.executable, [sys.executable, *sys.argv[1:]])
"""


def plays_of(path):
    """A playbook's YAML, read by ansible's own loader."""
    out = subprocess.run(
        [
            ANSIBLE,
            "localhost",
            "--inventory",
            "localhost,",
            "--connection",
            "local",
            "--module-name",
            "debug",
            "--args",
            'msg={{ lookup("file", playbook) | from_yaml }}',
            "--extra-vars",
            f"playbook={path}",
        ],
        check=True,
        capture_output=True,
        text=True,
        env={**os.environ, "ANSIBLE_LOCALHOST_WARNING": "false"},
        stdin=subprocess.DEVNULL,
    ).stdout
    return json.loads(out[out.index("=>") + 2 :])["msg"]


@unittest.skipUnless(ANSIBLE and ANSIBLE_PLAYBOOK, "ansible-playbook is not installed")
class BackupUserTaskTests(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.TemporaryDirectory()
        self.addCleanup(self.dir.cleanup)
        self.root = pathlib.Path(self.dir.name)
        bin_dir = self.root / "bin"
        bin_dir.mkdir()
        pbm = bin_dir / "proxmox-backup-manager"
        pbm.write_text(STAND_IN_PBM)
        pbm.chmod(0o755)
        self.interpreter = self.root / "python"
        self.interpreter.write_text(INTERPRETER)
        self.interpreter.chmod(0o755)
        self.staged = self.root / "staged"
        self.staged.mkdir()
        self.calls_file = self.root / "calls.jsonl"
        (play,) = plays_of(PLAYBOOK)
        self.tasks = {task["name"]: task for task in play["tasks"] if task.get("name") in TASKS}
        self.assertEqual(sorted(self.tasks), sorted(TASKS))

    def run_tasks(self, tasks):
        playbook = self.root / "play.yml"
        # JSON is YAML, so the tasks go back as ansible's loader read them.
        playbook.write_text(
            json.dumps(
                [{"hosts": "localhost", "connection": "local", "gather_facts": False, "tasks": tasks}]
            )
        )
        variables = self.root / "vars.json"
        variables.write_text(
            json.dumps(
                {
                    "ansible_python_interpreter": str(self.interpreter),
                    "pbs_backup_username": "backup",
                    "pbs_backup_password": PASSWORD,
                }
            )
        )
        return subprocess.run(
            [ANSIBLE_PLAYBOOK, "--inventory", "localhost,", "--extra-vars", f"@{variables}", str(playbook)],
            env={
                **os.environ,
                "PATH": f"{self.root / 'bin'}:{os.environ['PATH']}",
                "PBM_CALLS": str(self.calls_file),
                "STAGED_MODULES": str(self.staged),
                # Only a task's own ansible_pipelining turns it on.
                "ANSIBLE_PIPELINING": "False",
                "ANSIBLE_LOCAL_TEMP": str(self.root / "tmp"),
                "ANSIBLE_HOME": str(self.root / "home"),
                "ANSIBLE_NOCOLOR": "1",
                "ANSIBLE_LOCALHOST_WARNING": "False",
            },
            capture_output=True,
            text=True,
            cwd=str(self.root),
            stdin=subprocess.DEVNULL,
        )

    def calls(self):
        return [json.loads(line) for line in self.calls_file.read_text().splitlines()]

    def staged_with_password(self):
        return [m.name for m in sorted(self.staged.iterdir()) if PASSWORD in m.read_text(errors="replace")]

    def test_the_password_reaches_proxmox_backup_manager_and_no_staged_module(self):
        result = self.run_tasks([self.tasks[name] for name in TASKS])

        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertEqual(
            self.calls(),
            [
                ["user", "list", "--output-format", "json"],
                ["user", "create", "backup@pbs", "--password", PASSWORD],
            ],
        )
        # The user list still runs from a staged file, so the copies are kept.
        self.assertNotEqual(list(self.staged.iterdir()), [])
        self.assertEqual(self.staged_with_password(), [])
        self.assertNotIn(PASSWORD, result.stdout + result.stderr)

    def test_without_pipelining_the_password_is_staged(self):
        # Shows the check above would see a staged password.
        create = {key: value for key, value in self.tasks["Create PBS backup user"].items() if key != "vars"}

        result = self.run_tasks([self.tasks["List PBS users"], create])

        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertNotEqual(self.staged_with_password(), [])


if __name__ == "__main__":
    unittest.main()
