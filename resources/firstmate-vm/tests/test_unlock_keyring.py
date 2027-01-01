"""Runs unlock-keyring, the phone's SSH key and the boot service against real parts.

One Ubuntu 24.04 container (the guest's release) with gnome-keyring, a stock sshd and
systemd runs tests/fixtures/unlock-scenario.py once; each test reads its part of the result.
The intent is HOO-188's and the brief's: after a restart the Default keyring can be opened
with only a phone, "so that key can do nothing else", the password arrives on standard
input only, and "If the host passes nothing, Infinitary still starts". Needs docker; skipped
without it. The first run builds the image (ubuntu_image.py, needs the network). Run with
`python3 -m unittest discover -s tests` from resources/firstmate-vm.
"""

import json
import pathlib
import re
import shutil
import subprocess
import unittest
import uuid

import leftovers
import ubuntu_image

leftovers.begin()

APP = pathlib.Path(__file__).resolve().parent.parent
FILES = APP / "src" / "deployment" / "files"
FIXTURES = APP / "tests" / "fixtures"
VARS = (APP / "src" / "deployment" / "vars" / "main.yml").read_text()
DOCKER = shutil.which("docker")
IMAGE = "firstmate-vm-unlock-test:ubuntu-24.04-v2"
IMAGE_STEPS = """RUN apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \\
    dbus gnome-keyring python3 python3-gi gir1.2-glib-2.0 libglib2.0-bin openssh-server openssh-client \\
    sudo systemd procps xauth && rm -rf /var/lib/apt/lists/*
"""
NOTHING_ARRIVED = "Still locked: no password arrived.\n"
OPENED = "The keyring is open.\n"
ALREADY = "The keyring is already open.\n"


def phone_key_options():
    """The options tasks/keyring-unlock.yml puts in front of the phone's key."""
    program = re.search(r"(?m)^keyring_unlock_program: (.+)$", VARS).group(1)
    options = re.search(r"(?m)^keyring_phone_key_options: (.+)$", VARS).group(1)
    return options.replace("{{ keyring_unlock_program }}", program)


def docker_usable():
    return bool(DOCKER) and subprocess.run([DOCKER, "info"], capture_output=True, stdin=subprocess.DEVNULL).returncode == 0


