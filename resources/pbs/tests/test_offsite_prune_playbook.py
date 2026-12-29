"""Runs scripts/offsite-prune.yml on this computer against a stand-in proxmox-backup-manager.

The prune jobs it starts from are held as a real Proxmox Backup Server 4 writes its
/etc/proxmox-backup/prune.cfg, and the stand-in applies `prune-job update` to that file. Like that
server, it refuses an update whose `--digest` is not the SHA-256 of the file. Needs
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

OFFSITE = {"id": "offsite-prune", "keep-daily": "7", "keep-monthly": "3", "keep-weekly": "4", "schedule": "sun 05:00", "store": "backblaze-offsite"}
MAIN = {"id": "prune-main", "keep-daily": "7", "keep-monthly": "3", "keep-weekly": "4", "schedule": "daily", "store": "main"}
KEPT = {"id": "offsite-prune", "keep-last": "4", "schedule": "sun 05:00", "store": "backblaze-offsite"}


def prune_cfg(jobs):
    return "\n".join(f"prune: {job['id']}\n" + "".join(f"\t{key} {value}\n" for key, value in job.items() if key != "id") for job in jobs)


def read_prune_cfg(text):
    jobs = []
    for line in text.splitlines():
        if line.startswith("prune: "):
            jobs.append({"id": line.removeprefix("prune: ")})
        elif line:
            key, value = line.removeprefix("\t").split(" ", 1)
            jobs[-1][key] = value
    return jobs


STAND_IN_PBM = f"""#!{sys.executable}
import hashlib, json, os, pathlib, sys
sys.path.insert(0, {str(pathlib.Path(__file__).resolve().parent)!r})
from test_offsite_prune_playbook import prune_cfg, read_prune_cfg
args = sys.argv[1:]
with open(os.environ["PBM_CALLS"], "a") as calls:
    calls.write(json.dumps(args) + "\\n")
config = pathlib.Path(os.environ["PBM_CONFIG"])
if args[:2] == ["prune-job", "list"]:
    print(os.environ.get("PBM_LIST") or json.dumps(read_prune_cfg(config.read_text())))
