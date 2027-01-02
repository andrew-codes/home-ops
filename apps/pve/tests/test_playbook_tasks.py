"""Runs the pve task files with ansible-playbook against stand-in Proxmox commands.

`pveversion`, `pvesh` and `pvesm` are stand-ins on PATH: they record every call and
print the answer a test gave them, so the real task files run on localhost with no
Proxmox host. The tests check which commands the tasks issue, that a second run on
an already configured host changes nothing, and that no secret reaches the output.
Needs `ansible-playbook`. Run with `python3 -m unittest
discover -s tests` from apps/pve.

The GPU passthrough pre-check and verification run on a fake sysfs tree and stand-in
`lspci` and `proxmox-boot-tool` (they only read). Not covered, because they write to
/etc or need systemd and need a real host: the repositories, ssh, network, the changing
half of gpu-passthrough and the NUT client's package and nut.conf (its upsmon.conf task
runs, from --start-at-task). Their decisions are
tested in test_pve_host.py and test_pve_host_network.py; the tasks themselves are
syntax-checked by `nx run pve:lint`.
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
import threading
import time
import unittest

from fake_storage_sysfs import FakeHost, guard_module
from fake_sysfs import FakeSysfs
import leftovers
from needs_ansible import needs_ansible
from test_pve_storage_nic import ADDRESSES, ROUTE, FakeNet

leftovers.begin()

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
for other, changed in answer.get("after", {{}}).items():
    answers[other] = changed
json.dump(answers, open(os.environ["STUB_ANSWERS"], "w"))
sys.stdout.write(answer.get("stdout", ""))
sys.stderr.write(answer.get("stderr", ""))
sys.exit(answer.get("rc", 0))
"""

SECRET = "s3cret pass'word"
NOTIFY_EMAIL = "backup-alerts@example.com"

# Stand-in interpreter. Without pipelining, Ansible writes a module and its arguments to
# a temporary file, copies it to the host and runs `python <file>` there; this keeps a
# copy of each such file. A pipelined module comes on standard input and leaves none.
INTERPRETER = f"""#!{sys.executable}
import os, shutil, sys
if len(sys.argv) > 1 and os.path.isfile(sys.argv[1]):
    staged = os.environ["STAGED_MODULES"]
    shutil.copy(sys.argv[1], os.path.join(staged, f"{{len(os.listdir(staged)):03d}}-{{os.path.basename(sys.argv[1])}}"))
os.execv(sys.executable, [sys.executable, *sys.argv[1:]])
"""


