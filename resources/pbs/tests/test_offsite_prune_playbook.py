"""Runs scripts/offsite-prune.yml on this computer against a stand-in proxmox-backup-manager.

The prune jobs it starts from are held as a real Proxmox Backup Server 4 writes its
/etc/proxmox-backup/prune.cfg, and the stand-in applies `prune-job update` to that file. Like that
server, it refuses an update whose `--digest` is not the SHA-256 of the file. Needs
`ansible-playbook`. Run with `python3 -m unittest discover -s tests` from
resources/pbs.
"""

import base64
import concurrent.futures
import hashlib
import itertools
import json
import os
import pathlib
import random
import subprocess
import sys
import tempfile
import unittest

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))

import leftovers  # noqa: E402
from needs_ansible import needs_ansible  # noqa: E402
from test_deploy_playbook import ANSIBLE_PLAYBOOK, ROOT  # noqa: E402

leftovers.begin()

PLAYBOOK = ROOT / "scripts" / "offsite-prune.yml"

OFFSITE = {"id": "offsite-prune", "keep-daily": "7", "keep-monthly": "3", "keep-weekly": "4", "schedule": "sun 05:00", "store": "backblaze-offsite"}
MAIN = {"id": "prune-main", "keep-daily": "7", "keep-monthly": "3", "keep-weekly": "4", "schedule": "daily", "store": "main"}
KEPT = {"id": "offsite-prune", "keep-last": "4", "schedule": "sun 05:00", "store": "backblaze-offsite"}

# The prune.cfg a Proxmox Backup Server 4.2.16 held after two jobs were made with its web UI's Add
# dialog and the namespace left at Root, which writes "ns " with nothing after the space.
WEB_UI_CFG = (
    "prune: s-4c297d88-2213\n\tkeep-daily 7\n\tns \n\tschedule hourly\n\tstore main\n"
    "\n"
    "prune: offsite-prune\n\tkeep-weekly 4\n\tns \n\tschedule hourly\n\tstore backblaze-offsite\n"
)
WEB_UI_OFFSITE = {"id": "offsite-prune", "keep-weekly": "4", "ns": "", "schedule": "hourly", "store": "backblaze-offsite"}
WEB_UI_MAIN = {"id": "s-4c297d88-2213", "keep-daily": "7", "ns": "", "schedule": "hourly", "store": "main"}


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


# The host's mount of the text read over prune.cfg is not run here: this takes that text on stdin, as
# the real command does, and answers as PBS 4.2.16 did to the same files.
STAND_IN_UNSHARE = f"""#!{sys.executable}
import json, os, pathlib, sys

text = sys.stdin.buffer.read()
with open(os.environ["PBM_CALLS"], "a") as calls:
    calls.write(json.dumps(["unshare"] + sys.argv[1:]) + "\\n")
pathlib.Path(os.environ["PBM_CHECKED"]).write_bytes(text)
if "PBM_CHECK_STATUS" in os.environ:
    sys.stderr.write("unshare: unshare failed: Operation not permitted\\n")
    sys.exit(int(os.environ["PBM_CHECK_STATUS"]))
if "PBM_CHECK_ERROR" in os.environ:
    sys.stderr.write(os.environ["PBM_CHECK_ERROR"] + "\\n")
    sys.exit(255)
refused = {{"SeKr3t nonsense": ("SeKr", "weekday"), "$LAB_CALENDAR": ("$LAB_CALENDAR", "date or time specification")}}
for number, line in enumerate(text.decode().split("\\n"), 1):
    key, _, value = line.strip().partition(" ")
    if key == "schedule" and value in refused:
        word, context = refused[value]
        sys.stderr.write(
            f'Error: parsing "/etc/proxmox-backup/prune.cfg" failed: line {{number}} - property \\'schedule\\': '
            f'unable to parse calendar event at \\'{{word}}\\' - Context("{{context}}")\\n'
        )
        sys.exit(255)
print("[]")
"""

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
    if "PBM_UPDATE_ERROR" in os.environ:
        sys.exit(os.environ["PBM_UPDATE_ERROR"])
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
    # PBS leaves a false "disable" out of the job it updates.
    if job.get("disable") in ("0", "off", "no", "false"):
        del job["disable"]
    config.write_text(os.environ.get("PBM_CONFIG_AFTER_UPDATE") or prune_cfg(jobs))
