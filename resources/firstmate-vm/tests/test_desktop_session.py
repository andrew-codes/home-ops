"""Tests of what lets a console login and an RDP login of one user work together.

Two parts, both without a guest:

* The Xsession.d hook (src/deployment/files/19firstmate-private-session-bus) runs under
  `sh` against stand-in `dbus-send` and `dbus-launch`, so the test checks its decision:
  a second desktop session gets a private bus, the first one and every unusual case keep
  what Xsession would have done.
* src/deployment/tasks/desktop-session.yml (the hook, the keyring lines in the xrdp PAM
  stack, the keyboard xrdp assumes) runs through `ansible-playbook` against copies of the
  stock Ubuntu 24.04 files in tests/fixtures. The second run must change nothing.

Needs `ansible-playbook` for the second part (skipped without it). Run with
`python3 -m unittest discover -s tests` from resources/firstmate-vm.
"""

import grp
import json
import os
import pathlib
import pwd
import re
import shutil
import socket
import subprocess
import sys
import tempfile
import unittest

import leftovers

leftovers.begin()

APP = pathlib.Path(__file__).resolve().parent.parent
DEPLOYMENT = APP / "src" / "deployment"
HOOK_NAME = "19firstmate-private-session-bus"
HOOK = DEPLOYMENT / "files" / HOOK_NAME
TASKS = DEPLOYMENT / "tasks" / "desktop-session.yml"
FIXTURES = APP / "tests" / "fixtures"
ANSIBLE = shutil.which("ansible-playbook")
PRIVATE_BUS = "unix:abstract=/tmp/dbus-private,guid=0123"

DBUS_SEND = """#!/bin/sh
echo "$@" >> "$STUB_LOG"
[ "${STUB_SEND_FAILS:-}" = 1 ] && exit 1
if [ "${STUB_OWNED:-}" = 1 ]; then echo "method return time=1 sender=:1.1 -> destination=:1.2 serial=3 reply_serial=2"; echo "   boolean true"; else echo "   boolean false"; fi
"""
LOGINCTL = """#!/bin/sh
echo "loginctl $@" >> "$STUB_LOG"
[ "${STUB_LOGINCTL_FAILS:-}" = 1 ] && exit 1
echo "${STUB_SERVICE:-}"
"""
DBUS_LAUNCH = f"""#!/bin/sh
echo "dbus-launch $@" >> "$STUB_LOG"
[ "${{STUB_LAUNCH_FAILS:-}}" = 1 ] && exit 1
echo "DBUS_SESSION_BUS_ADDRESS='{PRIVATE_BUS}';"
echo "export DBUS_SESSION_BUS_ADDRESS;"
"""


def shells():
    found = [shutil.which(name) for name in ("sh", "dash")]
    return sorted({path for path in found if path})


