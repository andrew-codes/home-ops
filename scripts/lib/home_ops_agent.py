import os
from pathlib import Path
import subprocess
import sys


def main():
    result = 1
    try:
        private_key = sys.stdin.buffer.read()
        if private_key:
            added = subprocess.run(['/usr/bin/ssh-add', '-'], input=private_key,
                                   stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=30)
            del private_key
            if added.returncode == 0:
                yarn = str(Path.cwd() / '.yarn/releases/yarn-4.17.0.cjs')
                target = subprocess.run([sys.argv[1], yarn, 'nx', 'run', 'pihole:phone-status',
                                         '--skip-nx-cache', '--output-style=stream'],
                                        stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=60)
                result = 0 if target.returncode == 0 else 1
    except (OSError, IndexError, subprocess.TimeoutExpired):
        result = 1
    finally:
        try:
            stopped = subprocess.run(['/usr/bin/ssh-agent', '-k'], stdout=subprocess.DEVNULL,
                                     stderr=subprocess.DEVNULL, timeout=5)
            if stopped.returncode or Path(os.environ['SSH_AUTH_SOCK']).exists():
                result = 1
        except (OSError, KeyError, subprocess.TimeoutExpired):
            result = 1
    return result


if __name__ == '__main__':
    sys.exit(main())
