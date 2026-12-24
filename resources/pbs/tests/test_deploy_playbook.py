"""Runs the tasks of scripts/deploy.yml that carry a password, on this computer.

The tasks run through packages/ansible's staging connection, which keeps a copy of
every file Ansible puts on the host. Ansible writes each such file on the deploying
computer first, and a killed deploy leaves it behind, so a task that carries a
password must put none that holds it. Needs `ansible-playbook` (skipped without it).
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
CONNECTION_PLUGINS = ROOT.parent.parent / "packages" / "ansible" / "testing" / "connection_plugins"
ANSIBLE = shutil.which("ansible")
ANSIBLE_PLAYBOOK = shutil.which("ansible-playbook")

LIST_USERS = "List PBS users"
CREATE_USER = "Create PBS backup user"
REMOVE_MONITOR = "Remove any active MONITOR line from upsmon.conf"
LOOK_FOR_UPSMON = "Look for an upsmon configuration"
UPSMON = "Configure upsmon to monitor the NUT server and shut down on FSD/low battery"

# Plain letters, so they read the same in every encoding Ansible writes them in.
BACKUP_PASSWORD = "StandInPbsBackupPassword"
NUT_PASSWORD = "StandInNutMonitorPassword"

STAND_IN_PBM = f"""#!{sys.executable}
import json, os, sys
with open(os.environ["PBM_CALLS"], "a") as calls:
    calls.write(json.dumps(sys.argv[1:]) + "\\n")
if sys.argv[1:3] == ["user", "list"]:
    print("[]")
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
            json.dumps({"playbook": str(path)}),
        ],
        check=True,
        capture_output=True,
        text=True,
        env={**os.environ, "ANSIBLE_LOCALHOST_WARNING": "false"},
        stdin=subprocess.DEVNULL,
    ).stdout
    return json.loads(out[out.index("=>") + 2 :])["msg"]


def without_pipelining(task):
    return {key: value for key, value in task.items() if key != "vars"}


