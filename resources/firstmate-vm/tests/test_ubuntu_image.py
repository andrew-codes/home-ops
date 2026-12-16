"""Runs ubuntu_image.build with a stand-in docker for the days that Ubuntu's archives are down.

The captain's ruling: an image that cannot be built from the snapshot is built from the live archive.
One that neither can build fails the tests that need it. Nothing else runs the backup build while the
snapshot server is up.
"""

import contextlib
import io
import os
import pathlib
import tempfile
import unittest
from unittest import mock

import ubuntu_image

# Fails as docker does when a step cannot read its archive: the snapshot is down, the live archive
# cannot be reached while it is blocked, and it is down too when LIVE_ARCHIVE_DOWN is set.
DOCKER = """#!/bin/sh
dockerfile=$(cat)
case "$dockerfile" in *snapshot.ubuntu.com*) echo "snapshot.ubuntu.com 503 Service Unavailable" >&2; exit 1 ;; esac
case "$*" in *archive.ubuntu.com:127.0.0.1*) echo "archive.ubuntu.com Connection refused" >&2; exit 1 ;; esac
[ -z "${LIVE_ARCHIVE_DOWN:-}" ] || { echo "archive.ubuntu.com Mirror sync in progress?" >&2; exit 1; }
printf '%s\\n' "$dockerfile" >"$BUILT"
"""
STEPS = "RUN apt-get update && apt-get install -y jq\n"


class SnapshotOutageTests(unittest.TestCase):
    def build(self, **environment):
        scratch = tempfile.TemporaryDirectory()
        self.addCleanup(scratch.cleanup)
        docker = pathlib.Path(scratch.name) / "docker"
        docker.write_text(DOCKER)
        docker.chmod(0o755)
        self.built = pathlib.Path(scratch.name) / "built"
        self.notice = io.StringIO()
        environment |= {"PATH": f"{scratch.name}:{os.environ['PATH']}", "BUILT": str(self.built)}
        with mock.patch.dict(os.environ, environment), contextlib.redirect_stderr(self.notice):
            ubuntu_image.build("outage-test:latest", STEPS)

    def test_the_live_archive_builds_the_image_and_the_log_says_why(self):
        self.build()
        self.assertTrue(self.built.read_text().endswith(STEPS), self.built.read_text())
        self.assertIn("snapshot.ubuntu.com 503 Service Unavailable", self.notice.getvalue())

    def test_an_image_neither_archive_can_build_raises_with_both_causes(self):
        with self.assertRaises(AssertionError) as failure:
            self.build(LIVE_ARCHIVE_DOWN="1")
        self.assertIn("snapshot.ubuntu.com 503 Service Unavailable", str(failure.exception))
        self.assertIn("archive.ubuntu.com Mirror sync in progress?", str(failure.exception))


if __name__ == "__main__":
    unittest.main()
