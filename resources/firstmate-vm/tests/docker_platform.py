"""The architecture of the Docker server that runs the tests' containers, as Go and Debian name it.

A test that puts a downloaded Linux binary into an image or container built for that server
needs the binary of the server's own architecture. On an Apple silicon Mac an amd64 binary runs
only while Docker's VM has an amd64 emulator registered, and a privileged container that starts
systemd removes every registration in the VM. The firstmate VM is amd64, so on an amd64 server,
as on CI, the tests use the very downloads the deployment pins.
"""

import functools
import shutil
import subprocess

KNOWN = ("amd64", "arm64")


@functools.cache
def arch():
    """amd64 or arm64; raises for any other server, which no test has pins for."""
    answer = subprocess.run(
        [shutil.which("docker") or "docker", "version", "--format", "{{.Server.Arch}}"],
        capture_output=True, text=True, stdin=subprocess.DEVNULL, timeout=60,
    )
    found = answer.stdout.strip()
    if answer.returncode != 0 or found not in KNOWN:
        raise AssertionError(f"the Docker server's architecture is {found or 'unknown'}, not one of {KNOWN}: {answer.stderr.strip()}")
    return found
