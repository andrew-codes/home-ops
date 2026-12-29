"""Runs scripts/offsite-prune.yml on this computer against a stand-in proxmox-backup-manager.

The prune jobs it starts from are what `prune-job list --output-format json` printed on a real
Proxmox Backup Server 4, and the stand-in applies `prune-job update` to them. Like that server, it
refuses an update whose `--digest` is not the SHA-256 of the file that holds the jobs. Needs
`ansible-playbook` (skipped without it). Run with `python3 -m unittest discover -s tests` from
resources/pbs.
"""

import concurrent.futures
import hashlib
import itertools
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
import hashlib, json, os, sys
args = sys.argv[1:]
with open(os.environ["PBM_CALLS"], "a") as calls:
    calls.write(json.dumps(args) + "\\n")
with open(os.environ["PBM_JOBS"]) as f:
    jobs = json.load(f)
if args[:2] == ["prune-job", "list"]:
    print(json.dumps(jobs))
    if "PBM_JOBS_AFTER_LIST" in os.environ:
        with open(os.environ["PBM_JOBS"], "w") as f:
            f.write(os.environ["PBM_JOBS_AFTER_LIST"])
    sys.exit()
(job,) = [job for job in jobs if job["id"] == args[2]]
if args[:2] == ["prune-job", "show"]:
    print(json.dumps(job))
elif args[:2] == ["prune-job", "update"]:
    options = list(zip(args[3::2], args[4::2]))
    with open(os.environ["PBM_JOBS"], "rb") as f:
        current = hashlib.sha256(f.read()).hexdigest()
        if dict(options).get("--digest", current) != current:
            sys.exit("Error: detected modified configuration - file changed by other user? Try again.")
    for flag, value in options:
        if flag == "--digest":
            continue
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

    def run_play(self, jobs, check=False, folder=None, changed_after_list=None):
        folder = folder or self.root
        jobs_file, calls_file = folder / "jobs.json", folder / "calls.jsonl"
        jobs_file.write_text(json.dumps(jobs))
        calls_file.write_text("")
        variables = {"ansible_connection": "local", "ansible_become": False, "ansible_python_interpreter": sys.executable, "pbs_offsite_prune_check": check, "pbs_prune_config": str(jobs_file)}
        changed = {} if changed_after_list is None else {"PBM_JOBS_AFTER_LIST": json.dumps(changed_after_list)}
        return subprocess.run(
            [ANSIBLE_PLAYBOOK, "--inventory", "localhost,", "--extra-vars", json.dumps(variables), str(PLAYBOOK)],
            env={**os.environ, **changed, "PATH": f"{self.root / 'bin'}:{os.environ['PATH']}", "PBM_CALLS": str(calls_file), "PBM_JOBS": str(jobs_file), "ANSIBLE_HOME": str(folder / "home"), "ANSIBLE_LOCAL_TEMP": str(folder / "tmp"), "ANSIBLE_NOCOLOR": "1", "ANSIBLE_LOCALHOST_WARNING": "False"},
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

    # The user's ask and the goal, for whatever keep rules the hand-made job has: it ends with keep-last 4
    # as its only keep rule, and every other field and job stays. Every case: each of the five other rules
    # there or not, with keep-last absent, already 4, or larger.
    def test_every_mix_of_keep_rules_ends_as_keep_last_4_only(self):
        others = {"keep-hourly": 24, "keep-daily": 7, "keep-weekly": 4, "keep-monthly": 3, "keep-yearly": 1}
        rest = {"id": "offsite-prune", "schedule": "sun 05:00", "store": "backblaze-offsite", "comment": "made by hand"}
        cases = [
            {**rest, **{rule: others[rule] for rule, there in zip(others, mix) if there}, **({} if last is None else {"keep-last": last})}
            for mix in itertools.product([False, True], repeat=len(others))
            for last in (None, 4, 30)
        ]

        def run_case(number):
            folder = self.root / str(number)
            folder.mkdir()
            result = self.run_play([cases[number], MAIN], folder=folder)
            return result, json.loads((folder / "jobs.json").read_text())

        with concurrent.futures.ThreadPoolExecutor(max_workers=4) as pool:
            for job, (result, jobs) in zip(cases, pool.map(run_case, range(len(cases)))):
                with self.subTest(job=job):
                    self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
                    self.assertEqual(jobs, [{**rest, "keep-last": 4}, MAIN])

    # The goal: a check mode that prints the setting before and after.
    def test_check_mode_prints_both_settings_and_changes_nothing(self):
        result = self.run_play([OFFSITE, MAIN], check=True)

        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertEqual(self.updates(), [])
        self.assertEqual(self.printed(result, "Setting before"), OFFSITE)
        self.assertEqual(self.printed(result, "Setting a run without PBS_CHECK would leave (nothing was changed)"), KEPT)

    # The goal: datastore main is never touched, also when the job changes while the command runs.
    def test_an_id_that_names_a_job_of_main_by_the_time_of_the_write_is_not_written(self):
        moved = [{**MAIN, "id": "offsite-prune"}]

        result = self.run_play([OFFSITE, MAIN], changed_after_list=moved)

        self.assertNotEqual(result.returncode, 0, result.stdout)
        self.assertEqual(self.jobs(), moved)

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
