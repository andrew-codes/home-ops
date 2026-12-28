"""Checks of src/deployment/deploy.yml and the settings the project keeps in several places.

`--list-tasks` reads the playbook without running anything, so these check the order the
tasks depend on and that the admin password never reaches a task that could print it.
The consistency tests keep vm.ts, the playbooks' defaults and the Terraform file from
drifting apart. Skipped without `ansible-playbook`. Run with
`python3 -m unittest discover -s tests` from resources/firstmate-vm.
"""

import grp
import hashlib
import json
import os
import pathlib
import pwd
import re
import shlex
import shutil
import subprocess
import sys
import tempfile
import time
import unittest
import zipfile

import leftovers

leftovers.begin()

APP = pathlib.Path(__file__).resolve().parent.parent
PLAYBOOK = APP / "src" / "deployment" / "deploy.yml"
ANSIBLE = shutil.which("ansible-playbook")
VM_TS = (APP / "scripts" / "vm.ts").read_text()


def vm_constant(name):
    match = re.search(rf"const {name} = ([^\n]+)", VM_TS)
    assert match, name
    return match.group(1).strip().strip('"')


@unittest.skipUnless(ANSIBLE, "ansible-playbook is not installed")
class DeployTaskTests(unittest.TestCase):
    def names(self):
        out = subprocess.run(
            [ANSIBLE, "--list-tasks", "--inventory", "localhost,", str(PLAYBOOK)],
            check=True,
            capture_output=True,
            text=True, stdin=subprocess.DEVNULL).stdout
        return [line.split("TAGS:")[0].strip() for line in out.splitlines() if "TAGS:" in line]

    def test_tasks_run_in_dependency_order(self):
        names = self.names()
        wanted = [
            "Install the base packages",
            "Raise the inotify instance limit",
            "Install the QEMU guest agent",
            "Make sure the admin user exists",
            "Set the admin password hash",
            "Install Tailscale",
            "Connect to the tailnet",
            "Install the SMB client",
            "Start the automount",
            "Install the desktop and xrdp",
            "Make xrdp listen on the loopback address only",
            "Enable LightDM and xrdp",
            "Give a second desktop session of the same user its own session bus",
            "Hand the login password to the GNOME keyring at the xrdp login (auth)",
            "Start and unlock the GNOME keyring at the xrdp login (session)",
            "Tell xrdp what keyboard the RDP client has",
            "Install the kubectl keyring credential helper",
            "Install the keyring unlock program",
            "Enable the service that opens the keyring at boot",
            "Keep the Grafana token in the Default keyring",
            "Download the Infinitary package",
            "Install the Infinitary package",
            "Start Infinitary with the crew's tool folders on its PATH",
            "Log the admin user into XFCE at every boot",
            "Keep the admin user's services running without a login",
            "Make Infinitary start at boot",
            "Enable the nightly Infinitary update's timer",
            "Install the Collector package",
            "Enable and start the Collector",
            "Say that devtools is skipped",
            "Clone devtools",
            "Check that the tools devtools installs are on the PATH",
            "Set a default Yarn",
            "Fetch the Microsoft signing key",
            "Take only PowerShell from the Microsoft apt repository",
            "Add the Microsoft apt repository",
            "Install PowerShell",
            "Install only the op binary",
            "Report the 1Password CLI version",
        ]
        positions = [names.index(next(n for n in names if n.endswith(w))) for w in wanted]
        self.assertEqual(positions, sorted(positions))

    def test_cli_only_deploy_checks_its_archive_and_changes_nothing_on_rerun(self):
        # The CLI install request requires a checked download and a no-op second deploy.
        with tempfile.TemporaryDirectory() as tmp:
            root = pathlib.Path(tmp)
            installed = root / "bin"
            installed.mkdir()
            archive = root / "op_linux_amd64_v2.44.0.zip"
            with zipfile.ZipFile(archive, "w") as z:
                z.writestr("op", '#!/bin/sh\n[ "$1" = --version ] && echo 2.44.0\n')
                z.writestr("op.sig", "not part of the install")
            digest = hashlib.sha256(archive.read_bytes()).hexdigest()
            options = {
                "ansible_become": False,
                "ansible_python_interpreter": sys.executable,
                "ansible_remote_tmp": str(root / "remote"),
                "devtools_path": str(installed),
                "op_archive_url": archive.as_uri(),
                "op_install_dir": str(installed),
                "system_file_owner": pwd.getpwuid(os.getuid()).pw_name,
                "system_file_group": grp.getgrgid(os.getgid()).gr_name,
            }

            def deploy(sha256):
                return subprocess.run(
                    [ANSIBLE, "-c", "local", "-i", "localhost,", "-e",
                     json.dumps(dict(options, op_archive_sha256=sha256)), str(PLAYBOOK.with_name("op.yml"))],
                    capture_output=True, text=True, stdin=subprocess.DEVNULL,
                    env={**os.environ, "ANSIBLE_NOCOLOR": "1", "ANSIBLE_HOME": str(root / "ansible")},
                )

            archive.write_bytes(archive.read_bytes() + b"unexpected trailing byte")
            bad = deploy(digest)
            self.assertNotEqual(bad.returncode, 0, bad.stdout)
            self.assertIn("checksum", bad.stdout)
            self.assertEqual(list(installed.iterdir()), [])
            archive.write_bytes(archive.read_bytes()[:-len(b"unexpected trailing byte")])

            op = installed / "op"
            op.write_text('#!/bin/sh\nprintf " \\n"\n')
            op.chmod(0o755)
            first = deploy(digest)
            self.assertEqual(first.returncode, 0, first.stdout + first.stderr)
            self.assertIn("PASS - 1Password CLI (op) 2.44.0", first.stdout)
            self.assertEqual([p.name for p in installed.iterdir()], ["op"])
            archive.unlink()
            second = deploy(digest)
            self.assertEqual(second.returncode, 0, second.stdout + second.stderr)
            self.assertIn("PASS - 1Password CLI (op) 2.44.0", second.stdout)
            self.assertRegex(second.stdout, r"localhost\s+:.*\bchanged=0\b")

    def test_the_desktop_and_base_packages_the_session_fixes_rely_on_are_installed(self):
        tasks = APP / "src" / "deployment" / "tasks"
        desktop = (tasks / "desktop.yml").read_text()
        base = (tasks / "base.yml").read_text()
        for package in ("dbus-bin", "dbus-user-session", "dbus-x11", "libpam-gnome-keyring", "policykit-1-gnome"):
            self.assertRegex(desktop, rf"(?m)^\s+- {package}$", package)
        for package in ("gnome-keyring", "seahorse", "iputils-arping", "libssl-dev"):
            self.assertRegex(base, rf"(?m)^\s+- {package}$", package)

    def test_the_keyring_helper_and_what_it_needs_are_installed_and_gcx_is_checked(self):
        tasks = APP / "src" / "deployment" / "tasks"
        base = (tasks / "base.yml").read_text()
        for package in ("libsecret-tools", "libglib2.0-bin", "jq"):
            self.assertRegex(base, rf"(?m)^\s+- {package}$", package)
        helper = (tasks / "kubectl-keyring.yml").read_text()
        self.assertIn("src: kubectl-keyring-credential", helper)
        self.assertIn("{{ kubectl_keyring_helper }}", helper)
        variables = (APP / "src" / "deployment" / "vars" / "main.yml").read_text()
        self.assertRegex(variables, r"(?m)^kubectl_keyring_helper: /usr/local/bin/kubectl-keyring-credential$")
        self.assertIn('  - "{{ gcx_program }}"\n', variables)

    def test_the_password_is_hashed_before_it_is_set_and_never_logged(self):
        text = (APP / "src" / "deployment" / "tasks" / "admin-user.yml").read_text()
        for name in ("Hash the admin password on the guest, from stdin", "Set the admin password hash", "Require the admin password"):
            block = text.split(name, 1)[1].split("\n- name:", 1)[0]
            self.assertIn("no_log: true", block, name)
        self.assertNotIn("echo", text)
        self.assertIn("-stdin", text)

    def test_every_operator_key_is_authorised_once_and_other_keys_stay(self):
        # Intent: HOO-3. Runs the real lineinfile task of admin-user.yml on a temp file.
        import json, sys, tempfile
        text = (APP / "src" / "deployment" / "tasks" / "admin-user.yml").read_text()
        block = text.split("- name: Make sure the operator's keys are authorised", 1)[1].split("\n- name:", 1)[0]
        block = "- name: Make sure the operator's keys are authorised" + block
        block = re.sub(r"(?m)^\s*(owner|group): .*\n", "", block)
        keys = [
            "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIGMMsM+WlZcz8sWFxxyioi0EhuFQUwUPHTC6y3qPyJto a: it's",
            "ecdsa-sha2-nistp256 AAAAE2VjZHNhLXNoYTItbmlzdHAyNTYAAAAIbmlzdHAyNTYAAABBBOPcCi7TXorFYSCuKiM/NcqDNNszgMqc2Thy4E0vkdYNsW0U5WTpBRWQsm0+o56+0hPS/LJbbQeGvEMRCZEnxh4= {{ 7 * 7 }} {% if x %}",
        ]
        with tempfile.TemporaryDirectory() as tmp:
            home = pathlib.Path(tmp)
            (home / ".ssh").mkdir()
            (home / ".ssh" / "authorized_keys").write_text("ssh-ed25519 AAAAexisting old\n")
            play = home / "play.yml"
            play.write_text("- hosts: localhost\n  connection: local\n  gather_facts: no\n  tasks:\n"
                            + "".join("    " + l if l.strip() else l for l in block.splitlines(True)))
            extra = home / "v.json"
            extra.write_text(json.dumps({"admin_home": str(home), "admin_username": "x",
                                         "admin_ssh_public_keys": [{"__ansible_unsafe": k} for k in keys],
                                         "ansible_python_interpreter": sys.executable}))
            for _ in range(2):
                subprocess.run([ANSIBLE, "-i", "localhost,", "-e", f"@{extra}", str(play)],
                               check=True, capture_output=True, text=True,
                               env={**__import__("os").environ, "ANSIBLE_HOME": str(home / "h"),
                                    "ANSIBLE_LOCAL_TEMP": str(home / "t")}, stdin=subprocess.DEVNULL)
            lines = (home / ".ssh" / "authorized_keys").read_text().splitlines()
            self.assertEqual(lines, ["ssh-ed25519 AAAAexisting old", *keys])

    def test_tailscale_installs_from_the_pinned_official_repository(self):
        out = subprocess.run(
            [ANSIBLE.replace("ansible-playbook", "ansible"), "localhost", "--connection", "local",
             "--module-name", "debug",
             "--args", "msg={{ [tailscale_hostname, tailscale_key_url, tailscale_repo_url, tailscale_key_sha256] }}",
             "--extra-vars", "@" + str(APP / "src" / "deployment" / "vars" / "main.yml")],
            check=True,
            capture_output=True,
            text=True, stdin=subprocess.DEVNULL).stdout
        self.assertIn('"firstmate"', out)
        self.assertIn("https://pkgs.tailscale.com/stable/ubuntu/noble.noarmor.gpg", out)
        self.assertIn('"https://pkgs.tailscale.com/stable/ubuntu"', out)
        self.assertRegex(out, r'"[0-9a-f]{64}"')

    def test_the_password_never_appears_in_the_cloud_init_snippet(self):
        template = (APP / "src" / "provision" / "templates" / "cloud-init-user.yaml.j2").read_text()
        code = "\n".join(line for line in template.splitlines() if not line.lstrip().startswith("#"))
        self.assertNotIn("password", code.replace("lock_passwd", ""))
        self.assertNotIn("passwd:", code.replace("lock_passwd:", ""))
        self.assertIn("lock_passwd: true", code)

    def test_devtools_is_on_by_default(self):
        out = subprocess.run(
            [ANSIBLE.replace("ansible-playbook", "ansible"), "localhost", "--connection", "local",
             "--module-name", "debug", "--args", "msg={{ [devtools_enabled, devtools_profile] }}",
             "--extra-vars", "@" + str(APP / "src" / "deployment" / "vars" / "main.yml")],
            check=True,
            capture_output=True,
            text=True, stdin=subprocess.DEVNULL).stdout
        self.assertRegex(out, r'"msg": \[\s*true,\s*"personal"\s*\]')


