"""Runs src/deployment/verify.yml on localhost against stand-in system commands.

The stand-ins (`systemctl`, `id`, `passwd`, `visudo`, `sshd`, `ss`, `dpkg-query`,
`infinitary`, `infinitary-axi`, `sudo`, `unlock-keyring`, `tailscale`, `Xvfb`, `nproc`, `df`, `run-parts`, `dbus-launch`, `dbus-send`, `seahorse`, `pwsh`, `yarn`, `git-lfs`, `gcx`) answer from a table, so the tests check the
playbook's own logic: which results PASS, which FAIL, that devtools shows as a
named FAIL until its profile is recorded, and that the play fails when any check fails. Needs
`ansible-playbook` (skipped without it). Run with `python3 -m unittest discover -s tests -p test_verify.py`
from resources/firstmate-vm.

Nearly every test runs the whole play, 10 to 20 seconds of processor time, so load_tests runs them several at
a time. Each test's play therefore changes only that test's own folder and opens no port. The one folder the
plays share is MODULE_CODE_CACHE, which fixtures/module-python.py keeps safe to share.
"""

import getpass
import json
import os
import pathlib
import re
import shutil
import subprocess
import sys
import tempfile
import unittest

import leftovers
import parallel_suite
import walkthrough

leftovers.begin()

APP = pathlib.Path(__file__).resolve().parent.parent
PLAYBOOK = APP / "src" / "deployment" / "verify.yml"
ANSIBLE = shutil.which("ansible-playbook")
KEY = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIGMMsM+WlZcz8sWFxxyioi0EhuFQUwUPHTC6y3qPyJto operator"
SECOND_KEY = "ecdsa-sha2-nistp256 AAAAE2VjZHNhLXNoYTItbmlzdHAyNTYAAAAIbmlzdHAyNTYAAABBBOPcCi7TXorFYSCuKiM/NcqDNNszgMqc2Thy4E0vkdYNsW0U5WTpBRWQsm0+o56+0hPS/LJbbQeGvEMRCZEnxh4= laptop's: second"

STUB = f"""#!{sys.executable}
import json, os, sys, time
name = os.path.basename(sys.argv[0])
argv = sys.argv[1:]
answers = json.load(open(os.environ["STUB_ANSWERS"]))
for length in range(len(argv), -1, -1):
    command = " ".join([name] + argv[:length])
    answer = answers.get(command)
    if answer is not None:
        break
answer = answer or {{"rc": 127}}
# A list is one answer per call of that command, in order; its last one stays.
if isinstance(answer, list):
    with open(os.environ["STUB_ANSWERS"] + "." + command.replace("/", "_"), "a+") as calls:
        calls.write(".")
        calls.flush()
        answer = answer[min(calls.tell(), len(answer)) - 1]
time.sleep(answer.get("seconds", 0))
# Files that exist by the time of this answer.
for path, text in answer.get("writes", {{}}).items():
    open(path, "w").write(text)
# Over SSH anything but /dev/null can be a terminal, where the unlock program waits for a password.
if name == "unlock-keyring" and os.fstat(0).st_rdev != os.stat(os.devnull).st_rdev:
    answer = {{"rc": 2}}
sys.stdout.write(answer.get("stdout", ""))
sys.stderr.write(answer.get("stderr", ""))
sys.exit(answer.get("rc", 0))
"""

COMMANDS = (
    "systemctl", "id", "passwd", "visudo", "sshd", "ss", "dpkg-query", "infinitary", "Xvfb", "nproc", "df", "tailscale",
    "run-parts", "dbus-launch", "dbus-send", "seahorse", "arping", "ssh", "secret-tool", "kubectl-keyring-credential", "gcx",
    "devtools-gcx", "loginctl", "findmnt", "systemd-escape", "infinitary-axi", "sudo", "pwsh", "yarn", "unlock-keyring", "otelcol-contrib", "op",
    "git-lfs",
)
VARS_FILE = (APP / "src" / "deployment" / "vars" / "main.yml").read_text()
PINNED_GIT_LFS = re.search(r'(?m)^git_lfs_version: "(.+)"$', VARS_FILE).group(1)
PINNED_COLLECTOR = re.search(r'(?m)^otelcol_version: "(.+)"$', VARS_FILE).group(1)
INOTIFY_LIMIT = re.search(r"(?m)^inotify_max_user_instances: (\d+)$", VARS_FILE).group(1)
COLLECTOR_PORT = re.search(r"(?m)^otelcol_receiver_port: (\d+)$", VARS_FILE).group(1)
COLLECTOR_SELF_PORT = re.search(r"(?m)^otelcol_self_port: (\d+)$", VARS_FILE).group(1)
COLLECTOR_SOCKETS = (
    f"LISTEN 0 4096 127.0.0.1:{COLLECTOR_PORT} 0.0.0.0:* users:((\"otelcol-contrib\",pid=812,fd=7))\n"
    f"LISTEN 0 4096 127.0.0.1:{COLLECTOR_SELF_PORT} 0.0.0.0:* users:((\"otelcol-contrib\",pid=812,fd=8))\n"
    "LISTEN 0 128 127.0.0.1:3389 0.0.0.0:* users:((\"xrdp\",pid=700,fd=11))\n"
)
PINNED_INFINITARY = re.search(
    r'(?m)^infinitary_version: "(.+)"$', (APP / "src" / "deployment" / "vars" / "main.yml").read_text()
).group(1)
HOOK_NAME = "19firstmate-private-session-bus"
HOOK = APP / "src" / "deployment" / "files" / HOOK_NAME
GCX_LAUNCHER = APP / "src" / "deployment" / "templates" / "gcx.j2"
MODULE_PYTHON = APP / "tests" / "fixtures" / "module-python.py"
MODULE_CODE_CACHE = pathlib.Path(tempfile.gettempdir()) / "ansible-module-code"
SESMAN_INI = "[Globals]\nEnableUserWindowManager=true\n\n[Sessions]\nKillDisconnected=false\n"
XRDP_PAM = """@include common-auth
-auth optional pam_gnome_keyring.so
@include common-account
@include common-session
-session optional pam_gnome_keyring.so auto_start
@include common-password
"""
XRDP_INI = """[Globals]
xrdp.override_keyboard_type=0x04
xrdp.override_keyboard_subtype=0x01
xrdp.override_keylayout=0x00000409
autorun=
"""
XSESSION_ORDER = (
    "/etc/X11/Xsession.d/19firstmate-private-session-bus\n"
    "/etc/X11/Xsession.d/20dbus_xdg-runtime\n"
    "/etc/X11/Xsession.d/99x11-common_start\n"
)

# The file the README walk-through writes, for the healthy case. The failing cases start from
# KUBECONFIG_FIXTURE instead, so an edit of the README's whitespace cannot change what they test.
KUBECONFIG = walkthrough.kubeconfig().replace("$SERVER", "https://192.0.2.1:6443").replace("$CA", "c3RhbmQtaW4gQ0E=")
# The same file as `kind delete cluster` rewrites it: keys sorted, and no current-context once it
# named the deleted cluster.
KUBECONFIG_AFTER_KIND = """apiVersion: v1
clusters:
- cluster:
    certificate-authority-data: c3RhbmQtaW4gQ0E=
    server: https://192.0.2.1:6443
  name: home-ops
contexts:
- context:
    cluster: home-ops
    namespace: default
    user: firstmate
  name: firstmate@home-ops
kind: Config
users:
- name: firstmate
  user:
    exec:
      apiVersion: client.authentication.k8s.io/v1
      command: kubectl-keyring-credential
      interactiveMode: Never
"""
KUBECONFIG_FIXTURE = KUBECONFIG_AFTER_KIND + "current-context: firstmate@home-ops\n"
FIXTURE_HELPER_LINE = "      interactiveMode: Never\n"

