#!/usr/bin/env python3
"""Run the scripts tests listed in a file, one command per line, in order.

Blank lines and lines starting with # are skipped. The first command that fails
stops the run, and its exit code becomes the run's exit code, as the && chain did.
To add a test, add its command as a new line in tests/scripts-tests.txt.
"""

import subprocess
import sys


def main(argv):
    with open(argv[1]) as listing:
        commands = [line.strip() for line in listing]
    for command in commands:
        if not command or command.startswith("#"):
            continue
        print(f"+ {command}", flush=True)
        result = subprocess.run(command, shell=True)
        if result.returncode:
            return result.returncode
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