STUB = """#!/bin/sh
echo "$(basename "$0") $*" >> "$STUB_LOG"
exit 0
"""
PLAY = """---
- hosts: all
  gather_facts: false
  vars_files:
    - "{deployment}/vars/main.yml"
  tasks:
    - ansible.builtin.import_tasks: "{deployment}/tasks/{tasks}"
"""


class TaskFileTests(unittest.TestCase):
    """Runs one of deploy's real task files on this machine, with stand-in commands and paths."""

    tasks: str
    stand_ins: dict[str, str]
    guests = ("localhost",)

    def setUp(self):
        self.dir = tempfile.TemporaryDirectory()
        self.addCleanup(self.dir.cleanup)
        self.root = pathlib.Path(self.dir.name)
        self.bin = self.root / "bin"
        self.bin.mkdir()
        self.log = self.root / "calls.log"
        self.log.write_text("")
        for name, text in self.stand_ins.items():
            (self.bin / name).write_text(text)
            (self.bin / name).chmod(0o755)
        self.env = dict(
            os.environ,
            PATH=f"{self.bin}:{os.environ['PATH']}",
            STUB_LOG=str(self.log),
            ANSIBLE_LOCAL_TEMP=str(self.root / "tmp"),
            ANSIBLE_HOME=str(self.root / "ansible-home"),
            ANSIBLE_NOCOLOR="1",
            ANSIBLE_LOCALHOST_WARNING="False",
            ANSIBLE_INVENTORY_UNPARSED_WARNING="False",
        )
        deployment = APP / "src" / "deployment"
        (self.root / "play.yml").write_text(PLAY.format(deployment=deployment, tasks=self.tasks))
        # A task's `src` is looked up beside the playbook, as it is for deploy.yml.
        for folder in ("files", "templates"):
            (self.root / folder).symlink_to(deployment / folder)

    def variables(self):
        return {}

    def run_play(self):
        extra = self.root / "vars.json"
        extra.write_text(
            json.dumps(
                {
                    "ansible_python_interpreter": sys.executable,
                    "ansible_connection": "local",
                    "ansible_become": False,
                    "admin_username": "dev",
                    "system_file_owner": pwd.getpwuid(os.getuid()).pw_name,
                    "system_file_group": grp.getgrgid(os.getgid()).gr_name,
                    **self.variables(),
                }
            )
        )
        return subprocess.run(
            [ANSIBLE, "--inventory", ",".join(self.guests) + ",", "--extra-vars", f"@{extra}", str(self.root / "play.yml")],
            env=self.env,
            capture_output=True,
            text=True,
            stdin=subprocess.DEVNULL,
        )

    def run_tasks(self):
        """The stand-in commands the tasks ran, oldest first."""
        result = self.run_play()
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.output = result.stdout
        return self.log.read_text().splitlines()


