"""Runs the pve task files with ansible-playbook against stand-in Proxmox commands.

`pveversion`, `pvesh` and `pvesm` are stand-ins on PATH: they record every call and
print the answer a test gave them, so the real task files run on localhost with no
Proxmox host. The tests check which commands the tasks issue, that a second run on
an already configured host changes nothing, and that no secret reaches the output.
Needs `ansible-playbook` (skipped without it). Run with `python3 -m unittest
discover -s tests` from apps/pve.

Not covered, because they write to /etc or need systemd and need a real host: the
repositories, ssh, network, gpu-passthrough and nut tasks. Their decisions are
tested in test_pve_host.py and test_pve_host_network.py; the tasks themselves are
syntax-checked by `nx run pve:lint`.
"""

import json
import os
import pathlib
import re
import shutil
import socket
import subprocess
import sys
import tempfile
import unittest

APP = pathlib.Path(__file__).resolve().parent.parent
DEPLOY = APP / "src" / "deploy"
ANSIBLE = shutil.which("ansible-playbook")

STUB = f"""#!{sys.executable}
import json, os, sys
argv = sys.argv[1:]
name = os.path.basename(sys.argv[0])
with open(os.environ["STUB_CALLS"], "a") as log:
    log.write(json.dumps([name] + argv) + "\\n")
FIXED_ON_SET = {{"--server", "--share", "--datastore"}}
if name == "pvesm" and argv[:1] == ["set"] and FIXED_ON_SET & set(argv):
    sys.stderr.write("400 Parameter verification failed: property is not defined in schema\\n")
    sys.exit(25)
answers = json.load(open(os.environ["STUB_ANSWERS"]))
answer = {{}}
for length in range(len(argv), -1, -1):
    answer = answers.get(" ".join([name] + argv[:length]))
    if answer is not None:
        break
answer = answer or {{}}
sys.stdout.write(answer.get("stdout", ""))
sys.stderr.write(answer.get("stderr", ""))
sys.exit(answer.get("rc", 0))
"""

SECRET = "s3cret pass'word"


