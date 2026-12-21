"""Splits this project's Python tests into parts for CI and runs one part.

    python3 tests/ci_parts.py --part 0 --parts 4 --processes 4   run part 0 of 4 in 4 processes
    python3 tests/ci_parts.py --list --parts 4 --processes 4     print each process's tests

The tests are found by the same discovery as `python3 -m unittest discover -s tests`, so a new
test lands in a part without anyone listing it. A part holds whole units: a class with a
setUpClass is one unit, because it builds a Docker image once for all its tests and two
processes would build it twice; every other test is a unit of its own. Units go to
parts * processes buckets by weight, heaviest first, and bucket b belongs to part b % parts.
"""

import argparse
import os
import pathlib
import re
import subprocess
import sys
import tempfile
import unittest

TESTS = pathlib.Path(__file__).resolve().parent
APP = TESTS.parent

# Seconds one unit runs, read from a CI run's "Slowest test durations". A unit not listed weighs 1.
# A stale entry only unbalances the parts; every unit still runs in exactly one.
WEIGHTS = {}
DEFAULT_WEIGHT = 1


def flatten(suite):
    for item in suite:
        if isinstance(item, unittest.TestSuite):
            yield from flatten(item)
        else:
            yield item


def discover():
    """Every test discovery finds, as (id, unit key) pairs. An import failure is an error."""
    sys.path.insert(0, str(TESTS))
    suite = unittest.TestLoader().discover(str(TESTS), top_level_dir=str(TESTS))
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
    """Maps each bucket to the test ids it runs; every id lands in exactly one bucket."""
    units = {}
    for test_id, unit in found:
        units.setdefault(unit, []).append(test_id)
    load = [0] * buckets
    result = [[] for _ in range(buckets)]
    for unit in sorted(units, key=lambda u: (-WEIGHTS.get(u, DEFAULT_WEIGHT * len(units[u])), u)):
        weight = WEIGHTS.get(unit, DEFAULT_WEIGHT * len(units[unit]))
        bucket = min(range(buckets), key=lambda b: (load[b], b))
        load[bucket] += weight
        result[bucket].extend(sorted(units[unit]))
    return result


def part_processes(found, part, parts, processes):
    return [ids for b, ids in enumerate(assign(found, parts * processes)) if b % parts == part and ids]


def run_process(ids, log):
    # Not discover: it would run everything. -m unittest takes test ids and runs them in order.
    command = [sys.executable, "-m", "unittest", "--durations", "0", *ids]
    return subprocess.Popen(command, cwd=TESTS, stdout=log, stderr=subprocess.STDOUT, text=True)


def summarize(outputs):
    ran = skipped = 0
    slowest = []
    for text in outputs:
        match = re.search(r"^Ran (\d+) tests? in", text, re.M)
        ran += int(match.group(1)) if match else 0
        match = re.search(r"skipped=(\d+)", text)
        skipped += int(match.group(1)) if match else 0
        section = text.split("Slowest test durations", 1)[-1] if "Slowest test durations" in text else ""
        slowest += re.findall(r"^([\d.]+)s (.+)$", section, re.M)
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
        for index, ids in enumerate(groups):
            print(f"part {args.part} process {index}: {len(ids)} tests")
            for test_id in ids:
                print(f"  {test_id}")
        return 0
    print(f"part {args.part + 1} of {args.parts}: {sum(map(len, groups))} of {len(found)} tests in {len(groups)} processes", flush=True)
    with tempfile.TemporaryDirectory() as work:
        logs = [open(pathlib.Path(work) / f"{i}.log", "w+") for i in range(len(groups))]
        running = [run_process(ids, log) for ids, log in zip(groups, logs)]
        codes = [process.wait() for process in running]
        outputs = []
        for index, log in enumerate(logs):
            log.seek(0)
            text = log.read()
            outputs.append(text)
            print(f"::group::part {args.part + 1} process {index + 1} (exit {codes[index]})")
            print(text)
            print("::endgroup::", flush=True)
    ran, skipped, slowest = summarize(outputs)
    print(f"part {args.part + 1} of {args.parts}: ran {ran} tests, skipped {skipped}")
    print(f"slowest tests in part {args.part + 1}:")
    for seconds, name in slowest[: args.slowest]:
        print(f"  {seconds:8.2f}s {name}")
    return 1 if any(codes) else 0


if __name__ == "__main__":
    os.chdir(APP)
    sys.exit(main())
