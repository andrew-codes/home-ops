"""Runs src/deployment/files/kubectl-keyring-credential against a throwaway Secret Service.

Each test starts gnome-keyring on a private D-Bus session inside an Ubuntu 24.04 container
(the guest's release) and runs the helper once: with the token item unlocked, with it locked
(the state after a restart), and with no item at all. The intent is the brief's: unlocked
prints only the ExecCredential JSON, locked fails within seconds with no unlock prompt, and
missing fails with the way out. Needs docker and its `ubuntu:24.04` base; skipped without
docker. The first run builds the image (apt, needs the network). Run with
`python3 -m unittest discover -s tests` from resources/firstmate-vm.
"""

import json
import pathlib
import shutil
import subprocess
import unittest

APP = pathlib.Path(__file__).resolve().parent.parent
HELPER = APP / "src" / "deployment" / "files" / "kubectl-keyring-credential"
SCENARIO = APP / "tests" / "fixtures" / "keyring-scenario.sh"
DOCKER = shutil.which("docker")
IMAGE = "firstmate-vm-keyring-test:ubuntu-24.04"
TOKEN = "test-token-0123456789"
DOCKERFILE = """FROM ubuntu:24.04
RUN apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \\
    dbus gnome-keyring jq libglib2.0-bin libsecret-tools bc && rm -rf /var/lib/apt/lists/*
"""
# A locked keyring must not wait for a prompt; the helper bounds every call at 10 s, so
# answering well inside that proves it never reached secret-tool's unlock.
FAST_SECONDS = 5.0


def docker_usable():
    if not DOCKER:
        return False
    return subprocess.run([DOCKER, "image", "inspect", "ubuntu:24.04"], capture_output=True).returncode == 0 or (
        subprocess.run([DOCKER, "info"], capture_output=True).returncode == 0
    )


@unittest.skipUnless(docker_usable(), "docker is not available")
class KeyringCredentialTests(unittest.TestCase):
    helper = HELPER

    @classmethod
    def setUpClass(cls):
        build = subprocess.run(
            [DOCKER, "build", "--tag", IMAGE, "-"], input=DOCKERFILE, text=True, capture_output=True
        )
        if build.returncode != 0:
            raise AssertionError("could not build the test image:\n" + build.stderr[-2000:])

    def run_helper(self, scenario):
        result = subprocess.run(
            [
                DOCKER, "run", "--rm",
                "--volume", f"{self.helper}:/usr/local/bin/kubectl-keyring-credential:ro",
                "--volume", f"{SCENARIO}:/scenario.sh:ro",
                IMAGE, "bash", "/scenario.sh", scenario,
            ],
            capture_output=True,
            text=True,
            timeout=120,
        )
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        text = result.stdout
        status = int(text.split("status=")[1].split("\n")[0])
        seconds = float(text.split("seconds=")[1].split("\n")[0])
        stdout = text.split("stdout<<\n")[1].split("\nstdout>>")[0]
        stderr = text.split("stderr<<\n")[1].split("\nstderr>>")[0]
        return status, seconds, stdout, stderr

    def test_an_unlocked_keyring_prints_only_the_exec_credential(self):
        status, _, stdout, stderr = self.run_helper("unlocked")
        self.assertEqual(status, 0, stderr)
        self.assertEqual(
            json.loads(stdout),
            {"apiVersion": "client.authentication.k8s.io/v1", "kind": "ExecCredential", "status": {"token": TOKEN}},
        )
        self.assertEqual(stderr, "")

    def test_a_locked_keyring_fails_fast_without_a_prompt_and_says_how_to_unlock(self):
        status, seconds, stdout, stderr = self.run_helper("locked")
        self.assertNotEqual(status, 0)
        self.assertLess(seconds, FAST_SECONDS)
        self.assertEqual(stdout, "")
        self.assertIn("locked", stderr)
        self.assertIn("Infinitary Settings > Secrets", stderr)
        self.assertIn("Seahorse over RDP", stderr)
        self.assertNotIn(TOKEN, stdout + stderr)

    def test_a_missing_item_fails_and_points_to_the_walk_through(self):
        status, seconds, stdout, stderr = self.run_helper("missing")
        self.assertNotEqual(status, 0)
        self.assertLess(seconds, FAST_SECONDS)
        self.assertEqual(stdout, "")
        self.assertIn("no cluster token is stored", stderr)
        self.assertIn("README", stderr)
        self.assertNotIn("locked", stderr)


if __name__ == "__main__":
    unittest.main()