@unittest.skipUnless(ANSIBLE, "ansible-playbook is not installed")
class PlaybookTaskTests(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.TemporaryDirectory()
        self.addCleanup(self.dir.cleanup)
        self.root = pathlib.Path(self.dir.name)
        bin_dir = self.root / "bin"
        bin_dir.mkdir()
        for command in ("pveversion", "pvesh", "pvesm", "ifreload"):
            stub = bin_dir / command
            stub.write_text(STUB)
            stub.chmod(0o755)
        self.calls_file = self.root / "calls.jsonl"
        self.answers_file = self.root / "answers.json"
        self.answers = {}
        self.env = dict(
            os.environ,
            PATH=f"{bin_dir}:{os.environ['PATH']}",
            STUB_CALLS=str(self.calls_file),
            STUB_ANSWERS=str(self.answers_file),
            ANSIBLE_FILTER_PLUGINS=str(DEPLOY / "filter_plugins"),
            ANSIBLE_LOCAL_TEMP=str(self.root / "tmp"),
            ANSIBLE_HOME=str(self.root / "home"),
            ANSIBLE_NOCOLOR="1",
            ANSIBLE_LOCALHOST_WARNING="False",
            ANSIBLE_INVENTORY_UNPARSED_WARNING="False",
        )

    def answer(self, command, stdout="", rc=0, stderr=""):
        self.answers[command] = {"stdout": stdout, "rc": rc, "stderr": stderr}

    def calls(self):
        if not self.calls_file.exists():
            return []
        return [json.loads(line) for line in self.calls_file.read_text().splitlines()]

    def writes(self):
        """Calls that change something (create, set, add), not reads."""
        return [c for c in self.calls() if c[1] in ("create", "set", "add")]

    def run_tasks(self, task_file, variables=None, inventory=None):
        """Run a task file on localhost, or on the hosts of `inventory` (INI lines).

        A host from `inventory` runs its tasks locally (ansible_connection=local) but
        keeps its own name and variables, like pve-next does in the real play.
        """
        playbook = self.root / "play.yml"
        inventory_args = ["-i", "localhost,"]
        if inventory:
            inventory_file = self.root / "inventory.ini"
            inventory_file.write_text("\n".join(f"{line} ansible_connection=local" for line in inventory) + "\n")
            inventory_args = ["-i", str(inventory_file)]
        playbook.write_text(
            f"- hosts: {'all' if inventory else 'localhost'}\n"
            "  connection: local\n"
            "  gather_facts: no\n"
            f"  vars_files: ['{DEPLOY / 'vars' / 'pve-next.yml'}']\n"
            "  tasks:\n"
            f"    - ansible.builtin.import_tasks: {DEPLOY / 'tasks' / task_file}\n"
        )
        extra = self.root / "vars.json"
        extra.write_text(
            json.dumps({"ansible_python_interpreter": sys.executable, **(variables or {})})
        )
        self.answers_file.write_text(json.dumps(self.answers))
        if self.calls_file.exists():
            self.calls_file.unlink()
        return subprocess.run(
            [ANSIBLE, *inventory_args, "-e", f"@{extra}", str(playbook)],
            env=self.env,
            capture_output=True,
            text=True,
            cwd=str(self.root),
        )

    # version.yml

    def test_version_accepts_pve_9_3(self):
        self.answer("pveversion", "pve-manager/9.3.1/abc (running kernel: 7.0.6-2-pve)\n")
        result = self.run_tasks("version.yml")
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertIn("Proxmox VE 9.3 is supported", result.stdout)

    def test_version_rejects_pve_8(self):
        self.answer("pveversion", "pve-manager/8.3.4/abc (running kernel: 6.8.12-8-pve)\n")
        result = self.run_tasks("version.yml")
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("refuses to configure", result.stdout)

    # storage-pbs.yml

    pbs_vars = {
        "pbs_host": "pbs.example",
        # The secret holds the bare name; resources/pbs creates the user as <name>@pbs.
        "pbs_username": "backup",
        "pbs_password": SECRET,
        "pbs_fingerprint": "AA:BB",
    }

    def test_pbs_storage_is_added_with_the_password_as_one_argument_and_not_logged(self):
        self.answer("pvesm status", rc=255)
        result = self.run_tasks("storage-pbs.yml", self.pbs_vars)
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertEqual(
            self.writes(),
            [
                [
                    "pvesm", "add", "pbs", "pbs-nas",
                    "--server", "pbs.example", "--datastore", "main",
                    "--username", "backup@pbs", "--password", SECRET,
                    "--fingerprint", "AA:BB",
                ]
            ],
        )
        self.assertNotIn(SECRET, result.stdout + result.stderr)

    def test_pbs_user_that_already_has_a_realm_is_sent_as_it_is(self):
        self.answer("pvesm status", rc=255)
        result = self.run_tasks("storage-pbs.yml", {**self.pbs_vars, "pbs_username": "backup@pam"})
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        (add,) = self.writes()
        self.assertEqual(add[add.index("--username") + 1], "backup@pam")

    def test_pbs_user_without_a_realm_is_updated_with_the_pbs_realm_too(self):
        self.answer("pvesm status", "Name Type Status\npbs-nas pbs active\n")
        self.answer("pvesh get", json.dumps({"server": "pbs.example", "datastore": "main"}))
        result = self.run_tasks("storage-pbs.yml", self.pbs_vars)
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        (update,) = self.writes()
        self.assertEqual(update[update.index("--username") + 1], "backup@pbs")

    def test_a_failed_pbs_storage_add_shows_the_pvesm_error_without_the_credentials(self):
        self.answer("pvesm status", rc=255)
        self.answer(
            "pvesm add",
            rc=255,
            stderr=f"unable to authenticate backup@pbs with {SECRET}: authentication failed",
        )
        result = self.run_tasks("storage-pbs.yml", self.pbs_vars)
        output = result.stdout + result.stderr
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("authentication failed", output)
        self.assertIn("exit code 255", output)
        self.assertNotIn(SECRET, output)
        self.assertNotIn("backup@pbs with", output)  # the user id is hidden too

    def test_pbs_storage_already_there_is_reconciled_without_a_change(self):
        self.answer("pvesm status", "Name Type Status\npbs-nas pbs active\n")
        self.answer("pvesh get", json.dumps({"server": "pbs.example", "datastore": "main"}))
        result = self.run_tasks("storage-pbs.yml", self.pbs_vars)
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        (write,) = self.writes()
        self.assertEqual(write[:3], ["pvesm", "set", "pbs-nas"])
        self.assertIn("changed=0", result.stdout)
        self.assertNotIn(SECRET, result.stdout + result.stderr)

    def test_pbs_storage_registered_for_another_server_is_not_silently_changed(self):
        self.answer("pvesm status", "Name Type Status\npbs-nas pbs active\n")
        self.answer("pvesh get", json.dumps({"server": "old.example", "datastore": "main"}))
        result = self.run_tasks("storage-pbs.yml", self.pbs_vars)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("pvesm remove pbs-nas", result.stdout)
        self.assertEqual(self.writes(), [])
        self.assertNotIn(SECRET, result.stdout + result.stderr)

    def test_pbs_storage_needs_a_fingerprint_for_a_new_server(self):
        self.answer("pvesm status", rc=255)
        result = self.run_tasks("storage-pbs.yml", {**self.pbs_vars, "pbs_fingerprint": ""})
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(self.writes(), [])

    # storage-nas-iso.yml

    iso_vars = {
        "nas_iso_host": "truenas.example",
        "nas_iso_share": "isos",
        "nas_iso_username": "pve",
        "nas_iso_password": SECRET,
        "nas_iso_content": "iso,vztmpl",
    }

    def test_iso_storage_is_a_cifs_share_with_iso_and_vztmpl_content(self):
        self.answer("pvesm status", rc=255)
        result = self.run_tasks("storage-nas-iso.yml", self.iso_vars)
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertEqual(
            self.writes(),
            [
                [
                    "pvesm", "add", "cifs", "nas-iso",
                    "--server", "truenas.example", "--share", "isos",
                    "--username", "pve", "--password", SECRET,
                    "--content", "iso,vztmpl",
                ]
            ],
        )
        self.assertNotIn(SECRET, result.stdout + result.stderr)

    def test_iso_storage_already_there_is_reconciled_with_mutable_fields_only(self):
        self.answer("pvesm status", "Name Type Status\nnas-iso cifs active\n")
        self.answer(
            "pvesh get",
            json.dumps({"server": "truenas.example", "share": "isos", "content": "iso,vztmpl"}),
        )
        result = self.run_tasks("storage-nas-iso.yml", self.iso_vars)
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        (write,) = self.writes()
        self.assertEqual(write[:3], ["pvesm", "set", "nas-iso"])
        self.assertIn("changed=0", result.stdout)
        self.assertNotIn(SECRET, result.stdout + result.stderr)

    def test_iso_storage_registered_with_iso_content_only_gets_vztmpl_added(self):
        self.answer("pvesm status", "Name Type Status\nnas-iso cifs active\n")
        self.answer(
            "pvesh get",
            json.dumps({"server": "truenas.example", "share": "isos", "content": "iso"}),
        )
        result = self.run_tasks("storage-nas-iso.yml", self.iso_vars)
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        (write,) = self.writes()
        self.assertEqual(write[:3], ["pvesm", "set", "nas-iso"])
        self.assertEqual(write[write.index("--content") + 1], "iso,vztmpl")
        self.assertIn("changed=1", result.stdout)
        self.assertNotIn(SECRET, result.stdout + result.stderr)

    def test_iso_storage_registered_for_another_share_is_not_silently_changed(self):
        self.answer("pvesm status", "Name Type Status\nnas-iso cifs active\n")
        self.answer("pvesh get", json.dumps({"server": "truenas.example", "share": "other"}))
        result = self.run_tasks("storage-nas-iso.yml", self.iso_vars)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("pvesm remove nas-iso", result.stdout)
        self.assertEqual(self.writes(), [])

    def test_a_failed_iso_storage_add_shows_the_pvesm_error_without_the_credentials(self):
        self.answer("pvesm status", rc=255)
        # What mount.cifs and pvesm print when the account is refused. The error text
        # repeats the user name and, in a worse case, the password.
        self.answer(
            "pvesm add",
            rc=255,
            stderr=f"mount error(13): Permission denied for pve on //truenas.example/isos "
            f"(password {SECRET}) ; pvesm add cifs failed",
        )
        result = self.run_tasks("storage-nas-iso.yml", self.iso_vars)
        output = result.stdout + result.stderr
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("mount error(13): Permission denied", output)
        self.assertIn("exit code 255", output)
        self.assertIn("Check, in this order", output)
        self.assertNotIn(SECRET, output)
        self.assertNotIn("password s3cret", output)
        self.assertNotRegex(output, r"\bfor pve on\b")  # the user name is hidden too
        self.assertIn("pvesm add cifs failed", output)  # the tool's own word "pvesm" survives

    def test_a_failed_iso_storage_update_shows_the_pvesm_error_without_the_credentials(self):
        self.answer("pvesm status", "Name Type Status\nnas-iso cifs active\n")
        self.answer("pvesh get", json.dumps({"server": "truenas.example", "share": "isos"}))
        self.answer("pvesm set", rc=255, stderr=f"update failed for {SECRET}")
        result = self.run_tasks("storage-nas-iso.yml", self.iso_vars)
        output = result.stdout + result.stderr
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("update failed for ***", output)
        self.assertNotIn(SECRET, output)

    # interfaces-syntax-check.yml (used by network.yml)

    WARNING = 'warning: vmbr0: bridge-fd: value of out range "0": valid attribute range: 2-255'

    def test_an_ifupdown2_warning_does_not_fail_the_interfaces_check(self):
        self.answer("ifreload", rc=1, stderr=self.WARNING + "\n")
        result = self.run_tasks("interfaces-syntax-check.yml")
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertIn("bridge-fd", result.stdout)  # the warning is still shown

    def test_an_ifupdown2_error_fails_the_interfaces_check_with_its_message(self):
        self.answer("ifreload", rc=1, stderr=self.WARNING + "\nerror: /etc/network/interfaces: line 9: unknown attribute foo\n")
        result = self.run_tasks("interfaces-syntax-check.yml")
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("unknown attribute foo", result.stdout + result.stderr)

    def test_a_clean_interfaces_check_passes(self):
        self.answer("ifreload", rc=0)
        result = self.run_tasks("interfaces-syntax-check.yml")
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)

    # wait-for-ssh.yml (used by network.yml)

    def listen_on_localhost(self):
        listener = socket.socket()
        self.addCleanup(listener.close)
        listener.bind(("127.0.0.1", 0))
        listener.listen(5)
        return listener.getsockname()[1]

    def test_the_ssh_wait_probes_the_host_it_connected_to_not_localhost(self):
        # Something listens on localhost. A wait that probed the operator's own
        # machine, as the delegated task once did, would pass here. The play host is
        # 192.0.2.1 (an unroutable test address), so the right wait must time out.
        port = self.listen_on_localhost()
        result = self.run_tasks(
            "wait-for-ssh.yml",
            {"pve_ssh_port": port, "pve_ssh_wait_timeout": 2},
            inventory=["192.0.2.1"],
        )
        output = result.stdout + result.stderr
        self.assertNotEqual(result.returncode, 0, output)
        self.assertIn(f"192.0.2.1:{port}", output)
        self.assertIn("DHCP gave pve-next a different address", output)

    def test_the_ssh_wait_passes_when_the_host_answers(self):
        port = self.listen_on_localhost()
        result = self.run_tasks(
            "wait-for-ssh.yml",
            {"pve_ssh_port": port, "pve_ssh_wait_timeout": 5},
            inventory=["127.0.0.1"],
        )
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)

    def test_the_ssh_wait_uses_the_ansible_host_of_the_play_host(self):
        port = self.listen_on_localhost()
        answers = self.run_tasks(
            "wait-for-ssh.yml",
            {"pve_ssh_port": port, "pve_ssh_wait_timeout": 5},
            inventory=["pve-test ansible_host=127.0.0.1"],
        )
        self.assertEqual(answers.returncode, 0, answers.stdout + answers.stderr)
        wrong = self.run_tasks(
            "wait-for-ssh.yml",
            {"pve_ssh_port": port, "pve_ssh_wait_timeout": 2},
            inventory=["pve-test ansible_host=192.0.2.1"],
        )
        self.assertNotEqual(wrong.returncode, 0)
        self.assertIn(f"192.0.2.1:{port}", wrong.stdout + wrong.stderr)

    # backup-job.yml

    def test_backup_job_creates_target_matcher_and_job(self):
        self.answer("pvesh get /cluster/notifications/endpoints/sendmail", "[]")
        self.answer("pvesh get /cluster/notifications/matchers", "[]")
        self.answer("pvesh get /cluster/backup", "[]")
        result = self.run_tasks("backup-job.yml")
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        writes = {c[2]: c for c in self.writes()}
        target = writes["/cluster/notifications/endpoints/sendmail"]
        self.assertEqual(target[target.index("--mailto") + 1], "notify@smith-simms.family")
        matcher = writes["/cluster/notifications/matchers"]
        self.assertEqual(matcher[matcher.index("--match-severity") + 1], "error")
        self.assertEqual(matcher[matcher.index("--match-field") + 1], "exact:type=vzdump")
        self.assertEqual(matcher[matcher.index("--target") + 1], "backup-failures-mail")
        job = writes["/cluster/backup"]
        for flag, value in {
            "--schedule": "21:00",
            "--storage": "pbs-nas",
            "--all": "1",
            "--mode": "snapshot",
            "--enabled": "1",
            "--notification-mode": "notification-system",
        }.items():
            self.assertEqual(job[job.index(flag) + 1], value, flag)

    def converged_answers(self):
        self.answer(
            "pvesh get /cluster/notifications/endpoints/sendmail",
            json.dumps([{"name": "backup-failures-mail", "mailto": ["notify@smith-simms.family"]}]),
        )
        self.answer(
            "pvesh get /cluster/notifications/matchers",
            json.dumps(
                [
                    {"name": "default-matcher", "disable": 1},
                    {
                        "name": "backup-failures",
                        "mode": "all",
                        "match-field": ["exact:type=vzdump"],
                        "match-severity": ["error"],
                        "target": ["backup-failures-mail"],
                    }
                ]
            ),
        )
        self.answer(
            "pvesh get /cluster/backup",
            json.dumps(
                [
                    {
                        "id": "daily-pbs",
                        "schedule": "21:00",
                        "storage": "pbs-nas",
                        "all": 1,
                        "mode": "snapshot",
                        "enabled": 1,
                        "notification-mode": "notification-system",
                    }
                ]
            ),
        )

    def test_default_matcher_is_disabled_once(self):
        self.converged_answers()
        matchers = json.loads(self.answers["pvesh get /cluster/notifications/matchers"]["stdout"])
        matchers[0] = {"name": "default-matcher", "mode": "all", "target": ["mail-to-root"]}
        self.answer("pvesh get /cluster/notifications/matchers", json.dumps(matchers))
        result = self.run_tasks("backup-job.yml")
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertEqual(
            self.writes(),
            [["pvesh", "set", "/cluster/notifications/matchers/default-matcher", "--disable", "1"]],
        )

    def test_backup_job_second_run_changes_nothing(self):
        self.converged_answers()
        result = self.run_tasks("backup-job.yml")
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertEqual(self.writes(), [])
        self.assertIn("changed=0", result.stdout)

    def test_backup_job_that_drifted_is_put_back(self):
        self.converged_answers()
        jobs = json.loads(self.answers["pvesh get /cluster/backup"]["stdout"])
        jobs[0].update(schedule="03:00", enabled=0, mode="stop")
        self.answer("pvesh get /cluster/backup", json.dumps(jobs))
        result = self.run_tasks("backup-job.yml")
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        (write,) = self.writes()
        self.assertEqual(write[1:3], ["set", "/cluster/backup/daily-pbs"])
        self.assertEqual(write[write.index("--schedule") + 1], "21:00")
        self.assertEqual(write[write.index("--mode") + 1], "snapshot")

    # metrics-server.yml

    def test_metric_server_is_created_for_the_k8s_main_vm(self):
        self.answer("pvesh get /cluster/metrics/server", "[]")
        result = self.run_tasks(
            "metrics-server.yml", {"observability_host": "k8s.example"}
        )
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        (write,) = self.writes()
        self.assertEqual(write[1:3], ["create", "/cluster/metrics/server/victoriametrics"])
        self.assertEqual(write[write.index("--server") + 1], "k8s.example")
        self.assertEqual(write[write.index("--port") + 1], "30080")
        self.assertEqual(write[write.index("--influxdbproto") + 1], "http")


