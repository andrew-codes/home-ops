"""Runs tasks/gcx.yml and the gcx launcher against real parts.

One Ubuntu 24.04 container (the guest's release) with gnome-keyring, ansible and the gcx that
devtools installs runs tests/fixtures/gcx-scenario.py once; each test reads its part of the result.
The intent is the task's: "gcx on firstmate-vm reads Grafana after a restart with nobody at the
console: the scripted deployment puts its read-only Grafana token in the Default keyring", and
"never see, print or log the token". Needs docker; skipped without it. The first run builds the
image (ubuntu_image.py and gcx, needs the network). Run with
`python3 -m unittest discover -s tests` from resources/firstmate-vm.
"""

import json
import pathlib
import shutil
import subprocess
import unittest
import uuid

import docker_platform
import leftovers
import ubuntu_image

leftovers.begin()

APP = pathlib.Path(__file__).resolve().parent.parent
DEPLOYMENT = APP / "src" / "deployment"
FIXTURES = APP / "tests" / "fixtures"
DOCKER = shutil.which("docker")
IMAGE = "firstmate-vm-gcx-test:ubuntu-24.04-v1"
# The version devtools pins (goPackages in its home.nix), and the checksums its release publishes
# (gcx_1.8.0_checksums.txt) for each architecture the Docker server may have.
GCX = "https://github.com/grafana/gcx/releases/download/v1.8.0/gcx_1.8.0_linux_{arch}.tar.gz"
GCX_SHA256 = {
    "amd64": "85e21eeecae4ed2f21a40934bb127f0ec3bc2461f024404a709bf6e448b0e975",
    "arm64": "78d4d03a3b2fea6cfde5aceae0d464b5ac7cc3a2b59269437120e0708b56f438",
}
IMAGE_STEPS = """RUN apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \\
    ansible-core ca-certificates curl dbus gnome-keyring libglib2.0-bin libsecret-tools procps \\
    python3 python3-gi gir1.2-glib-2.0 xvfb && rm -rf /var/lib/apt/lists/*
RUN curl -fsSLo /tmp/gcx.tar.gz {url} && echo "{sha256}  /tmp/gcx.tar.gz" | sha256sum --check \\
    && mkdir /tmp/gcx && tar -xzf /tmp/gcx.tar.gz -C /tmp/gcx && install $(find /tmp/gcx -name gcx -type f) /opt/gcx
"""
# The scenario's own tokens and servers.
TOKEN, NEW_TOKEN = "glsa_madeUpStoredToken_00000001", "glsa_madeUpStoredToken_00000002"
CALLERS = "glsa_madeUpCallersToken_01"
# Above what gcx and the launcher need on a busy machine, far below a prompt nobody answers.
FAST_SECONDS = 10
NOTE = "no Grafana token in an open Default keyring"


def docker_usable():
    return bool(DOCKER) and subprocess.run([DOCKER, "info"], capture_output=True, stdin=subprocess.DEVNULL).returncode == 0