class SessionBusHookTests(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.TemporaryDirectory()
        self.addCleanup(self.dir.cleanup)
        self.root = pathlib.Path(self.dir.name)
        bin_dir = self.root / "bin"
        bin_dir.mkdir()
        for name, text in (("dbus-send", DBUS_SEND), ("dbus-launch", DBUS_LAUNCH), ("loginctl", LOGINCTL)):
            (bin_dir / name).write_text(text)
            (bin_dir / name).chmod(0o755)
        # A real unix socket, because the hook tests for one with `[ -S ]`. The path stays
        # short: unix socket paths are limited to about a hundred characters.
        self.runtime = pathlib.Path(tempfile.mkdtemp(prefix="fm"))
        self.addCleanup(shutil.rmtree, self.runtime, True)
        self.sock = socket.socket(socket.AF_UNIX)
        self.addCleanup(self.sock.close)
        self.sock.bind(str(self.runtime / "bus"))
        self.log = self.root / "calls.log"
        self.log.write_text("")
        self.bin_dir = bin_dir

    def source(self, shell=None, **env):
        """Source the hook the way /etc/X11/Xsession does and report the resulting bus."""
        base = {
            "PATH": f"{self.bin_dir}:/usr/bin:/bin",
            "XDG_RUNTIME_DIR": str(self.runtime),
            "STUB_LOG": str(self.log),
        }
        base.update(env)
        script = f'. "{HOOK}"; echo "ADDR=${{DBUS_SESSION_BUS_ADDRESS:-}}"; echo "LEFT=${{firstmate_private_bus:-}}"'
        result = subprocess.run(
            [shell or "sh", "-c", script], env=base, capture_output=True, text=True, stdin=subprocess.DEVNULL)
        self.assertEqual(result.returncode, 0, result.stderr)
        address = re.search(r"^ADDR=(.*)$", result.stdout, re.M).group(1)
        left = re.search(r"^LEFT=(.*)$", result.stdout, re.M).group(1)
        self.assertEqual(left, "", "the hook leaks a variable into the session")
        return address, result.stderr

    def calls(self):
        return self.log.read_text().splitlines()

    def test_the_name_sorts_before_the_snippet_that_picks_the_shared_bus_and_run_parts_accepts_it(self):
        self.assertLess(HOOK_NAME, "20dbus_xdg-runtime")
        self.assertRegex(HOOK_NAME, r"^[A-Za-z0-9_-]+$")

    def test_is_valid_posix_shell(self):
        for shell in shells():
            result = subprocess.run([shell, "-n", str(HOOK)], capture_output=True, text=True, stdin=subprocess.DEVNULL)
            self.assertEqual(result.returncode, 0, f"{shell}: {result.stderr}")

    def test_a_second_session_gets_a_private_bus_when_the_shared_bus_has_a_session_manager(self):
        for shell in shells():
            self.log.write_text("")
            address, stderr = self.source(shell, STUB_OWNED="1")
            self.assertEqual(address, PRIVATE_BUS, shell)
            self.assertIn("private bus", stderr)
            self.assertTrue(any("--exit-with-session" in call for call in self.calls()), self.calls())

    def test_it_asks_the_shared_bus_about_xfces_session_manager_name(self):
        self.source(STUB_OWNED="1")
        ask = self.calls()[0]
        self.assertIn(f"--bus=unix:path={self.runtime}/bus", ask)
        self.assertIn("org.freedesktop.DBus.NameHasOwner", ask)
        self.assertIn("string:org.xfce.SessionManager", ask)

    def test_the_first_session_keeps_what_xsession_would_do(self):
        address, stderr = self.source(STUB_OWNED="0")
        self.assertEqual(address, "")
        self.assertEqual(stderr, "")
        self.assertFalse(any(call.startswith("dbus-launch") for call in self.calls()))

    def test_a_bus_chosen_before_the_hook_is_left_alone(self):
        address, _ = self.source(STUB_OWNED="1", DBUS_SESSION_BUS_ADDRESS="unix:path=/somewhere/else")
        self.assertEqual(address, "unix:path=/somewhere/else")
        self.assertEqual(self.calls(), [])

    def test_no_shared_bus_socket_means_nothing_to_collide_with(self):
        (self.runtime / "bus").unlink()
        address, _ = self.source(STUB_OWNED="1")
        self.assertEqual(address, "")
        self.assertEqual(self.calls(), [])

    def test_no_runtime_directory_means_nothing_to_do(self):
        env = {"PATH": f"{self.bin_dir}:/usr/bin:/bin", "STUB_LOG": str(self.log)}
        result = subprocess.run(
            ["sh", "-c", f'. "{HOOK}"; echo "ADDR=${{DBUS_SESSION_BUS_ADDRESS:-}}"'],
            env=env,
            capture_output=True,
            text=True, stdin=subprocess.DEVNULL)
        self.assertEqual(result.stdout.strip(), "ADDR=")
        self.assertEqual(self.calls(), [])

    def test_fails_open_when_dbus_send_fails(self):
        address, _ = self.source(STUB_OWNED="1", STUB_SEND_FAILS="1")
        self.assertEqual(address, "")

    def test_fails_open_when_dbus_send_is_missing(self):
        (self.bin_dir / "dbus-send").unlink()
        address, _ = self.source(STUB_OWNED="1")
        self.assertEqual(address, "")

    def test_fails_open_when_dbus_launch_fails_and_says_nothing_misleading(self):
        address, stderr = self.source(STUB_OWNED="1", STUB_LAUNCH_FAILS="1")
        self.assertEqual(address, "")
        self.assertNotIn("private bus", stderr)

    def test_the_automatic_console_login_gets_a_private_bus_even_when_the_shared_bus_is_free(self):
        # HOO-6 desktops=rdp-keeps-bus: the boot login must not take the shared bus and its
        # keyring from the daily RDP login.
        for shell in shells():
            self.log.write_text("")
            address, stderr = self.source(
                shell, STUB_OWNED="0", STUB_SERVICE="lightdm-autologin", XDG_SESSION_ID="c1"
            )
            self.assertEqual(address, PRIVATE_BUS, shell)
            self.assertIn("automatic console login", stderr)
            self.assertIn("loginctl show-session c1 -p Service --value", self.calls())

    def test_the_automatic_login_gets_a_private_bus_without_a_shared_bus_socket(self):
        (self.runtime / "bus").unlink()
        address, _ = self.source(STUB_SERVICE="lightdm-autologin", XDG_SESSION_ID="c1")
        self.assertEqual(address, PRIVATE_BUS)

    def test_a_manual_console_login_and_an_rdp_login_keep_the_shared_bus_while_it_is_free(self):
        for service in ("lightdm", "xrdp-sesman", ""):
            address, stderr = self.source(STUB_OWNED="0", STUB_SERVICE=service, XDG_SESSION_ID="c2")
            self.assertEqual((address, stderr), ("", ""), service)

    def test_a_bus_chosen_before_the_hook_is_left_alone_even_for_the_automatic_login(self):
        address, _ = self.source(
            STUB_SERVICE="lightdm-autologin", XDG_SESSION_ID="c1", DBUS_SESSION_BUS_ADDRESS="unix:path=/x"
        )
        self.assertEqual(address, "unix:path=/x")

    def test_fails_open_when_loginctl_fails_for_the_automatic_login(self):
        address, _ = self.source(STUB_OWNED="0", STUB_LOGINCTL_FAILS="1", XDG_SESSION_ID="c1")
        self.assertEqual(address, "")

    def test_without_a_session_id_loginctl_is_not_asked(self):
        self.source(STUB_OWNED="0", STUB_SERVICE="lightdm-autologin")
        self.assertFalse(any(call.startswith("loginctl") for call in self.calls()))

    def test_inherited_shared_bus_address_is_treated_as_unset_and_other_addresses_are_kept(self):
        # pam_systemd can set the shared bus address before the hook runs (linger starts the
        # user manager at boot). The automatic login must still get a private bus.
        shared = f"unix:path={self.runtime}/bus"
        for inherited in (shared, shared + ",guid=abc"):
            address, _ = self.source(
                STUB_OWNED="0", STUB_SERVICE="lightdm-autologin", XDG_SESSION_ID="c1", DBUS_SESSION_BUS_ADDRESS=inherited
            )
            self.assertEqual(address, PRIVATE_BUS, inherited)
        address, _ = self.source(
            STUB_OWNED="1", STUB_SERVICE="xrdp-sesman", XDG_SESSION_ID="c2", DBUS_SESSION_BUS_ADDRESS=shared
        )
        self.assertEqual(address, PRIVATE_BUS)
        address, _ = self.source(
            STUB_OWNED="0", STUB_SERVICE="xrdp-sesman", XDG_SESSION_ID="c2", DBUS_SESSION_BUS_ADDRESS=shared
        )
        self.assertEqual(address, shared)

    def test_hook_decision_table_for_session_kind_inherited_address_and_reported_ownership(self):
        # The hook's decision for every combination of what it reads: the session's loginctl
        # Service, the address it inherited ("-" unset, "shared", "other") and whether the shared
        # bus reports a session manager. The expectations are typed, not computed. This checks the
        # hook's decisions only, not that real sessions never share a bus.
        P, K = "private", "keeps"
        table = {
            # service, inherited, owned: decision
            ("lightdm-autologin", "-", "0"): P, ("lightdm-autologin", "-", "1"): P,
            ("lightdm-autologin", "shared", "0"): P, ("lightdm-autologin", "shared", "1"): P,
            ("lightdm-autologin", "other", "0"): K, ("lightdm-autologin", "other", "1"): K,
            ("lightdm", "-", "0"): K, ("lightdm", "-", "1"): P,
            ("lightdm", "shared", "0"): K, ("lightdm", "shared", "1"): P,
            ("lightdm", "other", "0"): K, ("lightdm", "other", "1"): K,
            ("xrdp-sesman", "-", "0"): K, ("xrdp-sesman", "-", "1"): P,
            ("xrdp-sesman", "shared", "0"): K, ("xrdp-sesman", "shared", "1"): P,
            ("xrdp-sesman", "other", "0"): K, ("xrdp-sesman", "other", "1"): K,
        }
        addresses = {"-": "", "shared": f"unix:path={self.runtime}/bus", "other": "unix:path=/elsewhere/bus"}
        for (service, inherited, owned), decision in table.items():
            env = {"STUB_OWNED": owned, "STUB_SERVICE": service, "XDG_SESSION_ID": "c1"}
            if addresses[inherited]:
                env["DBUS_SESSION_BUS_ADDRESS"] = addresses[inherited]
            address, _ = self.source(**env)
            expected = PRIVATE_BUS if decision == P else addresses[inherited]
            self.assertEqual(address, expected, (service, inherited, owned))

    def test_never_stops_the_xsession_when_a_command_fails(self):
        # Xsession sources its snippets with `set +e`, but be safe under `set -e` too.
        script = f'set -e; . "{HOOK}"; echo done'
        env = {
            "PATH": f"{self.bin_dir}:/usr/bin:/bin",
            "XDG_RUNTIME_DIR": str(self.runtime),
            "STUB_LOG": str(self.log),
            "STUB_SEND_FAILS": "1",
        }
        result = subprocess.run(["sh", "-c", script], env=env, capture_output=True, text=True, stdin=subprocess.DEVNULL)
        self.assertEqual(result.stdout.strip(), "done", result.stderr)


PLAY = """---
- hosts: localhost
  gather_facts: false
  vars_files:
    - "{deployment}/vars/main.yml"
  tasks:
    - ansible.builtin.import_tasks: "{deployment}/tasks/desktop-session.yml"
  handlers:
    - name: Restart xrdp
      ansible.builtin.debug:
        msg: xrdp would restart
"""


@unittest.skipUnless(ANSIBLE, "ansible-playbook is not installed")
class DesktopSessionTaskTests(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.TemporaryDirectory()
        self.addCleanup(self.dir.cleanup)
        self.root = pathlib.Path(self.dir.name)
        # `copy src:` looks in files/ next to the playbook, so the test play lives in a copy of it.
        self.play_dir = self.root / "play"
        self.play_dir.mkdir()
        shutil.copytree(DEPLOYMENT / "files", self.play_dir / "files")
        (self.play_dir / "play.yml").write_text(PLAY.format(deployment=DEPLOYMENT))
        self.hook = self.root / "Xsession.d" / HOOK_NAME
        self.hook.parent.mkdir()
        self.pam = self.root / "xrdp-sesman"
        self.pam.write_text((FIXTURES / "xrdp-sesman.ubuntu-24.04").read_text())
        self.ini = self.root / "xrdp.ini"
        self.ini.write_text((FIXTURES / "xrdp.ini.ubuntu-24.04").read_text())
        self.env = dict(
            os.environ,
            ANSIBLE_LOCAL_TEMP=str(self.root / "tmp"),
            ANSIBLE_HOME=str(self.root / "home"),
            ANSIBLE_NOCOLOR="1",
            ANSIBLE_LOCALHOST_WARNING="False",
            ANSIBLE_INVENTORY_UNPARSED_WARNING="False",
        )

    def run_tasks(self):
        extra = self.root / "vars.json"
        extra.write_text(
            json.dumps(
                {
                    "ansible_python_interpreter": sys.executable,
                    "ansible_connection": "local",
                    "ansible_become": False,
                    "system_file_owner": pwd.getpwuid(os.getuid()).pw_name,
                    "system_file_group": grp.getgrgid(os.getgid()).gr_name,
                    "xsession_hook_file": str(self.hook),
                    "xrdp_pam_file": str(self.pam),
                    "xrdp_ini_file": str(self.ini),
                }
            )
        )
        result = subprocess.run(
            [ANSIBLE, "--inventory", "localhost,", "--extra-vars", f"@{extra}", str(self.play_dir / "play.yml")],
            env=self.env,
            capture_output=True,
            text=True, stdin=subprocess.DEVNULL)
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        recap = re.search(r"ok=(\d+)\s+changed=(\d+)", result.stdout)
        return int(recap.group(2)), result.stdout

    def lines(self, path):
        return [line.strip() for line in path.read_text().splitlines()]

    def test_the_first_run_changes_the_files_and_the_second_changes_nothing(self):
        first, _ = self.run_tasks()
        self.assertGreater(first, 0)
        snapshot = (self.hook.read_text(), self.pam.read_text(), self.ini.read_text())
        second, out = self.run_tasks()
        self.assertEqual(second, 0, out)
        self.assertEqual((self.hook.read_text(), self.pam.read_text(), self.ini.read_text()), snapshot)

    def test_installs_the_hook_exactly(self):
        self.run_tasks()
        self.assertEqual(self.hook.read_text(), HOOK.read_text())

    def test_puts_the_keyring_lines_where_lightdms_pam_file_has_them(self):
        self.run_tasks()
        lines = self.lines(self.pam)
        auth = lines.index("-auth optional pam_gnome_keyring.so")
        session = lines.index("-session optional pam_gnome_keyring.so auto_start")
        self.assertEqual(lines[auth - 1], "@include common-auth")
        self.assertEqual(lines[session - 1], "@include common-session")
        self.assertEqual(lines.count("-auth optional pam_gnome_keyring.so"), 1)
        # Everything the package ships is still there, in order.
        stock = [line for line in lines if "gnome_keyring" not in line]
        self.assertEqual(stock, self.lines(FIXTURES / "xrdp-sesman.ubuntu-24.04"))

    def test_rewrites_keyring_lines_somebody_added_in_another_form_instead_of_doubling_them(self):
        self.pam.write_text(
            self.pam.read_text().replace(
                "@include common-auth\n",
                "@include common-auth\nauth    optional    pam_gnome_keyring.so\n",
            ).replace(
                "@include common-session\n",
                "@include common-session\nsession optional pam_gnome_keyring.so\n",
            )
        )
        self.run_tasks()
        text = self.pam.read_text()
        self.assertEqual(text.count("pam_gnome_keyring.so"), 2, text)
        self.assertIn("-session optional pam_gnome_keyring.so auto_start", text)

    def test_pins_the_keyboard_inside_the_globals_section(self):
        self.run_tasks()
        lines = self.lines(self.ini)
        wanted = [
            "xrdp.override_keyboard_type=0x04",
            "xrdp.override_keyboard_subtype=0x01",
            "xrdp.override_keylayout=0x00000409",
        ]
        for line in wanted:
            self.assertEqual(lines.count(line), 1, line)
        first_section_after_globals = next(i for i, line in enumerate(lines[1:], 1) if line.startswith("["))
        for line in wanted:
            self.assertLess(lines.index(line), first_section_after_globals, line)
        # The commented examples are replaced, not left next to the live lines.
        self.assertNotIn("#xrdp.override_keylayout=0x00000409", lines)

    def test_keeps_the_rest_of_xrdp_ini_as_it_was(self):
        self.run_tasks()
        stock = self.lines(FIXTURES / "xrdp.ini.ubuntu-24.04")
        remaining = [line for line in self.lines(self.ini) if not line.startswith("xrdp.override_")]
        self.assertEqual(remaining, [line for line in stock if not line.startswith("#xrdp.override_")])

    def test_restarts_xrdp_only_when_the_keyboard_settings_changed(self):
        _, first = self.run_tasks()
        self.assertIn("xrdp would restart", first)
        _, second = self.run_tasks()
        self.assertNotIn("xrdp would restart", second)

    def test_repairs_a_different_keyboard_someone_set(self):
        self.ini.write_text(
            self.ini.read_text().replace("#xrdp.override_keyboard_subtype=0x01", "xrdp.override_keyboard_subtype=0x03")
        )
        self.run_tasks()
        self.assertEqual(self.lines(self.ini).count("xrdp.override_keyboard_subtype=0x01"), 1)
        self.assertNotIn("xrdp.override_keyboard_subtype=0x03", self.lines(self.ini))

    def test_the_pinned_layout_id_names_the_login_screen_key_table_xrdp_ships(self):
        # verify looks for /etc/xrdp/km-<layout id as 8 hex digits>.ini; xrdp 0.9.24's package
        # ships km-00000409.ini (US) next to the default_rdp_layouts entry for 0x00000409.
        text = (DEPLOYMENT / "vars" / "main.yml").read_text()
        layout = re.search(r'(?m)^xrdp_keyboard_layout: "(0x[0-9A-Fa-f]{8})"$', text).group(1)
        self.assertEqual("km-%08x.ini" % int(layout, 16), "km-00000409.ini")
        self.assertIn(f"rdp_layout_us={layout}", (FIXTURES / "xrdp_keyboard.ini.ubuntu-24.04").read_text())


class StaticChecks(unittest.TestCase):
    def test_nothing_makes_xrdp_kill_a_disconnected_session(self):
        # A disconnect must not end work running in the desktop (agents, Infinitary).
        for path in list((DEPLOYMENT).rglob("*.yml")) + [HOOK]:
            text = path.read_text()
            self.assertNotRegex(text, r"(?i)KillDisconnected\s*=\s*(true|1|yes)", str(path))

    def test_the_hook_never_kills_or_ends_a_session(self):
        text = HOOK.read_text()
        for word in ("terminate", "kill-session", "pkill", "kill ", "exit "):
            self.assertNotIn(word, text)


if __name__ == "__main__":
    unittest.main()