@unittest.skipUnless(ANSIBLE, "ansible-playbook is not installed")
class AutologinBootTaskTests(TaskFileTests):
    """HOO-6 autologin-boot: the drop-in, linger and `infinitary start-at-boot`, against stand-ins."""

    tasks = "autologin-boot.yml"
    stand_ins = dict.fromkeys(("loginctl", "infinitary", "systemctl", "service"), STUB)

    def setUp(self):
        super().setUp()
        self.dropin = self.root / "lightdm.conf.d" / "50-firstmate-autologin.conf"
        self.dropin.parent.mkdir()
        self.linger = self.root / "linger"
        self.linger.mkdir()
        self.home = self.root / "home"
        self.unit_dir = self.home / ".config" / "systemd" / "user"

    def variables(self):
        return {
            "admin_home": str(self.home),
            "lightdm_autologin_file": str(self.dropin),
            "linger_dir": str(self.linger),
        }

    def make_service(self, link=True):
        (self.unit_dir / "default.target.wants").mkdir(parents=True)
        (self.unit_dir / "com.getinfinitary.infinitary.run.service").write_text("[Service]\n")
        if link:
            (self.unit_dir / "default.target.wants" / "com.getinfinitary.infinitary.run.service").symlink_to(
                self.unit_dir / "com.getinfinitary.infinitary.run.service"
            )

    def test_writes_the_lightdm_drop_in_for_the_admin_and_xfce(self):
        self.run_tasks()
        lines = [line for line in self.dropin.read_text().splitlines() if not line.startswith("#")]
        self.assertEqual(lines, ["[Seat:*]", "autologin-user=dev", "autologin-user-timeout=0", "autologin-session=xfce"])

    def test_never_restarts_lightdm_or_logs_anything_out(self):
        # systemctl and service are stand-ins that log, so a restart regression (a command or
        # an ansible systemd task) shows up in the calls without touching the test host.
        self.make_service()
        calls = self.run_tasks()
        self.assertEqual([c for c in calls if c.startswith(("systemctl", "service"))], [], calls)
        self.assertFalse(any("lightdm" in call or "terminate" in call for call in calls), calls)

    def test_runs_start_at_boot_when_the_enabling_link_is_dangling(self):
        self.make_service(link=False)
        (self.unit_dir / "default.target.wants" / "com.getinfinitary.infinitary.run.service").symlink_to(
            self.unit_dir / "gone.service"
        )
        self.assertIn("infinitary start-at-boot", self.run_tasks())

    def test_runs_start_at_boot_when_the_enabling_link_reaches_some_other_file(self):
        self.make_service(link=False)
        other = self.unit_dir / "other.service"
        other.write_text("[Service]\n")
        (self.unit_dir / "default.target.wants" / "com.getinfinitary.infinitary.run.service").symlink_to(other)
        self.assertIn("infinitary start-at-boot", self.run_tasks())

    def test_runs_start_at_boot_when_the_enabling_entry_is_a_hard_link_not_a_symlink(self):
        self.make_service(link=False)
        os.link(
            self.unit_dir / "com.getinfinitary.infinitary.run.service",
            self.unit_dir / "default.target.wants" / "com.getinfinitary.infinitary.run.service",
        )
        self.assertIn("infinitary start-at-boot", self.run_tasks())

    def test_runs_start_at_boot_when_the_enabling_entry_is_a_plain_file(self):
        self.make_service(link=False)
        (self.unit_dir / "default.target.wants" / "com.getinfinitary.infinitary.run.service").write_text("")
        self.assertIn("infinitary start-at-boot", self.run_tasks())

    def test_turns_linger_on_once(self):
        self.assertIn("loginctl enable-linger dev", self.run_tasks())
        (self.linger / "dev").write_text("")
        self.log.write_text("")
        self.assertNotIn("loginctl enable-linger dev", self.run_tasks())

    def test_runs_start_at_boot_when_the_service_is_missing(self):
        self.assertIn("infinitary start-at-boot", self.run_tasks())

    def test_runs_start_at_boot_when_only_the_enabling_link_is_missing(self):
        self.make_service(link=False)
        self.assertIn("infinitary start-at-boot", self.run_tasks())

    def test_leaves_a_running_infinitary_alone_when_it_is_already_set_up(self):
        # start-at-boot restarts the service, which would stop the first mate and every crewmate.
        self.make_service()
        self.assertNotIn("infinitary start-at-boot", self.run_tasks())

    def test_a_second_run_changes_nothing(self):
        self.run_tasks()
        (self.linger / "dev").write_text("")
        self.make_service()
        before = self.dropin.read_text()
        calls = self.run_tasks()
        self.assertEqual(self.dropin.read_text(), before)
        self.assertEqual([c for c in calls if c.startswith("infinitary")], ["infinitary start-at-boot"])


