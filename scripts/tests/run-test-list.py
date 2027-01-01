#!/usr/bin/env python3
"""Run the scripts tests: the listed commands in order, then each opt-in auto-* test file in tests/.

Blank lines and lines starting with # are skipped. The first command that fails
stops the run, and its exit code becomes the run's exit code. A list with no
commands fails, so an empty list cannot pass silently.

A new test needs no line in the list. Name it tests/auto-<name>, make it
executable with its own interpreter line, and it runs directly by path after the
list. The list must never name an auto-* file, and no other file runs this way,
so adding a test never edits the list and two branches that add tests do not conflict.

CI runs the same commands and files in parts: scripts/bin/ci-test-parts.py picks them.
"""

import pathlib
import subprocess
import sys
import time


def run(command, argv=None):
    print(f"+ {command}", flush=True)
    start = time.monotonic()
    try:
        return subprocess.run(argv or command, shell=argv is None).returncode
    except OSError as error:
        print(error, file=sys.stderr)
        return 126
    finally:
        # The measured times the CI parts are balanced by.
        print(f"took {time.monotonic() - start:.0f}s: {command}", flush=True)


def listed_commands(listing):
    with open(listing) as lines:
        commands = [line.strip() for line in lines]
    return [line for line in commands if line and not line.startswith("#")]


def auto_tests():
    return [path.as_posix() for path in sorted(pathlib.Path("tests").glob("auto-*")) if path.is_file()]


def run_tests(commands, autos):
    for command in commands:
        code = run(command)
        if code:
            return code
    for path in autos:
        code = run(f"./{path}", argv=[f"./{path}"])
        if code:
            return code
    return 0


def main(argv):
    commands = listed_commands(argv[1])
    if not commands:
        print(f"no commands in {argv[1]}", file=sys.stderr)
        return 1
    return run_tests(commands, auto_tests())


if __name__ == "__main__":
    sys.exit(main(sys.argv))