@needs_ansible
class PlaybookTaskTests(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.TemporaryDirectory()
        self.addCleanup(self.dir.cleanup)
        self.root = pathlib.Path(self.dir.name)
        bin_dir = self.root / "bin"
        bin_dir.mkdir()
        for command in ("pveversion", "pvesh", "pvesm", "ifreload", "lspci", "proxmox-boot-tool",
                        "reboot", "shutdown", "systemctl", "poweroff", "apparmor_parser", "ethtool"):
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
            # The wrapper play is not beside the deploy play and its library link.
            ANSIBLE_LIBRARY=str(DEPLOY / "library"),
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

    def run_tasks(self, task_file, variables=None, inventory=None, start_at=None):
        """Run a task file on localhost, or on the hosts of `inventory` (INI lines), from
        the task named `start_at` when given.

        A host from `inventory` runs its tasks locally (ansible_connection=local) but
        keeps its own name and variables, like pve-next does in the real play.
        """
        playbook = self.root / "play.yml"
        # As in src/deploy, the files and templates the tasks ship sit in `files` and
        # `templates` directories next to the playbook.
        for shipped in ("files", "templates"):
            if not (self.root / shipped).exists():
                (self.root / shipped).symlink_to(DEPLOY / shipped)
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
            [ANSIBLE, *inventory_args, "-e", f"@{extra}",
             *(["--start-at-task", start_at] if start_at else []), str(playbook)],
            env=self.env,
            capture_output=True,
            text=True,
            cwd=str(self.root),
            stdin=subprocess.DEVNULL,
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

    # Intent: HOO-529 part multi-node-deploy. A node other than pve-next is deployed by the
    # host name in its 1Password item, and the play stops when the host at the address has another.
    def test_version_accepts_the_node_whose_name_it_was_given(self):
        self.answer("pveversion", "pve-manager/9.3.1/abc (running kernel: 7.0.6-2-pve)\n")
        result = self.run_tasks("version.yml", {"pve_node_name": "node-b", "ansible_facts": {"hostname": "node-b"}})
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)

    def test_version_stops_on_a_host_that_is_not_the_node_it_was_given(self):
        self.answer("pveversion", "pve-manager/9.3.1/abc (running kernel: 7.0.6-2-pve)\n")
        result = self.run_tasks("version.yml", {"pve_node_name": "node-b", "ansible_facts": {"hostname": "pve-next"}})
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('is named "pve-next", not "node-b"', result.stdout)

    def test_version_names_the_node_it_refuses_on_an_old_series(self):
        self.answer("pveversion", "pve-manager/8.3.4/abc (running kernel: 6.8.12-8-pve)\n")
        result = self.run_tasks("version.yml", {"pve_node_name": "node-b", "ansible_facts": {"hostname": "node-b"}})
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('node-b reports "pve-manager/8.3.4', result.stdout)

    # network.yml and interfaces.j2 on a node the installer left with a fixed address.
    # Intent (review of HOO-529 part multi-node-deploy): the installer writes the management
    # bridge with a fixed address even when DHCP prefilled its fields, and the first deploy
    # moves it to DHCP, keeping the physical port. The address then stays only with the router's
    # reservation, which the README makes a step before the first deploy.
    INSTALLER_INTERFACES = (
        "auto lo\niface lo inet loopback\n\niface nic0 inet manual\n\n"
        "auto vmbr0\niface vmbr0 inet static\n\taddress 192.0.2.10/24\n\tgateway 192.0.2.1\n"
        "\tbridge-ports nic0\n\tbridge-stp off\n\tbridge-fd 0\n\nsource /etc/network/interfaces.d/*\n"
    )

    def test_a_node_installed_with_a_fixed_address_is_written_back_on_dhcp_keeping_its_port(self):
        text = (DEPLOY / "tasks" / "network.yml").read_text()
        lookup = re.search(r"(?ms)^- name: Capture the bridge's current bridge-ports.*?shell: \|\n(.*?)^  args:", text).group(1)
        installed = self.root / "installer-interfaces"
        installed.write_text(self.INSTALLER_INTERFACES)
        script = lookup.replace("{{ primary_bridge }}", "vmbr0").replace("/etc/network/interfaces", str(installed))
        ports = subprocess.run(["bash", "-c", script], capture_output=True, text=True, check=True).stdout
        out = self.root / "interfaces.out"
        tasks = self.root / "render.yml"
        tasks.write_text(f"- ansible.builtin.template:\n    src: interfaces.j2\n    dest: {out}\n")
        result = self.run_tasks(str(tasks), {
            "primary_bridge": "vmbr0", "bridge_ports_lookup": {"stdout": ports},
            "dns_servers": ["1.1.1.1", "8.8.8.8"], "search_domain": "example.test", "ansible_managed": "Ansible managed",
        })
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        rendered = out.read_text()
        self.assertIn("auto vmbr0\niface vmbr0 inet dhcp\n    bridge-ports nic0\n", rendered)
        self.assertNotIn("inet static", rendered)
        self.assertNotIn("192.0.2.10", rendered)

    # storage-bridge.yml and storage-verify.yml, with k8s-main's tap on vmbr1.
    # Intent: HOO-679 part storage-move-tooling - the playbook judges vmbr1 by its physical
    # ports, so storage can move from nic1 to nic2 while k8s-main runs.
    def storage_host(self, physical):
        fake = FakeNet(self.root / "fake")
        fake.storage_case(physical, ["tap120144i1"])
        for command in ("ip", "ifup"):
            stub = self.root / "bin" / command
            stub.write_text(STUB)
            stub.chmod(0o755)
        self.answer("ip -j addr show", json.dumps(ADDRESSES))
        self.answer("ip -j route show default", json.dumps(ROUTE))
        return {
            "pve_sys_net": str(fake.net),
            "pve_interfaces_files": [str(fake.interfaces)],
            "pve_storage_interfaces_file": str(self.root / "storage-file"),
            "pve_storage_nic": "nic2",
        }

    def test_storage_bridge_reports_vmbr1_up_with_nic2_beside_a_guest_tap(self):
        variables = self.storage_host(["nic2"])

        result = self.run_tasks("storage-bridge.yml", variables)

        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertIn("vmbr1: up with nic2", result.stdout)

    def test_storage_bridge_refuses_with_the_physical_port_rule_when_nic1_is_still_in_vmbr1(self):
        variables = self.storage_host(["nic1"])

        result = self.run_tasks("storage-bridge.yml", {**variables, "pve_storage_apply": True})

        self.assertNotEqual(result.returncode, 0)
        self.assertIn("already has another physical port (guest ports do not count)", result.stdout)

    def test_storage_probe_shows_the_physical_ports_and_the_guest_ports_apart(self):
        variables = self.storage_host(["nic2"])

        result = self.run_tasks("storage-probe.yml", variables)

        self.assertIn("vmbr1: physical ports nic2, other ports (guests, not counted) tap120144i1", result.stdout)
        self.assertRegex(result.stdout, r"nic2: [^,\"]+, chip 0x8086:0x125c")

    # storage-guard-report.yml, the last step of storage-guard.yml

    def guard_report(self, power_on=False, timer="active", power_unreadable=False, script=None, extra=None):
        root = self.root
        host = FakeHost(root / "guard")
        state_dir = str(root / "guard-state")
        guard = guard_module.Guard(host, "nic1", "vmbr1", state_dir)
        guard.say = lambda message: None
        guard.cycle()
        if power_on:
            (host.port / "link" / "l1_aspm").write_text("1\n")
        if power_unreadable:
            os.unlink(str(host.chip_dir / "power" / "control"))
        self.answer("systemctl is-active storage-guard.timer", timer + "\n")
        self.answer("ethtool -i nic1", "driver: igc\nversion: 6.14.11-2-pve\nfirmware-version: 2.17, 0x80000308\nbus-info: 0000:04:00.0\n")
        return self.run_tasks("storage-guard-report.yml", {
            "pve_storage_nic": "nic1",
            "storage_guard_script": script or str(DEPLOY / "files" / "storage-guard.py"),
            "storage_guard_state_dir": state_dir,
            "storage_guard_sys_root": str(host.sys_dir),
            **(extra or {}),
        })

    def test_storage_guard_report_says_the_guard_runs_and_power_saving_is_off(self):
        result = self.guard_report()
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertIn("Storage guard: RUNNING", result.stdout)
        self.assertIn("Power saving of the chip and its parent port: OFF", result.stdout)
        self.assertIn("firmware 2.17, 0x80000308", result.stdout)
        self.assertNotIn("0000:04:00.0", result.stdout)

    def test_storage_guard_report_fails_while_power_saving_is_on(self):
        result = self.guard_report(power_on=True)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("STILL ON for 1 setting(s)", result.stdout)

    def test_storage_guard_report_says_unknown_when_a_power_setting_cannot_be_read(self):
        result = self.guard_report(power_unreadable=True)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("Power saving of the chip and its parent port: UNKNOWN", result.stdout)
        self.assertNotIn("STILL ON for 0", result.stdout)

    def test_storage_guard_report_rejects_a_status_with_mixed_flags(self):
        stale = self.root / "stale-status.py"
        stale.write_text("import json\nprint(json.dumps({'identity_known': True, 'halted': None, 'power_saving_off': True,"
                         " 'power_saving_unknown': False, 'power': [], 'chip': 'all-ones', 'topology': 'match', 'ethtool': {}}))\n")
        result = self.guard_report(script=str(stale))
        self.assertNotEqual(result.returncode, 0, result.stdout)
        self.assertIn("UNKNOWN", result.stdout)
        self.assertNotIn("OFF", result.stdout.split("Power saving")[1].splitlines()[0])

    def test_storage_guard_report_prints_a_verdict_even_when_the_status_command_fails(self):
        result = self.guard_report(script=str(self.root / "missing.py"))
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("Storage guard: NOT RUNNING", result.stdout)
        self.assertIn("Power saving of the chip and its parent port: UNKNOWN", result.stdout)

    def test_storage_guard_report_after_a_failure_prints_without_failing_again(self):
        result = self.guard_report(power_on=True, extra={"storage_guard_report_assert": False})
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertIn("STILL ON for 1 setting(s)", result.stdout)

    def guard_install(self, enabled="disabled", active="inactive", fails_at=None, disable_fails=False,
                      chip_id=("0x8086", "0x125c")):
        """Runs storage-guard.yml against a systemctl stand-in that changes its answers when the play changes the timer.

        fails_at is "first file" (the scratch root cannot hold the install), "service start"
        (the install works and the timer is armed before the first run fails) or None (success).
        The power command and the report run on a fake sysfs tree and a scratch state folder.
        """
        self.installs = getattr(self, "installs", 0) + 1
        run = "install%d" % self.installs
        host = FakeHost(self.root / run / "guard", chip_id=chip_id)
        state_dir = str(self.root / run / "guard-state")
        guard = guard_module.Guard(host, "nic1", "vmbr1", state_dir)
        guard.say = lambda message: None
        guard.cycle()
        scratch = self.root / run / "scratch"
        scratch.parent.mkdir(exist_ok=True)
        if fails_at == "first file":
            scratch.write_text("a file, so nothing can be created below it")
        else:
            (scratch / "etc" / "systemd" / "system").mkdir(parents=True)

        def timer(enabled_now, active_now):
            # A clean host: systemd has no unit file, and its is-enabled answer is an error whose text varies.
            absent = enabled_now == "absent"
            is_enabled = ({"stdout": "", "rc": 1, "stderr": "Failed to get unit file state"} if absent
                          else {"stdout": enabled_now + "\n", "rc": 0 if enabled_now == "enabled" else 1})
            return {"systemctl show --property=LoadState --value storage-guard.timer":
                        {"stdout": ("not-found" if absent else "loaded") + "\n"},
                    "systemctl is-enabled storage-guard.timer": is_enabled,
                    "systemctl is-active storage-guard.timer": {"stdout": active_now + "\n", "rc": 0 if active_now == "active" else 3}}
        for command, answer in timer(enabled, active).items():
            self.answers[command] = answer
        self.answers["systemctl enable --now storage-guard.timer"] = {"after": timer("enabled", "active")}
        self.answers["systemctl disable --now storage-guard.timer"] = (
            {"rc": 1, "stderr": "cannot disable"} if disable_fails else {"after": timer("disabled", "inactive")})
        if fails_at == "service start":
            self.answer("systemctl start storage-guard.service", rc=1, stderr="Job failed")
        self.answer("ethtool -i nic1", "driver: igc\nversion: 6.14.11-2-pve\nfirmware-version: 2.17, 0x80000308\nbus-info: 0000:04:00.0\n")
        self.guard_state_dir = state_dir
        self.guard_host = host
        if fails_at is None:
            (host.chip_dir / "link" / "l1_aspm").write_text("1\n")
        return self.run_tasks("storage-guard.yml", {
            "pve_storage_nic": "nic1",
            "pve_storage_bridge": "vmbr1",
            "observability_host": "metrics.invalid",
            "storage_guard_root": str(scratch),
            "storage_guard_owner": pwd.getpwuid(os.getuid()).pw_name,
            "storage_guard_group": grp.getgrgid(os.getgid()).gr_name,
            "storage_guard_script": str(DEPLOY / "files" / "storage-guard.py"),
            "storage_guard_state_dir": state_dir,
            "storage_guard_sys_root": str(host.sys_dir),
        })

    DISARM = ["systemctl", "disable", "--now", "storage-guard.timer"]

    def test_storage_guard_failure_before_the_timer_is_touched_prints_the_verdict_and_leaves_any_timer(self):
        for enabled, active in (("disabled", "active"), ("disabled", "inactive")):
            with self.subTest(active=active):
                self.calls_file.unlink(missing_ok=True)
                result = self.guard_install(enabled, active, fails_at="first file")
                output = result.stdout + result.stderr
                self.assertNotEqual(result.returncode, 0, output)
                self.assertIn("The deploy FAILED before it finished", output)
                self.assertIn("Storage guard:", output)
                self.assertNotIn(self.DISARM, self.calls())

    def test_storage_guard_refuses_a_port_that_is_not_the_intel_i226v_before_anything_is_written(self):
        result = self.guard_install(chip_id=("0x10ec", "0x8125"))
        output = result.stdout + result.stderr
        self.assertNotEqual(result.returncode, 0, output)
        self.assertIn("is not the Intel I226-V (0x8086:0x125c)", output)
        self.assertFalse(any(call[:2] == ["systemctl", "enable"] or call[:2] == ["systemctl", "start"] for call in self.calls()), output)
        self.assertFalse((self.root / ("install%d" % self.installs) / "scratch" / "usr").exists())

    def test_storage_guard_first_install_that_fails_after_arming_disarms_the_timer_and_the_note_shows_it_stopped(self):
        result = self.guard_install(fails_at="service start")
        output = result.stdout + result.stderr
        self.assertNotEqual(result.returncode, 0, output)
        self.assertIn(self.DISARM, self.calls())
        self.assertIn("systemd now says it is disabled and inactive", output)
        self.assertNotIn("It is still armed", output)

    def test_storage_guard_first_install_on_a_clean_host_that_fails_after_arming_disarms_the_new_timer(self):
        result = self.guard_install("absent", "inactive", fails_at="service start")
        output = result.stdout + result.stderr
        self.assertNotEqual(result.returncode, 0, output)
        self.assertIn(self.DISARM, self.calls())
        self.assertIn("systemd now says it is disabled and inactive", output)
        self.assertNotIn("left the timer alone", output)

    def test_storage_guard_clean_host_install_with_a_failed_disarm_says_the_timer_is_still_armed(self):
        result = self.guard_install("absent", "inactive", fails_at="service start", disable_fails=True)
        output = result.stdout + result.stderr
        self.assertNotEqual(result.returncode, 0, output)
        self.assertIn(self.DISARM, self.calls())
        self.assertIn("It is still armed", output)

    def test_storage_guard_failed_disarm_prints_the_verdict_and_says_the_timer_is_still_armed(self):
        result = self.guard_install(fails_at="service start", disable_fails=True)
        output = result.stdout + result.stderr
        self.assertNotEqual(result.returncode, 0, output)
        self.assertIn(self.DISARM, self.calls())
        self.assertIn("systemd now says it is enabled and active", output)
        self.assertIn("It is still armed", output)
        self.assertIn("The storage guard is not fully in place", output)

    def test_storage_guard_failed_run_leaves_every_timer_it_cannot_show_it_started(self):
        for enabled, active in (("enabled", "active"), ("enabled", "inactive"), ("disabled", "active"),
                                ("enabled-runtime", "inactive"), ("disabled", "activating"), ("", "")):
            with self.subTest(enabled=enabled, active=active):
                self.calls_file.unlink(missing_ok=True)
                result = self.guard_install(enabled, active, fails_at="service start")
                self.assertNotEqual(result.returncode, 0)
                self.assertNotIn(self.DISARM, self.calls())
                self.assertIn("left the timer alone", result.stdout + result.stderr)

    def test_storage_guard_successful_install_runs_the_power_step_on_the_isolated_state_and_sysfs(self):
        result = self.guard_install()
        output = result.stdout + result.stderr
        self.assertEqual(result.returncode, 0, output)
        self.assertNotIn(self.DISARM, self.calls())
        # The play's power step reached the fake sysfs tree, not the real /sys.
        self.assertEqual((self.guard_host.chip_dir / "link" / "l1_aspm").read_text().strip(), "0")
        self.assertIn("Storage guard: RUNNING", output)

    def test_storage_guard_report_fails_when_the_timer_is_not_active(self):
        result = self.guard_report(timer="inactive")
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("Storage guard: NOT RUNNING", result.stdout)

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

    # The password on its way to pvesm

    def test_no_password_is_staged_in_a_file_on_its_way_to_pvesm(self):
        # Plain letters, so it reads the same in every encoding Ansible writes it in.
        password = "StandInPvesmPassword"
        interpreter = self.root / "python"
        interpreter.write_text(INTERPRETER)
        interpreter.chmod(0o755)
        storages = {
            "storage-nas-iso.yml": (
                {**self.iso_vars, "nas_iso_password": password},
                "Name Type Status\nnas-iso cifs active\n",
                {"server": "truenas.example", "share": "isos", "content": "iso,vztmpl"},
            ),
            "storage-pbs.yml": (
                {**self.pbs_vars, "pbs_password": password},
                "Name Type Status\npbs-nas pbs active\n",
                {"server": "pbs.example", "datastore": "main"},
            ),
        }
        for task_file, (variables, listed, config) in storages.items():
            for registered in (False, True):
                with self.subTest(task_file=task_file, registered=registered):
                    staged = self.root / f"staged-{task_file}-{registered}"
                    staged.mkdir()
                    self.env["STAGED_MODULES"] = str(staged)
                    self.answers = {}
                    if registered:
                        self.answer("pvesm status", listed)
                        self.answer("pvesh get", json.dumps(config))
                    else:
                        self.answer("pvesm status", rc=255)
                    result = self.run_tasks(
                        task_file, {**variables, "ansible_python_interpreter": str(interpreter)}
                    )
                    self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
                    (write,) = self.writes()
                    self.assertEqual(write[write.index("--password") + 1], password)
                    modules = sorted(staged.iterdir())
                    # The status check still runs from a file, so the copies are kept.
                    self.assertNotEqual(modules, [])
                    self.assertEqual(
                        [module.name for module in modules if password in module.read_text(errors="replace")],
                        [],
                    )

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
        self.assertIn("DHCP gave pve-next a different address", " ".join(output.split()))
        self.assertIn("pve-next/host 1Password field", " ".join(output.split()))

    def node_answering_later(self, ready):
        """A loopback port held from now on, so no other program can take it, that refuses
        connections until `ready()` is true and then accepts one. Returns the port and an event set
        once a connection was accepted: proof that the play connected after the reload and did not
        just finish before the node was back. The client can finish its handshake before the
        listener thread records the accept, so callers wait on the event, never read it at once."""
        held = socket.socket()
        held.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        held.bind(("127.0.0.1", 0))
        accepted = threading.Event()

        def serve():
            for _ in range(900):
                if ready():
                    break
                time.sleep(0.1)
            time.sleep(3)
            try:
                held.listen(5)
                held.settimeout(20)
                connection, _ = held.accept()
                connection.close()
                accepted.set()
            except OSError:
                pass

        thread = threading.Thread(target=serve)
        self.addCleanup(thread.join)
        self.addCleanup(held.close)
        thread.start()
        return held.getsockname()[1], accepted

    def test_the_shipped_network_task_checks_the_file_reloads_and_waits_for_the_node_to_come_back(self):
        # Intent (review of HOO-529 part multi-node-deploy): the first reload of a node installed with
        # a fixed address runs through the shipped task: the file is written back on DHCP, checked
        # with the parser, reloaded, and the play then waits until the node answers again. The task
        # file is copied with its /etc and /usr/local paths moved under a scratch directory, owners
        # set to the current user, and cut before the step that rewrites /etc/hosts and resolv.conf.
        # A loopback listener that starts after the reload stands in for sshd; no lease or router.
        tasks = self.root / "net"
        (tasks / "etc" / "network").mkdir(parents=True)
        (tasks / "etc" / "dhcp").mkdir(parents=True)
        installed = tasks / "etc" / "network" / "interfaces"
        installed.write_text(self.INSTALLER_INTERFACES)
        user, group = pwd.getpwuid(os.getuid()).pw_name, str(os.getgid())
        text = (DEPLOY / "tasks" / "network.yml").read_text()
        text = text[:text.index("# Runs the same helper the post-up line runs")]
        text = (text.replace("/etc/network/interfaces", str(installed)).replace("/etc/dhcp", str(tasks / "etc" / "dhcp"))
                .replace("/usr/local/lib/pve-host-network", str(tasks / "helper"))
                .replace("owner: root", f"owner: {user}").replace("group: root", f"group: {group}"))
        (tasks / "network.yml").write_text(text)
        for name in ("interfaces-syntax-check.yml", "wait-for-ssh.yml"):
            shutil.copy(DEPLOY / "tasks" / name, tasks / name)
        shutil.copy(DEPLOY / "files" / "pve-host-network.py", tasks / "pve-host-network.py")
        (self.root / "files").symlink_to(DEPLOY / "files")
        reloaded = self.root / "reloaded"
        ifreload = self.root / "bin" / "ifreload"
        ifreload.write_text(
            f"#!/bin/sh\necho \"ifreload $*\" >> {self.root}/ifreload.log\n"
            f'[ "$*" = "--all" ] && touch {reloaded}\nexit 0\n'
        )
        port, accepted = self.node_answering_later(lambda: reloaded.exists())
        result = self.run_tasks(
            str(tasks / "network.yml"),
            {"pve_ssh_port": port, "pve_ssh_wait_timeout": 30, "dns_servers": ["1.1.1.1"], "search_domain": "example.test",
             "ansible_managed": "Ansible managed", "ansible_facts": {"default_ipv4": {"interface": "vmbr0"}}},
            inventory=["127.0.0.1"],
        )
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertEqual((self.root / "ifreload.log").read_text().splitlines(), ["ifreload --all --syntax-check", "ifreload --all"])
        self.assertIn("iface vmbr0 inet dhcp", installed.read_text())
        self.assertIn("bridge-ports nic0", installed.read_text())
        self.assertTrue(accepted.wait(5), "nothing connected to the node after the reload, so the play did not wait for it")

    def test_the_ssh_wait_recovery_names_the_item_of_the_selected_node_not_pve_next(self):
        # Intent (review of HOO-529 part multi-node-deploy): a node that loses its lease at the
        # reload must not send the operator to replace pve-next/host.
        port = self.listen_on_localhost()
        result = self.run_tasks(
            "wait-for-ssh.yml",
            {"pve_ssh_port": port, "pve_ssh_wait_timeout": 2, "pve_node_name": "node-b", "pve_node_item": "pve-node-2",
             "primary_bridge": "vmbr7"},
            inventory=["192.0.2.1"],
        )
        output = " ".join((result.stdout + result.stderr).split())
        self.assertNotEqual(result.returncode, 0, output)
        self.assertIn("pve-node-2/host 1Password field", output)
        self.assertIn("with PVE_NODE=pve-node-2", output)
        self.assertIn("ip -br addr show vmbr7", output)
        self.assertLess(output.index("reservation"), output.index("1Password field"))
        self.assertNotIn("pve-next/host", output)

    def test_the_ssh_wait_reconnects_when_the_node_answers_again_a_little_after_its_reload(self):
        # Intent (review of HOO-529 part multi-node-deploy): after the first reload the node is
        # unreachable for a moment and then answers at the same reserved address. A loopback
        # listener that starts late stands in for sshd coming back; no lease or router is involved.
        started = time.monotonic()
        port, accepted = self.node_answering_later(lambda: time.monotonic() - started > 4)
        result = self.run_tasks(
            "wait-for-ssh.yml",
            {"pve_ssh_port": port, "pve_ssh_wait_timeout": 30},
            inventory=["127.0.0.1"],
        )
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertTrue(accepted.wait(5), "nothing connected to the late listener, so the wait did not wait")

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

    # nut-client.yml

    UPSMON = "Configure upsmon to monitor the TrueNAS NUT server and shut down on FSD/low battery"

    def nut_vars(self, password=SECRET):
        (self.root / "nut").mkdir(exist_ok=True)
        self.answer("systemctl show", "LoadState=loaded\nActiveState=active\nUnitFileState=enabled\n")
        return {
            "nut_config_dir": str(self.root / "nut"),
            "nut_config_owner": pwd.getpwuid(os.getuid()).pw_name,
            "nut_config_group": str(os.getgid()),
            "nut_ups_name": "ups",
            "nut_server_host": "192.0.2.30",
            "nut_server_port": 3493,
            "nut_monitor_username": "monuser",
            "nut_monitor_password": password,
        }

    def restarts(self):
        return [c for c in self.calls() if c[:2] == ["systemctl", "restart"]]

    def test_upsmon_gets_the_monitor_line_only_its_group_can_read_and_restarts_only_on_a_change(self):
        variables = self.nut_vars()
        upsmon = self.root / "nut" / "upsmon.conf"
        result = self.run_tasks("nut-client.yml", variables, start_at=self.UPSMON)
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertEqual(
            upsmon.read_text(),
            f"MONITOR ups@192.0.2.30:3493 1 monuser {SECRET} secondary\n"
            "MINSUPPLIES 1\n"
            'SHUTDOWNCMD "/sbin/shutdown -h +0"\n'
            "POLLFREQ 5\n"
            "POLLFREQALERT 5\n"
            "HOSTSYNC 15\n"
            "DEADTIME 15\n"
            "RBWARNTIME 43200\n"
            "NOCOMMWARNTIME 300\n"
            "FINALDELAY 5\n")
        self.assertEqual(upsmon.stat().st_mode & 0o7777, 0o640)
        self.assertEqual(upsmon.stat().st_gid, os.getgid())
        self.assertEqual(self.restarts(), [["systemctl", "restart", "nut-monitor"]])
        self.assertNotIn(SECRET, result.stdout + result.stderr)

        again = self.run_tasks("nut-client.yml", variables, start_at=self.UPSMON)
        self.assertEqual(again.returncode, 0, again.stdout + again.stderr)
        self.assertEqual(self.restarts(), [])
        self.assertIn("changed=0", again.stdout)

        changed = self.run_tasks("nut-client.yml", self.nut_vars("an0ther-pass"), start_at=self.UPSMON)
        self.assertEqual(changed.returncode, 0, changed.stdout + changed.stderr)
        self.assertIn(" monuser an0ther-pass secondary", upsmon.read_text())
        self.assertEqual(self.restarts(), [["systemctl", "restart", "nut-monitor"]])

    # A deploy killed while Ansible stages a file leaves it on the computer that ran it.
    def test_no_file_ansible_stages_holds_the_nut_monitor_password(self):
        staged = self.root / "staged"
        staged.mkdir()
        self.env["STAGED_FILES"] = str(staged)
        self.env["ANSIBLE_CONNECTION_PLUGINS"] = str(APP.parent.parent / "packages" / "ansible" / "testing" / "connection_plugins")
        result = self.run_tasks("nut-client.yml", {**self.nut_vars(), "ansible_connection": "staging"}, start_at=self.UPSMON)
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertIn(f" monuser {SECRET} secondary", (self.root / "nut" / "upsmon.conf").read_text())
        # The service task is not pipelined, so an empty folder would mean the staging
        # connection never ran.
        self.assertNotEqual(list(staged.iterdir()), [])
        # A staged module escapes the quote in the password, so search for the part before it.
        before_quote = SECRET.split("'")[0]
        self.assertEqual([path.name for path in staged.iterdir() if before_quote in path.read_text(errors="replace")], [])

    # rsyslog-apparmor.yml

    def apparmor_dir(self, profile=True):
        """/etc/apparmor.d as Ubuntu 24.04 has it, with a rule someone added by hand."""
        root = self.root / "apparmor.d"
        (root / "local").mkdir(parents=True)
        (root / "local" / "usr.sbin.rsyslogd").write_text("/srv/log/** rw,\n")
        if profile:
            (root / "usr.sbin.rsyslogd").write_text(
                "profile rsyslogd /usr/sbin/rsyslogd {\n  #include <local/usr.sbin.rsyslogd>\n}\n"
            )
        self.answer("systemctl show", "LoadState=loaded\nActiveState=active\n")
        return root

    def changes_to_the_guest(self):
        return [c for c in self.calls() if c[:2] != ["systemctl", "show"]]

    # The bug: the exit node's journal stopped reaching VictoriaLogs, and the exit node must not be
    # restarted to fix it. On a Proxmox VE 9 kernel journald stayed refused after a profile reload
    # and after an rsyslog restart; only a new syslog socket, made after the reload, let lines through.
    def test_an_lxc_guests_journal_is_let_through_with_a_new_syslog_socket_after_the_profile_reload(self):
        root = self.apparmor_dir()
        variables = {"rsyslog_apparmor_dir": str(root)}
        result = self.run_tasks("rsyslog-apparmor.yml", variables)
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertEqual(
            (root / "local" / "usr.sbin.rsyslogd").read_text(),
            "/srv/log/** rw,\n/run/systemd/journal/dev-log r,\n",
        )
        self.assertEqual(
            self.changes_to_the_guest(),
            [
                ["apparmor_parser", "--replace", str(root / "usr.sbin.rsyslogd")],
                ["systemctl", "restart", "syslog.socket"],
            ],
        )

        again = self.run_tasks("rsyslog-apparmor.yml", variables)
        self.assertEqual(again.returncode, 0, again.stdout + again.stderr)
        self.assertEqual(self.changes_to_the_guest(), [])

    # README.md#proxmox-guests: the play is safe to run again. A run that stops halfway must not make the
    # next one pass while journald is still refused.
    def test_a_run_that_could_not_apply_the_journal_rule_fails_and_the_next_one_applies_it(self):
        root = self.apparmor_dir()
        variables = {"rsyslog_apparmor_dir": str(root)}
        load = ["apparmor_parser", "--replace", str(root / "usr.sbin.rsyslogd")]
        restart = ["systemctl", "restart", "syslog.socket"]
        for command, reason in (
            ("apparmor_parser", "AppArmor parser error in usr.sbin.rsyslogd at line 60: syntax error"),
            ("systemctl restart", "Job for syslog.socket failed."),
        ):
            with self.subTest(failing=command):
                self.answer(command, rc=1, stderr=reason)
                failed = self.run_tasks("rsyslog-apparmor.yml", variables)
                self.assertNotEqual(failed.returncode, 0)
                self.assertIn(reason, failed.stdout + failed.stderr)

                self.answer(command)
                again = self.run_tasks("rsyslog-apparmor.yml", variables)
                self.assertEqual(again.returncode, 0, again.stdout + again.stderr)
                self.assertEqual(self.changes_to_the_guest(), [load, restart])
            (root / "local" / "usr.sbin.rsyslogd").write_text("")

    # README.md#proxmox-guests: the play is safe on every guest, and a Debian guest has no such profile.
    def test_a_guest_without_an_rsyslogd_profile_is_left_alone(self):
        root = self.apparmor_dir(profile=False)
        result = self.run_tasks("rsyslog-apparmor.yml", {"rsyslog_apparmor_dir": str(root)})
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertEqual((root / "local" / "usr.sbin.rsyslogd").read_text(), "/srv/log/** rw,\n")
        self.assertEqual(self.changes_to_the_guest(), [])

    # backup-job.yml

    def test_backup_job_creates_target_matcher_and_job(self):
        self.answer("pvesh get /cluster/notifications/endpoints/sendmail", "[]")
        self.answer("pvesh get /cluster/notifications/matchers", "[]")
        self.answer("pvesh get /cluster/backup", "[]")
        result = self.run_tasks("backup-job.yml", {"backup_notify_email": NOTIFY_EMAIL})
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        writes = {c[2]: c for c in self.writes()}
        target = writes["/cluster/notifications/endpoints/sendmail"]
        self.assertEqual(target[target.index("--mailto") + 1], NOTIFY_EMAIL)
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
            # The CI machines (resources/k8s-ci and resources/windows-ci) are rebuilt, not restored.
            "--exclude": "30200,30400",
            "--comment": "Every guest but the CI machines to PBS, managed by apps/pve",
        }.items():
            self.assertEqual(job[job.index(flag) + 1], value, flag)

    def converged_answers(self):
        self.answer(
            "pvesh get /cluster/notifications/endpoints/sendmail",
            json.dumps([{"name": "backup-failures-mail", "mailto": [NOTIFY_EMAIL]}]),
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
                        "exclude": "30200,30400",
                        "comment": "Every guest but the CI machines to PBS, managed by apps/pve",
                    }
                ]
            ),
        )

    def test_default_matcher_is_disabled_once(self):
        self.converged_answers()
        matchers = json.loads(self.answers["pvesh get /cluster/notifications/matchers"]["stdout"])
        matchers[0] = {"name": "default-matcher", "mode": "all", "target": ["mail-to-root"]}
        self.answer("pvesh get /cluster/notifications/matchers", json.dumps(matchers))
        result = self.run_tasks("backup-job.yml", {"backup_notify_email": NOTIFY_EMAIL})
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertEqual(
            self.writes(),
            [["pvesh", "set", "/cluster/notifications/matchers/default-matcher", "--disable", "1"]],
        )

    def test_backup_job_second_run_changes_nothing(self):
        self.converged_answers()
        result = self.run_tasks("backup-job.yml", {"backup_notify_email": NOTIFY_EMAIL})
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertEqual(self.writes(), [])
        self.assertIn("changed=0", result.stdout)

    NOTIFY_TARGETS = "/cluster/notifications/endpoints/sendmail"
    # An address on the host that the deploy does not know, so it cannot hide it by its value.
    STORED_EMAIL = "typed-by-hand@example.net"

    def stored_target(self):
        return json.dumps([{"name": "backup-failures-mail", "mailto": [self.STORED_EMAIL]}])

    def test_failure_mail_address_is_sent_as_saved_and_never_printed(self):
        email = "$HOME+backup-alerts@example.com"
        self.env["ANSIBLE_VERBOSITY"] = "3"
        for stored, write in (
            ("[]", ["create", self.NOTIFY_TARGETS]),
            (self.stored_target(), ["set", f"{self.NOTIFY_TARGETS}/backup-failures-mail"]),
        ):
            with self.subTest(write=write):
                self.converged_answers()
                self.answer(f"pvesh get {self.NOTIFY_TARGETS}", stored)
                result = self.run_tasks("backup-job.yml", {"backup_notify_email": email})
                output = result.stdout + result.stderr
                self.assertEqual(result.returncode, 0, output)
                self.assertIn("changed=1", output)
                (target,) = self.writes()
                self.assertEqual(target[1:3], write)
                self.assertEqual(target[target.index("--mailto") + 1], email)
                self.assertNotIn("backup-alerts@example.com", output)
                self.assertNotIn(self.STORED_EMAIL, output)

    def test_a_failed_failure_mail_command_shows_the_pvesh_error_without_an_address(self):
        self.env["ANSIBLE_VERBOSITY"] = "3"
        for command, stored in (
            (f"get {self.NOTIFY_TARGETS}", None),
            (f"create {self.NOTIFY_TARGETS}", "[]"),
            (f"set {self.NOTIFY_TARGETS}/backup-failures-mail", self.stored_target()),
        ):
            with self.subTest(failing=command):
                self.answers = {}
                self.converged_answers()
                if stored:
                    self.answer(f"pvesh get {self.NOTIFY_TARGETS}", stored)
                self.answer(
                    f"pvesh {command}",
                    json.dumps({"mailto": [self.STORED_EMAIL]}),
                    rc=25,
                    stderr=f"400 Parameter verification failed.\nmailto: '{NOTIFY_EMAIL}' is not valid\n",
                )
                result = self.run_tasks("backup-job.yml", {"backup_notify_email": NOTIFY_EMAIL})
                output = result.stdout + result.stderr
                self.assertNotEqual(result.returncode, 0)
                self.assertIn("exit code 25", output)
                self.assertIn("400 Parameter verification failed. mailto: *** is not valid", output)
                self.assertNotIn(NOTIFY_EMAIL, output)
                self.assertNotIn(self.STORED_EMAIL, output)
                self.assertEqual(self.calls()[-1][1:3], command.split())  # nothing runs after it

    def test_backup_job_that_drifted_is_put_back(self):
        self.converged_answers()
        jobs = json.loads(self.answers["pvesh get /cluster/backup"]["stdout"])
        jobs[0].update(schedule="03:00", enabled=0, mode="stop")
        self.answer("pvesh get /cluster/backup", json.dumps(jobs))
        result = self.run_tasks("backup-job.yml", {"backup_notify_email": NOTIFY_EMAIL})
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        (write,) = self.writes()
        self.assertEqual(write[1:3], ["set", "/cluster/backup/daily-pbs"])
        self.assertEqual(write[write.index("--schedule") + 1], "21:00")
        self.assertEqual(write[write.index("--mode") + 1], "snapshot")

    def test_backup_job_without_the_exclusion_is_given_it(self):
        self.converged_answers()
        jobs = json.loads(self.answers["pvesh get /cluster/backup"]["stdout"])
        del jobs[0]["exclude"]
        self.answer("pvesh get /cluster/backup", json.dumps(jobs))
        result = self.run_tasks("backup-job.yml", {"backup_notify_email": NOTIFY_EMAIL})
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        (write,) = self.writes()
        self.assertEqual(write[1:3], ["set", "/cluster/backup/daily-pbs"])
        self.assertEqual(write[write.index("--all") + 1], "1")
        self.assertEqual(write[write.index("--exclude") + 1], "30200,30400")

    def test_backup_job_that_still_says_every_guest_is_described_again(self):
        self.converged_answers()
        jobs = json.loads(self.answers["pvesh get /cluster/backup"]["stdout"])
        jobs[0]["comment"] = "Every guest to PBS, managed by apps/pve"
        self.answer("pvesh get /cluster/backup", json.dumps(jobs))
        result = self.run_tasks("backup-job.yml", {"backup_notify_email": NOTIFY_EMAIL})
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        (write,) = self.writes()
        self.assertEqual(
            write[write.index("--comment") + 1], "Every guest but the CI machines to PBS, managed by apps/pve"
        )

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

    # Intent (review of HOO-529 part multi-node-deploy): every run has a one-host inventory, so a
    # node that has joined a cluster is always first of its cluster. Only pve-next, which owns the
    # cluster's objects, may then manage the shared metric server entry.
    def metric_server_run(self, profile_vars, joined=True, corosync_text="totem {\n  cluster_name: homelab\n  version: 2\n}\n"):
        corosync = self.root / "corosync.conf"
        corosync.write_text(corosync_text)
        self.answer("pvesh get /cluster/metrics/server", "[]")
        variables = {"observability_host": "k8s.example", **profile_vars}
        variables["pve_corosync_conf"] = str(corosync if joined else self.root / "no-corosync.conf")
        result = self.run_tasks("metrics-server.yml", variables, inventory=["host-a"])
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        return self.calls()

    def test_a_joined_node_leaves_the_shared_metric_server_to_pve_next(self):
        self.assertEqual(self.metric_server_run({"pve_node_cluster_objects": False}), [])

    def test_a_node_whose_corosync_file_has_no_readable_cluster_name_counts_as_joined(self):
        calls = self.metric_server_run({"pve_node_cluster_objects": False}, corosync_text="totem {\n  version: 2\n}\n")
        self.assertEqual(calls, [])

    def test_the_first_node_of_a_cluster_manages_the_shared_metric_server(self):
        calls = self.metric_server_run({"pve_node_cluster_objects": True})
        self.assertEqual([c[1] for c in calls if c[1] in ("create", "set")], ["create"])

    def test_a_standalone_node_manages_its_own_metric_server(self):
        calls = self.metric_server_run({"pve_node_cluster_objects": False}, joined=False)
        self.assertEqual([c[1] for c in calls if c[1] in ("create", "set")], ["create"])

    # gpu-precheck.yml and gpu-verify.yml (read-only, on a fake sysfs)

    LSPCI_5080 = (
        "00:1f.3 Audio device [0403]: Intel Corporation Device [8086:7a50] (rev 11)\n"
        "01:00.0 VGA compatible controller [0300]: NVIDIA Corporation GB203 [GeForce RTX 5080] [10de:2c02] (rev a1)\n"
        "01:00.1 Audio device [0403]: NVIDIA Corporation Device [10de:22e9] (rev a1)\n"
    )
    STOCK_CMDLINE = "BOOT_IMAGE=/boot/vmlinuz-7.0.14-30-pve root=/dev/mapper/pve-root ro quiet"

    def gpu_host(self, cmdline=None, lspci=None, **card):
        """A fake host with the card (see FakeSysfs.card), the stand-in commands and the paths."""
        sysfs = FakeSysfs(self.root / "sys", iommu=card.get("group", 14) is not None)
        sysfs.card(**card)
        cmdline_file = self.root / "cmdline"
        cmdline_file.write_text((cmdline or self.STOCK_CMDLINE + " vfio-pci.disable_idle_d3=1") + "\n")
        self.answer("lspci -nn -d 10de:", self.LSPCI_5080 if lspci is None else lspci)
        self.answer("proxmox-boot-tool status", stderr="E: /etc/kernel/proxmox-boot-uuids does not exist.\n", rc=2)
        self.gpu_vars = {"gpu_sys_root": str(self.root / "sys"), "gpu_cmdline_file": str(cmdline_file)}
        return sysfs

    def test_gpu_precheck_reports_the_host_and_changes_nothing(self):
        self.gpu_host(cmdline=self.STOCK_CMDLINE, driver="nouveau")
        result = self.run_tasks("gpu-precheck.yml", self.gpu_vars)
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        for expected in (
            "Running kernel:",
            "Kernel command line: BOOT_IMAGE=/boot/vmlinuz-7.0.14-30-pve root=/dev/mapper/pve-root ro quiet",
            "IOMMU groups in the running kernel: 1",
            "driver: nouveau; reset_method: flr bus; IOMMU group: 14",
            "Boot loader: grub",
            "10de:22e9, 10de:2c02",
            "Pre-check passed: no change has been made yet.",
        ):
            self.assertIn(expected, result.stdout)
        # Only reads: the card ids and the boot tool status, and the description of each device.
        self.assertEqual(
            {call[0] for call in self.calls()} - {"lspci", "proxmox-boot-tool"}, set()
        )
        self.assertTrue(all(call[:2] in (["lspci", "-nns"], ["lspci", "-nn"], ["proxmox-boot-tool", "status"]) for call in self.calls()))

    def test_gpu_precheck_stops_when_the_card_shares_a_group_with_another_device(self):
        sysfs = self.gpu_host()
        sysfs.stranger(group=14)
        self.answer("lspci -nns 0000:02:00.0", "02:00.0 Non-Volatile memory controller [0108]: Samsung NVMe [144d:a80c]\n")
        result = self.run_tasks("gpu-precheck.yml", self.gpu_vars)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("shares IOMMU group 14 with 02:00.0 Non-Volatile memory controller", result.stdout)
        self.assertIn("Nothing was changed on the host.", result.stdout)
        self.assertNotIn("Pre-check passed", result.stdout)

    def test_gpu_precheck_lets_the_card_share_its_group_with_a_bridge(self):
        sysfs = self.gpu_host()
        sysfs.bridge(group=14)
        result = self.run_tasks("gpu-precheck.yml", self.gpu_vars)
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)

    def test_gpu_precheck_stops_when_there_is_no_nvidia_device(self):
        self.gpu_host(lspci="00:1f.3 Audio device [0403]: Intel Corporation Device [8086:7a50]\n")
        result = self.run_tasks("gpu-precheck.yml", self.gpu_vars)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("No NVIDIA device found", result.stdout)

    def test_gpu_precheck_notes_that_the_groups_are_unknown_while_the_iommu_is_off(self):
        self.gpu_host(cmdline=self.STOCK_CMDLINE, group=None, driver="nouveau")
        result = self.run_tasks("gpu-precheck.yml", self.gpu_vars)
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertIn("the IOMMU is off in the running kernel", result.stdout)
        self.assertIn("The running kernel has no IOMMU groups", result.stdout)

    def test_gpu_verify_passes_on_a_host_that_is_ready(self):
        self.gpu_host()
        result = self.run_tasks("gpu-verify.yml", self.gpu_vars)
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertIn("PASS 0000:01:00.0 is bound to vfio-pci (driver in use: vfio-pci)", result.stdout)
        self.assertIn("PASS: the RTX 5080 is bound to vfio-pci and isolated", result.stdout)
        self.assertNotIn("FAIL", result.stdout)
        self.assertEqual(self.writes(), [])

    def test_gpu_verify_fails_with_the_failing_checks_before_the_reboot(self):
        self.gpu_host(cmdline=self.STOCK_CMDLINE, group=None, driver="nouveau", reset_method="flr bus")
        result = self.run_tasks("gpu-verify.yml", self.gpu_vars)
        self.assertNotEqual(result.returncode, 0)
        for expected in (
            "FAIL the IOMMU is on",
            "FAIL the kernel command line has vfio-pci.disable_idle_d3=1",
            "FAIL 0000:01:00.0 is bound to vfio-pci (driver in use: nouveau)",
            "GPU checks failed",
            "yarn nx run pve:deploy-gpu",
            "update-grub",
            "REBOOT",
        ):
            self.assertIn(expected, result.stdout)
        self.assertNotIn("the RTX 5080 is bound to vfio-pci and isolated", result.stdout)

    def test_gpu_verify_fails_when_the_card_shares_a_group(self):
        sysfs = self.gpu_host()
        sysfs.stranger(group=14)
        result = self.run_tasks("gpu-verify.yml", self.gpu_vars)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("FAIL the card shares its IOMMU group only with itself and bridges", result.stdout)

    def test_the_read_only_gpu_tasks_never_reboot_or_shut_down(self):
        self.gpu_host()
        for task_file in ("gpu-precheck.yml", "gpu-verify.yml"):
            result = self.run_tasks(task_file, self.gpu_vars)
            self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
            self.assertEqual(
                [c for c in self.calls() if c[0] in ("reboot", "shutdown", "systemctl", "poweroff")], [], task_file
            )

    # gpu-boot-config.yml: the generated grub.cfg, not /etc/default/grub, decides what boots

    @staticmethod
    def debian_grub_cfg(parameters):
        """grub.cfg as Debian's update-grub writes it: a normal entry, then its recovery entry."""
        kernel = "/boot/vmlinuz-7.0.14-30-pve root=/dev/mapper/pve-root ro"
        return (
            "menuentry 'Proxmox VE GNU/Linux' --class debian {\n"
            f"\tlinux\t{kernel} {parameters}\n"
            "\tinitrd\t/boot/initrd.img-7.0.14-30-pve\n}\n"
            "submenu 'Advanced options for Proxmox VE GNU/Linux' {\n"
            "\tmenuentry 'Proxmox VE GNU/Linux, with Linux 7.0.14-30-pve' {\n"
            f"\t\tlinux\t{kernel} {parameters}\n\t}}\n"
            "\tmenuentry 'Proxmox VE GNU/Linux, with Linux 7.0.14-30-pve (recovery mode)' {\n"
            f"\t\tlinux\t{kernel} single\n\t}}\n}}\n"
        )

    def grub_boot_config(self, on_disk, after_update_grub):
        grub_cfg = self.root / "grub.cfg"
        grub_cfg.write_text(self.debian_grub_cfg(on_disk))
        regenerated = self.root / "grub.cfg.regenerated"
        regenerated.write_text(self.debian_grub_cfg(after_update_grub))
        update_grub = self.root / "bin" / "update-grub"
        update_grub.write_text(
            f"#!{sys.executable}\nimport json, os, shutil\n"
            "open(os.environ['STUB_CALLS'], 'a').write(json.dumps(['update-grub']) + '\\n')\n"
            f"shutil.copy({str(regenerated)!r}, {str(grub_cfg)!r})\n"
        )
        update_grub.chmod(0o755)
        return {
            "pve_boot_loader": "grub",
            "gpu_kernel_parameters": ["vfio-pci.disable_idle_d3=1"],
            "gpu_grub_cfg": str(grub_cfg),
            "gpu_change_grub": {"changed": False},
        }

    def test_stale_grub_cfg_with_correct_defaults_is_regenerated(self):
        variables = self.grub_boot_config("quiet", "quiet vfio-pci.disable_idle_d3=1")
        result = self.run_tasks("gpu-boot-config.yml", variables)
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertEqual(self.calls(), [["update-grub"]])

    def test_current_grub_cfg_is_left_alone(self):
        variables = self.grub_boot_config("quiet vfio-pci.disable_idle_d3=1", "quiet")
        result = self.run_tasks("gpu-boot-config.yml", variables)
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertEqual(self.calls(), [])

    def test_grub_cfg_that_update_grub_leaves_stale_fails_the_play(self):
        variables = self.grub_boot_config("quiet", "quiet")
        result = self.run_tasks("gpu-boot-config.yml", variables)
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(self.calls(), [["update-grub"]])
        self.assertIn("still lacks", result.stdout)
        self.assertIn("vfio-pci.disable_idle_d3=1", result.stdout)

    def test_an_edited_defaults_file_regenerates_even_when_grub_cfg_looks_current(self):
        variables = self.grub_boot_config("quiet vfio-pci.disable_idle_d3=1", "quiet vfio-pci.disable_idle_d3=1")
        variables["gpu_change_grub"] = {"changed": True}
        result = self.run_tasks("gpu-boot-config.yml", variables)
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertEqual(self.calls(), [["update-grub"]])


