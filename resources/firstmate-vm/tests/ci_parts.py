"""Splits this project's Python tests into parts for CI and runs one part.

    python3 tests/ci_parts.py --part 0 --parts 4 --processes 4   run part 0 of 4 in 4 processes
    python3 tests/ci_parts.py --list --parts 4 --processes 4     print each process's tests

The tests are found by the same discovery as `python3 -m unittest discover -s tests`, so a new
test lands in a part without anyone listing it. A part holds whole units, the same ones that
run_in_parallel.py keeps in one process: the tests of a class or module with a shared fixture,
such as a Docker image that two processes would build twice, or of a class skipped as a whole;
every other test is a unit of its own. Units go to parts * processes buckets by weight, heaviest
first, and bucket b belongs to part b % parts.
"""

import argparse
import os
import pathlib
import subprocess
import sys
import tempfile
import time
import unittest
from concurrent.futures import ThreadPoolExecutor

import run_in_parallel

TESTS = pathlib.Path(__file__).resolve().parent
APP = TESTS.parent

# Seconds a unit takes on a hosted runner, read from a CI run: each class with a fixture builds its
# Docker image once ("tests kept together" in a part's log), each test_verify test runs the
# whole verify playbook, and each test_resize_disk test runs the resize playbook for many hosts. A
# unit matching neither weighs DEFAULT_WEIGHT for each test it holds.
# A stale number only unbalances the parts; every unit still runs in exactly one.
WEIGHTS = {
    "test_gcx.GcxTests": 203,
    "test_unlock_keyring.UnlockKeyringTests": 263,
    "test_keyring_credential.KeyringCredentialTests": 211,
    "test_infinitary_computers.DashboardTests": 40,
    "test_otel_collector.SpendPipelineTests": 40,
    "test_otel_collector.AtMostOnceTests": 40,
    "test_otel_collector.ProvisionedDashboardTests": 25,
    "test_otel_collector.PackageInstallInGuestTests": 25,
}
PREFIX_WEIGHTS = {"test_verify.": 20, "test_resize_disk.": 40}
DEFAULT_WEIGHT = 1
# Names the invocation that runs the units of a single test.
SINGLES = "the tests that share nothing"


def weight(unit, ids):
    if unit in WEIGHTS:
        return WEIGHTS[unit]
    return sum(next((w for prefix, w in PREFIX_WEIGHTS.items() if i.startswith(prefix)), DEFAULT_WEIGHT) for i in ids)


def discover(tests=TESTS):
    """Every test discovery finds, as (id, unit key) pairs. An import failure is an error."""
    sys.path.insert(0, str(tests))
    suite = unittest.TestLoader().discover(str(tests), top_level_dir=str(tests))
    found = []
    for test in run_in_parallel.flatten(suite):
        test_id = test.id()
        if test_id.startswith("unittest.loader._FailedTest"):
            raise SystemExit(f"a test module cannot be imported: {test_id}")
        found.append((test_id, run_in_parallel.unit_name(test)))
    return found


def assign(found, buckets):
    """Maps each bucket to its units, as (unit key, test ids); every id lands in exactly one."""
    units = {}
    for test_id, unit in found:
        units.setdefault(unit, []).append(test_id)
    weights = {u: weight(u, ids) for u, ids in units.items()}
    load = [0] * buckets
    result = [[] for _ in range(buckets)]
    for unit in sorted(units, key=lambda u: (-weights[u], u)):
        bucket = min(range(buckets), key=lambda b: (load[b], b))
        load[bucket] += weights[unit]
        result[bucket].append((unit, sorted(units[unit])))
    return result


def part_processes(found, part, parts, processes):
    """The units of each of the part's processes."""
    return [units for b, units in enumerate(assign(found, parts * processes)) if b % parts == part and units]


def part_ids(found, part, parts, processes):
    return [i for units in part_processes(found, part, parts, processes) for _, ids in units for i in ids]


