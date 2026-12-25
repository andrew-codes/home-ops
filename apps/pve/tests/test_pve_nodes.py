"""Per-node settings of apps/pve: what a node other than pve-next gets and what pve-next keeps.

Intent (the captain's words, HOO-529 part multi-node-deploy): apps/pve deploys any Proxmox VE 9.x node,
and without PVE_NODE every target behaves as today for pve-next; GPU passthrough, the storage
bridge and the storage port guard are settings only pve-next has; the cluster-wide objects
(nas-iso, pbs-nas, daily-pbs, the failure mail target and matcher) stay pve-next's; tests show
pve-next's resolved variables and task list unchanged and a node without the GPU setting
skipping the GPU steps.

The task lists in fixtures/pve-next-task-lists.json were listed from the playbooks before the
node profiles existed, so they are the expected value, not something this change computes.
Needs `ansible-playbook` (skipped without it).
"""

import json
import os
import pathlib
import shutil
import socket
import subprocess
import sys
import tempfile
import unittest

from fake_sysfs import FakeSysfs
import leftovers

leftovers.begin()


APP = pathlib.Path(__file__).resolve().parent.parent
DEPLOY = APP / "src" / "deploy"
ANSIBLE = shutil.which("ansible-playbook")

# vars/pve-next.yml as it stood before the node profiles, then the four per-node switches
# pve-next's profile turns on. A new key or a changed value in either file fails this.
PVE_NEXT_VARS = {
    "pve_minimum_series": "9.3",
    "pve_admin_user": "andrew",
    "pve_snippet_dir": "/var/lib/vz/snippets",
    "dns_servers": ["1.1.1.1", "8.8.8.8"],
    "search_domain": "smith-simms.family",
    "nas_iso_storage_id": "nas-iso",
    "nas_iso_content": "iso,vztmpl",
    "pbs_storage_id": "pbs-nas",
    "pbs_datastore": "main",
    "backup_job_id": "daily-pbs",
    "backup_job_schedule": "21:00",
    "backup_job_comment": "Every guest but the CI machines to PBS, managed by apps/pve",
    "backup_exclude_vmids": "30200,30400",
    "backup_notify_email": "notify@smith-simms.family",
    "backup_notify_target": "backup-failures-mail",
    "backup_notify_matcher": "backup-failures",
    "observability_syslog_port": 30514,
    "observability_influx_port": 30080,
    "observability_metric_server_id": "victoriametrics",
    "observability_influx_organization": "proxmox",
    "observability_influx_bucket": "proxmox",
    "pve_trim_thin_pool": "pve/data",
    "gpu_sys_root": "/sys",
    "gpu_cmdline_file": "/proc/cmdline",
    "gpu_grub_cfg": "/boot/grub/grub.cfg",
    "pve_storage_bridge": "vmbr1",
    "pve_storage_interfaces_file": "/etc/network/interfaces.d/storage",
    "pve_storage_apply": False,
    "pve_links_cabled": False,
    "pve_sys_net": "/sys/class/net",
    "pve_interfaces_files": [],
    "storage_guard_script": "/usr/local/lib/storage-guard/storage-guard.py",
    "storage_guard_state_dir": "/var/lib/storage-guard",
    "storage_guard_sys_root": "/sys",
}
PVE_NEXT_PROFILE = {
    "pve_node_gpu": True,
    "pve_node_cluster_objects": True,
}
MEMBER_PROFILE = {key: False for key in PVE_NEXT_PROFILE}
PROFILE_TEMPLATE = "vars/nodes/{{ pve_node_profile | default('pve-next') }}.yml"
PLAYBOOKS_WITH_NODE_VARS = ("index.yml", "observability.yml", "metrics.yml")

# The imports a node other than pve-next must skip, with the switch each one sits behind.
PVE_NEXT_ONLY = {
    "tasks/gpu-passthrough.yml": "pve_node_gpu",
    "tasks/storage-nas-iso.yml": "pve_node_cluster_objects",
    "tasks/storage-pbs.yml": "pve_node_cluster_objects",
    "tasks/backup-job.yml": "pve_node_cluster_objects",
}

