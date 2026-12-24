"""Checks how long Ansible waits for each background step of the deployment to start.

The user's ask this holds: every background step gets 60 seconds to start, because Ansible's own
5 seconds stopped one on a busy guest. Skipped without `ansible-playbook`.

Each real playbook runs from each of its background steps on, over SSH as scripts/deploy.ts sets
it. A stand-in `ssh` keeps what Ansible sends to Windows for the step and then reports a lost
connection, which ends the run. No host contact, and no step ever runs.
"""

import base64
import gzip
import json
import pathlib
import subprocess
import tempfile
import unittest

import leftovers
from test_deploy import ANSIBLE, PLAYBOOK, plays_of

leftovers.begin()

DEPLOYMENT = PLAYBOOK.parent


def background_steps(tasks, folder):
    for task in tasks:
        if "async" in task:
            yield task["name"]
        for part in ("block", "rescue", "always"):
            yield from background_steps(task.get(part, []), folder)
        if imported := task.get("ansible.builtin.import_tasks"):
            file = folder / imported
            yield from background_steps(plays_of(file), file.parent)


def sent_manifest(sent):
    """The actions Ansible sent to Windows for one step, read from what went over the connection."""
    # Ansible's own wrapper, four NUL characters, then the actions Windows is to take.
    _, manifest = sent.split("\0\0\0\0")
    # Plain JSON up to Ansible 2.21, gzipped and base64-encoded from 2.22.
    if not manifest.lstrip().startswith("{"):
        manifest = gzip.decompress(base64.b64decode(manifest))
    return json.loads(manifest)


@unittest.skipUnless(ANSIBLE, "ansible-playbook is not installed")
class BackgroundStepTests(unittest.TestCase):
    def start_limit(self, playbook, step):
        with tempfile.TemporaryDirectory() as tmp:
            ssh, sent = pathlib.Path(tmp, "ssh"), pathlib.Path(tmp, "sent")
            ssh.write_text(f"#!/bin/sh\ncat > '{sent}'\nexit 255\n")
            ssh.chmod(0o755)
            variables = {
                "ansible_connection": "ssh",
                "ansible_shell_type": "powershell",
                "ansible_ssh_executable": str(ssh),
                # Registered by a task before the Infinitary step.
                "infinitary_script": {"dest": "infinitary.ps1"},
            }
            result = subprocess.run(
                [ANSIBLE, "--inventory", "windows-dev.invalid,", "--extra-vars", json.dumps(variables),
                 "--start-at-task", step, str(playbook)],
                capture_output=True, text=True, stdin=subprocess.DEVNULL, timeout=120)
            self.assertTrue(sent.exists(), result.stdout + result.stderr)
            manifest = sent_manifest(sent.read_text())
        (start,) = [a for a in manifest["actions"] if a["name"] == "async_wrapper.ps1"]
        return start["params"]["StartupTimeout"]

    def test_every_background_step_gets_60_seconds_to_start(self):
        limits = {
            f"{playbook.name}: {step}": self.start_limit(playbook, step)
            for playbook in sorted(DEPLOYMENT.glob("*.yml"))
            for play in plays_of(playbook)
            for step in background_steps(play["tasks"], DEPLOYMENT)
        }
        self.assertEqual(set(limits.values()), {60}, json.dumps(limits, indent=2))


if __name__ == "__main__":
    unittest.main()