@unittest.skipUnless(docker_usable(), "docker is not available")
class UnlockKeyringTests(unittest.TestCase):
    program = FILES / "unlock-keyring"
    options = None

    @classmethod
    def setUpClass(cls):
        ubuntu_image.build(IMAGE, IMAGE_STEPS)
        name = f"unlock-test-{uuid.uuid4().hex[:12]}"
        command = [
            # --init reaps the keyring daemon the scenario stops, which would otherwise stay as a zombie.
            DOCKER, "run", "--rm", "--init", "--name", name,
            "--volume", f"{cls.program}:/usr/local/bin/unlock-keyring:ro",
            "--volume", f"{FILES / 'firstmate-keyring.service'}:/unit/firstmate-keyring.service:ro",
            "--volume", f"{FIXTURES / 'unlock-scenario.py'}:/scenario.py:ro",
            "--volume", f"{FIXTURES / 'make-keyring.py'}:/make-keyring.py:ro",
            "--volume", f"{FIXTURES / 'late-keyring.py'}:/late-keyring.py:ro",
            "--volume", f"{APP.parents[1] / 'scripts' / 'tests' / 'wait-for-sshd.py'}:/wait-for-sshd.py:ro",
            IMAGE, "python3", "/scenario.py", cls.options or phone_key_options(),
        ]
        try:
            done = subprocess.run(command, capture_output=True, text=True, timeout=600, stdin=subprocess.DEVNULL)
        except subprocess.TimeoutExpired:
            subprocess.run([DOCKER, "rm", "--force", name], capture_output=True, stdin=subprocess.DEVNULL)
            raise AssertionError("the unlock scenario did not finish in 600 s")
        if done.returncode != 0:
            raise AssertionError(f"the unlock scenario failed:\n{done.stdout[-3000:]}\n{done.stderr[-3000:]}")
        cls.report = json.loads(done.stdout.splitlines()[-1])

    def assert_answer(self, key, status, stdout):
        answer = self.report[key]
        self.assertEqual((answer["status"], answer["stdout"]), (status, stdout), answer)

    def test_an_account_with_no_default_keyring_is_told_so(self):
        self.assert_answer("no_keyring", 1, "There is no default keyring.\n")

    def test_a_first_answer_that_misses_the_default_keyring_is_asked_again(self):
        # From a stand-in service (fixtures/late-keyring.py), because the real one misses it too rarely to
        # test. The stand-in's keyring is open, so finding it shows as this answer.
        self.assert_answer("late_service", 0, ALREADY)

    def test_every_one_line_password_opens_its_keyring_byte_for_byte(self):
        # Property test, seed 20261216: see the alphabet and lengths in the scenario.
        self.assertEqual(self.report["passwords"], {"cases": 40, "failures": []})

    def test_the_phone_key_with_the_right_password_opens_the_keyring(self):
        self.assertTrue(self.report["phone_locked_before"])
        # Sent with no newline, as a Shortcut sends it.
        self.assert_answer("phone_right", 0, OPENED)
        self.assertTrue(self.report["phone_open_after"])
        self.assert_answer("phone_again", 0, ALREADY)

    def test_a_wrong_or_missing_password_answers_one_line_and_opens_nothing(self):
        self.assert_answer("phone_wrong", 1, "Still locked: that password did not open it.\n")
        self.assertGreaterEqual(self.report["phone_wrong"]["seconds"], 3)
        self.assert_answer("phone_nothing", 1, NOTHING_ARRIVED)
        self.assertTrue(self.report["phone_still_locked"])

    def test_the_phone_key_runs_nothing_but_the_unlock_program(self):
        requests = self.report["requests"]
        self.assertEqual(requests["command"]["stdout"], NOTHING_ARRIVED, requests["command"])
        self.assertIn("PTY allocation request failed", requests["pty"]["stderr"], requests["pty"])
        # What a shell would have run is read as a password instead.
        self.assertEqual(requests["shell"]["stdout"], "Still locked: that password did not open it.\n")
        for name in ("sftp", "scp", "scp_legacy", "scp_upload"):
            self.assertNotEqual(requests[name]["status"], 0, requests[name])
        self.assertEqual(self.report["marks"], [])

    def test_the_phone_key_forwards_nothing(self):
        forwarding = dict(self.report["forwarding"])
        self.assertEqual(forwarding.pop("held_output"), NOTHING_ARRIVED)
        self.assertEqual(
            forwarding,
            {"local_port": "", "local_bus_socket": "", "dynamic": "", "remote_port": "", "remote_socket": False,
             "agent": "", "x11": False})
        # The same probes with an unrestricted key get through, so an empty answer above means refused.
        control = dict(self.report["control_forwarding"])
        control.pop("held_output")
        self.assertEqual([kind for kind, seen in control.items() if not seen], [], control)

    def test_no_command_line_sent_with_the_phone_key_is_run(self):
        # Property test, seed 20261216: command lines built from shell metacharacters and programs.
        commands = self.report["commands"]
        self.assertEqual(commands["cases"], 150)
        # Passed as the message, because unittest shortens the values it compares.
        self.assertEqual(len(commands["wrong"]), 0, "\n" + json.dumps(commands["wrong"], indent=2))
        self.assertTrue(self.report["locked_after_requests"])

    def test_the_boot_service_opens_the_keyring_with_what_the_host_passes(self):
        self.assert_answer("boot_with", 0, OPENED)
        self.assertFalse(self.report["boot_with_locked"])

    def test_the_boot_service_fails_and_leaves_the_keyring_locked_when_the_host_passes_nothing(self):
        self.assert_answer("boot_without", 1, NOTHING_ARRIVED)
        self.assertTrue(self.report["boot_without_locked"])

    def test_systemd_starts_the_keyring_service_before_infinitary(self):
        plan = self.report["systemd"]
        self.assertEqual(plan["status"], 0, plan)
        # systemd's dump names each unit's ordering as it resolved it.
        dump = plan["stdout"] + plan["stderr"]
        infinitary = dump.split("-> Unit com.getinfinitary.infinitary.run.service:")[1].split("-> Unit ")[0]
        self.assertIn("After: firstmate-keyring.service", infinitary)


if __name__ == "__main__":
    unittest.main()
