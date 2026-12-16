"""Runs src/deployment/files/kubectl-keyring-credential against a throwaway Secret Service.

Each test starts gnome-keyring on a private D-Bus session inside an Ubuntu 24.04 container
(the guest's release) and runs the helper, or kubectl itself, once. The intent is the brief's:
unlocked prints only the ExecCredential JSON, locked (a fresh daemon over the stored keyring,
as after a restart, with a display so an unlock prompt could appear) fails within seconds with
no prompt, and missing fails with the way out. kubectl runs the README's own kubeconfig against
a stand-in API server that accepts only the stored token. Needs docker; skipped without it.
The first run builds the image (apt and kubectl, needs the network). Run with
`python3 -m unittest discover -s tests` from resources/firstmate-vm.
"""

import json
import pathlib
import re
import shutil
import subprocess
import tempfile
import uuid
import unittest

APP = pathlib.Path(__file__).resolve().parent.parent
HELPER = APP / "src" / "deployment" / "files" / "kubectl-keyring-credential"
FIXTURES = APP / "tests" / "fixtures"
README = APP / "README.md"
DOCKER = shutil.which("docker")
IMAGE = "firstmate-vm-keyring-test:ubuntu-24.04-v2"
TOKEN = "test-token-0123456789"
# The cluster's Kubernetes version (resources/k8s pins 1.32.13).
KUBECTL = "https://dl.k8s.io/release/v1.32.13/bin/linux/amd64/kubectl"
DOCKERFILE = f"""FROM ubuntu:24.04
RUN apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \\
    dbus gnome-keyring jq libglib2.0-bin libsecret-tools bc xvfb procps python3 openssl curl ca-certificates \\
    && rm -rf /var/lib/apt/lists/*
RUN curl -fsSLo /usr/local/bin/kubectl {KUBECTL} && curl -fsSLo /tmp/kubectl.sha256 {KUBECTL}.sha256 \\
    && echo "$(cat /tmp/kubectl.sha256)  /usr/local/bin/kubectl" | sha256sum --check && chmod +x /usr/local/bin/kubectl
"""
# A locked keyring must not wait for a prompt; the helper bounds every call at 10 s, so
# answering well inside that means it never reached secret-tool's unlock.
FAST_SECONDS = 5.0
# The route that unlocked the VM's Default keyring on Dec 16, 2026 (README, After a restart). Nobody
# has tested the unlock over RDP, so the message must not send a locked-out reader there.
UNLOCK_STEPS = (
    "At the Proxmox console, with no RDP session open, log out and sign in with the account password. "
    "If Default Keyring is still locked, unlock it in Passwords and Keys (README, section After a restart)."
)


def readme_kubeconfig():
    """The kubeconfig the README's walk-through writes, with $SERVER and $CA still in it."""
    match = re.search(r"<<EOF\n(apiVersion: v1\nkind: Config\n.*?)\nEOF\n", README.read_text(), re.S)
    assert match, "the README no longer has the kubeconfig heredoc"
    return match.group(1) + "\n"


def docker_usable():
    return bool(DOCKER) and subprocess.run([DOCKER, "info"], capture_output=True, stdin=subprocess.DEVNULL).returncode == 0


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

    def run_scenario(self, state, target="helper"):
        scratch = tempfile.TemporaryDirectory()
        self.addCleanup(scratch.cleanup)
        kubeconfig = pathlib.Path(scratch.name) / "kubeconfig.template"
        kubeconfig.write_text(readme_kubeconfig())
        name = f"keyring-test-{uuid.uuid4().hex[:12]}"
        command = [
            DOCKER, "run", "--rm", "--name", name,
            "--volume", f"{self.helper}:/usr/local/bin/kubectl-keyring-credential:ro",
            "--volume", f"{FIXTURES / 'keyring-scenario.sh'}:/scenario.sh:ro",
            "--volume", f"{FIXTURES / 'fake-apiserver.py'}:/fake-apiserver.py:ro",
            "--volume", f"{kubeconfig}:/kubeconfig.template:ro",
            IMAGE, "bash", "/scenario.sh", state, target,
        ]
        try:
            result = subprocess.run(command, capture_output=True, text=True, timeout=120, stdin=subprocess.DEVNULL)
        except subprocess.TimeoutExpired:
            # A hang is a finding, not noise: say what the container was still running.
            top = subprocess.run([DOCKER, "top", name], capture_output=True, text=True, stdin=subprocess.DEVNULL).stdout
            logs = subprocess.run([DOCKER, "logs", name], capture_output=True, text=True, stdin=subprocess.DEVNULL)
            subprocess.run([DOCKER, "rm", "--force", name], capture_output=True, stdin=subprocess.DEVNULL)
            self.fail(f"the {state} {target} scenario did not finish in 120 s\n{top}\n{logs.stdout}\n{logs.stderr}")
        # Every assertion carries the whole run, so a rare failure names its own cause.
        self.raw = f"exit {result.returncode}\n{result.stdout}\n{result.stderr}"
        self.assertEqual(result.returncode, 0, self.raw)
        text = result.stdout
        status = int(text.split("status=")[1].split("\n")[0])
        seconds = float(text.split("seconds=")[1].split("\n")[0])
        stdout = text.split("stdout<<\n")[1].split("\nstdout>>")[0]
        stderr = text.split("stderr<<\n")[1].split("\nstderr>>")[0]
        return status, seconds, stdout, stderr

    def test_an_unlocked_keyring_prints_only_the_exec_credential(self):
        status, _, stdout, stderr = self.run_scenario("unlocked")
        self.assertEqual(status, 0, self.raw)
        self.assertEqual(
            json.loads(stdout),
            {"apiVersion": "client.authentication.k8s.io/v1", "kind": "ExecCredential", "status": {"token": TOKEN}},
            self.raw,
        )
        self.assertEqual(stderr, "", self.raw)

    def test_a_locked_keyring_fails_fast_without_a_prompt_and_says_how_to_unlock(self):
        status, seconds, stdout, stderr = self.run_scenario("locked")
        self.assertNotEqual(status, 0, self.raw)
        self.assertLess(seconds, FAST_SECONDS, self.raw)
        self.assertEqual(stdout, "", self.raw)
        self.assertIn("locked", stderr, self.raw)
        self.assertIn(UNLOCK_STEPS, stderr, self.raw)

    def test_a_missing_item_fails_and_points_to_the_walk_through(self):
        status, seconds, stdout, stderr = self.run_scenario("missing")
        self.assertNotEqual(status, 0, self.raw)
        self.assertLess(seconds, FAST_SECONDS, self.raw)
        self.assertEqual(stdout, "", self.raw)
        self.assertIn("no cluster token is stored", stderr, self.raw)
        self.assertIn("README", stderr, self.raw)

    def test_kubectl_with_the_readme_kubeconfig_authenticates_with_the_keyring_token(self):
        status, _, stdout, stderr = self.run_scenario("unlocked", "kubectl")
        self.assertEqual(status, 0, self.raw)
        self.assertIn("system:serviceaccount:default:firstmate", stdout, self.raw)
        self.assertNotIn(TOKEN, stdout + stderr, self.raw)

    def test_kubectl_with_a_locked_keyring_shows_the_unlock_hint(self):
        status, seconds, stdout, stderr = self.run_scenario("locked", "kubectl")
        self.assertNotEqual(status, 0, self.raw)
        self.assertLess(seconds, FAST_SECONDS, self.raw)
        self.assertIn(UNLOCK_STEPS, stderr, self.raw)


if __name__ == "__main__":
    unittest.main()
