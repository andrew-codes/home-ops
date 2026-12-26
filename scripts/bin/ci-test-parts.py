#!/usr/bin/env python3
"""Select the test work for the parallel CI jobs."""

import argparse
import json
import os
import pathlib
import subprocess
import sys

ROOT = pathlib.Path(__file__).resolve().parents[2]
PVE = ROOT / "apps/pve"

# Keep the slow bounded and SSH suites apart; update the list when a test file is added.
PVE_PARTS = (
    ("test_storage_guard_bounded.py", "test_storage_guard.py", "test_storage_guard_stack.py", "test_nvme_health.py"),
    ("test_cluster_ssh.py", "test_cluster_pbs_handshake.py", "test_cluster_helpers.py", "test_ssh_keys.py", "test_check_key_copy.py"),
    ("test_cluster_join.py", "test_cluster_playbook.py", "test_pve_cluster.py", "test_join_order.py", "test_join_order_spec.py", "test_reach_order_spec.py"),
    ("test_gpu_inspect.py", "test_playbook_tasks.py", "test_pve_host.py", "test_pve_host_coverage.py", "test_pve_host_network.py", "test_pve_lxc_cgroup.py", "test_pve_nodes.py", "test_pve_storage_nic.py", "test_pve_trim.py"),
)
DEDICATED = {"firstmate-vm", "pve", "windows-dev", "resource-windows-ci", "mac-runner"}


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


def project_parts(projects):
    remaining = sorted(set(projects) - DEDICATED)
    return remaining[::2], remaining[1::2]


def all_succeeded(results):
    return len(results) == 12 and all(result == "success" for result in results)


def main():
    parser = argparse.ArgumentParser()
    sub = parser.add_subparsers(dest="command", required=True)
    pve = sub.add_parser("pve")
    pve.add_argument("part", type=int, choices=range(1, 5))
    projects = sub.add_parser("projects")
    projects.add_argument("part", type=int, choices=(1, 2))
    gate = sub.add_parser("gate")
    gate.add_argument("results", nargs="+")
    args = parser.parse_args()
    if args.command == "gate":
        print("Test job results:", *args.results)
        return 0 if all_succeeded(args.results) else 1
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
