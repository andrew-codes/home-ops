"""Builds the tests' Ubuntu 24.04 images (the guest's release) from one dated state of the archive.

The live archive is a set of mirrors that take an update hours apart. A build that gets the package
list from an updated mirror and the files from one that is not fails, whatever the test is about.
snapshot.ubuntu.com serves the whole archive as it was at one moment, so a build reads the same list
and the same files on every run. The live archive is the backup for when that one server is down or
so slow that the build stalls.
"""

import re
import subprocess
import sys

import leftovers

# Move these two together, and keep the snapshot no older than the image: apt cannot install a
# package that needs an exact version of one the image already holds in a newer version.
UBUNTU = "ubuntu:24.04@sha256:b70dd3c4c01054b2d52f59986b17a9b070612a0a8eee1bc8a8dde885bd120e18"  # 2026-12-14
SNAPSHOT = "https://snapshot.ubuntu.com/ubuntu/20261216T000000Z/"
LIVE_ARCHIVE = ("archive.ubuntu.com", "security.ubuntu.com", "ports.ubuntu.com")
# Without Error-Mode, `apt-get update` exits 0 when a package list cannot be read, and the install
# after it fails for a reason that hides the cause.
FROM_LIVE_ARCHIVE = f"""FROM {UBUNTU}
RUN echo 'APT::Update::Error-Mode "any";' >/etc/apt/apt.conf.d/error-mode
"""
# The image has no CA certificates and the snapshot is served over https only. Skipping the
# certificate check is safe: apt still checks the archive's signature and every package's hash.
FROM_SNAPSHOT = FROM_LIVE_ARCHIVE + f"""RUN sed -i 's|^URIs: .*|URIs: {SNAPSHOT}|' /etc/apt/sources.list.d/ubuntu.sources \\
    && echo 'Acquire::https::Verify-Peer "false";' >/etc/apt/apt.conf.d/snapshot
"""
# The limit cannot tell a stalled build from a slow one. On a slow day the snapshot server took seven
# minutes for an image and the live archive about one, so a slow build that is stopped loses little.
# The limit is above the eight minutes after which apt itself gives up on a server that never answers,
# because apt's error names that server.
BUILD_LIMIT_SECONDS = 600


def unfinished_steps(progress):
    """The steps that docker's plain progress output shows begun and not ended."""
    names, latest = {}, {}
    # "#4 [1/3] FROM ..." begins step 4 and "#4 DONE 1.8s" ends it. "#0" is a note on the builder.
    for number, text in re.findall(r"(?m)^#([1-9]\d*) (.+)$", progress):
        names.setdefault(number, text)
        latest[number] = text
    return [names[n] for n, text in latest.items() if not re.match(r"(DONE|CACHED|CANCELED|ERROR)\b", text)]


def docker_build(tag, dockerfile, *options):
    """Returns None when the image is built, and why not with the end of docker's output otherwise."""
    # Kept, because every run uses the same tag: a run that ended would take the image from another one still going.
    command = ["docker", "build", "--progress=plain", "--label", leftovers.KEPT, "--tag", tag, *options, "-"]
    try:
        # Stopping the docker client is enough: docker then cancels the build and its running step.
        result = subprocess.run(
            command, input=dockerfile, text=True, capture_output=True, timeout=BUILD_LIMIT_SECONDS)
    except subprocess.TimeoutExpired as stall:
        # Bytes in spite of text=True, and None when docker printed nothing.
        progress = (stall.stderr or b"").decode(errors="replace")
        steps = " and ".join(unfinished_steps(progress)) or "docker itself, with no step running"
        return f"stopped after {BUILD_LIMIT_SECONDS} s, stalled at: {steps}\n{progress[-2000:]}"
    return None if result.returncode == 0 else result.stderr[-2000:]


def build(tag, steps):
    """Builds the Dockerfile `steps` on top of Ubuntu 24.04 and raises when neither archive can."""
    # Blocked, so a step that reads the live archive shows up as a failed snapshot build on every
    # run, not only on the days the mirrors disagree.
    blocked = [f"--add-host={host}:127.0.0.1" for host in LIVE_ARCHIVE]
    snapshot_error = docker_build(tag, FROM_SNAPSHOT + steps, *blocked)
    if snapshot_error is None:
        return
    print(f"{tag}: no build from {SNAPSHOT}, trying the live archive:\n{snapshot_error}", file=sys.stderr)
    live_error = docker_build(tag, FROM_LIVE_ARCHIVE + steps)
    if live_error is not None:
        raise AssertionError(
            f"could not build the test image from the snapshot:\n{snapshot_error}\n"
            f"nor from the live archive:\n{live_error}"
        )