else:
    sys.exit(2)
"""


@needs_ansible
class OffsitePruneTests(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = pathlib.Path(folder.name)
        (self.root / "bin").mkdir()
        pbm = self.root / "bin" / "proxmox-backup-manager"
        pbm.write_text(STAND_IN_PBM)
        pbm.chmod(0o755)
        unshare = self.root / "bin" / "unshare"
        unshare.write_text(STAND_IN_UNSHARE)
        unshare.chmod(0o755)
        self.config_file = self.root / "prune.cfg"
        self.calls_file = self.root / "calls.jsonl"

    def run_play(self, jobs, check=False, folder=None, listed=None, changed_before_update=None, config=None, written=None, verbosity=0, missing=False, check_status=None, update_error=None, environment=None, check_error=None):
        folder = folder or self.root
        config_file, calls_file = folder / "prune.cfg", folder / "calls.jsonl"
        config_file.write_bytes((prune_cfg(jobs) if config is None else config).encode(errors="surrogateescape"))
        if missing:
            config_file.unlink()
        calls_file.write_text("")
        variables = {"ansible_connection": "local", "ansible_become": False, "ansible_python_interpreter": sys.executable, "pbs_offsite_prune_check": check, "pbs_prune_config": str(config_file)}
        changed = {} if listed is None else {"PBM_LIST": json.dumps(listed)}
        if changed_before_update is not None:
            changed["PBM_CONFIG_BEFORE_UPDATE"] = prune_cfg(changed_before_update)
        changed.update(environment or {}, PBM_CHECKED=str(folder / "checked.cfg"))
        if check_error is not None:
            changed["PBM_CHECK_ERROR"] = check_error
        if check_status is not None:
            changed["PBM_CHECK_STATUS"] = str(check_status)
        if update_error is not None:
            changed["PBM_UPDATE_ERROR"] = update_error
        if written is not None:
            changed["PBM_CONFIG_AFTER_UPDATE"] = written
        return subprocess.run(
            [ANSIBLE_PLAYBOOK, "--inventory", "localhost,", "--extra-vars", json.dumps(variables), str(PLAYBOOK)],
            env={**os.environ, **changed, "PATH": f"{self.root / 'bin'}:{os.environ['PATH']}", "PBM_CALLS": str(calls_file), "PBM_CONFIG": str(config_file), "ANSIBLE_HOME": str(folder / "home"), "ANSIBLE_LOCAL_TEMP": str(folder / "tmp"), "ANSIBLE_NOCOLOR": "1", "ANSIBLE_VERBOSITY": str(verbosity), "ANSIBLE_LOCALHOST_WARNING": "False"},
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
        self.assertIn("changed after this command read them", result.stdout)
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

    # The bug: the command refused the file the web UI writes, so keep-last 4 could not be set.
    def test_jobs_made_in_the_web_ui_are_read_and_only_the_offsite_job_changes(self):
        result = self.run_play([], config=WEB_UI_CFG)

        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertEqual(self.jobs(), [WEB_UI_MAIN, {"id": "offsite-prune", "keep-last": "4", "ns": "", "schedule": "hourly", "store": "backblaze-offsite"}])
        self.assertEqual(self.printed(result, "Setting before"), WEB_UI_OFFSITE)

    # The goal: the job is changed when it prunes every machine. A false "disable" leaves it enabled.
    def test_a_job_saved_as_not_disabled_is_changed(self):
        result = self.run_play([{**OFFSITE, "disable": "no"}, MAIN])

        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertEqual(self.jobs(), [KEPT, MAIN])

    # The goal: the offsite job only, unambiguously, with a refused line named. A line PBS does not
    # read may limit the job or keep more, and an id used twice could send the write to main's job.
    def test_a_line_that_cannot_be_read_without_doubt_is_named_and_stops_the_run_unchanged(self):
        offsite, main = prune_cfg([OFFSITE]), prune_cfg([MAIN])
        # The line number is that of the first line to refuse, after the offsite job's six lines. Only
        # the syntax of a refused line is printed.
        cases = {
            "a key with no space after it": (offsite + "\tns\n\n" + main, 7, '"\\tns"'),
            "a section of another type": (offsite + "\nsync: copy\n\tstore main\n\n" + main, 8, '"<hidden> <hidden>"'),
            "a setting after the blank line": (offsite + "\n\tns lab\n\n" + main, 8, '"\\tns <hidden>"'),
            "a comment line": (offsite + "# note\n\n" + main, 7, '"<hidden> <hidden>"'),
            "a key PBS does not have": (offsite + "\tkeep-foo 1\n\n" + main, 7, '"\\t<hidden> <hidden>"'),
            "a key set twice": (offsite + "\tkeep-daily 1\n\n" + main, 7, '"\\tkeep-daily <hidden>"'),
            "a job id used twice": (offsite + "\n" + main.replace("prune-main", "offsite-prune"), 8, '"prune: <hidden>"'),
            # A line ends with "\n" or "\r\n" alone, and U+001C is no white space to PBS.
            "a CRLF line with a key and no space": ((offsite + "\tns\n\n" + main).replace("\n", "\r\n"), 7, '"\\tns"'),
            "a separator PBS does not take for white space": (offsite + "\tns\x1c\n\n" + main, 7, '"\\tns\\u001c"'),
            "an empty schedule": (offsite.replace("schedule sun 05:00", "schedule ") + "\n" + main, 5, '"\\tschedule "'),
            "a keep value that is no number": (offsite.replace("keep-daily 7", "keep-daily x") + "\n" + main, 2, '"\\tkeep-daily <hidden>"'),
            "a keep value of zero": (offsite.replace("keep-daily 7", "keep-daily 0") + "\n" + main, 2, '"\\tkeep-daily <hidden>"'),
            "a depth past the last": (offsite + "\tmax-depth 8\n\n" + main, 7, '"\\tmax-depth <hidden>"'),
            "a keep value past PBS's largest": (offsite.replace("keep-daily 7", "keep-daily 9223372036854775808") + "\n" + main, 2, '"\\tkeep-daily <hidden>"'),
            "a comment past 128 characters": (offsite + "\tcomment " + "a" * 129 + "\n\n" + main, 7, '"\\tcomment <hidden>"'),
            "a comment with a control character": (offsite + "\tcomment a\tb\n\n" + main, 7, '"\\tcomment <hidden>\\t<hidden>"'),
            "a count of more digits than PBS holds": (offsite.replace("keep-daily 7", "keep-daily " + "9" * 5000) + "\n" + main, 2, '"\\tkeep-daily <hidden>"'),
            "a namespace past 255 characters": (offsite + "\tns " + "a" * 256 + "\n\n" + main, 7, '"\\tns <hidden>"'),
            "a boolean in letters PBS does not fold": (offsite + "\tdisable ye\u017f\n\n" + main, 7, '"\\tdisable <hidden>"'),
            "a namespace PBS cannot have": (offsite + "\tns a//b\n\n" + main, 7, '"\\tns <hidden>"'),
            "a disable that is no boolean": (offsite + "\tdisable maybe\n\n" + main, 7, '"\\tdisable <hidden>"'),
            "a job with no store": (offsite + "\n" + main.replace("\tstore main\n", ""), 8, '"prune: <hidden>" has no store'),
            "a job with no schedule": (offsite + "\n" + main.replace("\tschedule daily\n", ""), 8, '"prune: <hidden>" has no schedule'),
        }
        for name, (config, number, line) in cases.items():
            with self.subTest(name):
                result = self.run_play([], config=config)

                self.assertNotEqual(result.returncode, 0, result.stdout)
                self.assertIn("Nothing was changed", result.stdout)
                named = json.dumps(f"line {number}: {line}")[1:-1]
                self.assertIn(named, result.stdout)
                self.assertEqual(self.updates(), [])
                self.assertEqual(self.config_file.read_bytes(), config.encode())

    # The goal: a job that holds the wanted rule is left alone, however PBS reads its number.
    def test_a_keep_last_spelled_with_a_leading_zero_is_not_written(self):
        config = prune_cfg([{**KEPT, "keep-last": "04"}, MAIN])

        result = self.run_play([], config=config)

        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertEqual(self.updates(), [])

    # The goal: the offending line is named, also when it shows up only after the change.
    def test_settings_that_cannot_be_read_after_the_change_are_named(self):
        cases = {
            "a refused line": (prune_cfg([KEPT, MAIN]) + "# note\n", 'line 12: "<hidden> <hidden>"'),
            "the job gone": (prune_cfg([MAIN]), "Prune job offsite-prune is no longer in"),
        }
        for name, (written, said) in cases.items():
            with self.subTest(name):
                result = self.run_play([OFFSITE, MAIN], written=written)

                self.assertNotEqual(result.returncode, 0, result.stdout)
                self.assertIn(json.dumps(said)[1:-1], result.stdout)

    # The goal: every spelling PBS accepts is read. PBS counts a namespace's "/"s to 256 characters,
    # and drops any number of leading zeros.
    def test_values_at_pbs_bounds_are_read_exactly(self):
        most = str(2**63 - 1)
        offsite = {**OFFSITE, "ns": "a" * 127 + "/" + "b" * 128, "keep-daily": most}
        config = prune_cfg([{**offsite, "keep-daily": "0" * 5000 + most}, MAIN])

        result = self.run_play([], check=True, config=config)

        self.assertIn("is disabled, or limited to a namespace", result.stdout)
        self.assertEqual(self.printed(result, "Setting before"), offsite)

    # The goal: the output of a refused run holds no text a line may carry, such as a pasted password.
    def test_the_text_of_a_refused_line_is_not_printed(self):
        secret = "hunter2-Sesame"
        cases = {
            "a stray line": prune_cfg([OFFSITE, MAIN]) + f"{secret}\n",
            "a second comment": prune_cfg([{**OFFSITE, "comment": "x"}]) + f"\tcomment {secret}\n",
            "a key": prune_cfg([OFFSITE]) + f"\t{secret} 1\n",
            "under a refused header": prune_cfg([OFFSITE]) + f"\nbad {secret}\n\tcomment {secret}\n",
        }
        # A secret can be made of the format's own words; in a value they are text like any other.
        words = "comment:store-prune:ns"
        cases["a value of format words"] = prune_cfg([OFFSITE]) + f"\tkeep-daily {words}\n"
        cases["an id of format words"] = f"prune: {words}\n"
        for name, config in cases.items():
            with self.subTest(name):
                result = self.run_play([], config=config)

                self.assertNotEqual(result.returncode, 0, result.stdout)
                self.assertIn("<hidden>", result.stdout)
                self.assertNotIn(secret, result.stdout + result.stderr)
                self.assertNotIn(words, result.stdout + result.stderr)

    # The captain's answer on the schedule: it is checked against PBS's rules before a preview is shown.
    def test_a_schedule_pbs_refuses_stops_the_run_naming_its_line(self):
        bad = {**OFFSITE, "schedule": "SeKr3t nonsense"}
        for check in (True, False):
            with self.subTest(check=check):
                result = self.run_play([MAIN, bad], check=check, verbosity=4)

                self.assertNotEqual(result.returncode, 0, result.stdout)
                self.assertIn("PBS does not load", result.stdout)
                number = prune_cfg([MAIN, bad]).split("\n").index("\tschedule SeKr3t nonsense") + 1
                self.assertIn(f'at line {number}: \\"\\\\tschedule <hidden> <hidden>', result.stdout)
                self.assertNotIn("SeKr", result.stdout + result.stderr)
                self.assertNotIn("would leave", result.stdout)
                self.assertEqual(self.updates(), [])

    # The same: PBS gets the very text that was read, as written and on stdin, where no other user of
    # the host sees it. A shell variable in a schedule stays the text it is.
    def test_pbs_is_given_the_text_that_was_read_on_stdin(self):
        config = prune_cfg([{**OFFSITE, "schedule": "$LAB_CALENDAR", "comment": "hunter2-Sesame"}, MAIN])

        result = self.run_play([], check=True, config=config, environment={"LAB_CALENDAR": "daily"})

        self.assertNotEqual(result.returncode, 0, result.stdout)
        self.assertIn("PBS does not load", result.stdout)
        self.assertEqual((self.root / "checked.cfg").read_bytes(), config.encode())
        arguments = self.calls_file.read_text()
        self.assertNotIn("LAB_CALENDAR", arguments)
        self.assertNotIn("hunter2-Sesame", arguments)

    # A check that does not run says so, and accepts nothing.
    def test_a_check_that_cannot_run_stops_the_run_saying_so(self):
        result = self.run_play([OFFSITE, MAIN], check_status=1)

        self.assertNotEqual(result.returncode, 0, result.stdout)
        self.assertIn("PBS could not check", result.stdout)
        self.assertIn("status 1 and named no line", result.stdout)
        self.assertEqual(self.updates(), [])

    # The goal: a line PBS cannot read is named. PBS 4.2.16 reads no file that is not UTF-8.
    def test_a_byte_that_is_not_utf_8_names_its_line(self):
        config = prune_cfg([KEPT, {**MAIN, "comment": "x\udcff"}])
        number = config.split("\n").index("\tcomment x\udcff") + 1

        result = self.run_play([], check=True, config=config)

        self.assertNotEqual(result.returncode, 0, result.stdout)
        self.assertIn(f"line {number}: ", result.stdout)
        self.assertNotIn("would leave", result.stdout)

    # The captain's choice to hide untrusted text, for PBS's own errors too. PBS 4.2.16 loads the file
    # before it compares the digest, and this is what it then answered for a schedule it refuses.
    def test_an_update_pbs_refuses_is_reported_without_its_words(self):
        answer = (
            'Error: parsing "/etc/proxmox-backup/prune.cfg" failed: line 7 - property \'schedule\': '
            'unable to parse calendar event at \'SeKr\' - Context("weekday")'
        )

        result = self.run_play([OFFSITE, MAIN], update_error=answer, verbosity=4)

        self.assertNotEqual(result.returncode, 0, result.stdout)
        self.assertIn("PBS refused the change to prune job offsite-prune: it does not load line 7 of", result.stdout)
        self.assertIn("as it is now, at its schedule.", result.stdout)
        self.assertNotIn("SeKr", result.stdout + result.stderr)

    # A refusal names a line only for the file it is about. PBS 4.2.16 loads user.cfg first, and this is
    # what it answered for one it does not load.
    def test_an_error_about_another_file_names_no_prune_line(self):
        answer = (
            'Error: parsing "/etc/proxmox-backup/user.cfg" failed: line 1 - syntax error in section identifier: '
            "value does not match the regex pattern"
        )
        cases = {
            "the check": ({"check_error": answer}, "named no line of it"),
            "the update": ({"update_error": answer}, "PBS refused the change to prune job offsite-prune, ending with status 1."),
        }
        for name, (given, words) in cases.items():
            with self.subTest(name):
                result = self.run_play([OFFSITE, MAIN], **given)

                self.assertNotEqual(result.returncode, 0, result.stdout)
                self.assertIn(words, result.stdout)
                self.assertEqual(self.jobs(), [OFFSITE, MAIN])

    # PBS can be about a prune.cfg saved over the text read, so its line can lie past that text. The
    # reader's own blank line, which ends the last job, is not a line of the file.
    def test_a_line_past_the_end_of_the_text_read_is_not_named(self):
        for ending in ("", "\n"):
            config = prune_cfg([OFFSITE, MAIN]).rstrip("\n") + ending
            past = len(config.splitlines()) + 1
            answer = (
                f'Error: parsing "/etc/proxmox-backup/prune.cfg" failed: line {past} - syntax error in section identifier: '
                "value does not match the regex pattern"
            )
            with self.subTest(ending=ending):
                result = self.run_play([], config=config, check_error=answer)

                self.assertNotEqual(result.returncode, 0, result.stdout)
                self.assertIn("named no line of it", result.stdout)

    # PBS quotes the file in its errors, so only the digest error itself says the settings changed.
    def test_quoted_text_is_not_taken_for_a_change_of_the_settings(self):
        answer = (
            'Error: parsing "/etc/proxmox-backup/prune.cfg" failed: line 2 - property \'comment\': '
            "detected modified configuration - "
        )

        result = self.run_play([OFFSITE, MAIN], update_error=answer)

        self.assertIn("it does not load line 2 of", result.stdout)
        self.assertNotIn("changed after this command read them", result.stdout)

    # The same after the write: a job read back that is not the one wanted is not printed.
    def test_a_job_read_back_that_is_not_the_one_wanted_is_not_printed(self):
        written = prune_cfg([{**KEPT, "schedule": "SeKr3t nonsense"}, MAIN])

        result = self.run_play([OFFSITE, MAIN], written=written, verbosity=4)

        self.assertNotEqual(result.returncode, 0, result.stdout)
        self.assertIn("does not hold the wanted setting", result.stdout)
        self.assertNotIn("SeKr", result.stdout + result.stderr)

    # The same at Ansible's verbose levels, which print task results, for both reads of the file.
    def test_a_verbose_run_prints_nothing_of_the_file(self):
        secret = "hunter2-Sesame"
        refused = prune_cfg([KEPT, MAIN]) + f"{secret}\n"
        cases = {"the first read": {"config": refused}, "the read after the change": {"written": refused}}
        for name, given in cases.items():
            with self.subTest(name):
                result = self.run_play([OFFSITE, MAIN], verbosity=4, **given)

                self.assertNotEqual(result.returncode, 0, result.stdout)
                self.assertIn("<hidden>", result.stdout)
                output = result.stdout + result.stderr
                self.assertNotIn(secret, output)
                self.assertNotIn(base64.b64encode(refused.encode()).decode(), output)

    # The goal: a failed read says why, and changes nothing.
    def test_settings_that_cannot_be_read_stop_the_run_saying_why(self):
        result = self.run_play([], missing=True)

        self.assertNotEqual(result.returncode, 0, result.stdout)
        self.assertIn("Nothing was changed. Could not read", result.stdout)
        self.assertEqual(self.updates(), [])

    # The user's choice: PBS writes the whole file again, so stop if that would change another job's lines.
    def test_a_change_that_would_rewrite_another_job_stops_the_run_unchanged(self):
        offsite, main = prune_cfg([OFFSITE]), prune_cfg([MAIN])
        cases = {
            "space indent": offsite + "\n" + main.replace("\tstore", "    store"),
            "CRLF line ends": offsite + "\n" + main.replace("\n", "\r\n"),
            "keys out of order": offsite + "\nprune: prune-main\n\tstore main\n\tschedule daily\n",
            "a number with a leading zero": offsite + "\n" + main.replace("keep-daily 7", "keep-daily 07"),
            "a disable spelled as PBS does not write it": offsite + "\n" + main.replace("\tkeep-daily", "\tdisable no\n\tkeep-daily"),
            "no line end at the end of the file": offsite + "\n" + main.removesuffix("\n"),
            "a space on the line between jobs": offsite + " \n" + main,
            "two empty lines between jobs": offsite + "\n\n" + main,
            "a space between two jobs that are not the offsite one": offsite + "\n" + main + " \n" + prune_cfg([{**MAIN, "id": "prune-more", "store": "other"}]),
        }
        for name, config in cases.items():
            for check in (False, True):
                with self.subTest(name, check=check):
                    result = self.run_play([], check=check, config=config)

                    self.assertNotEqual(result.returncode, 0, result.stdout)
                    self.assertIn("would change more than the lines of prune job offsite-prune", result.stdout)
                    self.assertNotIn("would leave", result.stdout)
                    self.assertEqual(self.updates(), [])
                    self.assertEqual(self.config_file.read_bytes(), config.encode())

    # PBS keeps "disable false" on a job it did not change, so such a job is as PBS writes it.
    def test_another_job_saved_as_not_disabled_does_not_stop_the_change(self):
        main = {"id": "prune-main", "disable": "false", "keep-daily": "7", "schedule": "daily", "store": "main"}

        result = self.run_play([OFFSITE, main])

        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertEqual(self.jobs(), [KEPT, main])

    # The goal: with nothing to write, another job's spelling is no reason to stop.
    def test_a_job_that_already_keeps_the_last_4_passes_beside_a_job_spelled_otherwise(self):
        config = prune_cfg([KEPT]) + "\n" + prune_cfg([MAIN]).replace("\tstore", "    store")

        result = self.run_play([], config=config)

        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertEqual(self.updates(), [])

    # The goal: read the real server's file, and nothing written unless it is read without doubt.
    # For jobs in any spelling PBS accepts, the command reads the jobs they hold; with one thing PBS
    # would not load, it names that line and writes nothing. A job of main spelled otherwise than PBS
    # writes it stops the change.
    def test_any_spelling_pbs_accepts_is_read_and_anything_it_would_not_load_is_named(self):
        rng = random.Random(1360)

        def spelled(job):
            indent = lambda: rng.choice(["\t", "\t\t", "  ", "    "])
            gap = lambda: rng.choice([" ", "   ", "\t"])
            end = lambda: rng.choice(["", " ", "\t"])
            lines = [f"prune{rng.choice(['', ' '])}:{rng.choice(['', ' ', '  '])}{job['id']}{end()}"]
            settings = [(key, value) for key, value in job.items() if key != "id"]
            rng.shuffle(settings)
            # An empty value keeps the one white space character that ends its key.
            lines += [f"{indent()}{key}{gap() + value + end() if value else ' '}" for key, value in settings]
            return lines

        def case():
            offsite = {"id": rng.choice(["offsite-prune", "s-af3aa1f5-bc98"]), "schedule": rng.choice(["daily", "sun 05:00"]), "store": "backblaze-offsite", "keep-daily": str(rng.randint(1, 30))}
            main = {"id": "prune-main", "schedule": "hourly", "store": "main"}
            for job in (offsite, main):
                for key in rng.sample(["keep-hourly", "keep-weekly", "keep-monthly", "keep-yearly", "keep-last"], rng.randint(0, 3)):
                    job[key] = str(rng.randint(1, 30))
                if rng.random() < 0.5:
                    job["ns"] = ""
                if rng.random() < 0.3:
                    job["comment"] = rng.choice(["", "made by hand", "a  b: c # d", "G\u00fcnther"])
            jobs = rng.sample([offsite, main], 2)
            fault = rng.choice([None, None, None, "a stray line", "a bad value", "a missing field"])
            missing = rng.choice(["store", "schedule"])
            # Half the time main is spelled as PBS writes it.
            as_written = rng.random() < 0.5
            written = prune_cfg([{key: main[key] for key in sorted(main)}]).splitlines()
            lines, headers, blocks = [], [], {}
            for number, job in enumerate(jobs):
                headers.append(len(lines))
                if fault == "a missing field" and number == 1:
                    job = {key: value for key, value in job.items() if key != missing}
                block = written if as_written and job is main else spelled(job)
                blocks[job["id"]] = block
                blank = [""] if as_written else [rng.choice(["", " ", "\t"])] * rng.randint(1, 2)
                # PBS writes one empty line between jobs and none after the last.
                lines += block + (blank if number == 0 or not as_written else [])
            newline = "\n" if as_written else rng.choice(["\n", "\r\n"])
            last = newline if as_written else rng.choice(["", newline])
            bad = None
            if fault == "a stray line":
                # Each line, and what of it may be printed.
                text, shown = rng.choice([
                    ("# note", "<hidden> <hidden>"), ("keep-daily 1", "<hidden> <hidden>"), ("\tns", "\tns"),
                    ("\tns\x1c", "\tns\x1c"), ("\tkeep-foo 1", "\t<hidden> <hidden>"),
                    ("\tKeep-Daily 1", "\t<hidden> <hidden>"), ("sync: copy", "<hidden> <hidden>"),
                ])
                at = rng.randint(0, len(lines))
                lines.insert(at, text)
                bad = (at, shown, "")
            elif fault == "a bad value":
                at = rng.choice(headers) + 1
                text, shown = rng.choice([("\tmax-depth 8", "\tmax-depth <hidden>"), ("\tdisable maybe", "\tdisable <hidden>")])
                lines.insert(at, text)
                bad = (at, shown, "")
            elif fault == "a missing field":
                at = headers[1]
                bad = (at, lines[at].replace(jobs[1]["id"], "<hidden>"), f" has no {missing}")
            if bad:
                at, shown, why = bad
                # The "\r" of a CRLF file is part of the line end, so it is not printed.
                bad = f"line {at + 1}: {json.dumps(shown)}{why}"
            # What PBS would leave: its own spelling of main, one empty line between the jobs and no
            # more, and whatever the offsite job's lines are.
            expected = "\n\n".join("\n".join(written if job is main else blocks[job["id"]]) for job in jobs) + "\n"
            respelled = newline.join(lines) + last != expected
            return offsite, newline.join(lines) + last, bad, respelled

        cases = [case() for _ in range(80)]
        self.assertEqual({(bad is None, respelled) for _, _, bad, respelled in cases}, {(True, True), (True, False), (False, True), (False, False)})

        def run_case(number):
            folder = self.root / str(number)
            folder.mkdir()
            # A refused file runs as a real run does, on jobs a run would change.
            result = self.run_play([], check=cases[number][2] is None, folder=folder, config=cases[number][1])
            return result, (folder / "prune.cfg").read_bytes(), (folder / "calls.jsonl").read_text()

        with concurrent.futures.ThreadPoolExecutor(max_workers=4) as pool:
            for (offsite, config, bad, respelled), (result, after, calls) in zip(cases, pool.map(run_case, range(len(cases)))):
                with self.subTest(config=config):
                    self.assertNotIn('"update"', calls)
                    self.assertEqual(after, config.encode())
                    if bad is None:
                        self.assertEqual(self.printed(result, "Setting before"), offsite)
                        if respelled:
                            self.assertNotEqual(result.returncode, 0, result.stdout)
                            self.assertIn("would change more than the lines of prune job", result.stdout)
                        else:
                            self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
                    else:
                        self.assertNotEqual(result.returncode, 0, result.stdout)
                        self.assertIn(json.dumps(bad)[1:-1], result.stdout)


if __name__ == "__main__":
    unittest.main()
