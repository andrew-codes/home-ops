"""Builds the tests' Ubuntu 24.04 images (the guest's release) from one dated state of the archive.

The live archive is a set of mirrors that take an update hours apart. A build that gets the package
list from an updated mirror and the files from one that is not fails, whatever the test is about.
snapshot.ubuntu.com serves the whole archive as it was at one moment, so a build reads the same list
and the same files on every run.
"""

import subprocess

# Move these two together, and keep the snapshot no older than the image: apt cannot install a
# package that needs an exact version of one the image already holds in a newer version.
UBUNTU = "ubuntu:24.04@sha256:b70dd3c4c01054b2d52f59986b17a9b070612a0a8eee1bc8a8dde885bd120e18"  # 2026-12-14
SNAPSHOT = "https://snapshot.ubuntu.com/ubuntu/20261216T000000Z/"
LIVE_ARCHIVE = ("archive.ubuntu.com", "security.ubuntu.com", "ports.ubuntu.com")
# The image has no CA certificates and the snapshot is served over https only. Skipping the
# certificate check is safe: apt still checks the archive's signature and every package's hash.
# Without Error-Mode, `apt-get update` exits 0 when a package list cannot be read, and the install
# after it fails for a reason that hides the cause.
DOCKERFILE = f"""FROM {UBUNTU}
RUN sed -i 's|^URIs: .*|URIs: {SNAPSHOT}|' /etc/apt/sources.list.d/ubuntu.sources \\
    && echo 'Acquire::https::Verify-Peer "false"; APT::Update::Error-Mode "any";' >/etc/apt/apt.conf.d/snapshot
"""


def build(tag, steps):
    """Builds the Dockerfile `steps` on top of Ubuntu 24.04 and raises when that fails."""
    command = ["docker", "build", "--tag", tag]
    for host in LIVE_ARCHIVE:
        # A step that still reads the live archive fails on every run, not only on the days its
        # mirrors disagree.
        command += ["--add-host", f"{host}:127.0.0.1"]
    result = subprocess.run([*command, "-"], input=DOCKERFILE + steps, text=True, capture_output=True)
    if result.returncode != 0:
        raise AssertionError("could not build the test image:\n" + result.stderr[-2000:])