PASSWORD_TASKS_PLAYBOOK = """
- hosts: localhost
  connection: local
  gather_facts: no
  tasks:
    - ansible.builtin.debug:
        msg: >-
          {% set ns = namespace(found=[]) %}
          {% for f in files %}
          {% for step in (lookup('file', f) | from_yaml) %}
          {% for t in [step | dict2items | rejectattr('key', 'in', ['block', 'rescue', 'always']) | items2dict] + step.block | default([]) + step.rescue | default([]) + step.always | default([]) %}
          {% if (t | dict2items | rejectattr('key', 'in', ['name', 'fail_msg']) | list | string | lower) is search('[{][{][^}]*password') %}
          {% set ns.found = ns.found + [[f, t.name, t.no_log | default(None)]] %}
          {% endif %}
          {% endfor %}
          {% endfor %}
          {% endfor %}
          {{ ns.found | to_json }}
"""


@needs_ansible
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
                capture_output=True, text=True, cwd=tmp, stdin=subprocess.DEVNULL,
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
                capture_output=True, text=True, cwd=tmp, stdin=subprocess.DEVNULL,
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


    @staticmethod
    def task_names(listing):
        names = []
        for line in listing.splitlines():
            if line.startswith("      ") and "TAGS:" in line:
                names.append(line.strip().split("\tTAGS:")[0].strip())
        return names

    def test_gpu_passthrough_is_its_own_playbook_with_the_pre_check_before_any_change(self):
        names = self.task_names(self.list_tasks("gpu-passthrough.yml"))
        self.assertEqual(names, [
            "Check the installed pve-manager version",
            "Fail if pve-next is not on a supported Proxmox VE series",
            "Report the Proxmox VE series",
            "Read the running kernel, its IOMMU groups and the NVIDIA functions",
            "Record the running state of the host",
            "Report the running state of the host",
            "Read the NVIDIA PCI functions",
            "Record the NVIDIA vendor:device ids",
            "Fail if no NVIDIA device is installed",
            "Stop when the card shares an IOMMU group with another device",
            "Note that the IOMMU groups cannot be checked yet",
            "Find out how this host boots",
            "Read the Proxmox boot tool status",
            "Record the boot loader",
            "Report the boot loader and what the pre-check found",
            "Choose the kernel parameters to add",
            "Warn when the IOMMU is off and the CPU vendor is unknown",
            "Read /etc/default/grub",
            "Add the kernel parameters to the GRUB command line",
            "Read /etc/kernel/cmdline",
            "Add the kernel parameters to the systemd-boot command line",
            "Load the vfio modules at boot",
            "Keep every host NVIDIA driver off the card",
            "Bind the card and its audio function to vfio-pci",
            "Rebuild the initramfs now",
            "Read the generated GRUB config",
            "Read the generated systemd-boot entries",
            "Work out which kernel parameters the generated boot config lacks",
            "Regenerate the GRUB config",
            "Refresh the systemd-boot entries",
            "Read the regenerated GRUB config back",
            "Stop when the regenerated GRUB config still lacks a kernel parameter",
            "Work out what changed and whether the host needs a reboot",
            "Report that the host is already correct",
            "Report that the host needs a reboot",
        ])

    def test_index_still_runs_the_gpu_tasks_under_the_gpu_tag(self):
        index = self.list_tasks("index.yml")
        self.assertIn("Stop when the card shares an IOMMU group", index)
        self.assertIn("TAGS: [gpu]", index[index.index("Load the vfio modules at boot"):][:200])

    def test_gpu_verify_playbook_only_reads(self):
        tasks = self.list_tasks("gpu-verify.yml")
        self.assertIn("Run the checks", tasks)
        self.assertNotIn("Load the vfio modules", tasks)
        self.assertNotIn("Add the kernel parameters", tasks)

    # storage-guard.yml: its own playbook, and its last step

    @staticmethod
    def commands_in(text):
        """Every command task's whole argument list, in file order, as written in the task text."""
        commands = []
        lines = text.splitlines()
        for number, line in enumerate(lines):
            match = re.match(r"^(\s+)ansible\.builtin\.command:(.*)$", line)
            if not match:
                continue
            if match.group(2).strip():
                commands.append(tuple(match.group(2).split()))
                continue
            argv = []
            for item in lines[number + 2:]:
                found = re.match(r"^\s+- (.*)$", item)
                if not found:
                    break
                argv.append(found.group(1).strip().strip('"'))
            commands.append(tuple(argv))
        return commands

    def test_storage_guard_is_its_own_playbook_and_touches_nothing_else(self):
        listing = self.list_tasks("storage-guard.yml")
        task_lines = [line for line in listing.splitlines() if "TAGS:" in line and line.startswith("      ")]
        self.assertGreater(len(task_lines), 5)
        for line in task_lines:
            self.assertIn("TAGS: [storage-guard]", line)
        # What the tasks may do, read from the task files themselves: the modules they use,
        # where they write files, and which programs they run.
        text = "".join((DEPLOY / "tasks" / name).read_text() for name in ("storage-guard.yml", "storage-guard-report.yml"))
        modules = set(re.findall(r"^\s+(?:- )?ansible\.builtin\.(\w+):", text, re.M))
        self.assertLessEqual(modules, {"assert", "file", "copy", "template", "systemd", "command", "set_fact",
                                       "debug", "fail", "import_tasks"})
        destinations = [d.replace("\"{{ storage_guard_root | default('') }}", "").strip('"') for d in re.findall(r"^\s+(?:dest|path): (\S.*)$", text, re.M)]
        self.assertTrue(destinations)
        for destination in destinations:
            self.assertRegex(destination, r"^/(usr/local/lib/storage-guard|etc/systemd/system/storage-guard\.(service|timer))(/|$)")
        self.assertEqual(self.commands_in(text), [
            ("cat", "{{ storage_guard_sys_root }}/class/net/{{ pve_storage_nic }}/device/vendor",
             "{{ storage_guard_sys_root }}/class/net/{{ pve_storage_nic }}/device/device"),
            ("systemctl", "is-enabled", "storage-guard.timer"),
            ("systemctl", "is-active", "storage-guard.timer"),
            ("systemctl", "show", "--property=LoadState", "--value", "storage-guard.timer"),
            ("systemctl", "daemon-reload"),
            ("systemctl", "enable", "--now", "storage-guard.timer"),
            ("systemctl", "start", "storage-guard.service"),
            ("/usr/bin/python3", "{{ storage_guard_script }}", "--nic", "{{ pve_storage_nic }}",
             "--bridge", "{{ pve_storage_bridge }}", "--state-dir", "{{ storage_guard_state_dir }}",
             "--sys-root", "{{ storage_guard_sys_root }}", "power"),
            ("systemctl", "disable", "--now", "storage-guard.timer"),
            ("systemctl", "is-enabled", "storage-guard.timer"),
            ("systemctl", "is-active", "storage-guard.timer"),
            ("systemctl", "is-active", "storage-guard.timer"),
            ("/usr/bin/python3", "{{ storage_guard_script }}", "--nic", "{{ pve_storage_nic }}",
             "--bridge", "{{ pve_storage_bridge }}", "--state-dir", "{{ storage_guard_state_dir }}",
             "--sys-root", "{{ storage_guard_sys_root }}", "status"),
        ])
        systemd_units = set(re.findall(r"^\s+name: (storage-guard\.\w+|\S+\.service)$", text, re.M))
        self.assertLessEqual(systemd_units, {"storage-guard.timer", "storage-guard.service"})
        index = self.list_tasks("index.yml").lower()
        self.assertNotIn("storage guard", index)


if __name__ == "__main__":
    unittest.main()
