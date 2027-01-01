#!/usr/bin/env python3
"""Select the test work for the parallel CI jobs."""

import argparse
import importlib.util
import json
import os
import pathlib
import re
import shlex
import subprocess
import sys

ROOT = pathlib.Path(__file__).resolve().parents[2]
PVE = ROOT / "apps/pve"
SCRIPTS = ROOT / "scripts"

# Keep the slow bounded and SSH suites apart; update the list when a test file is added.
PVE_PARTS = (
    ("test_storage_guard_bounded.py", "test_storage_guard.py", "test_storage_guard_stack.py", "test_nvme_health.py"),
    ("test_cluster_ssh.py", "test_cluster_pbs_handshake.py", "test_cluster_helpers.py", "test_ssh_keys.py", "test_check_key_copy.py", "test_cluster_playbook.py"),
    ("test_cluster_join.py", "test_pve_cluster.py", "test_join_order.py", "test_join_order_spec.py", "test_reach_order_spec.py"),
    ("test_gpu_inspect.py", "test_playbook_tasks.py", "test_pve_host.py", "test_pve_host_coverage.py", "test_pve_host_network.py", "test_pve_lxc_cgroup.py", "test_pve_nodes.py", "test_pve_storage_nic.py", "test_pve_trim.py", "test_vm_drive.py"),
)
# The lines of scripts/tests/scripts-tests.txt, split by measured time; update when a line is added.
# The firstmate key set-up test takes about as long as a whole other part, so it runs alone.
SCRIPTS_PARTS = (
    ("./tests/set-up-firstmate-keys.test.sh",),
    (
        "./tests/publish-flux-manifests.test.sh",
        "./tests/home-ops-jobs.test.sh",
        "./tests/home-ops-pve-read.test.sh",
    ),
    (
        "./tests/tailscale-macos.test.sh",
        "./tests/cloudflare-access-azure-idp.test.sh",
        "./tests/remodel-gallery-publish-video.test.sh",
        "./tests/remodel-gallery-hide-eadir.test.sh",
        "./tests/remodel-gallery-layout.test.sh",
        "./tests/unpublished-apps.test.sh",
        "./tests/flux-artifact.test.sh",
        "python3 tests/test_publish_tested.py",
        "./tests/with-stream-token.test.sh",
        "./tests/rotate-control4-owner-password.test.sh",
        "./tests/dependabot-pull-request.test.sh",
        "./tests/invoke-builds-executors-first.test.mjs",
        "./tests/lint-ansible-input.test.sh",
        "./tests/home-assistant-restore-check.test.sh",
        "python3 -m unittest discover -s tests -p test_ci_test_parts.py",
        "python3 tests/docs-check.test.py",
        "python3 tests/push-check.test.py",
        "python3 tests/home-ops-scope.test.py",
        "python3 tests/home-ops-b2-read.test.py",
        "python3 tests/save-probe-inventory.test.py",
        "./tests/home-ops-launcher.test.sh",
        "./tests/home-ops-changing-jobs.test.sh",
        "./tests/home-ops-token.test.sh",
        "./tests/home-ops-packages.test.sh",
        "./tests/home-ops-ssh.test.sh",
        "./tests/home-ops-disk-sync.test.sh",
        "./tests/home-ops-inputs.test.sh",
        "python3 tests/firstmate-keys-files.test.py",
        "python3 tests/test_run_test_list.py",
    ),
)
# tests/auto-* files need no entry: they are dealt out in name order to these parts.
SCRIPTS_AUTO_PARTS = (2, 3)
DEDICATED = {"firstmate-vm", "scripts", "pve", "windows-dev", "resource-windows-ci", "mac-mini", "pihole"}


def pve_parts(files, parts=PVE_PARTS):
    assigned = [name for part in parts for name in part]
    if any("/" in name for name in assigned):
        raise ValueError("nested pve test files need a discovery rule")
    if len(assigned) != len(set(assigned)):
        raise ValueError("a pve test file is assigned more than once")
    missing = set(files) - set(assigned)
    stale = set(assigned) - set(files)
    if missing or stale:
        raise ValueError(f"pve test file assignment differs: unassigned={sorted(missing)}, missing={sorted(stale)}")
    return parts


def words(command):
    """A command's words as the shell reads them, without a leading ./."""
    lexer = shlex.shlex(command, posix=True, punctuation_chars=True)
    lexer.whitespace_split = True
    return [word.removeprefix("./") for word in lexer]


def invoked(command):
    """The files under tests/ a command runs, for the forms the scripts tests use; none for any other."""
    line = words(command)
    # unittest discovery imports a file directly in tests/ whose name is a module name, and no other.
    if line[:-1] == ["python3", "-m", "unittest", "discover", "-s", "tests", "-p"]:
        return {f"tests/{line[-1]}"} if re.fullmatch(r"(?i)[_a-z]\w*\.py", line[-1]) else set()
    # Only the one-file form: a longer line may go on to name paths Node never runs.
    if line[:2] == ["node", "--test"]:
        return set(line[2:]) if len(line) == 3 else set()
    if line[:1] == ["python3"]:
        return set(line[1:2])
    return set(line[:1])