STUB = f"""#!{sys.executable}
import json, os, sys
with open(os.environ["STUB_CALLS"], "a") as log:
    log.write(json.dumps([os.path.basename(sys.argv[0])] + sys.argv[1:]) + "\\n")
"""


_LOADED = {}


def load(path):
    """A YAML file as data, read by Ansible itself: the interpreter of the tests has no PyYAML."""
    path = str(path)
    if path not in _LOADED:
        files = sorted({str(p) for p in DEPLOY.glob("*.yml")} | {str(p) for p in (DEPLOY / "vars").rglob("*.yml")})
        play = [{"hosts": "localhost", "gather_facts": False, "connection": "local", "tasks": [
            {"debug": {"msg": "{{ lookup('ansible.builtin.file', item) | from_yaml }}"}, "loop": files,
             "loop_control": {"label": "{{ item }}"}}]}]
        with tempfile.TemporaryDirectory() as tmp:
            (pathlib.Path(tmp) / "load.yml").write_text(json.dumps(play))
            result = subprocess.run(
                [ANSIBLE, "-i", "localhost,", str(pathlib.Path(tmp) / "load.yml")],
                env=dict(os.environ, ANSIBLE_HOME=tmp, ANSIBLE_LOCAL_TEMP=tmp, ANSIBLE_NOCOLOR="1",
                         ANSIBLE_STDOUT_CALLBACK="json", ANSIBLE_LOCALHOST_WARNING="False",
                         ANSIBLE_INVENTORY_UNPARSED_WARNING="False", ANSIBLE_PYTHON_INTERPRETER=sys.executable),
                capture_output=True, text=True, cwd=tmp, stdin=subprocess.DEVNULL,
            )
        report = json.loads(result.stdout[result.stdout.index("{"):])
        for item in report["plays"][0]["tasks"][0]["hosts"]["localhost"]["results"]:
            _LOADED[item["item"]] = item["msg"]
    return _LOADED[path]