@unittest.skipUnless(ANSIBLE and ANSIBLE_PLAYBOOK, "ansible-playbook is not installed")
class SecretTaskTests(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.TemporaryDirectory()
        self.addCleanup(self.dir.cleanup)
        self.root = pathlib.Path(self.dir.name)
        bin_dir = self.root / "bin"
        bin_dir.mkdir()
        pbm = bin_dir / "proxmox-backup-manager"
        pbm.write_text(STAND_IN_PBM)
        pbm.chmod(0o755)
        self.staged = self.root / "staged"
        self.staged.mkdir()
        self.calls_file = self.root / "calls.jsonl"
        self.nut = self.root / "nut"
        self.nut.mkdir()
        (self.play,) = plays_of(PLAYBOOK)
        self.tasks = {task["name"]: task for task in self.play["tasks"] if "name" in task}

    def upsmon_task(self):
        """The upsmon task, writing to a folder of this test as the user running it."""
        task = dict(self.tasks[UPSMON])
        task["secret_file"] = {
            **task["secret_file"],
            "dest": str(self.nut / "upsmon.conf"),
            "owner": str(os.getuid()),
            "group": str(os.getgid()),
        }
        return task

    def run_tasks(self, tasks, **extra):
        playbook = self.root / "play.yml"
        # JSON is YAML, so the tasks go back as ansible's loader read them.
        playbook.write_text(
            json.dumps(
                [
                    {
                        "hosts": "localhost",
                        "connection": "staging",
                        "gather_facts": False,
                        "vars": self.play["vars"],
                        "tasks": tasks,
                    }
                ]
            )
        )
        variables = self.root / "vars.json"
        variables.write_text(
            json.dumps(
                {
                    "ansible_python_interpreter": sys.executable,
                    "pbs_backup_username": "backup",
                    "pbs_backup_password": BACKUP_PASSWORD,
                    "pbs_nut_enabled": True,
                    "nut_server_host": "192.0.2.30",
                    "nut_monitor_username": "monuser",
                    "nut_monitor_password": NUT_PASSWORD,
                    **extra,
                }
            )
        )
        return subprocess.run(
            [ANSIBLE_PLAYBOOK, "--inventory", "localhost,", "--extra-vars", f"@{variables}", str(playbook)],
            env={
                **os.environ,
                "PATH": f"{self.root / 'bin'}:{os.environ['PATH']}",
                "PBM_CALLS": str(self.calls_file),
                "STAGED_FILES": str(self.staged),
                "ANSIBLE_CONNECTION_PLUGINS": str(CONNECTION_PLUGINS),
                # The play written here is not beside deploy.yml and its library link.
                "ANSIBLE_LIBRARY": str(PLAYBOOK.parent / "library"),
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

    def staged_with(self, secret):
        return [f.name for f in sorted(self.staged.iterdir()) if secret in f.read_text(errors="replace")]

    def test_the_backup_password_reaches_proxmox_backup_manager_and_no_staged_file(self):
        result = self.run_tasks([self.tasks[LIST_USERS], self.tasks[CREATE_USER]])

        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertEqual(
            self.calls(),
            [
                ["user", "list", "--output-format", "json"],
                ["user", "create", "backup@pbs", "--password", BACKUP_PASSWORD],
            ],
        )
        # The user list is not pipelined, so an empty folder would mean the staging
        # connection never ran.
        self.assertNotEqual(list(self.staged.iterdir()), [])
        self.assertEqual(self.staged_with(BACKUP_PASSWORD), [])
        self.assertNotIn(BACKUP_PASSWORD, result.stdout + result.stderr)

    def test_without_pipelining_the_backup_password_is_staged(self):
        # Shows the check above would see a staged password.
        result = self.run_tasks([self.tasks[LIST_USERS], without_pipelining(self.tasks[CREATE_USER])])

        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertNotEqual(self.staged_with(BACKUP_PASSWORD), [])

    def test_upsmon_gets_the_monitor_line_and_no_staged_file_holds_its_password(self):
        upsmon = self.nut / "upsmon.conf"
        # The service task after it is not pipelined, so the staging connection shows it ran.
        restart = {"name": "Stand in for the nut-monitor restart", "ansible.builtin.command": "true"}

        result = self.run_tasks([self.upsmon_task(), restart])

        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertEqual(
            upsmon.read_text(),
            f"MONITOR ups@192.0.2.30:3493 1 monuser {NUT_PASSWORD} secondary\n"
            "MINSUPPLIES 1\n"
            'SHUTDOWNCMD "/sbin/shutdown -h +0"\n'
            "POLLFREQ 5\n"
            "POLLFREQALERT 5\n"
            "HOSTSYNC 15\n"
            "DEADTIME 15\n"
            "RBWARNTIME 43200\n"
            "NOCOMMWARNTIME 300\n"
            "FINALDELAY 5\n",
        )
        self.assertEqual(upsmon.stat().st_mode & 0o7777, 0o640)
        self.assertNotEqual(list(self.staged.iterdir()), [])
        self.assertEqual(self.staged_with(NUT_PASSWORD), [])
        self.assertNotIn(NUT_PASSWORD, result.stdout + result.stderr)

        again = self.run_tasks([self.upsmon_task()])
        self.assertEqual(again.returncode, 0, again.stdout + again.stderr)
        self.assertIn("changed=0", again.stdout)

    def monitor_removal_tasks(self):
        """The tasks that take a MONITOR line away, pointed at a file of this test."""
        conf = str(self.nut / "upsmon.conf")
        look = dict(self.tasks[LOOK_FOR_UPSMON])
        look["ansible.builtin.stat"] = {"path": conf}
        remove = dict(self.tasks[REMOVE_MONITOR])
        remove["ansible.builtin.lineinfile"] = {**remove["ansible.builtin.lineinfile"], "path": conf}
        return [look, remove]

    SWEEP = ROOT / "scripts" / "files" / "pbs-cluster-grant-sweep.sh"
    GRANT_LINE = 'from="192.0.2.5,192.0.2.6",no-port-forwarding ssh-rsa AAAAB3NzaC1yc2EAAAADAQABAAABgQDStandIn home-ops-cluster-setup\n'
    OPERATOR_LINE = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOperatorStandIn andrew-mbp\n"

    def sweep(self, deadline):
        """Runs the sweep script that the timer runs, on a copy of authorized_keys that holds the grant."""
        keys = self.root / "sweep_keys"
        keys.write_text(self.OPERATOR_LINE + self.GRANT_LINE)
        file = self.root / "sweep_deadline"
        file.unlink(missing_ok=True)
        if deadline is not None:
            file.write_text(deadline)
        done = subprocess.run(["/bin/sh", str(self.SWEEP), str(keys), str(file), "home-ops-cluster-setup"], capture_output=True, text=True)
        self.assertEqual(done.returncode, 0, done.stdout + done.stderr)
        return keys.read_text()

    # Review finding grant-lifetime: the grant stops working by itself whatever interrupted the deploy or
    # restarted the VM, because the sweep treats a deadline that is missing, unreadable or passed as over.
    def test_the_sweep_removes_the_grant_unless_its_deadline_is_still_ahead(self):
        self.assertEqual(self.sweep("4102444800\n"), self.OPERATOR_LINE + self.GRANT_LINE)
        for deadline in ("1\n", "", "not a time\n", None):
            with self.subTest(deadline=deadline):
                self.assertEqual(self.sweep(deadline), self.OPERATOR_LINE)

    def test_the_deadline_and_sweep_are_in_place_before_the_grant_is_written(self):
        names = [task.get("name") for task in self.play["tasks"] if task.get("tags") == ["qdevice"]]
        grant = names.index("Authorize the cluster root key for root, for the setup")
        for before in ("Install the sweep of the cluster setup grant", "Install the sweep's service and timer", "Set the deadline of the grant", "Start the sweep, which also runs after every restart"):
            self.assertLess(names.index(before), grant, before)
        timer = (ROOT / "scripts" / "files" / "pbs-cluster-grant-sweep.timer").read_text()
        self.assertIn("OnBootSec=", timer)
        self.assertIn("WantedBy=timers.target", timer)

    def test_the_cluster_key_grant_is_limited_and_marked(self):
        authorized = self.root / "authorized_keys"
        grant = dict(self.tasks["Authorize the cluster root key for root, for the setup"])
        grant["ansible.posix.authorized_key"] = {**grant["ansible.posix.authorized_key"], "user": os.environ.get("USER", "root"), "path": str(authorized)}
        result = self.run_tasks(
            [grant],
            pbs_qdevice_enabled=True,
            pbs_qdevice_nodes=["192.0.2.5", "192.0.2.6"],
            pbs_cluster_root_key="ssh-rsa AAAAB3NzaC1yc2EAAAADAQABAAABgQDStandIn root@pve-next",
        )
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        line = authorized.read_text().strip()
        self.assertTrue(line.startswith('from="192.0.2.5,192.0.2.6",no-port-forwarding'), line)
        self.assertTrue(line.endswith("AAAAB3NzaC1yc2EAAAADAQABAAABgQDStandIn home-ops-cluster-setup"), line)

    def test_a_witness_preparation_leaves_an_existing_ups_monitor_on_and_a_plain_deploy_removes_it(self):
        # Review finding: preparing the third vote without PBS_ENABLE_NUT must not take down a UPS monitor.
        conf = self.nut / "upsmon.conf"
        line = "MONITOR ups@192.0.2.30:3493 1 monuser StandInNutMonitorPassword secondary\n"
        conf.write_text(line)
        prepared = self.run_tasks(self.monitor_removal_tasks(), pbs_nut_enabled=False, pbs_qdevice_enabled=True)
        self.assertEqual(prepared.returncode, 0, prepared.stdout + prepared.stderr)
        self.assertEqual(conf.read_text(), line)
        plain = self.run_tasks(self.monitor_removal_tasks(), pbs_nut_enabled=False, pbs_qdevice_enabled=False)
        self.assertEqual(plain.returncode, 0, plain.stdout + plain.stderr)
        self.assertEqual(conf.read_text(), "")

    def test_without_pipelining_the_monitor_password_is_staged(self):
        result = self.run_tasks([without_pipelining(self.upsmon_task())])

        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertNotEqual(self.staged_with(NUT_PASSWORD), [])


if __name__ == "__main__":
    unittest.main()