def run_units(units):
    """Runs a process's units, those of a single test in one invocation and every other one on its own.

    unittest's per-test durations leave out setUpClass, where a class builds its Docker image, so a
    unit that holds tests together is timed as a whole.
    Returns a run_in_parallel.Unit for each invocation, named SINGLES or after its unit.
    """
    singles = [unit for unit, ids in units if ids == [unit]]
    invocations = [(SINGLES, singles)] if singles else []
    invocations += [(unit, [unit]) for unit, ids in units if ids != [unit]]
    done = []
    with tempfile.TemporaryDirectory() as folder:
        for number, (name, names) in enumerate(invocations):
            path = os.path.join(folder, f"{number}.json")
            started = time.monotonic()
            process = subprocess.run([sys.executable, run_in_parallel.SELF, "--result", path, *names], cwd=TESTS,
                                     stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
            done.append(run_in_parallel.Unit(name, process.returncode, process.stdout, time.monotonic() - started,
                                             run_in_parallel.read_result(path)))
    return done


def report(label, processes, slowest):
    """Prints what each process's invocations did and what they add up to. Returns the part's exit code."""
    for number, units in enumerate(processes, 1):
        print(f"::group::{label} process {number} ({'passed' if all(unit.passed() for unit in units) else 'FAILED'})")
        for unit in units:
            print(f"--- {unit.name}\n{unit.output}")
            print(unit.result["report"] if unit.result
                  else f"The process ended (exit code {unit.returncode}) before unittest reported on its tests.")
            if unit.result and unit.result["successful"] and not unit.passed():
                print(f"The process failed (exit code {unit.returncode}) after unittest reported.")
        print("::endgroup::", flush=True)
    every = [unit for units in processes for unit in units]
    results = [unit.result for unit in every if unit.result]
    ran, skipped = sum(result["ran"] for result in results), sum(result["counts"]["skipped"] for result in results)
    lost = len(every) - len(results)
    print(f"{label}: ran {ran} tests, skipped {skipped}"
          + (f"; processes that ended before unittest reported, so their tests are not counted: {lost}" if lost else ""))
    print(f"slowest tests in {label}, setUpClass not counted:")
    durations = sorted(((seconds, test) for result in results for test, seconds in result["durations"]), reverse=True)
    for seconds, test in durations[:slowest]:
        print(f"  {seconds:8.2f}s {test}")
    print(f"tests kept together in {label}, with their fixture:")
    for unit in sorted(every, key=lambda unit: -unit.seconds):
        if unit.name != SINGLES:
            print(f"  {unit.seconds:8.2f}s {unit.name}")
    return 0 if all(unit.passed() for unit in every) else 1


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--part", type=int, default=0)
    parser.add_argument("--parts", type=int, default=4)
    parser.add_argument("--processes", type=int, default=4)
    parser.add_argument("--list", action="store_true")
    parser.add_argument("--slowest", type=int, default=40)
    args = parser.parse_args()
    if not 0 <= args.part < args.parts:
        raise SystemExit(f"--part must be from 0 to {args.parts - 1}")
    found = discover()
    groups = part_processes(found, args.part, args.parts, args.processes)
    if args.list:
        for index, units in enumerate(groups):
            ids = [i for _, unit_ids in units for i in unit_ids]
            print(f"part {args.part} process {index}: {len(ids)} tests")
            for test_id in ids:
                print(f"  {test_id}")
        return 0
    label = f"part {args.part + 1} of {args.parts}"
    count = sum(len(ids) for units in groups for _, ids in units)
    print(f"{label}: {count} of {len(found)} tests in {len(groups)} processes", flush=True)
    with ThreadPoolExecutor(max_workers=max(len(groups), 1)) as pool:
        return report(label, list(pool.map(run_units, groups)), args.slowest)


if __name__ == "__main__":
    os.chdir(APP)
    sys.exit(main())