@unittest.skipUnless(ANSIBLE, "ansible-playbook is not installed")
class PveNextKeepsItsSettingsTests(unittest.TestCase):
    def resolved_vars(self, playbook, profile=None):
        """The values of every variable file the play loads, in the order it loads them."""
        merged = {}
        for entry in load(DEPLOY / playbook)[0]["vars_files"]:
            if entry == PROFILE_TEMPLATE:
                entry = f"vars/nodes/{profile or 'pve-next'}.yml"
            merged.update(load(DEPLOY / entry))
        return merged

    def test_pve_next_resolves_the_same_variables_plus_its_profile(self):
        self.assertEqual(self.resolved_vars("index.yml"), {**PVE_NEXT_VARS, **PVE_NEXT_PROFILE})

    def test_every_playbook_that_loads_the_profile_loads_the_same_template(self):
        for playbook in PLAYBOOKS_WITH_NODE_VARS:
            self.assertIn(PROFILE_TEMPLATE, load(DEPLOY / playbook)[0]["vars_files"])

    def test_the_other_playbooks_resolve_the_same_variables_as_before_and_the_profile_where_they_load_it(self):
        for playbook in ("observability.yml", "metrics.yml"):
            self.assertEqual(self.resolved_vars(playbook), {**PVE_NEXT_VARS, **PVE_NEXT_PROFILE}, playbook)
        for playbook in ("gpu-passthrough.yml", "storage-guard.yml"):
            self.assertEqual(self.resolved_vars(playbook), PVE_NEXT_VARS, playbook)

    def test_a_member_node_has_every_switch_off(self):
        self.assertEqual(self.resolved_vars("index.yml", "member"), {**PVE_NEXT_VARS, **MEMBER_PROFILE})

    def test_ansible_picks_the_profile_file_by_pve_node_profile(self):
        play = {
            "hosts": "localhost", "gather_facts": False, "connection": "local",
            "vars_files": [str(DEPLOY / "vars" / "pve-next.yml"), str(DEPLOY / "vars" / "nodes" / "{{ pve_node_profile | default('pve-next') }}.yml")],
            "tasks": [{"debug": {"msg": "{{ [pve_node_gpu, pve_node_cluster_objects] | to_json }}"}}],
        }
        for extra, expected in (([], [True, True]), (["-e", "pve_node_profile=member"], [False, False])):
            with tempfile.TemporaryDirectory() as tmp:
                (pathlib.Path(tmp) / "play.yml").write_text(json.dumps([play]))
                result = subprocess.run(
                    [ANSIBLE, "-i", "localhost,", *extra, str(pathlib.Path(tmp) / "play.yml")],
                    env=dict(os.environ, ANSIBLE_HOME=tmp, ANSIBLE_LOCAL_TEMP=tmp, ANSIBLE_NOCOLOR="1",
                             ANSIBLE_LOCALHOST_WARNING="False", ANSIBLE_INVENTORY_UNPARSED_WARNING="False",
                             ANSIBLE_PYTHON_INTERPRETER=sys.executable),
                    capture_output=True, text=True, cwd=tmp, stdin=subprocess.DEVNULL,
                )
            self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
            self.assertIn(json.dumps(expected).replace(" ", ""), result.stdout.replace(" ", ""))

    def test_pve_next_lists_the_same_tasks_as_before_the_profiles(self):
        expected = json.loads((pathlib.Path(__file__).parent / "fixtures" / "pve-next-task-lists.json").read_text())
        for playbook, tasks in expected.items():
            with tempfile.TemporaryDirectory() as tmp:
                result = subprocess.run(
                    [ANSIBLE, "-i", "localhost,", "--list-tasks", str(DEPLOY / playbook)],
                    env=dict(os.environ, ANSIBLE_HOME=tmp, ANSIBLE_LOCAL_TEMP=tmp, ANSIBLE_NOCOLOR="1"),
                    capture_output=True, text=True, cwd=tmp, stdin=subprocess.DEVNULL,
                )
            self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
            listed = [line.strip() for line in result.stdout.splitlines() if line.startswith("      ") and "TAGS:" in line]
            self.assertEqual(listed, tasks, playbook)


