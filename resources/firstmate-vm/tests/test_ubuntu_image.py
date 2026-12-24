"""Runs ubuntu_image.build with a stand-in docker for the days that Ubuntu's archives are down or stall.

The captain's ruling: an image that cannot be built from the snapshot is built from the live archive.
One that neither can build fails the tests that need it. A build that stalls counts as one that
failed, after a set time and with the stalled step named: one stall once held a pull request's check
for two hours. Nothing else runs the backup build while the snapshot server is up.
"""

import contextlib
import io
import os
import pathlib
import tempfile
import unittest
from unittest import mock

import leftovers
import ubuntu_image

leftovers.begin()

FIXTURES = pathlib.Path(__file__).resolve().parent / "fixtures"
# Ends as docker does. A failing step cannot read its archive: the snapshot is down, the live archive
# cannot be reached while it is blocked, and it is down too when LIVE says so. A stalled build prints
# what docker 29 printed for one whose downloads had slowed to a trickle, or nothing at all.
DOCKER = """#!/bin/sh
dockerfile=$(cat)
stall() { cat "$1" >&2; exec sleep 60; }
case "$dockerfile" in *snapshot.ubuntu.com*)
    case "$SNAPSHOT" in
        down) echo "snapshot.ubuntu.com 503 Service Unavailable" >&2; exit 1 ;;
        stalled) stall "$FIXTURES/docker-build-stalled-in-pull.txt" ;;
        silent) stall /dev/null ;;
    esac ;;
esac
case "$*" in *archive.ubuntu.com:127.0.0.1*) echo "archive.ubuntu.com Connection refused" >&2; exit 1 ;; esac
case "$LIVE" in
    down) echo "archive.ubuntu.com Mirror sync in progress?" >&2; exit 1 ;;
    stalled) stall "$FIXTURES/docker-build-stalled-in-apt.txt" ;;
esac
printf '%s\\n' "$dockerfile" >"$BUILT"
"""
STEPS = "RUN apt-get update && apt-get install -y jq\n"
# What the log has to say about each way a build ends without an image.
SNAPSHOT_CAUSES = {
    "down": "snapshot.ubuntu.com 503 Service Unavailable",
    "stalled": "stopped after 3 s, stalled at: [1/4] FROM docker.io/library/ubuntu:24.04@"
               "sha256:b70dd3c4c01054b2d52f59986b17a9b070612a0a8eee1bc8a8dde885bd120e18\n",
    "silent": "stopped after 3 s, stalled at: docker itself, with no step running\n",
}
LIVE_CAUSES = {
    "down": "archive.ubuntu.com Mirror sync in progress?",
    "stalled": "stopped after 3 s, stalled at: [3/3] RUN apt-get update && apt-get install -y jq\n",
}


@mock.patch.object(ubuntu_image, "BUILD_LIMIT_SECONDS", 3)
class SnapshotOutageTests(unittest.TestCase):
    def build(self, snapshot, live):
        scratch = tempfile.TemporaryDirectory()
        self.addCleanup(scratch.cleanup)
        docker = pathlib.Path(scratch.name) / "docker"
        docker.write_text(DOCKER)
        docker.chmod(0o755)
        self.built = pathlib.Path(scratch.name) / "built"
        self.notice = io.StringIO()
        environment = {
            "PATH": f"{scratch.name}:{os.environ['PATH']}", "BUILT": str(self.built), "FIXTURES": str(FIXTURES),
            "SNAPSHOT": snapshot, "LIVE": live}
        with mock.patch.dict(os.environ, environment), contextlib.redirect_stderr(self.notice):
            ubuntu_image.build("outage-test:latest", STEPS)

    def test_the_live_archive_builds_the_image_and_the_log_says_why(self):
        for snapshot, cause in SNAPSHOT_CAUSES.items():
            with self.subTest(snapshot=snapshot):
                self.build(snapshot, live="up")
                self.assertTrue(self.built.read_text().endswith(STEPS), self.built.read_text())
                self.assertIn(cause, self.notice.getvalue())

    def test_an_image_neither_archive_can_build_raises_with_both_causes(self):
        for snapshot, snapshot_cause in SNAPSHOT_CAUSES.items():
            for live, live_cause in LIVE_CAUSES.items():
                with self.subTest(snapshot=snapshot, live=live):
                    with self.assertRaises(AssertionError) as failure:
                        self.build(snapshot, live)
                    self.assertIn(snapshot_cause, str(failure.exception))
                    self.assertIn(live_cause, str(failure.exception))


if __name__ == "__main__":
    unittest.main()