# Answers as systemd 255 does: it starts the service with what the last daemon-reload read, and
# asks for a new one when a drop-in it knows changed, but not when the drop-in is new.
USER_SYSTEMCTL = """#!/bin/sh
echo "systemctl $*" >> "$STUB_LOG"
service=com.getinfinitary.infinitary.run.service
read=$STUB_LOG.read
case $* in
  "--user daemon-reload") cp "$STUB_DROPIN" "$read" ;;
  "--user show --property=NeedDaemonReload --value $service")
    [ -e "$read" ] && ! cmp -s "$STUB_DROPIN" "$read" && echo yes || echo no ;;
  "--user show --property=Environment --value $service")
    [ -e "$read" ] && sed -n 's/^Environment="\\(.*\\)"$/\\1/p' "$read" || echo ;;
  *) exit 1 ;;
esac
"""


@unittest.skipUnless(ANSIBLE, "ansible-playbook is not installed")
class InfinitaryPathTaskTests(TaskFileTests):
    """HOO-1168: crew shells find the Nix profile, and so ansible-playbook, after every start of Infinitary."""

    tasks = "infinitary-path.yml"
    stand_ins = {"systemctl": USER_SYSTEMCTL, "infinitary": STUB}

    def setUp(self):
        super().setUp()
        self.dropin = self.root / "user" / "com.getinfinitary.infinitary.run.service.d" / "firstmate-path.conf"
        self.env["STUB_DROPIN"] = str(self.dropin)

    def variables(self):
        me = pwd.getpwuid(os.getuid()).pw_name
        return {
            "admin_username": me,
            "admin_group": grp.getgrgid(os.getgid()).gr_name,
            "admin_home": "/home/dev",
            "infinitary_user_unit": str(self.root / "user" / "com.getinfinitary.infinitary.run.service"),
        }

    def changes(self, calls):
        return [call for call in calls if " show " not in call]

    def service_lines(self):
        lines = [line for line in self.dropin.read_text().splitlines() if not line.startswith("#")]
        self.assertEqual(lines.pop(0), "[Service]")
        return lines

    def test_the_service_starts_with_the_nix_profile_before_the_system_folders(self):
        self.run_tasks()
        self.assertEqual(
            [line for line in self.service_lines() if line.startswith("Environment=")],
            [
                'Environment="PATH=/home/dev/.nix-profile/bin:/nix/var/nix/profiles/default/bin:'
                "/home/dev/.local/bin:/home/dev/.volta/bin:/home/dev/go/bin:"
                "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:"
                '/usr/games:/usr/local/games:/snap/bin"',
            ],
        )

    def test_each_start_records_its_id_and_the_path_it_got(self):
        self.run_tasks()
        [line] = [line for line in self.service_lines() if line.startswith("ExecStartPre=")]
        # A start program without the "-" that fails, as with a full disk, keeps Infinitary down.
        self.assertTrue(line.startswith("ExecStartPre=-/"), line)
        # systemd's own replacements in a command line (systemd.unit and systemd.service).
        command = line.removeprefix("ExecStartPre=-").replace("$$", "$").replace("%t", str(self.root))
        start = {"INVOCATION_ID": "3f1c9a52e7d84b06a1f2c4d5e6f70819", "PATH": "/home/dev/.nix-profile/bin:/usr/bin"}
        subprocess.run(shlex.split(command), env=start, check=True, stdin=subprocess.DEVNULL)
        self.assertEqual(
            (self.root / "firstmate-infinitary-path").read_text(),
            "3f1c9a52e7d84b06a1f2c4d5e6f70819 PATH=/home/dev/.nix-profile/bin:/usr/bin\n",
        )

    def test_systemd_reads_it_and_the_running_infinitary_is_left_alone(self):
        # A restart would stop the first mate and every crewmate.
        self.assertEqual(self.changes(self.run_tasks()), ["systemctl --user daemon-reload"])

    def test_a_second_run_changes_nothing(self):
        self.run_tasks()
        self.log.write_text("")
        self.assertEqual(self.changes(self.run_tasks()), [])
        self.assertRegex(self.output, r"changed=0\b")

    def test_the_next_deploy_finishes_one_that_stopped_before_systemd_read_it(self):
        self.run_tasks()
        read = pathlib.Path(f"{self.log}.read")
        older = read.read_text().replace("Do not edit by hand.", "Do not edit.")
        for name, leave in (("a new drop-in", read.unlink), ("a changed comment", lambda: read.write_text(older))):
            with self.subTest(name):
                leave()
                self.log.write_text("")
                self.assertEqual(self.changes(self.run_tasks()), ["systemctl --user daemon-reload"])


# Remembers which units were enabled and started, so a second run finds them so.
SYSTEMCTL = """#!/bin/sh
echo "systemctl $*" >> "$STUB_LOG"
told() { grep -qx "$1" "$STUB_LOG.told" 2>/dev/null; }
case $1 in
  enable | start) echo "$*" >> "$STUB_LOG.told" ;;
  is-enabled) told "enable $2" && echo enabled || { echo disabled; exit 1; } ;;
  show)
    echo LoadState=loaded
    told "start $2" && echo ActiveState=active || echo ActiveState=inactive ;;
esac
"""


