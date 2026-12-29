"""Runs scripts/offsite-prune.yml on this computer against a stand-in proxmox-backup-manager.

The prune jobs it starts from are what `prune-job list --output-format json` printed on a real
Proxmox Backup Server 4, and the stand-in applies `prune-job update` to them. Needs
`ansible-playbook` (skipped without it). Run with `python3 -m unittest discover -s tests` from
resources/pbs.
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
from test_deploy_playbook import ANSIBLE_PLAYBOOK, ROOT  # noqa: E402

leftovers.begin()

PLAYBOOK = ROOT / "scripts" / "offsite-prune.yml"

OFFSITE = {"id": "offsite-prune", "keep-daily": 7, "keep-monthly": 3, "keep-weekly": 4, "schedule": "sun 05:00", "store": "backblaze-offsite"}
MAIN = {"id": "prune-main", "keep-daily": 7, "keep-monthly": 3, "keep-weekly": 4, "schedule": "daily", "store": "main"}
KEPT = {"id": "offsite-prune", "keep-last": 4, "schedule": "sun 05:00", "store": "backblaze-offsite"}

STAND_IN_PBM = f"""#!{sys.executable}
import json, os, sys
args = sys.argv[1:]
with open(os.environ["PBM_CALLS"], "a") as calls:
    calls.write(json.dumps(args) + "\\n")
with open(os.environ["PBM_JOBS"]) as f:
    jobs = json.load(f)
if args[:2] == ["prune-job", "list"]:
    print(json.dumps(jobs))
    sys.exit()
(job,) = [job for job in jobs if job["id"] == args[2]]
if args[:2] == ["prune-job", "show"]:
    print(json.dumps(job))
elif args[:2] == ["prune-job", "update"]:
    for flag, value in zip(args[3::2], args[4::2]):
        if flag == "--delete":
            del job[value]
        else:
            job[flag[2:]] = int(value)
    with open(os.environ["PBM_JOBS"], "w") as f:
        json.dump(jobs, f)
else:
    sys.exit(2)
"""


@unittest.skipUnless(ANSIBLE_PLAYBOOK, "ansible-playbook is not installed")
class OffsitePruneTests(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = pathlib.Path(folder.name)
        (self.root / "bin").mkdir()
        pbm = self.root / "bin" / "proxmox-backup-manager"
        pbm.write_text(STAND_IN_PBM)
        pbm.chmod(0o755)
        self.jobs_file = self.root / "jobs.json"
        self.calls_file = self.root / "calls.jsonl"

    def run_play(self, jobs, check=False):
        self.jobs_file.write_text(json.dumps(jobs))
        self.calls_file.write_text("")
        variables = {"ansible_connection": "local", "ansible_become": False, "ansible_python_interpreter": sys.executable, "pbs_offsite_prune_check": check}
        return subprocess.run(
            [ANSIBLE_PLAYBOOK, "--inventory", "localhost,", "--extra-vars", json.dumps(variables), str(PLAYBOOK)],
            env={**os.environ, "PATH": f"{self.root / 'bin'}:{os.environ['PATH']}", "PBM_CALLS": str(self.calls_file), "PBM_JOBS": str(self.jobs_file), "ANSIBLE_HOME": str(self.root / "home"), "ANSIBLE_LOCAL_TEMP": str(self.root / "tmp"), "ANSIBLE_NOCOLOR": "1", "ANSIBLE_LOCALHOST_WARNING": "False"},
            capture_output=True,
            text=True,
            stdin=subprocess.DEVNULL,
        )

    def jobs(self):
        return json.loads(self.jobs_file.read_text())

    def updates(self):
        calls = [json.loads(line) for line in self.calls_file.read_text().splitlines()]
        return [call for call in calls if call[1] == "update"]

    def printed(self, result, task):
        """What a debug task of the run printed."""
        after_title = result.stdout.split(f"TASK [{task}]", 1)[1]
        block = after_title[after_title.index("=> ") + 3 :]
        return json.JSONDecoder().raw_decode(block)[0]["msg"]

    # The user's ask: keep only the last 4 backups. The goal: change the offsite prune job only.
    def test_the_offsite_job_keeps_the_last_4_and_every_other_job_stays(self):
        result = self.run_play([OFFSITE, MAIN])

        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertEqual(self.jobs(), [KEPT, MAIN])
        self.assertEqual(self.printed(result, "Setting before"), OFFSITE)
        self.assertEqual(self.printed(result, "Setting after"), KEPT)

    # The goal: a check mode that prints the setting before and after.
    def test_check_mode_prints_both_settings_and_changes_nothing(self):
        result = self.run_play([OFFSITE, MAIN], check=True)

        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertEqual(self.updates(), [])
        self.assertEqual(self.printed(result, "Setting before"), OFFSITE)
        self.assertEqual(self.printed(result, "Setting a run without PBS_CHECK would leave (nothing was changed)"), KEPT)

    def test_a_job_that_already_keeps_the_last_4_is_not_written(self):
        result = self.run_play([KEPT, MAIN])

        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertEqual(self.updates(), [])
        self.assertIn("changed=0", result.stdout)

    # The goal: nothing but that job changes, and the job has to bound every machine.
    def test_an_unclear_or_partial_job_stops_the_run_unchanged(self):
        cases = {
            "no offsite job": [MAIN],
            "two offsite jobs": [OFFSITE, {**OFFSITE, "id": "offsite-2"}, MAIN],
            "a disabled job": [{**OFFSITE, "disable": True}, MAIN],
            "a job of one namespace": [{**OFFSITE, "ns": "lab"}, MAIN],
            "a job of one depth": [{**OFFSITE, "max-depth": 0}, MAIN],
        }
        for name, jobs in cases.items():
            with self.subTest(name):
                result = self.run_play(jobs)

                self.assertNotEqual(result.returncode, 0, result.stdout)
                self.assertIn("Nothing was changed", result.stdout)
                self.assertEqual(self.updates(), [])


if __name__ == "__main__":
    unittest.main()
