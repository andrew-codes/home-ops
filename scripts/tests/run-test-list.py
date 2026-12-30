#!/usr/bin/env python3
"""Run the scripts tests: the listed commands in order, then each opt-in auto-* test file in tests/.

Blank lines and lines starting with # are skipped. The first command that fails
stops the run, and its exit code becomes the run's exit code. A list with no
commands fails, so an empty list cannot pass silently.

A new test needs no line in the list. Name it tests/auto-<name>, make it
executable with its own interpreter line, and it runs directly by path after the
list. The list must never name an auto-* file, and no other file runs this way,
so adding a test never edits the list and two branches that add tests do not conflict.
"""

import pathlib
import subprocess
import sys


def run(command, argv=None):
    print(f"+ {command}", flush=True)
    try:
        return subprocess.run(argv or command, shell=argv is None).returncode
    except OSError as error:
        print(error, file=sys.stderr)
        return 126


def main(argv):
    with open(argv[1]) as listing:
        commands = [line.strip() for line in listing]
    commands = [line for line in commands if line and not line.startswith("#")]
    if not commands:
        print(f"no commands in {argv[1]}", file=sys.stderr)
        return 1
    for command in commands:
        code = run(command)
        if code:
            return code
    for path in sorted(pathlib.Path("tests").glob("auto-*")):
        if path.is_file():
            code = run(f"./{path.as_posix()}", argv=[f"./{path.as_posix()}"])
            if code:
                return code
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