@unittest.skipUnless(ANSIBLE, "ansible-playbook is not installed")
class InfinitaryUpdateTaskTests(TaskFileTests):
    """HOO-97, the nightly Infinitary update: deploying it must not update or restart the running app."""

    tasks = "infinitary-update.yml"
    stand_ins = {"systemctl": SYSTEMCTL}

    def variables(self):
        return {
            "observability_host": "192.0.2.20",
            "infinitary_update_script": str(self.root / "lib" / "infinitary-update"),
            "infinitary_update_unit_dir": str(self.root),
            "infinitary_update_needrestart_file": str(self.root / "needrestart" / "infinitary-update.conf"),
        }

    def changes(self, calls):
        return [call for call in calls if call.split()[1] not in ("show", "is-enabled", "is-active")]

    def test_turns_the_timer_on_and_never_starts_the_update(self):
        calls = self.run_tasks()
        self.assertEqual(
            self.changes(calls),
            ["systemctl daemon-reload", "systemctl enable infinitary-update.timer", "systemctl start infinitary-update.timer"],
        )
        # systemd refuses a program that is not executable only when the timer fires, at night.
        self.assertTrue(os.access(self.root / "lib" / "infinitary-update", os.X_OK))

    def test_a_second_run_changes_nothing(self):
        self.run_tasks()
        self.log.write_text("")
        self.assertEqual(self.changes(self.run_tasks()), [])
        self.assertRegex(self.output, r"changed=0\b")


@unittest.skipUnless(ANSIBLE, "ansible-playbook is not installed")
class InfinitaryComputersTaskTests(TaskFileTests):
    """HOO-1002: deploying the computers dashboard's sender turns its timer on and leaves Infinitary alone."""

    tasks = "infinitary-computers.yml"
    stand_ins = {"systemctl": SYSTEMCTL}

    def variables(self):
        return {
            "observability_host": "192.0.2.20",
            "infinitary_computers_script": str(self.root / "lib" / "infinitary-computers"),
            "infinitary_computers_unit_dir": str(self.root),
        }

    def changes(self, calls):
        return [call for call in calls if call.split()[1] not in ("show", "is-enabled", "is-active")]

    def test_turns_the_timer_on_and_touches_no_other_unit(self):
        calls = self.run_tasks()
        self.assertEqual(
            self.changes(calls),
            ["systemctl daemon-reload", "systemctl enable infinitary-computers.timer", "systemctl start infinitary-computers.timer"],
        )
        self.assertTrue(os.access(self.root / "lib" / "infinitary-computers", os.X_OK))

    def test_a_second_run_changes_nothing(self):
        self.run_tasks()
        self.log.write_text("")
        self.assertEqual(self.changes(self.run_tasks()), [])
        self.assertRegex(self.output, r"changed=0\b")


OTELCOL_BINARY = """#!/bin/sh
echo "otelcol-contrib $*" >> "$STUB_LOG"
[ -z "$STUB_VALIDATE_FAILS" ]
"""
DPKG_QUERY = """#!/bin/sh
echo "dpkg-query $*" >> "$STUB_LOG"
[ -n "$STUB_OTELCOL_VERSION" ] && printf "install ok installed|%s" "$STUB_OTELCOL_VERSION"
"""


@unittest.skipUnless(ANSIBLE, "ansible-playbook is not installed")
class OtelCollectorTaskTests(TaskFileTests):
    """HOO-522 provider-spend: the pinned Collector runs as a service with the repository's config, and a bad config stops the deploy."""

    tasks = "otel-collector.yml"
    stand_ins = {"systemctl": SYSTEMCTL, "dpkg-query": DPKG_QUERY}
    pinned = re.search(r'(?m)^otelcol_version: "(.+)"$', (APP / "src" / "deployment" / "vars" / "main.yml").read_text()).group(1)
    host = "192.0.2.20"

    def setUp(self):
        super().setUp()
        self.env["STUB_OTELCOL_VERSION"] = self.pinned
        self.config = self.root / "otelcol" / "config.yaml"
        self.binary = self.root / "bin" / "otelcol-contrib"
        self.binary.write_text(OTELCOL_BINARY)
        self.binary.chmod(0o755)
        self.extra = {}

    def variables(self):
        return {
            "observability_host": self.host,
            "otelcol_config_file": str(self.config),
            "otelcol_binary": str(self.binary),
            **self.extra,
        }

    def changes(self, calls):
        return [call for call in calls if call.split()[0] == "systemctl" and call.split()[1] not in ("show", "is-enabled", "is-active")]

    def validations(self, calls):
        return [call for call in calls if call.startswith("otelcol-contrib validate --config=")]

    def test_a_current_install_gets_the_config_checked_and_the_service_enabled_and_started(self):
        calls = self.run_tasks()
        text = self.config.read_text()
        self.assertIn(f"http://{self.host}:30080/opentelemetry/v1/metrics", text)
        self.assertEqual(os.stat(self.config).st_mode & 0o777, 0o644)
        self.assertEqual(len(self.validations(calls)), 1)
        self.assertEqual(self.changes(calls), ["systemctl enable otelcol-contrib.service", "systemctl start otelcol-contrib.service"])

    def test_nothing_is_downloaded_or_installed_when_the_pinned_version_is_there(self):
        self.run_tasks()
        for name in ("Download the Collector package", "Install the Collector package"):
            self.assertRegex(self.output, rf"TASK \[{name}\] \**\s+skipping")

    def test_a_second_run_changes_nothing(self):
        self.run_tasks()
        self.log.write_text("")
        self.assertEqual(self.changes(self.run_tasks()), [])
        self.assertRegex(self.output, r"changed=0\b")

    def test_a_new_config_restarts_the_running_collector_after_it_is_checked(self):
        self.run_tasks()
        self.log.write_text("")
        self.host = "192.0.2.99"
        calls = self.run_tasks()
        self.assertIn("http://192.0.2.99:30080/", self.config.read_text())
        self.assertEqual(self.changes(calls), ["systemctl restart otelcol-contrib.service"])
        self.assertEqual(len(self.validations(calls)), 1)
        self.assertLess(calls.index(self.validations(calls)[0]), calls.index("systemctl restart otelcol-contrib.service"))

    def test_a_config_the_collector_does_not_accept_stops_the_deploy_before_any_restart(self):
        self.run_tasks()
        self.log.write_text("")
        self.host = "192.0.2.99"
        self.env["STUB_VALIDATE_FAILS"] = "1"
        before = self.config.read_text()
        result = self.run_play()
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(self.changes(self.log.read_text().splitlines()), [])
        self.assertEqual(self.config.read_text(), before)

    def test_a_package_that_is_not_the_pinned_one_is_refused_before_it_is_installed(self):
        self.env["STUB_OTELCOL_VERSION"] = ""
        tampered = self.root / "tampered.deb"
        tampered.write_bytes(b"not the release")
        self.extra = {"otelcol_deb_url": tampered.as_uri()}
        result = self.run_play()
        self.assertNotEqual(result.returncode, 0)
        self.assertRegex(result.stdout + result.stderr, r"(?i)checksum")
        self.assertEqual(self.changes(self.log.read_text().splitlines()), [])

    def test_the_package_is_unpacked_and_the_config_checked_before_it_is_installed(self):
        names = DeployTaskTests.names(self)
        order = [next(n for n in names if n.endswith(w)) for w in (
            "Unpack the packaged binary",
            "Write the Collector's configuration",
            "Check the configuration with the package about to be installed",
            "Install the Collector package",
            "Enable and start the Collector",
        )]
        self.assertEqual([names.index(n) for n in order], sorted(names.index(n) for n in order))


