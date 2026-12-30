#!/usr/bin/env python3
"""Run the scripts tests: the listed commands in order, then any other test_*.py file in tests/.

Blank lines and lines starting with # are skipped. The first command that fails
stops the run, and its exit code becomes the run's exit code. A list with no
commands fails, so an empty list cannot pass silently.

A new Python unit test needs no line in the list: a test_*.py file in tests/ runs
after the list, unless the list already names it. Adding it therefore never edits
the list, so two branches that add tests do not conflict.
"""

import pathlib
import subprocess
import sys


def run(command, shell):
    print(f"+ {command}", flush=True)
    return subprocess.run(command, shell=shell).returncode


def main(argv):
    with open(argv[1]) as listing:
        commands = [line.strip() for line in listing]
    commands = [line for line in commands if line and not line.startswith("#")]
    if not commands:
        print(f"no commands in {argv[1]}", file=sys.stderr)
        return 1
    listed = {pathlib.PurePosixPath(word).name for command in commands for word in command.split()}
    for command in commands:
        code = run(command, shell=True)
        if code:
            return code
    for path in sorted(pathlib.Path("tests").glob("test_*.py")):
        if path.name in listed:
            continue
        code = run(f"python3 -m unittest discover -s tests -p {path.name}", shell=True)
        if code:
            return code
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