elif args[:2] == ["prune-job", "update"]:
    if "PBM_CONFIG_BEFORE_UPDATE" in os.environ:
        config.write_text(os.environ["PBM_CONFIG_BEFORE_UPDATE"])
    options = list(zip(args[3::2], args[4::2]))
    current = hashlib.sha256(config.read_bytes()).hexdigest()
    if dict(options).get("--digest", current) != current:
        sys.exit("Error: detected modified configuration - file changed by other user? Try again.")
    jobs = read_prune_cfg(config.read_text())
    (job,) = [job for job in jobs if job["id"] == args[2]]
    for flag, value in options:
        if flag == "--delete":
            del job[value]
        elif flag != "--digest":
            job[flag[2:]] = value
    config.write_text(prune_cfg(jobs))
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
        self.config_file = self.root / "prune.cfg"
        self.calls_file = self.root / "calls.jsonl"

    def run_play(self, jobs, check=False, folder=None, listed=None, changed_before_update=None, config=None):
        folder = folder or self.root
        config_file, calls_file = folder / "prune.cfg", folder / "calls.jsonl"
        config_file.write_text(prune_cfg(jobs) if config is None else config)
        calls_file.write_text("")
        variables = {"ansible_connection": "local", "ansible_become": False, "ansible_python_interpreter": sys.executable, "pbs_offsite_prune_check": check, "pbs_prune_config": str(config_file)}
        changed = {} if listed is None else {"PBM_LIST": json.dumps(listed)}
        if changed_before_update is not None:
            changed["PBM_CONFIG_BEFORE_UPDATE"] = prune_cfg(changed_before_update)
        return subprocess.run(
            [ANSIBLE_PLAYBOOK, "--inventory", "localhost,", "--extra-vars", json.dumps(variables), str(PLAYBOOK)],
            env={**os.environ, **changed, "PATH": f"{self.root / 'bin'}:{os.environ['PATH']}", "PBM_CALLS": str(calls_file), "PBM_CONFIG": str(config_file), "ANSIBLE_HOME": str(folder / "home"), "ANSIBLE_LOCAL_TEMP": str(folder / "tmp"), "ANSIBLE_NOCOLOR": "1", "ANSIBLE_LOCALHOST_WARNING": "False"},
            capture_output=True,
            text=True,
            stdin=subprocess.DEVNULL,
        )

    def jobs(self):
        return read_prune_cfg(self.config_file.read_text())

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
        others = {"keep-hourly": "24", "keep-daily": "7", "keep-weekly": "4", "keep-monthly": "3", "keep-yearly": "1"}
        rest = {"id": "offsite-prune", "schedule": "sun 05:00", "store": "backblaze-offsite", "comment": "made by hand"}
        cases = [
            {**rest, **{rule: others[rule] for rule, there in zip(others, mix) if there}, **({} if last is None else {"keep-last": last})}
            for mix in itertools.product([False, True], repeat=len(others))
            for last in (None, "4", "30")
        ]

        def run_case(number):
            folder = self.root / str(number)
            folder.mkdir()
            result = self.run_play([cases[number], MAIN], folder=folder)
            return result, read_prune_cfg((folder / "prune.cfg").read_text())

        with concurrent.futures.ThreadPoolExecutor(max_workers=4) as pool:
            for job, (result, jobs) in zip(cases, pool.map(run_case, range(len(cases)))):
                with self.subTest(job=job):
                    self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
                    self.assertEqual(jobs, [{**rest, "keep-last": "4"}, MAIN])

    # The goal: a check mode that prints the setting before and after.
    def test_check_mode_prints_both_settings_and_changes_nothing(self):
        result = self.run_play([OFFSITE, MAIN], check=True)

        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertEqual(self.updates(), [])
        self.assertEqual(self.printed(result, "Setting before"), OFFSITE)
        self.assertEqual(self.printed(result, "Setting a run without PBS_CHECK would leave (nothing was changed)"), KEPT)

    # The goal: datastore main is never touched, also when the settings change while the command runs.
    def test_an_id_that_names_a_job_of_main_by_the_time_of_the_write_is_not_written(self):
        moved = [{**MAIN, "id": "offsite-prune"}]

        result = self.run_play([OFFSITE, MAIN], changed_before_update=moved)

        self.assertNotEqual(result.returncode, 0, result.stdout)
        self.assertEqual(self.jobs(), moved)

    # The same, for an edit that is undone again: for a moment the id of main's job names the offsite
    # job, which is what `prune-job list` answers, and the file is back as it was before the write.
    def test_an_edit_undone_before_the_write_does_not_move_the_write_to_main(self):
        during_the_edit = [{**OFFSITE, "id": "prune-main"}]

        result = self.run_play([OFFSITE, MAIN], listed=during_the_edit)

        self.assertEqual(self.jobs(), [KEPT, MAIN])
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)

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
            "a disabled job": [{**OFFSITE, "disable": "true"}, MAIN],
            "a job of one namespace": [{**OFFSITE, "ns": "lab"}, MAIN],
            "a job of one depth": [{**OFFSITE, "max-depth": "0"}, MAIN],
        }
        for name, jobs in cases.items():
            with self.subTest(name):
                result = self.run_play(jobs)

                self.assertNotEqual(result.returncode, 0, result.stdout)
                self.assertIn("Nothing was changed", result.stdout)
                self.assertEqual(self.updates(), [])

    # The goal: the offsite job only, unambiguously. A line the parse does not understand may limit the
    # job or keep more, so it stops the run.
    def test_a_line_the_parse_does_not_understand_stops_the_run_unchanged(self):
        offsite, main = prune_cfg([OFFSITE]), prune_cfg([MAIN])
        cases = {
            "a namespace limit indented with spaces": offsite + "    ns lab\n\n" + main,
            "a keep rule indented with spaces": offsite + "  keep-yearly 1\n\n" + main,
            "a setting with no value": offsite + "\tns\n\n" + main,
            "a section of another type": offsite + "\nsync: copy\n\tstore main\n\n" + main,
            "windows line ends": offsite.replace("\n", "\r\n") + "\n" + main,
            "a setting after the blank line": offsite + "\n\tns lab\n\n" + main,
        }
        for name, config in cases.items():
            with self.subTest(name):
                result = self.run_play([], config=config)

                self.assertNotEqual(result.returncode, 0, result.stdout)
                self.assertIn("Nothing was changed", result.stdout)
                self.assertEqual(self.updates(), [])
                self.assertEqual(self.config_file.read_bytes(), config.encode())


if __name__ == "__main__":
    unittest.main()