IN_GUEST = os.environ.get("FIRSTMATE_TEST_GUEST") == "1"


@unittest.skipUnless(ANSIBLE and IN_GUEST, "runs inside the disposable Ubuntu guest that tests/test_otel_collector.py starts")
class OtelCollectorPackageGuestTests(TaskFileTests):
    """HOO-522 provider-spend: the real pinned package installs over the repository's config, and a package whose binary rejects it never installs.

    apt and dpkg change the machine, so these run only as root in a throwaway Ubuntu container."""

    tasks = "otel-collector.yml"
    stand_ins = {"systemctl": SYSTEMCTL}
    pinned = OtelCollectorTaskTests.pinned
    config = pathlib.Path("/etc/otelcol-contrib/config.yaml")

    def setUp(self):
        super().setUp()
        subprocess.run(["dpkg", "--purge", "otelcol-contrib"], check=True, capture_output=True)
        shutil.rmtree(self.config.parent, ignore_errors=True)
        # The task checks the download against this pin: the deployment's own for amd64, the same release's for another guest.
        self.extra = {"otelcol_deb_url": os.environ["FIRSTMATE_TEST_DEB"], "otelcol_deb_sha256": os.environ["FIRSTMATE_TEST_DEB_SHA256"]}

    def variables(self):
        return {"observability_host": "192.0.2.20", "otelcol_config_file": str(self.config), **self.extra}

    def installed(self):
        done = subprocess.run(["dpkg-query", "--show", "--showformat=${Status}|${Version}", "otelcol-contrib"], capture_output=True, text=True)
        status, _, version = done.stdout.partition("|")
        return version if done.returncode == 0 and status == "install ok installed" else None

    def staging_left(self):
        return list(pathlib.Path(tempfile.gettempdir()).glob("otelcol-contrib-*"))

    def test_the_pinned_package_installs_over_the_repositorys_config_and_the_service_is_enabled_and_started(self):
        calls = self.run_tasks()
        self.assertEqual(self.installed(), self.pinned)
        text = self.config.read_text()
        self.assertIn("http://192.0.2.20:30080/opentelemetry/v1/metrics", text)
        self.assertNotIn("0.0.0.0", text, "apt replaced the repository's config with the package's own")
        checked = subprocess.run(["/usr/bin/otelcol-contrib", "validate", f"--config={self.config}"], capture_output=True, text=True)
        self.assertEqual(checked.returncode, 0, checked.stdout + checked.stderr)
        self.assertEqual([c for c in calls if c.startswith("systemctl") and c.split()[1] in ("enable", "start", "restart")],
                         ["systemctl enable otelcol-contrib.service", "systemctl start otelcol-contrib.service"])
        self.assertEqual(self.staging_left(), [])

    def listeners_of(self, pid):
        """Every (address, port) the process listens on, IPv4 and IPv6, read from the kernel's table by the process's socket inodes."""
        inodes = set()
        for fd in pathlib.Path(f"/proc/{pid}/fd").iterdir():
            try:
                target = os.readlink(fd)
            except FileNotFoundError:
                # The Collector opens and closes files while it starts, so a descriptor can go between the listing and the read.
                continue
            if target.startswith("socket:["):
                inodes.add(target[8:-1])
        found = set()
        for table in ("tcp", "tcp6"):
            for line in pathlib.Path(f"/proc/net/{table}").read_text().splitlines()[1:]:
                fields = line.split()
                if fields[3] == "0A" and fields[9] in inodes:
                    address, number = fields[1].split(":")
                    found.add((table, address, int(number, 16)))
        return found

    def test_the_installed_collector_started_on_the_repositorys_config_listens_on_the_loopback_address_only(self):
        self.run_tasks()
        process = subprocess.Popen(["/usr/bin/otelcol-contrib", f"--config={self.config}"], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        self.addCleanup(process.wait)
        self.addCleanup(process.terminate)
        deadline = time.time() + 30
        while time.time() < deadline and len(self.listeners_of(process.pid)) < 2:
            time.sleep(0.2)
        # 0100007F is 127.0.0.1 in the kernel's table; nothing on IPv6 or on any other port.
        self.assertEqual(self.listeners_of(process.pid), {("tcp", "0100007F", 4318), ("tcp", "0100007F", 4319)})

    def test_a_held_collector_at_the_pinned_version_is_not_installed_again_and_a_changed_config_restarts_it(self):
        self.run_tasks()
        subprocess.run(["apt-mark", "hold", "otelcol-contrib"], check=True, capture_output=True)
        self.addCleanup(subprocess.run, ["apt-mark", "unhold", "otelcol-contrib"], capture_output=True)
        self.log.write_text("")
        self.extra["observability_host"] = "192.0.2.99"
        calls = self.run_tasks()
        self.assertNotRegex(self.output, r"TASK \[Install the Collector package\] \**\s+changed")
        self.assertIn("http://192.0.2.99:30080/", self.config.read_text())
        self.assertIn("systemctl restart otelcol-contrib.service", calls)

    def test_a_removed_package_whose_config_files_remain_is_installed_again(self):
        self.run_tasks()
        subprocess.run(["dpkg", "--remove", "otelcol-contrib"], check=True, capture_output=True)
        self.assertTrue(self.config.exists(), "dpkg --remove keeps the config file, and the version stays in its records")
        self.log.write_text("")
        self.run_tasks()
        self.assertEqual(self.installed(), self.pinned)

    def test_a_new_package_that_rejects_the_unchanged_config_is_never_installed(self):
        self.run_tasks()
        before = self.config.read_bytes()
        tree = self.root / "pkg"
        (tree / "DEBIAN").mkdir(parents=True)
        (tree / "usr" / "bin").mkdir(parents=True)
        (tree / "DEBIAN" / "control").write_text("Package: otelcol-contrib\nVersion: 99.0.0\nArchitecture: all\nMaintainer: t <t@example.com>\nDescription: rejects every config\n")
        program = tree / "usr" / "bin" / "otelcol-contrib"
        program.write_text("#!/bin/sh\nexit 1\n")
        program.chmod(0o755)
        deb = self.root / "newer.deb"
        subprocess.run(["dpkg-deb", "--build", "--root-owner-group", str(tree), str(deb)], check=True, capture_output=True)
        self.extra = {
            "otelcol_version": "99.0.0",
            "otelcol_deb_url": deb.as_uri(),
            "otelcol_deb_sha256": hashlib.sha256(deb.read_bytes()).hexdigest(),
        }
        self.log.write_text("")
        result = self.run_play()
        self.assertNotEqual(result.returncode, 0)
        self.assertRegex(result.stdout + result.stderr, r"(?s)Check the configuration with the package about to be installed.*FAILED|FAILED.*Check the configuration with the package")
        self.assertNotRegex(result.stdout, r"TASK \[Install the Collector package\]")
        self.assertEqual(self.config.read_bytes(), before, "the config bytes are the same, so only the new package's own check can stop it")
        self.assertEqual(self.installed(), self.pinned)
        self.assertEqual([c for c in self.log.read_text().splitlines() if c.split()[1] in ("enable", "start", "restart")], [])
        self.assertEqual(self.staging_left(), [])


@unittest.skipUnless(ANSIBLE, "ansible-playbook is not installed")
class DevtoolsTaskTests(TaskFileTests):
    """The user's intent: a deploy that leaves a devtools checkout with local changes unpulled says so
    plainly, with the commit it built and how far behind main it is. Real git repositories, and a
    setup.sh that only prints the commit it runs from. The setup task looks at its job every 30
    seconds, so all three guests share one play."""

    tasks = "devtools.yml"
    stand_ins = {}
    guests = ("edited", "broken", "clean")

    def setUp(self):
        super().setUp()
        self.env.update(
            GIT_CONFIG_GLOBAL="/dev/null",
            GIT_AUTHOR_NAME="dev",
            GIT_AUTHOR_EMAIL="dev@example.com",
            GIT_COMMITTER_NAME="dev",
            GIT_COMMITTER_EMAIL="dev@example.com",
        )
        self.origin = self.root / "devtools.git"
        self.work = self.root / "work"
        self.git("init", "--quiet", "--bare", "--initial-branch", "main", self.origin)
        self.git("clone", "--quiet", self.origin, self.work)
        (self.work / "setup.sh").write_text("#!/bin/sh\ngit rev-parse --short HEAD\n")
        (self.work / "setup.sh").chmod(0o755)
        self.git("-C", self.work, "add", "setup.sh")

    def git(self, *args):
        return subprocess.run(["git", *map(str, args)], env=self.env, check=True, capture_output=True, text=True).stdout.strip()

    def push_to_main(self, message):
        self.git("-C", self.work, "commit", "--quiet", "--allow-empty", "--message", message)
        self.git("-C", self.work, "push", "--quiet", "origin", "HEAD:main")
        return self.git("-C", self.work, "rev-parse", "--short", "HEAD")

    def checkout(self, guest):
        return self.root / guest / "developer" / "repos" / "devtools"

    def variables(self):
        home = f"{self.root}/{{{{ inventory_hostname }}}}"
        return {
            "admin_home": home,
            "ansible_async_dir": f"{home}/async",
            "devtools_url": str(self.origin),
            "devtools_tools": ["git"],
        }

    def notice(self, guest):
        said = self.output.partition("TASK [Say that devtools was not pulled]")[2]
        match = re.search(rf"^ok: \[{guest}\] => (\{{.*?^\}})", said, re.MULTILINE | re.DOTALL)
        return " ".join(json.loads(match.group(1))["msg"]) if match else ""

    def test_an_unpulled_checkout_is_named_with_its_commit_and_its_distance_from_main(self):
        first = self.push_to_main("first")
        for guest in ("edited", "clean"):
            self.git("clone", "--quiet", self.origin, self.checkout(guest))
        second = self.push_to_main("second")
        self.git("clone", "--quiet", self.origin, self.checkout("broken"))
        third = self.push_to_main("third")
        (self.checkout("edited") / "notes.md").write_text("mine\n")
        with (self.checkout("broken") / "setup.sh").open("a") as setup:
            setup.write("exit 1\n")

        self.output = self.run_play().stdout

        self.assertRegex(self.output, r"(?m)^edited .* failed=0 ", self.output)
        self.assertIn("devtools was NOT pulled", self.notice("edited"))
        self.assertIn(f"commit {first} plus those changes, 2 commits behind main.", self.notice("edited"))
        self.assertEqual((self.root / "edited" / ".firstmate-vm" / "devtools-setup.log").read_text().strip(), first)
        self.assertEqual((self.checkout("edited") / "notes.md").read_text(), "mine\n")

        self.assertRegex(self.output, r"(?m)^broken .* failed=1 ", self.output)
        self.assertIn(f"commit {second} plus those changes, 1 commit behind main.", self.notice("broken"))

        self.assertRegex(self.output, r"(?m)^clean .* failed=0 ", self.output)
        self.assertEqual(self.notice("clean"), "")
        self.assertEqual((self.root / "clean" / ".firstmate-vm" / "devtools-setup.log").read_text().strip(), third)


# Answers as Volta 2.0.2 does: `list` prints nothing and exits 0 while there is no default.
VOLTA = """#!/bin/sh
echo "volta $*" >> "$STUB_LOG"
case "$*" in
  "list --default --format plain yarn") cat "$STUB_LOG.default" 2>/dev/null || true ;;
  "install yarn@4") echo "package-manager yarn@4.19.0 (default)" > "$STUB_LOG.default" ;;
  *) exit 2 ;;
esac
"""


@unittest.skipUnless(ANSIBLE, "ansible-playbook is not installed")
class YarnTaskTests(TaskFileTests):
    """After a deploy plain `yarn` has to start on the VM, where Volta sets no default by itself."""

    tasks = "yarn.yml"
    stand_ins = {"volta": VOLTA}

    def variables(self):
        return {"devtools_path": self.env["PATH"]}

    def test_sets_a_default_yarn_once_and_leaves_it_alone_after_that(self):
        self.assertIn("volta install yarn@4", self.run_tasks())
        self.log.write_text("")
        self.assertNotIn("volta install yarn@4", self.run_tasks())
        self.assertRegex(self.output, r"changed=0\b")


@unittest.skipUnless(ANSIBLE, "ansible-playbook is not installed")
class PowerShellRepositoryTaskTests(TaskFileTests):
    """Where PowerShell comes from. The install is in a file of its own, powershell.yml, so
    that no failure here can reach the apt of the machine running the tests."""

    tasks = "powershell-repository.yml"
    stand_ins = {}

    def setUp(self):
        super().setUp()
        self.served = self.root / "served.asc"
        self.served.write_text("not the pinned key\n")
        self.keyring = self.root / "microsoft-prod.asc"
        self.source = self.root / "microsoft-prod.list"
        self.preferences = self.root / "microsoft-prod.pref"

    def variables(self):
        return {
            "microsoft_key_url": self.served.as_uri(),
            "microsoft_keyring_path": str(self.keyring),
            "microsoft_apt_source_file": str(self.source),
            "microsoft_apt_preferences_file": str(self.preferences),
        }

    def test_another_key_than_the_pinned_one_is_not_trusted_and_the_source_is_not_added(self):
        result = self.run_play()
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("checksum", result.stdout + result.stderr)
        self.assertFalse(self.keyring.exists())
        self.assertFalse(self.source.exists())


class ConsistencyTests(unittest.TestCase):
    def test_the_vm_size_is_the_same_in_every_place(self):
        memory = vm_constant("memoryMiB")
        balloon = vm_constant("balloonMiB")
        disk = vm_constant("diskGiB")
        prepare = (APP / "src" / "provision" / "pve-prepare.yml").read_text()
        self.assertIn(f"memory_mib: {memory}", prepare)
        self.assertIn(f"balloon_mib: {balloon}", prepare)
        self.assertIn(f"disk_gib: {disk}", prepare)
        self.assertEqual((memory, balloon), ("49152", "24576"))

    def test_verify_expects_the_size_terraform_creates(self):
        vars_text = (APP / "src" / "deployment" / "vars" / "main.yml").read_text()
        self.assertIn(f"expected_cores: {vm_constant('cores')}", vars_text)
        self.assertIn(f"expected_disk_gib: {vm_constant('diskGiB')}", vars_text)

    def test_the_vm_id_and_name_are_the_ones_the_playbooks_default_to(self):
        prepare = (APP / "src" / "provision" / "pve-prepare.yml").read_text()
        self.assertIn(f'vm_id: "{vm_constant("vmId")}"', prepare)
        self.assertIn(f"vm_name: {vm_constant('vmName')}", prepare)

    def test_the_balloon_floor_and_ceiling_are_what_the_captain_decided(self):
        self.assertEqual(int(vm_constant("memoryMiB")), 48 * 1024)
        self.assertEqual(int(vm_constant("balloonMiB")), 24 * 1024)
        self.assertEqual(vm_constant("cores"), "32")

    def test_terraform_never_declares_a_password_variable_for_the_admin(self):
        text = (APP / "src" / "provision" / "provision.tf").read_text()
        self.assertNotIn("cipassword", text)
        self.assertNotRegex(text, r'variable "admin[A-Za-z]*Password"')

    def test_the_nas_login_stays_out_of_terraform_the_snippet_and_the_settings(self):
        # The Home Assistant share's login goes only through deploy's secret variables.
        for path in (
            APP / "src" / "provision" / "provision.tf",
            APP / "src" / "provision" / "provision.yml",
            APP / "src" / "provision" / "templates" / "cloud-init-user.yaml.j2",
            APP / "scripts" / "settings.ts",
            APP / "scripts" / "provision.ts",
        ):
            text = path.read_text().lower()
            # SMBIOS, which carries the keyring password to the VM, is not the SMB share.
            for word in ("truenas", "smb(?!ios)", "cifs"):
                self.assertNotRegex(text, word, path.name)

    def test_every_task_that_touches_the_nas_login_hides_its_output_and_runs_no_command_with_it(self):
        text = (APP / "src" / "deployment" / "tasks" / "home-assistant-config.yml").read_text()
        text = "\n".join(line for line in text.splitlines() if not line.startswith("#"))
        blocks = [b for b in re.split(r"\n(?=- name:)", text) if "truenas_smb_" in b]
        self.assertGreaterEqual(len(blocks), 3)
        for block in blocks:
            title = block.splitlines()[0]
            self.assertIn("no_log: true", block, title)
            module = re.search(r"(?m)^  (?:ansible\.builtin\.)?(\w+):", block).group(1)
            self.assertIn(module, ("assert", "set_fact", "secret_file"), f"{title} runs {module}, which can put the login on a command line or in a file")

    def test_the_keyring_password_file_is_the_one_the_prepare_play_writes_by_default(self):
        prepare = (APP / "src" / "provision" / "pve-prepare.yml").read_text()
        self.assertIn(f"keyring_credential_file: {vm_constant('keyringCredentialFile')}", prepare)

    def test_the_keyring_service_runs_the_program_deploy_installs(self):
        variables = (APP / "src" / "deployment" / "vars" / "main.yml").read_text()
        program = re.search(r"(?m)^keyring_unlock_program: (\S+)$", variables).group(1)
        unit = (APP / "src" / "deployment" / "files" / "firstmate-keyring.service").read_text()
        self.assertIn(f"| {program}'", unit)

    def test_terraform_never_restarts_the_vm_by_itself(self):
        # Intent: the brief, "Terraform neither clears args nor restarts the VM by itself".
        text = (APP / "src" / "provision" / "provision.tf").read_text()
        self.assertRegex(text, r"(?m)^  automatic_reboot\s+= false$")

    def test_terraform_keeps_the_vm_from_being_destroyed(self):
        text = (APP / "src" / "provision" / "provision.tf").read_text()
        self.assertIn("prevent_destroy = true", text)


if __name__ == "__main__":
    unittest.main()
