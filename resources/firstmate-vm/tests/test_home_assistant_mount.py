"""Runs src/deployment/tasks/home-assistant-config.yml on localhost against stand-in system commands.

The stand-ins (`systemctl`, `systemd-escape`, `mount`, `umount`) record their argv. The tests check
what the deploy promises: the TrueNAS login arrives in play variables
and ends up only in a root-only credentials file, never on a command line, in /etc/fstab or in the
play output; a play with no login and no credentials file stops and names the two 1Password fields;
a credentials file that is already there is kept; /etc/fstab gets one automount line; and a share
that is mounted is never unmounted or remounted. The staging connection (packages/ansible/testing)
shows that no file Ansible stages on the computer that runs the deploy holds the password. The apt
task needs root, so the play starts after it. Skipped without `ansible-playbook`. Run with `python3 -m unittest discover -s tests` from
resources/firstmate-vm.
"""

import getpass
import grp
import json
import os
import pathlib
import shutil
import stat
import subprocess
import sys
import tempfile
import unittest

import leftovers

leftovers.begin()

APP = pathlib.Path(__file__).resolve().parent.parent
ANSIBLE_PACKAGE = APP.parent.parent / "packages" / "ansible"
TASKS = APP / "src" / "deployment" / "tasks" / "home-assistant-config.yml"
MAIN_VARS = APP / "src" / "deployment" / "vars" / "main.yml"
ANSIBLE = shutil.which("ansible-playbook")
PASSWORD = "Sm8-pass,word=NotForLogs#42"
USERNAME = "firstmate-nas"
UNIT = "mnt-home\\x2dassistant\\x2dconfig.automount"

WRAPPER = f"""- hosts: localhost
  connection: local
  gather_facts: false
  vars_files:
    - {MAIN_VARS}
  tasks:
    - ansible.builtin.import_tasks: {TASKS}
"""

STUB = f"""#!{sys.executable}
import os, sys
name = os.path.basename(sys.argv[0])
with open(os.environ["STUB_RECORD"], "a") as out:
    out.write(" ".join([name] + sys.argv[1:]) + "\\n")
if name == "systemd-escape":
    suffix = "mount" if "--suffix=mount" in sys.argv else "automount"
    sys.stdout.write(os.environ["STUB_UNIT"].replace(".automount", "." + suffix) + "\\n")
"""