@unittest.skipUnless(ANSIBLE, "ansible-playbook is not installed")
class MemberNodeSkipsWhatOnlyPveNextHasTests(unittest.TestCase):
    """Runs index.yml's own imports of the pve-next-only task files, one at a time, on a host
    with no NVIDIA card and stand-in Proxmox commands that record every call."""

    def setUp(self):
        self.dir = tempfile.TemporaryDirectory()
        self.addCleanup(self.dir.cleanup)
        self.root = pathlib.Path(self.dir.name)
        bin_dir = self.root / "bin"
        bin_dir.mkdir()
        for command in ("pvesm", "pvesh", "lspci", "proxmox-boot-tool", "update-grub", "update-initramfs"):
            stub = bin_dir / command
            stub.write_text(STUB)
            stub.chmod(0o755)
        # A host with an IOMMU and no NVIDIA card in it.
        FakeSysfs(self.root / "sys")
        (self.root / "cmdline").write_text("BOOT_IMAGE=/boot/vmlinuz-7.0.14-30-pve root=/dev/mapper/pve-root ro quiet\n")
        # As in src/deploy, the files and templates the tasks ship sit next to the playbook.
        for shipped in ("files", "templates"):
            (self.root / shipped).symlink_to(DEPLOY / shipped)
        self.calls_file = self.root / "calls.jsonl"
        self.env = dict(
            os.environ, PATH=f"{bin_dir}:{os.environ['PATH']}", STUB_CALLS=str(self.calls_file),
            ANSIBLE_FILTER_PLUGINS=str(DEPLOY / "filter_plugins"), ANSIBLE_LIBRARY=str(DEPLOY / "library"),
            ANSIBLE_HOME=str(self.root / "home"), ANSIBLE_LOCAL_TEMP=str(self.root / "tmp"),
            ANSIBLE_NOCOLOR="1", ANSIBLE_STDOUT_CALLBACK="json", ANSIBLE_LOCALHOST_WARNING="False",
            ANSIBLE_INVENTORY_UNPARSED_WARNING="False", ANSIBLE_PYTHON_INTERPRETER=sys.executable,
        )

    def import_of(self, task_file):
        for task in load(DEPLOY / "index.yml")[0]["tasks"]:
            if task.get("ansible.builtin.import_tasks") == task_file:
                return task
        self.fail(f"index.yml no longer imports {task_file}")

    def run_import(self, task_file, profile):
        """The real import entry of index.yml (its `when` and tags), with its path made absolute."""
        entry = dict(self.import_of(task_file))
        entry["ansible.builtin.import_tasks"] = str(DEPLOY / task_file)
        index = load(DEPLOY / "index.yml")[0]
        play = {
            "hosts": "localhost", "gather_facts": False, "connection": "local",
            "vars_files": [str(DEPLOY / "vars" / "pve-next.yml"),
                           str(DEPLOY / "vars" / "nodes" / f"{profile}.yml")],
            "tasks": [entry],
        }
        self.assertEqual(index["vars_files"][0], "vars/pve-next.yml")
        (self.root / "play.yml").write_text(json.dumps([play]))
        (self.root / "vars.json").write_text(json.dumps({
            "gpu_sys_root": str(self.root / "sys"), "gpu_cmdline_file": str(self.root / "cmdline"),
        }))
        if self.calls_file.exists():
            self.calls_file.unlink()
        result = subprocess.run(
            [ANSIBLE, "-i", "localhost,", "-e", f"@{self.root / 'vars.json'}", str(self.root / "play.yml")],
            env=self.env, capture_output=True, text=True, cwd=str(self.root), stdin=subprocess.DEVNULL,
        )
        report = json.loads(result.stdout[result.stdout.index("{"):])
        statuses = [
            (task["task"]["name"], "skipped" if host.get("skipped") else ("failed" if host.get("failed") else "ran"))
            for play_report in report["plays"] for task in play_report["tasks"] for host in task["hosts"].values()
        ]
        calls = [json.loads(line) for line in self.calls_file.read_text().splitlines()] if self.calls_file.exists() else []
        return result.returncode, statuses, calls

    def test_a_member_node_skips_every_pve_next_only_task_and_calls_no_proxmox_command(self):
        for task_file in PVE_NEXT_ONLY:
            code, statuses, calls = self.run_import(task_file, "member")
            self.assertEqual(code, 0, task_file)
            self.assertGreater(len(statuses), 0, task_file)
            self.assertEqual({status for _, status in statuses}, {"skipped"}, task_file)
            self.assertEqual(calls, [], task_file)

    def test_pve_next_still_runs_each_of_them(self):
        for task_file, _ in PVE_NEXT_ONLY.items():
            _, statuses, _ = self.run_import(task_file, "pve-next")
            self.assertTrue(statuses, task_file)
            self.assertNotEqual(statuses[0][1], "skipped", f"{task_file}: {statuses[0]}")

    def test_the_gpu_steps_of_pve_next_fail_on_a_host_with_no_nvidia_card(self):
        code, statuses, calls = self.run_import("tasks/gpu-passthrough.yml", "pve-next")
        self.assertNotEqual(code, 0)
        self.assertIn(["lspci", "-nn", "-d", "10de:"], calls)
        self.assertEqual(statuses[-1], ("Fail if no NVIDIA device is installed", "failed"))

    def test_each_switch_names_a_setting_the_profiles_define(self):
        for task_file, switch in PVE_NEXT_ONLY.items():
            self.assertIn(switch, PVE_NEXT_PROFILE)
            self.assertEqual(self.import_of(task_file)["when"], f"{switch} | bool")