@unittest.skipUnless(docker_usable(), "docker is not available")
class GcxTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        arch = docker_platform.arch()
        ubuntu_image.build(IMAGE, IMAGE_STEPS.format(url=GCX.format(arch=arch), sha256=GCX_SHA256[arch]))
        name = f"gcx-test-{uuid.uuid4().hex[:12]}"
        command = [
            # --init reaps the keyring daemon the scenario stops, which would otherwise stay as a zombie.
            DOCKER, "run", "--rm", "--init", "--network", "none", "--name", name,
            "--volume", f"{DEPLOYMENT}:/deployment:ro",
            "--volume", f"{DEPLOYMENT / 'files' / 'unlock-keyring'}:/usr/local/bin/unlock-keyring:ro",
            "--volume", f"{FIXTURES / 'make-keyring.py'}:/make-keyring.py:ro",
            "--volume", f"{FIXTURES / 'gcx-scenario.py'}:/scenario.py:ro",
            IMAGE, "python3", "/scenario.py",
        ]
        try:
            done = subprocess.run(command, capture_output=True, text=True, timeout=900, stdin=subprocess.DEVNULL)
        except subprocess.TimeoutExpired:
            subprocess.run([DOCKER, "rm", "--force", name], capture_output=True, stdin=subprocess.DEVNULL)
            raise AssertionError("the gcx scenario did not finish in 900 s")
        if done.returncode != 0:
            raise AssertionError(f"the gcx scenario failed:\n{done.stdout[-3000:]}\n{done.stderr[-3000:]}")
        cls.report = json.loads(done.stdout.splitlines()[-1])

    def assert_reads_grafana(self, answer):
        self.assertEqual(answer["status"], 0, answer)
        self.assertIn("Main Org.", answer["stdout"], answer)
        self.assertEqual((answer["home"], answer["other"]), ([TOKEN], []), answer)
        self.assertEqual(answer["stderr"], "", answer)
        self.assertLess(answer["seconds"], FAST_SECONDS, answer)

    def test_gcx_reads_grafana_after_a_restart_with_the_login_keyring_still_locked(self):
        self.assertEqual(self.report["keyrings_locked"], {"login": True, "Default_5fKeyring": True})
        self.assertEqual(self.report["keyrings_after_restart"], {"login": True, "Default_5fKeyring": False})
        self.assert_reads_grafana(self.report["gcx_after_restart"])
        self.assertFalse(self.report["prompt_after_restart"])
        self.assertEqual(self.report["keyrings_at_the_end"], {"login": True, "Default_5fKeyring": False})
        # The control: the same gcx without the launcher waits for a prompt, or says what is locked.
        self.assertEqual(self.report["bare_gcx_after_restart"]["status"], "timeout", self.report["bare_gcx_after_restart"])
        self.assertIn("Keychain locked", self.report["bare_gcx_without_display"]["stderr"])

    def test_gcx_reads_grafana_over_ssh_and_before_it_has_a_config(self):
        self.assert_reads_grafana(self.report["gcx_over_ssh"])
        self.assert_reads_grafana(self.report["gcx_without_config"])

    def test_gcx_with_every_keyring_locked_ends_at_once_and_says_why(self):
        answer = self.report["gcx_locked"]
        self.assertNotIn(answer["status"], (0, "timeout"), answer)
        self.assertLess(answer["seconds"], FAST_SECONDS, answer)
        self.assertIn(NOTE, answer["stderr"], answer)
        self.assertFalse(self.report["prompt_locked"])

    def test_deploy_keeps_one_token_in_the_default_keyring_and_replaces_it_only_when_it_changed(self):
        self.assertEqual(self.report["deploy_first"]["status"], 0, self.report["deploy_first"])
        self.assertEqual(self.report["deploy_first"]["changed"], 1, self.report["deploy_first"])
        self.assertEqual(self.report["stored_first"], [["Default_5fKeyring", TOKEN]])
        self.assertEqual(self.report["deploy_again"]["changed"], 0, self.report["deploy_again"])
        self.assertEqual(self.report["deploy_new"]["changed"], 1, self.report["deploy_new"])
        self.assertEqual(self.report["stored_new"], [["Default_5fKeyring", NEW_TOKEN]])

    def test_deploy_without_a_token_leaves_the_keyring_as_it_is(self):
        self.assertEqual(self.report["deploy_empty"]["status"], 0, self.report["deploy_empty"])
        self.assertEqual(self.report["deploy_empty"]["changed"], 0, self.report["deploy_empty"])
        self.assertEqual(self.report["stored_empty"], [["Default_5fKeyring", NEW_TOKEN]])

    def test_deploy_goes_on_and_says_so_when_the_keyring_is_locked_or_missing(self):
        for key in ("deploy_without_keyring", "deploy_locked"):
            with self.subTest(key):
                answer = self.report[key]
                self.assertEqual(answer["status"], 0, answer)
                self.assertTrue(answer["said_not_stored"], answer)
        self.assertEqual(self.report["stored_locked"], [])
        self.assertFalse(self.report["deploy_first"]["said_not_stored"])

    def test_the_token_is_in_no_output_command_line_or_file(self):
        self.assertEqual(self.report["in_deploy_output"], [], f"of {self.report['deploys']} deploys")
        self.assertFalse(self.report["in_secret_tool_calls"])
        self.assertEqual(self.report["files_with_token"], [])

    def test_no_deploy_stages_the_token_in_a_file_on_the_computer_that_runs_it(self):
        # The other gcx tasks still put their modules as files, so the copies work.
        self.assertGreater(self.report["staged"], 0)
        self.assertEqual(self.report["staged_with_token"], [])

    def test_the_token_goes_to_its_own_grafana_and_nowhere_else_whatever_the_caller_brings(self):
        # Bounded check of the rule from the task's "read-only Grafana token" and "never leak": every
        # combination of the caller's token, server, context or config, command and display.
        cases = self.report["cases"]
        self.assertEqual(self.report["keyrings_all_open"], {"login": False, "Default_5fKeyring": False})
        self.assertEqual(len(cases), 3 * 3 * 8 * 2 * 2)
        for case in cases:
            # A .gcx.yaml in the folder is the caller's own config too, and gcx itself refuses any token
            # from its environment beside one, the caller's included.
            beside_gcx_yaml = case["context"] == "a .gcx.yaml in the folder"
            names_own = bool(case["token"] or case["server"]) or beside_gcx_yaml or case["context"] in (
                "--context other", "--context=other", "GCX_CONTEXT", "--config", "GCX_CONFIG")
            self.assertNotIn(TOKEN, case["other"], case)
            self.assertFalse(case["stored_at_other"], case)
            if case["command"] == "login" or names_own:
                self.assertNotIn(TOKEN, case["home"], case)
            else:
                self.assertEqual((case["status"], case["home"]), (0, [TOKEN]), case)
            if case["token"] == CALLERS:
                self.assertLessEqual(set(case["home"] + case["other"]), {CALLERS}, case)
            if case["token"] == CALLERS and case["server"] and case["command"] == "read" and not beside_gcx_yaml:
                self.assertEqual((case["status"], case["other"]), (0, [CALLERS]), case)


if __name__ == "__main__":
    unittest.main()