@unittest.skipUnless(ANSIBLE, "ansible-playbook is not installed")
class HomeAssistantMountTests(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.TemporaryDirectory()
        self.addCleanup(self.dir.cleanup)
        self.root = pathlib.Path(self.dir.name)
        bin_dir = self.root / "bin"
        bin_dir.mkdir()
        for command in ("systemctl", "systemd-escape", "mount", "umount"):
            stub = bin_dir / command
            stub.write_text(STUB)
            stub.chmod(0o755)
        (self.root / "play.yml").write_text(WRAPPER)
        self.record = self.root / "record.txt"
        self.mount = self.root / "mnt-home-assistant-config"
        self.creds = self.root / "etc-firstmate-vm" / "home-assistant-config.smb"
        self.systemd_dir = self.root / "systemd-system"
        self.systemd_dir.mkdir()
        self.fstab = self.root / "fstab"
        self.fstab.write_text("UUID=abcd / ext4 defaults 0 1\n")
        self.env = dict(
            os.environ,
            PATH=f"{bin_dir}:{os.environ['PATH']}",
            ANSIBLE_LOCAL_TEMP=str(self.root / "ansible-tmp"),
            ANSIBLE_HOME=str(self.root / "ansible-home"),
            ANSIBLE_NOCOLOR="1",
            # The wrapper play is not beside the deploy play and its library link.
            ANSIBLE_LIBRARY=str(ANSIBLE_PACKAGE / "library"),
            ANSIBLE_CONNECTION_PLUGINS=str(ANSIBLE_PACKAGE / "testing" / "connection_plugins"),
            STUB_RECORD=str(self.record),
            STUB_UNIT=UNIT,
        )
        self.me = getpass.getuser()

    def run_play(self, login=(USERNAME, PASSWORD), verbosity=(), connection="local"):
        extra = {
            "ansible_connection": connection,
            "ansible_python_interpreter": sys.executable,
            "admin_username": self.me,
            "truenas_ip": "192.0.2.10",
            "system_file_owner": self.me,
            "system_file_group": grp.getgrgid(os.getgid()).gr_name,
            "ha_config_mount": str(self.mount),
            "ha_config_credentials_file": str(self.creds),
            "ha_config_fstab_file": str(self.fstab),
            "ha_config_systemd_dir": str(self.systemd_dir),
        }
        if login is not None:
            extra["truenas_smb_username"], extra["truenas_smb_password"] = login
        secret_file = self.root / "secrets.json"
        secret_file.write_text(json.dumps(extra))
        return subprocess.run(
            [ANSIBLE, *verbosity, "--start-at-task", "Look for the credentials file",
             "--extra-vars", f"@{secret_file}", "--inventory", "localhost,", str(self.root / "play.yml")],
            capture_output=True,
            text=True,
            env=self.env, stdin=subprocess.DEVNULL)

    def calls(self):
        return self.record.read_text().splitlines() if self.record.exists() else []

    def fstab_lines(self):
        return self.fstab.read_text().splitlines()

    def mode(self, path):
        return stat.S_IMODE(path.stat().st_mode)

    def test_the_login_is_written_to_a_root_only_file_in_a_private_folder(self):
        result = self.run_play()
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertEqual(self.creds.read_text(), f"username={USERNAME}\npassword={PASSWORD}\n")
        self.assertEqual(self.mode(self.creds), 0o600)
        self.assertEqual(self.mode(self.creds.parent), 0o700)

    def test_the_password_never_reaches_a_command_line_fstab_or_the_play_output(self):
        # -vvv prints every task's arguments and results unless the task has no_log.
        result = self.run_play(verbosity=("-vvv",))
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertNotIn(PASSWORD, result.stdout + result.stderr)
        self.assertNotIn(PASSWORD, "\n".join(self.calls()))
        self.assertNotIn(PASSWORD, self.fstab.read_text())
        self.assertNotIn(USERNAME, "\n".join(self.calls()) + self.fstab.read_text())

    # A deploy killed while Ansible stages a file leaves it on the computer that ran it.
    def test_no_file_ansible_stages_holds_the_password(self):
        staged = self.root / "staged"
        staged.mkdir()
        self.env["STAGED_FILES"] = str(staged)
        result = self.run_play(connection="staging")
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertEqual(self.creds.read_text(), f"username={USERNAME}\npassword={PASSWORD}\n")
        # The other tasks still stage their modules, so the copies work.
        self.assertNotEqual(list(staged.iterdir()), [])
        self.assertEqual([path.name for path in staged.iterdir() if PASSWORD in path.read_text(errors="replace")], [])

    def test_the_password_stays_hidden_when_the_write_fails(self):
        self.creds.parent.mkdir(mode=0o700)
        self.creds.mkdir()  # a folder where the file belongs, so the write fails
        result = self.run_play()
        self.assertNotEqual(result.returncode, 0)
        self.assertNotIn(PASSWORD, result.stdout + result.stderr)

    def test_no_login_and_no_credentials_file_stops_and_names_both_fields(self):
        result = self.run_play(login=None)
        self.assertNotEqual(result.returncode, 0)
        output = result.stdout + result.stderr
        self.assertIn("firstmate-vm/truenas-username", output)
        self.assertRegex(output, r"firstmate-vm/truenas(?![-\w])")
        self.assertFalse(self.creds.exists())
        self.assertEqual(self.fstab_lines(), ["UUID=abcd / ext4 defaults 0 1"])
        self.assertEqual(self.calls(), [])

    def test_an_existing_credentials_file_is_kept_when_no_login_arrives(self):
        self.creds.parent.mkdir(mode=0o700)
        self.creds.write_text("username=old\npassword=old-secret\n")
        self.creds.chmod(0o600)
        result = self.run_play(login=None)
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertEqual(self.creds.read_text(), "username=old\npassword=old-secret\n")
        self.assertEqual(self.mode(self.creds), 0o600)
        self.assertEqual(len(self.fstab_lines()), 2)

    def test_a_new_login_replaces_the_credentials_file(self):
        self.creds.parent.mkdir(mode=0o700)
        self.creds.write_text("username=old\npassword=old-secret\n")
        self.assertEqual(self.run_play().returncode, 0)
        self.assertEqual(self.creds.read_text(), f"username={USERNAME}\npassword={PASSWORD}\n")

    def test_a_login_of_more_than_one_line_is_refused_and_nothing_is_written(self):
        result = self.run_play(login=(USERNAME, PASSWORD + "\nuid=0"))
        self.assertNotEqual(result.returncode, 0)
        self.assertFalse(self.creds.exists())
        self.assertNotIn(PASSWORD, result.stdout + result.stderr)

    def test_a_half_login_does_not_count_as_a_login(self):
        result = self.run_play(login=(USERNAME, ""))
        self.assertNotEqual(result.returncode, 0)
        self.assertFalse(self.creds.exists())

    def test_fstab_gets_one_automount_line_for_the_share(self):
        self.assertEqual(self.run_play().returncode, 0)
        uid, gid = os.getuid(), os.getgid()
        self.assertEqual(
            self.fstab_lines(),
            [
                "UUID=abcd / ext4 defaults 0 1",
                f"//192.0.2.10/home-assistant-config {self.mount} cifs "
                f"credentials={self.creds},uid={uid},gid={gid},vers=3.1.1,"
                "_netdev,nofail,x-systemd.automount,x-systemd.mount-timeout=30 0 0",
            ],
        )

    def test_a_second_run_changes_nothing_and_reloads_systemd_only_once(self):
        self.assertEqual(self.run_play().returncode, 0)
        first = self.fstab.read_text()
        self.assertEqual(self.run_play().returncode, 0)
        self.assertEqual(self.fstab.read_text(), first)
        self.assertEqual(self.calls().count("systemctl daemon-reload"), 1)

    def test_a_stale_line_for_the_mount_point_is_replaced_not_duplicated(self):
        self.fstab.write_text(f"//192.0.2.99/k8s-data {self.mount} cifs defaults 0 0\n")
        self.assertEqual(self.run_play().returncode, 0)
        lines = self.fstab_lines()
        self.assertEqual(len(lines), 1)
        self.assertTrue(lines[0].startswith("//192.0.2.10/home-assistant-config "))

    def test_the_automount_is_started_and_nothing_is_unmounted_or_remounted(self):
        self.assertEqual(self.run_play().returncode, 0)
        calls = self.calls()
        self.assertIn(f"systemctl start {UNIT}", calls)
        for call in calls:
            self.assertIn(call.split()[0], ("systemctl", "systemd-escape"), call)
        self.assertEqual(
            sorted({call for call in calls if call.startswith("systemctl")}),
            sorted({"systemctl daemon-reload", f"systemctl start {UNIT}"}),
        )

    def test_the_mount_unit_is_never_rate_limited_and_systemd_reloads_when_that_changes(self):
        dropin = self.systemd_dir / (UNIT.replace(".automount", ".mount") + ".d") / "10-firstmate-start-limit.conf"
        self.assertEqual(self.run_play().returncode, 0)
        self.assertEqual(dropin.read_text(), "[Unit]\nStartLimitIntervalSec=0\n")
        dropin.unlink()
        self.assertEqual(self.run_play().returncode, 0)
        self.assertEqual(dropin.read_text(), "[Unit]\nStartLimitIntervalSec=0\n")
        self.assertEqual(self.calls().count("systemctl daemon-reload"), 2)

    def test_the_play_does_not_touch_the_mount_point(self):
        self.assertEqual(self.run_play().returncode, 0)
        self.assertFalse(self.mount.exists())

if __name__ == "__main__":
    unittest.main()