@unittest.skipUnless(ANSIBLE, "ansible-playbook is not installed")
class SelectedNodeIsTheMachineReachedTests(unittest.TestCase):
    """Intent (review of HOO-529 part multi-node-deploy): a play aimed at the node of a 1Password
    item changes nothing on a machine with another host name, so a stale or mistyped address
    cannot land log, timer or metric-server changes on pve-next. Runs the real playbooks on
    localhost, whose own host name is the machine reached.

    The runner must not be configured by the test, whatever the guard does. Every module but the
    fact-gathering `setup` runs through a stand-in Python interpreter that refuses it, so no
    apt, /etc, systemd or HTTP task can act: a play that passes the guard stops at the first
    module after it, with the marker below, and that stop is the proof the guard let it through."""

    MARKER = "STOPPED-BEFORE-ANY-CHANGE"

    def run_playbook(self, playbook, node_name):
        with tempfile.TemporaryDirectory() as tmp:
            root = pathlib.Path(tmp)
            interpreter = root / "python-that-only-gathers-facts"
            interpreter.write_text(
                "#!/bin/sh\n"
                'case "$(basename "$1")" in\n'
                f'  AnsiballZ_setup.py) exec {sys.executable} "$@" ;;\n'
                f'  *) echo \'{{"failed": true, "status": -1, "msg": "{self.MARKER}: \'"$(basename "$1")"\'"}}\' ;;\n'
                "esac\n"
            )
            interpreter.chmod(0o755)
            (root / "inventory.ini").write_text("localhost ansible_connection=local\n")
            (root / "vars.json").write_text(json.dumps({
                "observability_host": "k8s.invalid", "pve_node_profile": "member",
                "pve_node_name": node_name, "ansible_become": False,
                "ansible_python_interpreter": str(interpreter),
            }))
            result = subprocess.run(
                [ANSIBLE, "-i", str(root / "inventory.ini"), "-e", f"@{root / 'vars.json'}", str(DEPLOY / playbook)],
                env=dict(os.environ, ANSIBLE_HOME=tmp, ANSIBLE_LOCAL_TEMP=tmp, ANSIBLE_NOCOLOR="1",
                         ANSIBLE_STDOUT_CALLBACK="json", ANSIBLE_FILTER_PLUGINS=str(DEPLOY / "filter_plugins"),
                         ANSIBLE_LIBRARY=str(DEPLOY / "library"), ANSIBLE_LOCALHOST_WARNING="False",
                         ANSIBLE_INVENTORY_UNPARSED_WARNING="False", ANSIBLE_ROLES_PATH=str(DEPLOY)),
                capture_output=True, text=True, cwd=str(DEPLOY), stdin=subprocess.DEVNULL,
            )
        report = json.loads(result.stdout[result.stdout.index("{"):])
        return [
            (task["task"]["name"], host)
            for play_report in report["plays"] for task in play_report["tasks"] for host in task["hosts"].values()
            if task["task"]["name"] != "Gathering Facts"
        ]

    def test_the_observability_and_metrics_plays_stop_before_their_first_write_on_another_machine(self):
        for playbook in ("observability.yml", "metrics.yml"):
            ran = self.run_playbook(playbook, "not-this-machine")
            self.assertEqual(len(ran), 1, f"{playbook} went on after the check: {ran}")
            name, host = ran[0]
            self.assertIn("observability node address is set", name)
            self.assertTrue(host.get("failed"), playbook)
            self.assertIn("not-this-machine", host["msg"])
            self.assertIn("Nothing was changed", host["msg"])
            self.assertNotIn(self.MARKER, host["msg"], playbook)

    def test_the_name_check_lets_the_machine_the_item_names_through_to_the_first_module(self):
        here = socket.gethostname().split(".")[0]
        for playbook in ("observability.yml", "metrics.yml"):
            ran = self.run_playbook(playbook, here)
            self.assertGreater(len(ran), 1, f"{playbook} stopped at the name check: {ran}")
            self.assertIn("observability node address is set", ran[0][0])
            guard = ran[0][1]
            self.assertNotIn(self.MARKER, str(guard), playbook)
            self.assertFalse(guard.get("failed"), playbook)
            self.assertFalse(guard.get("skipped"), f"{playbook}: the name check did not run")
            self.assertEqual(guard.get("msg"), "All assertions passed", playbook)
            self.assertIn(self.MARKER, ran[1][1]["msg"], f"{playbook}: {ran[1]}")


if __name__ == "__main__":
    unittest.main()