def scripts_parts(commands, autos, files, targets, parts=SCRIPTS_PARTS, auto_parts=SCRIPTS_AUTO_PARTS):
    """The (listed commands, auto-* files) of each part.

    commands are the test list's lines, autos the auto-* paths, files every path under
    scripts/tests and targets the commands of the test targets the CI parts depend on.
    """
    assigned = [command for part in parts for command in part]
    if len(assigned) != len(set(assigned)) or len(commands) != len(set(commands)):
        raise ValueError("a scripts test command is listed or assigned more than once")
    missing = set(commands) - set(assigned)
    stale = set(assigned) - set(commands)
    if missing or stale:
        raise ValueError(f"scripts test assignment differs: unassigned={sorted(missing)}, not listed={sorted(stale)}")
    # No line may name an auto-* file, by path or by name, whatever the line does with it.
    named = {word for command in commands for word in words(command)}
    twice = sorted(path for path in autos if {path, path.removeprefix("tests/")} & named)
    if twice:
        raise ValueError(f"auto-* files run without a list line, remove: {twice}")
    run = {path for command in [*commands, *targets] for path in invoked(command)}
    unrun = []
    for path in files:
        name = path.rsplit("/", 1)[-1]
        if not (".test." in name or (name.startswith("test") and name.endswith(".py"))) or path in autos:
            continue
        if path not in run:
            unrun.append(path)
    if unrun:
        raise ValueError(f"scripts test files that no part runs: {sorted(unrun)}")
    return [
        (list(part), sorted(autos)[auto_parts.index(number)::len(auto_parts)] if number in auto_parts else [])
        for number, part in enumerate(parts, 1)
    ]


def run_scripts(number):
    spec = importlib.util.spec_from_file_location("run_test_list", SCRIPTS / "tests/run-test-list.py")
    runner = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(runner)
    os.chdir(SCRIPTS)
    targets = json.loads((SCRIPTS / "project.json").read_text())["targets"]
    wired = {dependency for part in range(1, len(SCRIPTS_PARTS) + 1)
             for dependency in targets[f"ci-part-{part}"]["dependsOn"] if dependency.startswith("test/")}
    others = [targets[name]["options"]["command"] for name in wired]
    files = [path.as_posix() for path in pathlib.Path("tests").rglob("*")
             if path.is_file() and "__pycache__" not in path.parts]
    try:
        commands, autos = scripts_parts(runner.listed_commands("tests/scripts-tests.txt"),
                                        runner.auto_tests(), files, others)[number - 1]
    except ValueError as error:
        raise SystemExit(str(error)) from error
    if not commands and not autos:
        raise SystemExit("no scripts tests assigned")
    print(f"scripts part {number}: {len(commands)} listed commands, {len(autos)} auto-* files", flush=True)
    return runner.run_tests(commands, autos)


def project_parts(projects):
    remaining = sorted(set(projects) - DEDICATED)
    return remaining[::2], remaining[1::2]


def main():
    parser = argparse.ArgumentParser()
    sub = parser.add_subparsers(dest="command", required=True)
    pve = sub.add_parser("pve")
    pve.add_argument("part", type=int, choices=range(1, 5))
    scripts = sub.add_parser("scripts")
    scripts.add_argument("part", type=int, choices=range(1, len(SCRIPTS_PARTS) + 1))
    projects = sub.add_parser("projects")
    projects.add_argument("part", type=int, choices=(1, 2))
    args = parser.parse_args()
    if args.command == "scripts":
        return run_scripts(args.part)
    if args.command == "projects":
        result = subprocess.run(["yarn", "nx", "show", "projects", "--with-target", "test", "--json"], cwd=ROOT, check=True, stdout=subprocess.PIPE, stdin=subprocess.DEVNULL, text=True, env={**os.environ, "NX_DAEMON": "false"})
        names = project_parts(json.loads(result.stdout))[args.part - 1]
        if not names:
            raise SystemExit("no test projects assigned")
        print(",".join(names))
        return 0
    tests = PVE / "tests"
    files = [path.relative_to(tests).as_posix() for path in tests.rglob("test*.py")]
    try:
        selected = pve_parts(files)[args.part - 1]
    except ValueError as error:
        raise SystemExit(str(error)) from error
    print(f"pve part {args.part}: {len(selected)} of {len(files)} Python test files", flush=True)
    status = 0
    for name in selected:
        print(f"::group::{name}", flush=True)
        result = subprocess.run([sys.executable, "-m", "unittest", "discover", "-s", "tests", "-p", name], cwd=PVE)
        status |= bool(result.returncode)
        print("::endgroup::", flush=True)
    return int(status)


if __name__ == "__main__":
    sys.exit(main())