PASSWORD_TASKS_PLAYBOOK = """
- hosts: localhost
  connection: local
  gather_facts: no
  tasks:
    - ansible.builtin.debug:
        msg: >-
          {% set ns = namespace(found=[]) %}
          {% for f in files %}
          {% for t in (lookup('file', f) | from_yaml) %}
          {% if (t | dict2items | rejectattr('key', 'in', ['name', 'fail_msg']) | list | string | lower) is search('[{][{][^}]*password') %}
          {% set ns.found = ns.found + [[f, t.name, t.no_log | default(None)]] %}
          {% endif %}
          {% endfor %}
          {% endfor %}
          {{ ns.found | to_json }}
"""


@unittest.skipUnless(ANSIBLE, "ansible-playbook is not installed")
class PlaybookModelTests(unittest.TestCase):
    def test_every_task_that_uses_a_password_has_no_log_true(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = pathlib.Path(tmp)
            (root / "play.yml").write_text(PASSWORD_TASKS_PLAYBOOK)
            files = sorted(str(p) for p in (DEPLOY / "tasks").glob("*.yml"))
            (root / "vars.json").write_text(json.dumps({"files": files}))
            result = subprocess.run(
                [ANSIBLE, "-i", "localhost,", "-e", f"@{root / 'vars.json'}", str(root / "play.yml")],
                env=dict(os.environ, ANSIBLE_HOME=tmp, ANSIBLE_LOCAL_TEMP=tmp,
                         ANSIBLE_NOCOLOR="1", ANSIBLE_STDOUT_CALLBACK="json",
                         ANSIBLE_LOCALHOST_WARNING="False",
                         ANSIBLE_INVENTORY_UNPARSED_WARNING="False",
                         ANSIBLE_PYTHON_INTERPRETER=sys.executable),
                capture_output=True, text=True, cwd=tmp,
            )
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        report = json.loads(result.stdout)
        msg = report["plays"][0]["tasks"][0]["hosts"]["localhost"]["msg"]
        tasks = json.loads(msg)
        self.assertGreaterEqual(len(tasks), 4)
        self.assertEqual([t for t in tasks if t[2] is not True], [])

    def list_tasks(self, playbook):
        with tempfile.TemporaryDirectory() as tmp:
            result = subprocess.run(
                [ANSIBLE, "-i", "localhost,", "--list-tasks", str(DEPLOY / playbook)],
                env=dict(os.environ, ANSIBLE_HOME=tmp, ANSIBLE_LOCAL_TEMP=tmp,
                         ANSIBLE_NOCOLOR="1"),
                capture_output=True, text=True, cwd=tmp,
            )
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        return result.stdout

    def test_metrics_is_its_own_playbook_and_index_does_not_set_it_up(self):
        self.assertIn("Reconcile the VictoriaMetrics metric server", self.list_tasks("metrics.yml"))
        index = self.list_tasks("index.yml")
        self.assertNotIn("metric server", index.lower())
        self.assertNotIn("observability", index.lower())

    def test_observability_playbook_runs_logs_drive_health_trim_and_metrics_on_pve_next(self):
        tasks = self.list_tasks("observability.yml")
        for expected in (
            "Install rsyslog",
            "Check that rsyslog holds a connection to VictoriaLogs",
            "Install nvme-cli",
            "Enable the distro fstrim timer",
            "Reconcile the VictoriaMetrics metric server",
        ):
            self.assertIn(expected, tasks)


if __name__ == "__main__":
    unittest.main()
