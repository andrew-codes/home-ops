"""Splits this project's Python tests into parts for CI and runs one part.

    python3 tests/ci_parts.py --part 0 --parts 4 --processes 4   run part 0 of 4 in 4 processes
    python3 tests/ci_parts.py --list --parts 4 --processes 4     print each process's tests

The tests are found by the same discovery as `python3 -m unittest discover -s tests`, so a new
test lands in a part without anyone listing it. A part holds whole units: a class with a
setUpClass is one unit, because it builds a Docker image once for all its tests and two
processes would build it twice; every other test is a unit of its own. Units go to
parts * processes buckets by weight, heaviest first, and bucket b belongs to part b % parts.

A part fails when a test skips, other than those that run only inside the disposable guest. A
test here skips when a tool or the Docker daemon it needs is missing, and Nx stores a passing part
for reuse, so a pass must mean every test ran.
"""

import argparse
import os
import pathlib
import re
import subprocess
import sys
import time
import unittest
from concurrent.futures import ThreadPoolExecutor

TESTS = pathlib.Path(__file__).resolve().parent
APP = TESTS.parent

# Seconds a unit takes on a hosted runner, read from a CI run: each class with a fixture builds its
# Docker image once ("classes with a fixture" in a part's log), and each test_verify test runs the
# whole verify playbook. A unit matching neither weighs DEFAULT_WEIGHT for each test it holds.
# A stale number only unbalances the parts; every unit still runs in exactly one.
WEIGHTS = {
    "test_gcx.GcxTests": 203,
    "test_unlock_keyring.UnlockKeyringTests": 263,
    "test_keyring_credential.KeyringCredentialTests": 211,
    "test_otel_collector.SpendPipelineTests": 40,
    "test_otel_collector.AtMostOnceTests": 40,
    "test_otel_collector.ProvisionedDashboardTests": 25,
    "test_otel_collector.PackageInstallInGuestTests": 25,
}
PREFIX_WEIGHTS = {"test_verify.": 20}
DEFAULT_WEIGHT = 1
# These run only inside the Ubuntu guest that test_otel_collector.PackageInstallInGuestTests
# starts, which fails when one of them skips there; everywhere else they skip.
GUEST_ONLY = ("test_deploy.OtelCollectorPackageGuestTests.",)
SKIPPED = "ci_parts skipped: "
# python3 -m unittest with each skipped test named after its summary; unittest itself names none.
RUN_TESTS = f"""
import sys, unittest
program = unittest.main(module=None, argv=["unittest", *sys.argv[1:]], exit=False,
                        testRunner=unittest.TextTestRunner(durations=0))
for test, _ in program.result.skipped:
    print("{SKIPPED}" + test.id())
sys.exit(not program.result.wasSuccessful())
"""


def weight(unit, ids):
    if unit in WEIGHTS:
        return WEIGHTS[unit]
    return sum(next((w for prefix, w in PREFIX_WEIGHTS.items() if i.startswith(prefix)), DEFAULT_WEIGHT) for i in ids)


def flatten(suite):
    for item in suite:
        if isinstance(item, unittest.TestSuite):
            yield from flatten(item)
        else:
            yield item


def discover(tests=TESTS):
    """Every test discovery finds, as (id, unit key) pairs. An import failure is an error."""
    sys.path.insert(0, str(tests))
    suite = unittest.TestLoader().discover(str(tests), top_level_dir=str(tests))
    found = []
    for test in flatten(suite):
        test_id = test.id()
        if test_id.startswith("unittest.loader._FailedTest"):
            raise SystemExit(f"a test module cannot be imported: {test_id}")
        cls = type(test)
        own_set_up_class = cls.setUpClass.__func__ is not unittest.TestCase.setUpClass.__func__
        unit = f"{cls.__module__}.{cls.__qualname__}" if own_set_up_class else test_id
        found.append((test_id, unit))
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
    """Runs a process's units one after another, each class with a fixture on its own.

    unittest's per-test durations leave out setUpClass, where a class builds its Docker image, so
    a unit with a fixture is timed as a whole. Every other test runs in one invocation.
    Returns (exit code, output, [(seconds, unit)] for the fixture units).
    """
    fixtures = [(unit, ids) for unit, ids in units if ids != [unit]]
    others = [i for unit, ids in units if (unit, ids) not in fixtures for i in ids]
    invocations = ([("the tests without a fixture", others)] if others else []) + fixtures
    code, output, timed = 0, "", []
    for name, ids in invocations:
        started = time.monotonic()
        # Not discover: it would run everything. unittest takes test ids and runs them in order.
        done = subprocess.run([sys.executable, "-c", RUN_TESTS, *ids], cwd=TESTS,
                              stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
        code = code or done.returncode
        output += f"--- {name}\n{done.stdout}\n"
        if (name, ids) in fixtures:
            timed.append((time.monotonic() - started, name))
    return code, output, timed


def summarize(outputs):
    ran = 0
    skipped = []
    slowest = []
    for text in outputs:
        ran += sum(int(n) for n in re.findall(r"^Ran (\d+) tests? in", text, re.M))
        skipped += re.findall(f"^{SKIPPED}(.+)$", text, re.M)
        for section in text.split("Slowest test durations")[1:]:
            slowest += re.findall(r"^([\d.]+)s (.+)$", section.split("\n\n")[0], re.M)
    return ran, skipped, sorted(((float(s), n) for s, n in slowest), reverse=True)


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
        results = list(pool.map(run_units, groups))
    for index, (code, output, _) in enumerate(results):
        print(f"::group::{label} process {index + 1} (exit {code})")
        print(output)
        print("::endgroup::", flush=True)
    ran, skipped, slowest = summarize([output for _, output, _ in results])
    print(f"{label}: ran {ran} tests, skipped {len(skipped)}")
    print(f"slowest tests in {label}, setUpClass not counted:")
    for seconds, name in slowest[: args.slowest]:
        print(f"  {seconds:8.2f}s {name}")
    print(f"classes with a fixture in {label}, fixture and tests together:")
    for seconds, name in sorted((t for _, _, timed in results for t in timed), reverse=True):
        print(f"  {seconds:8.2f}s {name}")
    outside = [i for i in skipped if not i.startswith(GUEST_ONLY)]
    if outside:
        print(f"{label} fails: {len(outside)} tests that do not run only in the guest skipped, "
              "so a tool or the Docker daemon they need is missing:")
        for test_id in outside:
            print(f"  {test_id}")
        return 1
    return 1 if any(code for code, _, _ in results) else 0


if __name__ == "__main__":
    os.chdir(APP)
    sys.exit(main())