MOUNT_UNIT = "mnt-home\\x2dassistant\\x2dconfig.automount"
FSTAB_OPTIONS = (
    "credentials={creds},uid=1000,gid=1000,vers=3.1.1,_netdev,nofail,x-systemd.automount,x-systemd.mount-timeout=30"
)
GIT_IDENTITY = {
    "GIT_AUTHOR_NAME": "Test", "GIT_AUTHOR_EMAIL": "test@example.com",
    "GIT_COMMITTER_NAME": "Test", "GIT_COMMITTER_EMAIL": "test@example.com",
}
INFINITARY_PATH = re.search(r'(?m)^infinitary_path: "(.+)"$', VARS_FILE).group(1).replace("{{ admin_home }}", "/home/dev")
INFINITARY_START = "3f1c9a52e7d84b06a1f2c4d5e6f70819"
SHOW_SERVICE = "systemctl --user show --property={} --value com.getinfinitary.infinitary.run.service"
HEALTHY = {
    "systemctl is-active qemu-guest-agent": {"stdout": "active\n"},
    "systemctl is-active lightdm": {"stdout": "active\n"},
    "systemctl is-active xrdp": {"stdout": "active\n"},
    "systemctl get-default": {"stdout": "graphical.target\n"},
    "id -nG dev": {"stdout": "dev sudo users\n"},
    "passwd -S dev": {"stdout": "dev P 2026-12-14 0 99999 7 -1\n"},
    "visudo -cf": {"stdout": "parsed OK\n"},
    "sshd -T": {"stdout": "port 22\npasswordauthentication no\npermitrootlogin without-password\n"},
    "ss -H -ltn": {"stdout": "LISTEN 0 128 127.0.0.1:3389 0.0.0.0:*\n"},
    "tailscale version": {"stdout": "1.104.7\n"},
    "systemctl is-active tailscaled": {"stdout": "active\n"},
    "tailscale status --json": {
        "stdout": json.dumps({"BackendState": "Running", "Self": {"DNSName": "firstmate.example.ts.net."}})
    },
    "dpkg-query --show": {"stdout": PINNED_INFINITARY + "\n"},
    "infinitary --version": {"stdout": PINNED_INFINITARY + "\n"},
    "systemctl is-enabled otelcol-contrib.service": {"stdout": "enabled\n"},
    "systemctl is-active otelcol-contrib.service": {"stdout": "active\n"},
    "otelcol-contrib --version": {"stdout": f"otelcol-contrib version {PINNED_COLLECTOR}\n"},
    "ss -H -ltnp": {"stdout": COLLECTOR_SOCKETS},
    "systemctl is-enabled infinitary-update.timer": {"stdout": "enabled\n"},
    "systemctl is-active infinitary-update.timer": {"stdout": "active\n"},
    "systemctl show infinitary-update.timer": {"stdout": "Tue 2026-12-15 23:00:00 EST\n"},
    "systemctl show infinitary-update.service": {"stdout": "success\n"},
    "systemctl is-enabled infinitary-computers.timer": {"stdout": "enabled\n"},
    "systemctl is-active infinitary-computers.timer": {"stdout": "active\n"},
    "systemctl show infinitary-computers.service": {"stdout": "success\n"},
    "infinitary-axi api inf:home-update:status --json": {
        "stdout": json.dumps({
            "channel": "inf:home-update:status",
            "value": {"version": PINNED_INFINITARY, "channel": "stable", "offered": None, "step": "current",
                      "waitingFor": [], "stops": {"tasks": [], "jobs": 0}, "problem": None},
        })
    },
    "sudo -n -k /opt/infinitary/resources/updater/infinitary-update check": {"stdout": "infinitary:allowed\n"},
    "Xvfb": {"stdout": ""},
    "nproc": {"stdout": "32\n"},
    "df -BG --output=size /": {"stdout": "Size\n 991G\n"},
    "run-parts --list": {"stdout": XSESSION_ORDER},
    "systemctl --user is-enabled com.getinfinitary.infinitary.run.service": {"stdout": "enabled\n"},
    "systemctl --user is-active com.getinfinitary.infinitary.run.service": {"stdout": "active\n"},
    SHOW_SERVICE.format("NeedDaemonReload"): {"stdout": "no\n"},
    SHOW_SERVICE.format("Environment"): {
        "stdout": f"INFINITARY_RUN_AGENT=com.getinfinitary.infinitary.run PATH={INFINITARY_PATH}\n"
    },
    SHOW_SERVICE.format("InvocationID"): {"stdout": f"{INFINITARY_START}\n"},
    "loginctl list-sessions": {"stdout": "c1 1000 dev seat0 tty7\n2 1000 dev - -\n"},
    "loginctl show-session c1": {"stdout": "lightdm-autologin\n"},
    "dpkg-query --show --showformat=${Status} cifs-utils": {"stdout": "install ok installed"},
    "dpkg-query --show --showformat=${Status} iputils-arping": {"stdout": "install ok installed"},
    "id -u dev": {"stdout": "1000\n"},
    "id -g dev": {"stdout": "1000\n"},
    "systemd-escape --path --suffix=automount": {"stdout": MOUNT_UNIT + "\n"},
    "systemctl is-active " + MOUNT_UNIT: {"stdout": "active\n"},
    "findmnt -n -o FSTYPE --mountpoint": {"stdout": "autofs\ncifs\n"},
    "pwsh --version": {"stdout": "PowerShell 7.7.1\n"},
    "yarn --version": {"stdout": "4.19.0\n"},
    "op --version": {"stdout": "2.44.0\n"},
    "git-lfs version": {"stdout": f"git-lfs/{PINNED_GIT_LFS} (GitHub; linux amd64; go 1.27.3; git a662a6db)\n"},
    # What Grafana 13.3.1 answers a Viewer token.
    "gcx api /api/org": {"stdout": '{"address":{"address1":"","address2":"","city":"","zipCode":"","state":"","country":""},"id":1,"name":"Main Org."}\n'},
    "dpkg-query --show --showformat=${Status} python3-gi": {"stdout": "install ok installed"},
    "systemctl --user show firstmate-keyring.service": {
        "stdout": "Result=success\nExecMainStartTimestampMonotonic=8123456\n"
    },
    # The stand-in for the unlock program: nothing here may reach the machine's real keyring.
    "unlock-keyring": {"stdout": "The keyring is already open.\n"},
}
PHONE = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIEr5Ql1m6S0D0n4c0mYc2Ck1l3Yk6hXo0m3bqv1xQnD"
SERVICE_ACTIVE = "systemctl --user is-active com.getinfinitary.infinitary.run.service"
UPDATE_STATUS = "infinitary-axi api inf:home-update:status --json"
# What infinitary-axi 0.8.21 prints while the app is closed, which it is for a while as it restarts.
APP_CLOSED = {
    "stdout": "error: Infinitary is not open, so infinitary-axi cannot reach it\ncode: NO_CHANNEL\n"
              "help[1]: Open Infinitary, then run infinitary-axi again\n",
    "rc": 1,
}
AUTOLOGIN = """[Seat:*]
autologin-user=dev
autologin-user-timeout=0
autologin-session=xfce
"""


