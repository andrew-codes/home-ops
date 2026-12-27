import importlib.machinery
import importlib.util
import itertools
import json
import random
import string
import subprocess
import sys
from pathlib import Path
import unittest
from unittest import mock


loader = importlib.machinery.SourceFileLoader(
    "home_ops_scope", str(Path(__file__).resolve().parents[1] / "bin/with-home-ops-secrets")
)
spec = importlib.util.spec_from_loader(loader.name, loader)
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)


class ScopeTest(unittest.TestCase):
    def test_requested_exactly_home_ops_and_agents(self):
        allowed = [("home-ops", "agents"), ("agents", "home-ops")]
        for size in range(4):
            for names in itertools.product(("home-ops", "agents", "Private", ""), repeat=size):
                with self.subTest(names=names):
                    vaults = [{"name": name} for name in names]
                    self.assertEqual(module.allowed_vaults(vaults), names in allowed)

    def test_malformed_vault_data_is_not_authorized(self):
        for vaults in (None, {}, [None], [{"name": None}], [{"other": "home-ops"}]):
            with self.subTest(vaults=vaults):
                self.assertFalse(module.allowed_vaults(vaults))

    def test_requested_token_never_reaches_child_environment(self):
        randomizer = random.Random(157)
        for _ in range(300):
            marker = "token-" + "".join(randomizer.choices(string.ascii_letters, k=20))
            name = "OTHER_" + "".join(randomizer.choices(string.ascii_uppercase, k=8))
            result = module.child_environment({"PATH": "/usr/bin:/bin",
                                               "OP_SERVICE_ACCOUNT_TOKEN": marker,
                                               name: marker})
            self.assertNotIn(marker, result.values())
            self.assertNotIn("OP_SERVICE_ACCOUNT_TOKEN", result)
            self.assertNotIn(name, result)

    # HOO-1056: a run ends only when its private agent and its socket are gone.
    def test_requested_agent_cleanup_waits_for_socket_removal(self):
        completed = subprocess.CompletedProcess([], 0)
        with mock.patch.object(module.subprocess, "run", return_value=completed), \
             mock.patch.object(module.Path, "exists", side_effect=[True, True, False, False]) as exists, \
             mock.patch.object(module.time, "sleep"), \
             mock.patch.dict(module.os.environ, {"SSH_AUTH_SOCK": "/tmp/disposable-agent.sock"}):
            self.assertTrue(module.stop_agent())
        self.assertEqual(exists.call_count, 4)

    def test_requested_no_token_in_downstream_children(self):
        token = "disposable-token-marker"
        env = module.child_environment({"PATH": "/usr/bin:/bin", "OP_SERVICE_ACCOUNT_TOKEN": token,
                                        "UNRELATED_SECRET": "disposable-item-marker"})
        child = subprocess.run(
            [sys.executable, "-c", "import os; print('OP_SERVICE_ACCOUNT_TOKEN' in os.environ, 'UNRELATED_SECRET' in os.environ)"],
            env=env, capture_output=True, text=True, check=True,
        )
        self.assertEqual(child.stdout, "False False\n")
        self.assertNotIn(token, str(env))

    # HOO-1105: "no secret in arguments, output or files". Rule: no occurrence of a supplied value of four or
    # more characters survives in the saved output, however the occurrences overlap.
    def test_requested_no_supplied_value_survives_redaction(self):
        randomizer = random.Random(1105)
        # The shapes vault fields take: passwords with shell and JSON characters, addresses, multi-line files.
        alphabet = "ab01.-_ $'\"\\{}/="
        for case in range(2000):
            def text(low, high):
                return "".join(randomizer.choices(alphabet, k=randomizer.randint(low, high)))
            values = [text(4, 24) for _ in range(randomizer.randint(1, 3))]
            values.append("\n".join(text(0, 30) for _ in range(randomizer.randint(2, 4))))
            pieces = [randomizer.choice(values + [text(0, 12), values[0][:-1] + values[0]])
                      for _ in range(randomizer.randint(1, 8))]
            output = randomizer.choice(["", " ", "\n"]).join(pieces).encode()
            result = module.redact(output, values)
            for value in values:
                shown = [value.strip(), json.dumps(value.strip())[1:-1]] + [line.strip() for line in value.splitlines()]
                for part in shown:
                    # The marker itself can spell a short generated value.
                    if len(part) >= 4 and part not in "[redacted]":
                        with self.subTest(case=case, part=part, output=output):
                            self.assertNotIn(part.encode(), result.replace(b"[redacted]", b"\x00"))

    # Two values printed run together, the second starting with the end of the first, as columns or a
    # concatenation can: no character of either may stay.
    def test_requested_overlapping_values_are_redacted_whole(self):
        randomizer = random.Random(1105)
        for case in range(500):
            first = "".join(randomizer.sample("abcdefghijkl", randomizer.randint(5, 10)))
            shared = randomizer.randint(1, 4)
            rest = "".join(randomizer.sample("mnopqrstuvwx", randomizer.randint(4, 8)))
            second = first[-shared:] + rest
            output = ("NAME " + first + rest + " READY").encode()
            with self.subTest(case=case, first=first, second=second):
                self.assertEqual(module.redact(output, randomizer.sample([first, second], 2)),
                                 b"NAME [redacted] READY")

    def test_requested_redaction_leaves_other_output_alone(self):
        output = b"TASK [install nut-client]\nok: [192.0.2.50]\n"
        self.assertEqual(module.redact(output, ["s3cret pass", "monitor"]), output)

    # HOO-1105: each entry names "vault fields ... it may load". Rule: the job's op prints a field only when
    # the request is a read of a reference the job was given.
    def test_requested_job_op_answers_only_its_fields(self):
        jobs = json.loads((Path(__file__).resolve().parents[1] / "bin/home-ops-jobs.json").read_text())
        everything = sorted({reference for job in jobs.values() for part in module.references(job)
                             for reference in part})
        randomizer = random.Random(1105)
        words = ["read", "item", "get", "list", "document", "inject", "run", "--no-newline", "-n", "--reveal",
                 "--out-file", "/tmp/out", "--account", "home", "--vault", "home-ops"] + everything
        for case in range(3000):
            values = {reference: "value-of " + reference for reference in
                      randomizer.sample(everything, randomizer.randint(0, 6))}
            arguments = [randomizer.choice(words) for _ in range(randomizer.randint(0, 4))]
            if values and case % 3 == 0:
                arguments = ["read", randomizer.choice(list(values))]
            code, text = module.answer_op(arguments, values)
            plain = [word for word in arguments if word not in ("--no-newline", "-n")]
            with self.subTest(case=case, arguments=arguments):
                if len(plain) == 2 and plain[0] == "read" and plain[1] in values:
                    newline = "" if len(plain) != len(arguments) else "\n"
                    self.assertEqual((code, text), (0, "value-of " + plain[1] + newline))
                else:
                    self.assertEqual((code, text), (1, ""))

    # HOO-1056: "no secret in arguments, output or files". An entry that would put one there is refused.
    def test_requested_an_entry_cannot_put_a_secret_on_a_command_line_or_in_saved_output(self):
        key = "op://home-ops/machine/private key?ssh-format=openssh"
        password = "op://home-ops/pbs/password"
        entry = {"changes": False, "timeoutSeconds": 60, "command": ["true"]}
        module.check_job(dict(entry, sshKeys=[key], reads=[password], output=True))
        for wrong in ({"args": ["--password={field:%s}" % password]},
                      {"sshKeys": [key], "reads": [key]},
                      {"env": {"KEY": "{field:%s}" % key}},
                      {"stdin": {"key": key}},
                      {"sshKeys": [password]},
                      {"changes": True, "output": True},
                      {"reads": ["op://Private/andrew-mbp/public key"]},
                      {"timeoutSeconds": module.MAX_SECONDS + 1},
                      {"token": True}):
            with self.subTest(wrong=wrong), self.assertRaises(ValueError):
                module.check_job(dict(entry, **wrong))


if __name__ == "__main__":
    unittest.main()