@unittest.skipUnless(ANSIBLE, "ansible-playbook is not installed")
class VerifyTests(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.TemporaryDirectory()
        self.addCleanup(self.dir.cleanup)
        # Resolved: Ansible's stat reports a symlink's target as a real path, and on macOS the
        # scratch folder sits behind the /var symlink.
        self.root = pathlib.Path(self.dir.name).resolve()
        bin_dir = self.root / "bin"
        bin_dir.mkdir()
        for command in COMMANDS:
            stub = bin_dir / command
            stub.write_text(STUB)
            stub.chmod(0o755)
        self.module_python = self.root / "module-python"
        self.module_python.write_text(f"#!{sys.executable}\n{MODULE_PYTHON.read_text()}")
        self.module_python.chmod(0o755)
        MODULE_CODE_CACHE.mkdir(exist_ok=True)
        self.env = dict(
            os.environ,
            PATH=f"{bin_dir}:{os.environ['PATH']}",
            STUB_ANSWERS=str(self.root / "answers.json"),
            XDG_RUNTIME_DIR=str(self.root / "runtime"),
            ANSIBLE_LOCAL_TEMP=str(self.root / "tmp"),
            ANSIBLE_HOME=str(self.root / "home"),
            MODULE_CODE_CACHE=str(MODULE_CODE_CACHE),
            ANSIBLE_NOCOLOR="1",
            ANSIBLE_LOCALHOST_WARNING="False",
            ANSIBLE_INVENTORY_UNPARSED_WARNING="False",
        )
        self.answers = dict(HEALTHY)
        self.keys = self.root / "authorized_keys"
        self.keys.write_text(f"{KEY}\n")
        self.nix = self.root / "nix"
        self.nix.write_text("#!/bin/sh\n")
        self.nix.chmod(0o755)
        self.profile = self.root / "devtools-profile"
        self.hook = self.root / HOOK_NAME
        self.hook.write_text(HOOK.read_text())
        self.inotify_live = self.root / "max_user_instances"
        self.inotify_live.write_text(f"{INOTIFY_LIMIT}\n")
        self.inotify_drop_in = self.root / "90-inotify.conf"
        self.inotify_drop_in.write_text(f"fs.inotify.max_user_instances={INOTIFY_LIMIT}\n")
        self.sesman = self.root / "sesman.ini"
        self.sesman.write_text(SESMAN_INI)
        self.pam = self.root / "xrdp-sesman"
        self.pam.write_text(XRDP_PAM)
        self.xrdp_ini = self.root / "xrdp.ini"
        self.xrdp_ini.write_text(XRDP_INI)
        self.keymaps = self.root / "xrdp"
        self.keymaps.mkdir()
        (self.keymaps / "km-00000409.ini").write_text("[noshift]\n")
        self.pam_module = self.root / "pam_gnome_keyring.so"
        self.pam_module.write_text("")
        self.kubeconfig = self.root / "kube-config"
        self.autologin = self.root / "50-firstmate-autologin.conf"
        self.autologin.write_text(AUTOLOGIN)
        self.unit_dir = self.root / "user"
        (self.unit_dir / "default.target.wants").mkdir(parents=True)
        self.unit = self.unit_dir / "com.getinfinitary.infinitary.run.service"
        self.unit.write_text("[Service]\n")
        self.unit_link = self.unit_dir / "default.target.wants" / "com.getinfinitary.infinitary.run.service"
        self.unit_link.symlink_to(self.unit)
        self.start_record = self.root / "runtime" / "firstmate-infinitary-path"
        self.start_record.parent.mkdir(mode=0o700)
        self.start_record.write_text(f"{INFINITARY_START} PATH={INFINITARY_PATH}\n")
        self.update = self.root / "infinitary-update"
        self.update.mkdir()
        for name in ("infinitary-update", "infinitary-update-needrestart.conf", "infinitary-update.timer"):
            shutil.copy(APP / "src" / "deployment" / "files" / name, self.update / name)
        (self.update / "infinitary-update.service").write_text(self.update_service())
        self.computers = self.root / "infinitary-computers"
        self.computers.mkdir()
        for name in ("infinitary-computers", "infinitary-computers.timer"):
            shutil.copy(APP / "src" / "deployment" / "files" / name, self.computers / name)
        (self.computers / "infinitary-computers.service").write_text(self.computers_service())
        self.collector_config = self.root / "otelcol-config.yaml"
        self.collector_config.write_text(self.collector_config_text())
        self.mount = self.root / "mount"
        (self.mount / "automations").mkdir(parents=True)
        (self.mount / "configuration.yaml").write_text("homeassistant:\n")
        self.git(["init", "--quiet", "--initial-branch=main"])
        self.git(["add", "."])
        self.git(["commit", "--quiet", "--message", "first"])
        self.creds_dir = self.root / "etc-firstmate-vm"
        self.creds_dir.mkdir(mode=0o700)
        self.creds_dir.chmod(0o700)
        self.creds = self.creds_dir / "home-assistant-config.smb"
        self.creds.write_text("username=firstmate\npassword=not-a-real-password\n")
        self.creds.chmod(0o600)
        self.fstab = self.root / "fstab"
        self.fstab.write_text(
            "# <file system> <mount point> <type> <options> <dump> <pass>\n"
            "UUID=abcd / ext4 defaults 0 1\n"
            f"//192.0.2.10/home-assistant-config {self.mount} cifs "
            + FSTAB_OPTIONS.format(creds=self.creds)
            + " 0 0\n"
        )
        self.linger = self.root / "linger"
        self.linger.mkdir()
        (self.linger / "dev").write_text("")
        # The installed program is the stand-in, and the play is told it is what deploy copies.
        self.unlock = bin_dir / "unlock-keyring"
        self.unlock.chmod(0o755)
        self.unlock_source = self.root / "unlock-keyring.source"
        self.unlock_source.write_text(self.unlock.read_text())
        self.launcher = bin_dir / "gcx"
        self.launcher_source = self.root / "gcx.source"
        self.launcher_source.write_text(self.launcher.read_text())
        self.gcx_program = bin_dir / "devtools-gcx"
        units = self.root / "keyring-units"
        (units / "default.target.wants").mkdir(parents=True)
        self.keyring_unit = units / "firstmate-keyring.service"
        shutil.copy(APP / "src" / "deployment" / "files" / "firstmate-keyring.service", self.keyring_unit)
        self.keyring_link = units / "default.target.wants" / "firstmate-keyring.service"
        self.keyring_link.symlink_to(self.keyring_unit)

    def update_service(self):
        """The unit deploy would install, from its template with this test's values."""
        values = {
            "admin_username": "dev",
            "infinitary_update_script": str(self.update / "infinitary-update"),
            "infinitary_service": "com.getinfinitary.infinitary.run.service",
            "observability_host": "192.0.2.20",
            "observability_port": "30080",
            "tailscale_hostname": "firstmate",
            "infinitary_update_needrestart_file": str(self.update / "infinitary-update-needrestart.conf"),
        }
        template = (APP / "src" / "deployment" / "templates" / "infinitary-update.service.j2").read_text()
        return re.sub(r"{{ (\w+) }}", lambda match: values[match.group(1)], template)

    def computers_service(self):
        """The unit deploy would install, from its template with this test's values."""
        values = {
            "admin_username": "dev",
            "infinitary_computers_script": str(self.computers / "infinitary-computers"),
            "observability_host": "192.0.2.20",
            "observability_port": "30080",
        }
        template = (APP / "src" / "deployment" / "templates" / "infinitary-computers.service.j2").read_text()
        return re.sub(r"{{ (\w+) }}", lambda match: values[match.group(1)], template)

    def collector_config_text(self):
        """The file deploy would install, from its template with this test's values."""
        values = {
            "observability_host": "192.0.2.20",
            "observability_port": re.search(r"(?m)^observability_port: (\d+)$", VARS_FILE).group(1),
            "otelcol_receiver_address": re.search(r"(?m)^otelcol_receiver_address: (\S+)$", VARS_FILE).group(1),
            "otelcol_receiver_port": COLLECTOR_PORT,
            "otelcol_self_port": COLLECTOR_SELF_PORT,
            "otelcol_self_interval_ms": re.search(r"(?m)^otelcol_self_interval_ms: (\d+)$", VARS_FILE).group(1),
        }
        template = (APP / "src" / "deployment" / "templates" / "otelcol-contrib.yaml.j2").read_text()
        return re.sub(r"{{ (\w+) }}", lambda match: values[match.group(1)], template)

    def git(self, args):
        # Newer git detaches an automatic maintenance run after a commit; its lock file
        # can still exist when the tree is first listed and be gone by the second listing.
        subprocess.run(["git", "-c", "commit.gpgsign=false", "-c", "maintenance.auto=false", "-c", "gc.auto=0", "-C", str(self.mount), *args], check=True, capture_output=True, env=dict(os.environ, **GIT_IDENTITY), stdin=subprocess.DEVNULL)

    def run_play(self, variables=None):
        extra = self.root / "vars.json"
        extra.write_text(
            json.dumps(
                {
                    "ansible_python_interpreter": str(self.module_python),
                    "ansible_remote_tmp": str(self.root / "remote-tmp"),
                    "ansible_connection": "local",
                    "ansible_become": False,
                    "admin_username": "dev",
                    "admin_ssh_public_keys": [{"__ansible_unsafe": KEY}],
                    "authorized_keys_file": str(self.keys),
                    "devtools_profile_file": str(self.profile),
                    "sudoers_file": str(self.root / "sudoers"),
                    "nix_binary": str(self.nix),
                    "xsession_dir": str(self.root / "Xsession.d"),
                    "xsession_hook_file": str(self.hook),
                    "inotify_live_file": str(self.inotify_live),
                    "inotify_sysctl_file": str(self.inotify_drop_in),
                    "sesman_ini_file": str(self.sesman),
                    "xrdp_pam_file": str(self.pam),
                    "xrdp_ini_file": str(self.xrdp_ini),
                    "xrdp_keymap_dir": str(self.keymaps),
                    "pam_keyring_module": str(self.pam_module),
                    "devtools_path": self.env["PATH"].split(":")[0],
                    "kubeconfig_file": str(self.kubeconfig),
                    "lightdm_autologin_file": str(self.autologin),
                    "linger_dir": str(self.linger),
                    "ha_config_mount": str(self.mount),
                    "ha_config_credentials_file": str(self.creds),
                    "ha_config_fstab_file": str(self.fstab),
                    "system_file_owner": getpass.getuser(),
                    "infinitary_user_unit": str(self.unit),
                    "infinitary_user_unit_link": str(self.unit_link),
                    "infinitary_status_delay": 0,
                    "observability_host": "192.0.2.20",
                    "otelcol_config_file": str(self.collector_config),
                    "otelcol_binary": str(self.root / "bin" / "otelcol-contrib"),
                    "infinitary_update_script": str(self.update / "infinitary-update"),
                    "infinitary_update_unit_dir": str(self.update),
                    "infinitary_update_needrestart_file": str(self.update / "infinitary-update-needrestart.conf"),
                    "infinitary_computers_script": str(self.computers / "infinitary-computers"),
                    "infinitary_computers_unit_dir": str(self.computers),
                    "keyring_unlock_program": str(self.unlock),
                    "keyring_unlock_source": str(self.unlock_source),
                    "gcx_program": str(self.gcx_program),
                    "gcx_launcher": str(self.launcher),
                    "gcx_launcher_source": str(self.launcher_source),
                    "keyring_unlock_user_unit": str(self.keyring_unit),
                    "keyring_unlock_user_unit_link": str(self.keyring_link),
                    **(variables or {}),
                }
            )
        )
        (self.root / "answers.json").write_text(json.dumps(self.answers))
        return subprocess.run(
            [ANSIBLE, "--inventory", "localhost,", "--extra-vars", f"@{extra}", str(PLAYBOOK)],
            env=self.env,
            capture_output=True,
            text=True, stdin=subprocess.DEVNULL)

    def lines(self, result):
        text = result.stdout.replace('\\"', '"')
        return [
            line.split('"msg": "', 1)[1].rstrip('",')
            for line in text.splitlines()
            if '"msg": "PASS' in line or '"msg": "FAIL' in line
        ]

    def failing(self, result):
        return [line for line in self.lines(result) if line.startswith("FAIL")]

    def test_fails_on_devtools_alone_while_no_profile_is_recorded(self):
        result = self.run_play()
        failing = self.failing(result)
        self.assertEqual(len(failing), 1, result.stdout)
        self.assertIn("devtools personal profile is applied", failing[0])
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("1 of", result.stdout)

    def test_passes_completely_once_the_profile_is_recorded(self):
        self.profile.write_text("personal\n")
        result = self.run_play()
        self.assertEqual(self.failing(result), [], result.stdout)
        # The CLI install request requires a named result in the normal verify report.
        self.assertIn("PASS - 1Password CLI (op) starts for dev", self.lines(result))
        # No other test fails when this row is left out.
        self.assertIn(f"PASS - Git LFS {PINNED_GIT_LFS} starts for dev, for the repository's tests", self.lines(result))
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)

    def test_a_different_profile_recorded_fails(self):
        self.profile.write_text("work\n")
        result = self.run_play()
        self.assertEqual(len(self.failing(result)), 1)

    def test_reports_a_stopped_guest_agent(self):
        self.answers["systemctl is-active qemu-guest-agent"] = {"stdout": "inactive\n", "rc": 3}
        failing = self.failing(self.run_play())
        self.assertTrue(any("guest agent" in line for line in failing), failing)

    def test_reports_a_missing_password(self):
        self.answers["passwd -S dev"] = {"stdout": "dev L 2026-12-14 0 99999 7 -1\n"}
        failing = self.failing(self.run_play())
        self.assertTrue(any("has a password set" in line for line in failing), failing)

    def test_reports_a_missing_operator_key(self):
        self.keys.write_text("ssh-ed25519 AAAAsomeoneelse other\n")
        failing = self.failing(self.run_play())
        self.assertTrue(any("SSH keys are authorised" in line for line in failing), failing)

    def test_every_operator_key_must_be_authorised(self):
        # Intent: HOO-3, several operator keys; one missing key is a failed check.
        keys = {"admin_ssh_public_keys": [{"__ansible_unsafe": KEY}, {"__ansible_unsafe": SECOND_KEY}]}
        self.keys.write_text(f"{KEY}\n")
        failing = self.failing(self.run_play(keys))
        self.assertTrue(any("SSH keys are authorised" in line for line in failing), failing)
        self.keys.write_text(f"other\n{SECOND_KEY}\n{KEY}\n")
        failing = self.failing(self.run_play(keys))
        self.assertFalse(any("SSH keys are authorised" in line for line in failing), failing)

    def test_reports_ssh_passwords_allowed(self):
        self.answers["sshd -T"] = {"stdout": "passwordauthentication yes\npermitrootlogin yes\n"}
        self.profile.write_text("personal\n")
        failing = self.failing(self.run_play())
        self.assertEqual(len(failing), 2, failing)

    def assert_only_the_inotify_limit_fails(self):
        # Intent: k3s test containers cannot start once root holds the kernel default of 128.
        self.profile.write_text("personal\n")
        failing = self.failing(self.run_play())
        self.assertEqual(len(failing), 1, failing)
        self.assertIn("inotify instances", failing[0])

    def test_reports_an_inotify_limit_that_is_not_live(self):
        self.inotify_live.write_text("128\n")
        self.assert_only_the_inotify_limit_fails()

    def test_reports_an_inotify_limit_that_a_restart_would_lose(self):
        self.inotify_drop_in.unlink()
        self.assert_only_the_inotify_limit_fails()

    def test_reports_an_inotify_file_whose_later_line_sets_another_limit(self):
        with self.inotify_drop_in.open("a") as drop_in:
            drop_in.write("fs.inotify.max_user_instances=128\n")
        self.assert_only_the_inotify_limit_fails()

    def test_reports_xrdp_listening_beyond_loopback(self):
        self.answers["ss -H -ltn"] = {
            "stdout": "LISTEN 0 128 127.0.0.1:3389 0.0.0.0:*\nLISTEN 0 128 0.0.0.0:3389 0.0.0.0:*\n"
        }
        failing = self.failing(self.run_play())
        self.assertTrue(any("listens on" in line for line in failing), failing)

    def test_reports_no_xrdp_listener(self):
        self.answers["ss -H -ltn"] = {"stdout": ""}
        failing = self.failing(self.run_play())
        self.assertTrue(any("listens on" in line for line in failing), failing)

    def test_reports_infinitary_older_than_the_pinned_version(self):
        self.answers["dpkg-query --show"] = {"stdout": "0.8.2\n"}
        self.answers["infinitary --version"] = {"stdout": "0.8.2\n"}
        failing = self.failing(self.run_play())
        self.assertTrue(any("Infinitary" in line for line in failing), failing)

    def test_accepts_infinitary_newer_than_the_pinned_version_after_a_self_update(self):
        self.answers["dpkg-query --show"] = {"stdout": "0.9.1\n"}
        self.answers["infinitary --version"] = {"stdout": "0.9.1\n"}
        self.profile.write_text("personal\n")
        self.assertEqual(self.failing(self.run_play()), [])

    def test_reports_infinitary_not_installed(self):
        self.answers["dpkg-query --show"] = {"stdout": "", "rc": 1}
        failing = self.failing(self.run_play())
        self.assertTrue(any("Infinitary" in line for line in failing), failing)

    def test_reports_the_wrong_cpu_count(self):
        self.answers["nproc"] = {"stdout": "8\n"}
        failing = self.failing(self.run_play())
        self.assertTrue(any("32 CPUs" in line for line in failing), failing)

    # Intent, from the request for the 1 TiB disk. 490G is what the guest answered before its disk grew.
    def test_reports_the_disk_of_500_gib_the_vm_had_before(self):
        self.answers["df -BG --output=size /"] = {"stdout": "Size\n 490G\n"}
        self.only_failure("the system disk is about 1024 GiB (found 490)")

    def test_reports_tailscale_not_installed(self):
        self.answers["tailscale version"] = {"rc": 127}
        self.answers["tailscale status --json"] = {"rc": 127}
        failing = self.failing(self.run_play({"devtools_enabled": True}))
        self.assertTrue(any("Tailscale is installed" in line for line in failing), failing)

    def test_reports_a_stopped_tailscaled(self):
        self.answers["systemctl is-active tailscaled"] = {"stdout": "inactive\n", "rc": 3}
        failing = self.failing(self.run_play({"devtools_enabled": True}))
        self.assertTrue(any("tailscaled is running" in line for line in failing), failing)

    def test_reports_a_node_that_is_not_connected(self):
        self.answers["tailscale status --json"] = {"stdout": json.dumps({"BackendState": "NeedsLogin"})}
        failing = self.failing(self.run_play({"devtools_enabled": True}))
        self.assertTrue(any("connected to a tailnet as firstmate" in line for line in failing), failing)

    def test_reports_a_daemon_that_does_not_answer(self):
        self.answers["tailscale status --json"] = {"rc": 1}
        failing = self.failing(self.run_play({"devtools_enabled": True}))
        self.assertTrue(any("connected to a tailnet as firstmate" in line for line in failing), failing)

    def test_reports_the_wrong_tailnet_name(self):
        self.answers["tailscale status --json"] = {
            "stdout": json.dumps({"BackendState": "Running", "Self": {"DNSName": "firstmate-1.example.ts.net."}})
        }
        failing = self.failing(self.run_play({"devtools_enabled": True}))
        self.assertTrue(any("connected to a tailnet as firstmate" in line for line in failing), failing)

    def test_does_not_need_the_tailscale_auth_key(self):
        result = self.run_play()
        self.assertNotIn("tailscale_auth_key", result.stdout + result.stderr)

    def only_failure(self, fragment, variables=None):
        self.profile.write_text("personal\n")
        result = self.run_play({"devtools_enabled": True, **(variables or {})})
        failing = self.failing(result)
        self.assertEqual(len(failing), 1, result.stdout)
        self.assertIn(fragment, failing[0])
        return result

    def test_reports_a_missing_session_bus_hook(self):
        self.hook.unlink()
        failing = self.failing(self.run_play({"devtools_enabled": True}))
        self.assertTrue(any("own bus is installed" in line for line in failing), failing)

    def test_reports_an_outdated_session_bus_hook(self):
        self.hook.write_text("# an older version\n")
        self.only_failure("own bus is installed and current")

    def test_reports_a_session_bus_hook_that_is_not_valid_shell(self):
        self.hook.write_text(HOOK.read_text() + "\nif then fi (\n")
        self.profile.write_text("personal\n")
        failing = self.failing(self.run_play({"devtools_enabled": True}))
        self.assertTrue(any("own bus is installed" in line for line in failing), failing)

    def test_reports_a_session_bus_hook_that_runs_after_the_shared_bus_is_chosen(self):
        self.answers["run-parts --list"] = {
            "stdout": "/etc/X11/Xsession.d/20dbus_xdg-runtime\n/etc/X11/Xsession.d/" + HOOK_NAME + "\n"
        }
        self.only_failure("runs before 20dbus_xdg-runtime")

    def test_reports_a_session_bus_hook_that_is_not_listed_at_all(self):
        self.answers["run-parts --list"] = {"stdout": "/etc/X11/Xsession.d/20dbus_xdg-runtime\n"}
        self.only_failure("runs before 20dbus_xdg-runtime")

    # What the verify play's own shell snippets and ansible need besides the stand-ins.
    HOST_TOOLS = ("bash", "sh", "env", "python3", "tail", "tr", "awk", "grep", "cat", "sed", "head",
                  "mktemp", "rm", "mkdir", "chmod", "dirname", "basename", "sleep", "uname", "sort",
                  "wc", "cut", "readlink", "ls", "true", "false", "test", "git")

    def remove_tool(self, name):
        """Make `name` unavailable even when the machine running the tests has a real copy:
        the PATH holds only the stand-ins and the few host tools the play needs."""
        bin_dir = self.env["PATH"].split(":")[0]
        (pathlib.Path(bin_dir) / name).unlink()
        host = self.root / "host-tools"
        host.mkdir()
        for tool in self.HOST_TOOLS:
            found = shutil.which(tool)
            if found and not (pathlib.Path(bin_dir) / tool).exists():
                (host / tool).symlink_to(found)
        self.env["PATH"] = f"{bin_dir}:{host}"

    def test_reports_missing_dbus_tools(self):
        self.remove_tool("dbus-launch")
        self.only_failure("dbus-launch and dbus-send")

    def test_reports_xrdp_killing_disconnected_sessions(self):
        self.sesman.write_text("[Sessions]\nKillDisconnected=true\nDisconnectedTimeLimit=60\n")
        self.only_failure("keeps disconnected sessions running")

    def test_accepts_a_commented_out_kill_setting(self):
        self.sesman.write_text("[Sessions]\n;KillDisconnected=true\nKillDisconnected = no\n")
        self.profile.write_text("personal\n")
        self.assertEqual(self.failing(self.run_play({"devtools_enabled": True})), [])

    def test_reports_an_xrdp_session_policy_that_depends_on_the_window_size_or_address(self):
        for policy in ("UBDI", "UBD", "UBI", "UBC", "UBDC"):
            self.sesman.write_text(SESMAN_INI.replace("[Sessions]\n", f"[Sessions]\nPolicy={policy}\n"))
            self.only_failure("reattaches a reconnect")

    def test_accepts_the_default_session_policy_written_in_any_case(self):
        self.sesman.write_text(SESMAN_INI.replace("[Sessions]\n", "[Sessions]\n;Policy=UBDI\nPolicy = default\n"))
        self.profile.write_text("personal\n")
        self.assertEqual(self.failing(self.run_play({"devtools_enabled": True})), [])

    def test_reports_xrdp_not_pinned_to_the_us_pc_keyboard(self):
        for old, new in (
            ("xrdp.override_keyboard_subtype=0x01\n", ""),
            ("xrdp.override_keyboard_subtype=0x01", "xrdp.override_keyboard_subtype=0x03"),
            ("xrdp.override_keylayout=0x00000409", "#xrdp.override_keylayout=0x00000409"),
            ("xrdp.override_keyboard_type=0x04", "xrdp.override_keyboard_type=0x07"),
        ):
            self.xrdp_ini.write_text(XRDP_INI.replace(old, new))
            self.only_failure("assumes keyboard type")

    def test_reports_the_login_screen_key_table_missing(self):
        (self.keymaps / "km-00000409.ini").unlink()
        self.only_failure("assumes keyboard type")

    def test_reports_a_missing_keyring_auth_line_in_the_xrdp_pam_stack(self):
        self.pam.write_text(XRDP_PAM.replace("-auth optional pam_gnome_keyring.so\n", ""))
        self.only_failure("login keyring unlocks over RDP")

    def test_reports_a_missing_keyring_session_line_in_the_xrdp_pam_stack(self):
        self.pam.write_text(XRDP_PAM.replace("-session optional pam_gnome_keyring.so auto_start\n", ""))
        self.only_failure("login keyring unlocks over RDP")

    def test_reports_a_keyring_session_line_without_auto_start(self):
        self.pam.write_text(XRDP_PAM.replace(" auto_start", ""))
        self.only_failure("login keyring unlocks over RDP")

    def test_reports_the_keyring_pam_module_missing(self):
        self.pam_module.unlink()
        self.only_failure("login keyring unlocks over RDP")

    def test_reports_seahorse_missing(self):
        self.remove_tool("seahorse")
        self.only_failure("Seahorse")

    def test_reports_arping_missing(self):
        self.remove_tool("arping")
        self.only_failure("arping (iputils-arping) is installed")

    def test_reports_an_arping_command_from_another_package(self):
        # Ubuntu's other arping package ships the same command name with different flags.
        self.answers["dpkg-query --show --showformat=${Status} iputils-arping"] = {"stdout": "", "rc": 1}
        self.only_failure("arping (iputils-arping) is installed")

    def test_reports_ssh_client_missing(self):
        self.remove_tool("ssh")
        self.only_failure("OpenSSH client")

    def test_reports_powershell_missing(self):
        self.remove_tool("pwsh")
        self.only_failure("PowerShell (pwsh) starts")

    def test_reports_powershell_that_is_installed_but_does_not_start(self):
        self.answers["pwsh --version"] = {"rc": 134}
        self.only_failure("PowerShell (pwsh) starts")

    def test_reports_op_missing(self):
        self.remove_tool("op")
        self.only_failure("1Password CLI (op) starts for dev")

    def test_reports_op_without_a_version(self):
        self.answers["op --version"] = {"stdout": " \n"}
        self.only_failure("1Password CLI (op) starts for dev")

    # Intent: the tests that need git-lfs run on the VM, with the version deploy pins.
    def test_reports_git_lfs_that_fails_is_missing_or_is_another_version(self):
        self.answers["git-lfs version"] = {**HEALTHY["git-lfs version"], "rc": 1}
        self.only_failure(f"Git LFS {PINNED_GIT_LFS} starts for dev")
        # Ubuntu 24.04's own package.
        self.answers["git-lfs version"] = {"stdout": "git-lfs/3.4.1 (GitHub; linux amd64; go 1.22.2)\n"}
        self.only_failure(f"Git LFS {PINNED_GIT_LFS} starts for dev")
        self.remove_tool("git-lfs")
        self.only_failure(f"Git LFS {PINNED_GIT_LFS} starts for dev")

    def test_reports_yarn_missing(self):
        self.remove_tool("yarn")
        self.only_failure("yarn starts")

    def test_reports_yarn_that_volta_cannot_start_without_a_default(self):
        self.answers["yarn --version"] = {"rc": 126}
        self.only_failure("yarn starts")

    def test_reports_secret_tool_the_helper_and_gcx_missing_one_at_a_time(self):
        bin_dir = pathlib.Path(self.env["PATH"].split(":")[0])
        for command, fragment in (
            ("secret-tool", "secret-tool (libsecret-tools) is installed"),
            ("kubectl-keyring-credential", "kubectl keyring helper kubectl-keyring-credential is installed"),
            ("devtools-gcx", "gcx is installed"),
        ):
            (bin_dir / command).rename(bin_dir / (command + ".away"))
            self.only_failure(fragment)
            (bin_dir / (command + ".away")).rename(bin_dir / command)

    # Intent, the task's goal: "gcx on firstmate-vm reads Grafana after a restart with nobody at the
    # console", with its token in the Default keyring.
    def test_reports_gcx_that_cannot_read_grafana(self):
        self.answers["gcx api /api/org"] = {"rc": 3, "stderr": "Error: Keychain locked\n"}
        self.only_failure("gcx reads Grafana with the token from the Default keyring")

    def test_reports_gcx_that_reads_grafana_only_with_the_login_keyring_open(self):
        # The note of templates/gcx.j2, and an answer all the same: after a restart there is none.
        note = re.search(r'echo "(gcx: no Grafana token.*)" >&2', GCX_LAUNCHER.read_text()).group(1)
        self.answers["gcx api /api/org"] = {**HEALTHY["gcx api /api/org"], "stderr": note + "\n"}
        self.only_failure("gcx reads Grafana with the token from the Default keyring")

    def test_reports_a_gcx_launcher_that_is_outdated_or_not_first_on_the_path(self):
        self.launcher.write_text(STUB + "# an older version\n")
        self.only_failure("gcx launcher")
        self.launcher.write_text(STUB)
        elsewhere = self.root / "local-bin" / "gcx"
        elsewhere.parent.mkdir()
        shutil.copy(self.launcher, elsewhere)
        self.only_failure("gcx launcher", {"gcx_launcher": str(elsewhere)})

    def test_a_missing_kubeconfig_is_information_not_a_failure(self):
        self.profile.write_text("personal\n")
        result = self.run_play()
        self.assertEqual(self.failing(result), [], result.stdout)
        self.assertEqual(result.returncode, 0, result.stdout)
        self.assertIn("INFO - ", result.stdout)
        self.assertIn("does not exist yet", result.stdout)

    def write_kubeconfig(self, text, mode=0o400):
        if self.kubeconfig.exists():
            self.kubeconfig.chmod(0o600)
        self.kubeconfig.write_text(text)
        self.kubeconfig.chmod(mode)

    def test_a_kubeconfig_that_only_names_the_helper_passes_without_information(self):
        self.profile.write_text("personal\n")
        self.write_kubeconfig(KUBECONFIG)
        result = self.run_play()
        self.assertEqual(result.returncode, 0, result.stdout)
        self.assertEqual(self.failing(result), [], result.stdout)
        passing = [line for line in self.lines(result) if line.startswith("PASS")]
        for row in ("gives every user only the keyring exec helper", "can be read by dev",
                    "names firstmate@home-ops as its current context", "is read-only (mode 0400)"):
            self.assertTrue(any(row in line for line in passing), (row, result.stdout))
        self.assertNotIn("does not exist yet", result.stdout)

    def test_reports_a_kubeconfig_that_holds_a_credential(self):
        for line in (
            "    token: abc.def.ghi",
            "    tokenFile: /home/dev/token",
            "    client-key-data: LS0tLS1CRUdJTg==",
            "    client-key: /home/dev/key.pem",
            "    password: hunter2",
            "    auth-provider:\n      config:\n        id-token: abc.def.ghi",
        ):
            self.write_kubeconfig(KUBECONFIG_FIXTURE.replace(FIXTURE_HELPER_LINE, FIXTURE_HELPER_LINE + line + "\n"))
            result = self.only_failure("gives every user only the keyring exec helper")
            self.assertNotIn("abc.def.ghi", result.stdout + result.stderr)
            self.assertNotIn("hunter2", result.stdout + result.stderr)

    def test_reports_a_credential_in_any_user_of_a_json_kubeconfig(self):
        self.write_kubeconfig(
            json.dumps(
                {
                    "current-context": "firstmate@home-ops",
                    "contexts": [{"name": "firstmate@home-ops", "context": {"cluster": "home-ops", "user": "a"}}],
                    "users": [{"name": "a", "user": {"exec": {}}}, {"name": "b", "user": {"token": "abc.def.ghi"}}],
                }
            )
        )
        self.only_failure("gives every user only the keyring exec helper")

    def test_reports_a_kubeconfig_whose_current_context_is_not_firstmate(self):
        for text in (
            KUBECONFIG_AFTER_KIND,
            KUBECONFIG_FIXTURE.replace("current-context: firstmate@home-ops", 'current-context: ""'),
            KUBECONFIG_FIXTURE.replace("current-context: firstmate@home-ops", "current-context: kind-rm-probe"),
            KUBECONFIG_FIXTURE.replace("  name: firstmate@home-ops", "  name: firstmate@elsewhere"),
            KUBECONFIG_FIXTURE.replace("  name: firstmate@home-ops\n", ""),
        ):
            self.write_kubeconfig(text)
            self.only_failure("names firstmate@home-ops as its current context")

    def test_reports_a_kubeconfig_that_can_be_written(self):
        for mode in (0o600, 0o644):
            self.write_kubeconfig(KUBECONFIG_FIXTURE, mode)
            self.only_failure("is read-only (mode 0400)")

    @unittest.skipIf(os.geteuid() == 0, "root reads a file whatever its mode")
    def test_reports_a_kubeconfig_the_admin_user_cannot_read(self):
        # Present but unreadable is not the missing file's INFO: plain kubectl cannot use it. The test
        # runs without become, so the play's own read fails too, and the credential audit that could
        # not run must not PASS.
        self.profile.write_text("personal\n")
        self.write_kubeconfig(KUBECONFIG_FIXTURE, 0o000)
        result = self.run_play({"devtools_enabled": True})
        failing = self.failing(result)
        rows = ("gives every user only the keyring exec helper", "can be read by dev",
                "names firstmate@home-ops as its current context", "is read-only (mode 0400)")
        self.assertEqual(len(failing), len(rows), result.stdout)
        for row in rows:
            self.assertTrue(any(row in line for line in failing), (row, failing))
        self.assertNotIn("does not exist yet", result.stdout)

    def test_reports_a_missing_autologin_drop_in(self):
        self.autologin.unlink()
        failing = self.failing(self.run_play())
        self.assertTrue(any("autologin drop-in" in line for line in failing), failing)

    def test_reports_an_autologin_drop_in_for_another_user(self):
        self.autologin.write_text(AUTOLOGIN.replace("=dev", "=someoneelse"))
        failing = self.failing(self.run_play())
        self.assertTrue(any("autologin drop-in" in line for line in failing), failing)

    def test_reports_an_autologin_drop_in_that_starts_another_session(self):
        self.autologin.write_text(AUTOLOGIN.replace("=xfce", "=gnome"))
        failing = self.failing(self.run_play())
        self.assertTrue(any("autologin drop-in" in line for line in failing), failing)

    def test_reports_an_autologin_drop_in_with_a_timeout(self):
        self.autologin.write_text(AUTOLOGIN.replace("timeout=0", "timeout=10"))
        failing = self.failing(self.run_play())
        self.assertTrue(any("autologin drop-in" in line for line in failing), failing)

    def test_reports_a_later_conflicting_autologin_user(self):
        self.autologin.write_text(AUTOLOGIN + "autologin-user=someoneelse\n")
        failing = self.failing(self.run_play())
        self.assertTrue(any("autologin drop-in" in line for line in failing), failing)

    def test_reports_autologin_settings_outside_the_seat_section(self):
        self.autologin.write_text("[LightDM]\n" + AUTOLOGIN.split("\n", 1)[1])
        failing = self.failing(self.run_play())
        self.assertTrue(any("autologin drop-in" in line for line in failing), failing)

    def test_reports_an_enabling_link_that_points_nowhere(self):
        self.unit.unlink()
        failing = self.failing(self.run_play())
        self.assertTrue(any("user service" in line for line in failing), failing)

    def test_reports_an_enabling_entry_that_is_a_hard_link_not_a_symlink(self):
        self.unit_link.unlink()
        os.link(self.unit, self.unit_link)
        failing = self.failing(self.run_play())
        self.assertTrue(any("user service" in line for line in failing), failing)

    def test_reports_a_seat0_override_of_the_automatic_login(self):
        self.autologin.write_text(AUTOLOGIN + "[Seat:seat0]\nautologin-user=someoneelse\n")
        failing = self.failing(self.run_play())
        self.assertTrue(any("autologin drop-in" in line for line in failing), failing)

    def test_reports_an_enabling_link_to_some_other_file(self):
        other = self.unit_dir / "other.service"
        other.write_text("[Service]\n")
        self.unit_link.unlink()
        self.unit_link.symlink_to(other)
        failing = self.failing(self.run_play())
        self.assertTrue(any("user service" in line for line in failing), failing)

    def test_reports_linger_off(self):
        (self.linger / "dev").unlink()
        failing = self.failing(self.run_play())
        self.assertTrue(any("linger is on" in line for line in failing), failing)

    def test_reports_infinitarys_user_service_not_enabled(self):
        self.answers["systemctl --user is-enabled com.getinfinitary.infinitary.run.service"] = {"stdout": "disabled\n", "rc": 1}
        failing = self.failing(self.run_play())
        self.assertTrue(any("user service" in line for line in failing), failing)

    def test_reports_infinitarys_user_service_not_running(self):
        """The record of its last start is still there, but it says nothing of a running one (HOO-1168)."""
        self.answers[SERVICE_ACTIVE] = {"stdout": "inactive\n", "rc": 3}
        self.profile.write_text("personal\n")
        failing = self.failing(self.run_play())
        self.assertEqual(len(failing), 2, failing)
        self.assertIn("user service", failing[0])
        self.assertIn("restart com.getinfinitary.infinitary.run.service once", failing[1])

    def test_reports_an_infinitary_that_restarts_during_every_read(self):
        """HOO-1168: each read prints the PATH of a start that is no longer the running one."""
        ids = [HEALTHY[SHOW_SERVICE.format("InvocationID")], {"stdout": "b07d2e6f4a9c4d1893e5f6a7b8c9d0e1\n"}]
        self.answers[SHOW_SERVICE.format("InvocationID")] = ids * 7
        self.only_failure("restart com.getinfinitary.infinitary.run.service once")

    # Intent of the next two: HOO-1168, crew shells find the Nix profile after every start of Infinitary.
    def test_reports_a_service_that_systemd_starts_without_the_crews_tool_folders(self):
        without = {"stdout": "INFINITARY_RUN_AGENT=com.getinfinitary.infinitary.run\n"}
        for prop, answer in (("Environment", without), ("NeedDaemonReload", {"stdout": "yes\n"})):
            with self.subTest(prop):
                self.answers = {**HEALTHY, SHOW_SERVICE.format(prop): answer}
                self.only_failure("systemd starts Infinitary with the crew's tool folders")

    def test_reports_a_running_infinitary_that_was_started_without_the_crews_tool_folders(self):
        """Every other state of the record; the one that passes is setUp's (test_passes_completely...).

        systemd's own settings are current in each, as after a start between deploy's write and
        systemd's reload: that start ran with what systemd read before.
        """
        earlier = "b07d2e6f4a9c4d1893e5f6a7b8c9d0e1"
        system = "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:/usr/games:/usr/local/games:/snap/bin"
        for name, record in (
            ("no start recorded", None),
            ("this start, another PATH", f"{INFINITARY_START} PATH={system}\n"),
            ("an earlier start, this PATH", f"{earlier} PATH={INFINITARY_PATH}\n"),
            ("an earlier start, another PATH", f"{earlier} PATH={system}\n"),
        ):
            with self.subTest(name):
                self.start_record.unlink(missing_ok=True)
                if record:
                    self.start_record.write_text(record)
                self.only_failure("restart com.getinfinitary.infinitary.run.service once")

    # The nightly Infinitary update has to be shown broken here, or a night that never
    # updates would pass verify ("Make a failed or missed update visible").
    def test_reports_a_nightly_update_file_that_is_not_the_repository_one(self):
        for name in ("infinitary-update", "infinitary-update-needrestart.conf", "infinitary-update.timer", "infinitary-update.service"):
            with self.subTest(name):
                file = self.update / name
                text = file.read_text()
                file.write_text(text + "# changed by hand\n")
                self.only_failure("needrestart setting are installed and current")
                file.write_text(text)

    def test_reports_a_nightly_update_timer_that_is_off_or_runs_at_another_time(self):
        for command, answer in (
            ("systemctl is-enabled infinitary-update.timer", {"stdout": "disabled\n", "rc": 1}),
            ("systemctl is-active infinitary-update.timer", {"stdout": "inactive\n", "rc": 3}),
            ("systemctl show infinitary-update.timer", {"stdout": "Tue 2026-12-15 23:00:00 UTC\n"}),
            ("systemctl show infinitary-update.timer", {"stdout": "Tue 2026-12-15 22:00:00 EST\n"}),
        ):
            with self.subTest(command=command, answer=answer):
                self.answers = {**HEALTHY, command: answer}
                self.only_failure("timer is on and runs next at 11 PM Eastern")

    def test_accepts_the_nightly_update_timer_in_summer_time(self):
        self.profile.write_text("personal\n")
        self.answers["systemctl show infinitary-update.timer"] = {"stdout": "Wed 2027-07-07 23:00:00 EDT\n"}
        self.assertEqual(self.failing(self.run_play()), [])

    # HOO-1002: the computers dashboard goes quiet with no sign on the VM when its sender is not
    # the repository's, is off or fails.
    def test_reports_a_computers_sender_file_that_is_not_the_repository_one(self):
        for name in ("infinitary-computers", "infinitary-computers.timer", "infinitary-computers.service"):
            with self.subTest(name):
                file = self.computers / name
                text = file.read_text()
                file.write_text(text + "# changed by hand\n")
                self.only_failure("sender's script, service and timer are installed and current")
                file.write_text(text)

    def test_reports_a_computers_timer_that_is_off_or_a_send_that_failed(self):
        for command, answer, check in (
            ("systemctl is-enabled infinitary-computers.timer", {"stdout": "disabled\n", "rc": 1}, "sender's timer is on"),
            ("systemctl is-active infinitary-computers.timer", {"stdout": "inactive\n", "rc": 3}, "sender's timer is on"),
            ("systemctl show infinitary-computers.service", {"stdout": "exit-code\n"}, "last send of Infinitary's computers"),
        ):
            with self.subTest(command=command):
                self.answers = {**HEALTHY, command: answer}
                self.only_failure(check)

    # HOO-522 provider-spend: a Collector that is off, another version or configured by hand would
    # stop the spend reaching Grafana without a sign anywhere but a missing panel.
    def test_reports_a_collector_config_that_is_not_the_repository_one(self):
        self.collector_config.write_text(self.collector_config.read_text().replace("127.0.0.1", "0.0.0.0"))
        self.only_failure("the Collector's configuration is the repository's")

    def test_reports_a_collector_that_is_off_or_not_the_pinned_version(self):
        for command, answer in (
            ("systemctl is-enabled otelcol-contrib.service", {"stdout": "disabled\n", "rc": 1}),
            ("systemctl is-active otelcol-contrib.service", {"stdout": "inactive\n", "rc": 3}),
            ("otelcol-contrib --version", {"stdout": "otelcol-contrib version 0.166.0\n"}),
            ("otelcol-contrib --version", {"stdout": f"otelcol-contrib version {PINNED_COLLECTOR}-rc1\n"}),
        ):
            with self.subTest(command=command, answer=answer):
                self.answers = {**HEALTHY, command: answer}
                self.only_failure(f"the Collector {PINNED_COLLECTOR} is installed, enabled and running")

    def test_reports_a_collector_that_listens_beyond_the_loopback_address_or_not_on_its_port(self):
        other = COLLECTOR_SOCKETS.replace(f"127.0.0.1:{COLLECTOR_SELF_PORT}", f"0.0.0.0:{COLLECTOR_SELF_PORT}")
        for text in (
            other,
            COLLECTOR_SOCKETS + f'LISTEN 0 4096 [::1]:9999 [::]:* users:(("otelcol-contrib",pid=812,fd=9))\n',
            COLLECTOR_SOCKETS.replace(f"127.0.0.1:{COLLECTOR_PORT}", "127.0.0.1:4317"),
            "",
        ):
            with self.subTest(sockets=text):
                self.answers = {**HEALTHY, "ss -H -ltnp": {"stdout": text}}
                self.only_failure("listens nowhere else")

    def test_a_collector_that_is_as_deployed_passes(self):
        self.profile.write_text("personal\n")
        result = self.run_play({"devtools_enabled": True})
        self.assertEqual(self.failing(result), [], result.stdout)

    def test_reports_the_last_nightly_update_having_failed(self):
        self.answers["systemctl show infinitary-update.service"] = {"stdout": "timeout\n"}
        self.only_failure("last nightly Infinitary update did not fail")

    def test_reports_an_infinitary_that_takes_no_request_or_cannot_update_by_itself(self):
        by_hand = json.loads(HEALTHY[UPDATE_STATUS]["stdout"])
        by_hand["value"].update(step="elsewhere", problem="Its installer asks for a password.")
        for command, answer in (
            (UPDATE_STATUS, APP_CLOSED),
            (UPDATE_STATUS, {"stdout": "error: infinitary-axi is off in Settings -> Integrations\n", "rc": 1}),
            (UPDATE_STATUS, {"stdout": json.dumps(by_hand)}),
            # Right after a deploy the app is current, so only its updater can say this.
            ("sudo -n -k /opt/infinitary/resources/updater/infinitary-update check", {"rc": 1}),
        ):
            with self.subTest(command=command, answer=answer):
                self.answers = {**HEALTHY, command: answer}
                self.only_failure("can install one with nobody there")

    def test_an_infinitary_that_restarts_during_verify_passes(self):
        # Intent: a verify run failed the update status check alone, most likely because the app
        # restarted during it. Such a restart must not fail the check of the app's service either, nor
        # ask for one more restart when the new start has the crew's tool folders.
        self.profile.write_text("personal\n")
        # What systemd 255 says in the 10 seconds before it starts the app again.
        activating = {"stdout": "activating\n", "rc": 3}
        active = HEALTHY[SERVICE_ACTIVE]
        # The start from before deploy recorded nothing. It ends during the first read; during the
        # second, the new start has its id but has not written its record.
        self.start_record.unlink()
        record = {str(self.start_record): f"{INFINITARY_START} PATH={INFINITARY_PATH}\n"}
        self.answers[SERVICE_ACTIVE] = [active, activating, {**active, "writes": record}]
        self.answers[SHOW_SERVICE.format("InvocationID")] = [
            {"stdout": "b07d2e6f4a9c4d1893e5f6a7b8c9d0e1\n"},
            HEALTHY[SHOW_SERVICE.format("InvocationID")],
        ]
        healthy = HEALTHY[UPDATE_STATUS]
        # The closing app can leave a request hanging. This one's late answer fails the check, so a
        # pass also shows that verify did not wait for it.
        hanging = {"seconds": 120, "stdout": healthy["stdout"].replace('"current"', '"elsewhere"')}
        self.answers[UPDATE_STATUS] = [hanging, APP_CLOSED, healthy]
        # Only this play gives up sooner than verify does. verify's own limit, which every other test's play
        # runs with, must end this request too.
        limit = re.search(r"infinitary_status_timeout \| default\((\d+)\)", PLAYBOOK.read_text()).group(1)
        self.assertLess(int(limit), hanging["seconds"])
        result = self.run_play({"infinitary_status_timeout": 2})
        self.assertEqual(self.failing(result), [], result.stdout)
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)

    def test_a_console_session_not_started_by_the_automatic_login_is_information_only(self):
        self.profile.write_text("personal\n")
        self.answers["loginctl show-session c1"] = {"stdout": "lightdm\n"}
        result = self.run_play()
        self.assertEqual(self.failing(result), [], result.stdout)
        self.assertEqual(result.returncode, 0, result.stdout)
        self.assertIn("INFO - seat0 sessions", result.stdout)
        self.assertIn("c1 lightdm", result.stdout)

    def tree(self):
        return sorted(
            (str(path.relative_to(self.mount)), path.read_bytes() if path.is_file() else None)
            for path in self.mount.rglob("*")
        )

    def test_the_share_checks_all_pass_on_a_healthy_mount(self):
        self.profile.write_text("personal\n")
        result = self.run_play()
        passed = [line for line in self.lines(result) if line.startswith("PASS")]
        for fragment in (
            "cifs-utils is installed",
            "credentials file is owned by",
            "has one cifs line for",
            "automount for",
            "mounts the share as cifs",
            "/.git is present",
            "git rev-parse HEAD works",
            "create and remove a file inside the share's .git",
        ):
            self.assertTrue(any(fragment in line for line in passed), fragment)

    def test_checking_the_share_writes_nothing_to_the_working_tree_and_leaves_no_probe(self):
        self.profile.write_text("personal\n")
        before = self.tree()
        self.assertEqual(self.failing(self.run_play()), [])
        self.assertEqual(self.tree(), before)

    def test_reports_cifs_utils_missing(self):
        self.answers["dpkg-query --show --showformat=${Status} cifs-utils"] = {"stdout": "", "rc": 1}
        self.only_failure("cifs-utils is installed")

    def test_reports_a_credentials_file_others_can_read(self):
        self.creds.chmod(0o644)
        self.only_failure("credentials file is owned by")

    def test_reports_a_credentials_folder_others_can_enter(self):
        self.creds_dir.chmod(0o755)
        self.only_failure("credentials file is owned by")

    def test_reports_a_missing_credentials_file(self):
        self.creds.unlink()
        self.only_failure("credentials file is owned by")

    def test_reports_a_missing_fstab_line(self):
        self.fstab.write_text("UUID=abcd / ext4 defaults 0 1\n")
        self.only_failure("has one cifs line for")

    def test_reports_a_commented_out_fstab_line(self):
        *others, line = self.fstab.read_text().splitlines()
        self.fstab.write_text("\n".join([*others, "#" + line]) + "\n")
        self.only_failure("has one cifs line for")

    def test_reports_an_fstab_line_without_nofail(self):
        self.fstab.write_text(self.fstab.read_text().replace(",nofail", ""))
        self.only_failure("has one cifs line for")

    def test_reports_an_fstab_line_for_the_admin_ids_of_someone_else(self):
        self.fstab.write_text(self.fstab.read_text().replace("uid=1000", "uid=0"))
        self.only_failure("has one cifs line for")

    def test_reports_an_fstab_line_for_another_share(self):
        self.fstab.write_text(self.fstab.read_text().replace("home-assistant-config ", "k8s-data "))
        self.only_failure("has one cifs line for")

    def test_reports_two_fstab_lines_for_the_mount_point(self):
        self.fstab.write_text(self.fstab.read_text() * 2)
        self.only_failure("has one cifs line for")

    def test_reports_an_inactive_automount(self):
        self.answers["systemctl is-active " + MOUNT_UNIT] = {"stdout": "inactive\n", "rc": 3}
        self.only_failure("automount for")

    def test_reports_a_listing_that_does_not_mount_the_share_as_cifs(self):
        self.answers["findmnt -n -o FSTYPE --mountpoint"] = {"stdout": "autofs\n"}
        self.only_failure("mounts the share as cifs")

    def test_reports_a_folder_that_cannot_be_listed(self):
        self.mount.chmod(0)
        self.addCleanup(self.mount.chmod, 0o755)
        failing = self.failing(self.run_play({"devtools_enabled": True}))
        self.assertTrue(any("mounts the share as cifs" in line for line in failing), failing)

    def test_reports_a_share_without_git(self):
        shutil.rmtree(self.mount / ".git")
        failing = self.failing(self.run_play({"devtools_enabled": True}))
        for fragment in ("/.git is present", "git rev-parse HEAD works", "inside the share's .git"):
            self.assertTrue(any(fragment in line for line in failing), (fragment, failing))
        self.assertFalse((self.mount / ".git").exists())

    def test_reports_a_repository_git_cannot_read(self):
        (self.mount / ".git" / "HEAD").write_text("garbage\n")
        self.only_failure("git rev-parse HEAD works")

    @unittest.skipIf(os.getuid() == 0, "root can write anywhere")
    def test_reports_a_git_folder_the_admin_cannot_write_to(self):
        (self.mount / ".git").chmod(0o555)
        self.addCleanup((self.mount / ".git").chmod, 0o755)
        self.only_failure("inside the share's .git")

    # Intent: the brief, "Verify checks it": the program, the phone key's line, the service's
    # result and that the keyring is open.
    def phone_line(self, key=PHONE):
        return f'restrict,command="{self.unlock}" {key} phone-unlock'

    def phone_failures(self, keys, variables=None):
        self.keys.write_text(keys)
        self.profile.write_text("personal\n")
        return self.failing(self.run_play({"devtools_enabled": True, **(variables or {})}))

    def test_passes_with_the_phone_key_restricted(self):
        keys = f"{KEY}\n{self.phone_line()}\n"
        self.assertEqual(self.phone_failures(keys, {"phone_unlock_key": PHONE}), [])

    # Intent: verify reports an unset phone key on its own passing line.
    def test_reports_no_phone_key_without_failing(self):
        self.keys.write_text(f"{KEY}\n# the key for the old phone\n{SECOND_KEY}\n")
        self.profile.write_text("personal\n")
        result = self.run_play({"devtools_enabled": True})
        phone_lines = [line for line in self.lines(result) if "firstmate-vm/phone-unlock-key" in line]
        self.assertEqual(phone_lines, [
            "PASS - no phone key is set in 1Password (firstmate-vm/phone-unlock-key), "
            "and no previously deployed phone key remains on the guest"
        ])
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)

    # Intent: a failed authorized_keys read cannot establish phone key absence.
    def test_cannot_check_the_phone_key_without_authorized_keys(self):
        self.keys.unlink()
        self.profile.write_text("personal\n")
        result = self.run_play()
        phone_lines = [line for line in self.lines(result) if "firstmate-vm/phone-unlock-key" in line]
        self.assertEqual(phone_lines, [
            "FAIL - could not read authorized_keys to check the phone key (firstmate-vm/phone-unlock-key)"
        ])
        self.assertNotEqual(result.returncode, 0)

    def test_reports_a_phone_key_line_that_is_missing_wrong_or_left_behind(self):
        cases = {
            "missing": (f"{KEY}\n", PHONE),
            "unrestricted": (f"{KEY}\n{PHONE} phone-unlock\n", PHONE),
            "also unrestricted": (f"{KEY}\n{self.phone_line()}\n{PHONE}\n", PHONE),
            "another key": (f"{KEY}\n{self.phone_line()}\n{self.phone_line('ssh-ed25519 AAAAold')}\n", PHONE),
            "left behind": (f"{KEY}\n \t{self.phone_line()}\n", None),
        }
        for name, (keys, phone) in cases.items():
            with self.subTest(name):
                failing = self.phone_failures(keys, {"phone_unlock_key": phone} if phone else None)
                self.assertEqual(len(failing), 1, failing)
                self.assertIn("phone's key may only run" if phone else "no phone key is set", failing[0])

    def test_reports_a_locked_keyring(self):
        self.answers["unlock-keyring"] = {"stdout": "Still locked: no password arrived.\n", "rc": 1}
        self.only_failure("the Default keyring is open")

    def test_reports_a_keyring_service_that_failed_or_never_ran_at_this_start(self):
        for stdout in ("Result=exit-code\nExecMainStartTimestampMonotonic=8123456\n",
                       "Result=success\nExecMainStartTimestampMonotonic=0\n"):
            with self.subTest(stdout.splitlines()):
                self.answers["systemctl --user show firstmate-keyring.service"] = {"stdout": stdout}
                self.only_failure("opened the keyring at this start")

    def test_reports_an_outdated_unlock_program(self):
        self.unlock_source.write_text("#!/bin/sh\n# a newer program\n")
        self.only_failure("is installed, current and runnable")

    def test_reports_a_missing_python_gi(self):
        self.answers["dpkg-query --show --showformat=${Status} python3-gi"] = {"stdout": "", "rc": 1}
        self.only_failure("is installed, current and runnable")

    def test_reports_a_keyring_service_that_is_not_enabled_or_outdated(self):
        self.keyring_link.unlink()
        self.only_failure("firstmate-keyring.service is installed, current and enabled")
        self.keyring_link.symlink_to(self.keyring_unit)
        self.keyring_unit.write_text("[Service]\n")
        self.only_failure("firstmate-keyring.service is installed, current and enabled")

    def test_does_not_need_the_admin_password(self):
        result = self.run_play()
        self.assertNotIn("admin_password", result.stdout + result.stderr)


def load_tests(loader, tests, pattern):
    return parallel_suite.ParallelSuite(tests)


if __name__ == "__main__":
    unittest.main()
