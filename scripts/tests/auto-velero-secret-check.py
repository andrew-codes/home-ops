#!/usr/bin/env python3
# Intent: the Velero README says its command checks the sealed credentials file "without printing the secrets".
# The rule: whatever that file holds, the command prints no part of a key id or an application key.
"""Runs the README's command on generated credentials files, in the shapes a paste into 1Password gives them."""

import base64
import pathlib
import random
import subprocess
import unittest

README = pathlib.Path(__file__).resolve().parents[2] / "infrastructure/base/velero/README.md"
# The command reads the file from the cluster; everything after that read runs here on a generated one.
FROM_CLUSTER = "kubectl get secret velero -n velero -o jsonpath='{.data.cloud}' | "
HEALTHY = "[default]\naws_access_key_id=<hidden>\naws_secret_access_key=<hidden>\n"
NAMES = ("aws_access_key_id", "aws_secret_access_key")
SEED = 20261230
CASES = 600
# What a paste can carry: line breaks of either kind, blanks, and the punctuation of a key=value line.
STRAY = ("\n", "\r\n", "\n\n", " ", "\t", "\r", "=", '"')
# Backblaze application keys are base64 text, so + and / occur in them.
ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/"
# A shorter run of a key's characters can turn up in the fixed words of the output by chance.
LEAK = 6


def command():
    lines = [line for line in README.read_text().splitlines() if line.startswith(FROM_CLUSTER)]
    lines = [line for line in lines if "base64 -d |" in line]
    assert len(lines) == 1, f"expected one command that decodes the credentials file, found {len(lines)}"
    return lines[0].removeprefix(FROM_CLUSTER)


def show(contents):
    # Both streams reach the terminal, so a key on either one is printed.
    result = subprocess.run(
        ["sh", "-c", command()],
        input=base64.b64encode(contents.encode()),
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        check=True,
    )
    return result.stdout.decode()


def secret(rng, length):
    return "".join(rng.choice(ALPHABET) for _ in range(length))


def credentials(key_id, application_key):
    """The file as the seal generator writes it."""
    return f"[default]\naws_access_key_id={key_id}\naws_secret_access_key={application_key}\n"


def damage(rng, value):
    where = rng.choice(("before", "after", "inside", "both"))
    stray = rng.choice(STRAY)
    if where == "inside":
        cut = rng.randrange(1, len(value))
        return value[:cut] + stray + value[cut:]
    before = stray if where in ("before", "both") else ""
    after = rng.choice(STRAY) if where in ("after", "both") else ""
    return before + value + after


class VeleroSecretCheck(unittest.TestCase):
    def assert_hides(self, output, secrets, contents):
        for value in secrets:
            for start in range(len(value) - LEAK + 1):
                self.assertNotIn(value[start : start + LEAK], output, f"printed part of a key from {contents!r}")

    def test_a_healthy_file_shows_the_two_names_and_no_key(self):
        rng = random.Random(SEED)
        for _ in range(CASES // 10):
            keys = (secret(rng, 25), secret(rng, 31))
            self.assertEqual(show(credentials(*keys)), HEALTHY)

    def test_a_blank_key_is_shown_as_empty(self):
        rng = random.Random(SEED)
        for blank in ("", " ", "  ", "\t", "\r"):
            for index in range(2):
                fields = [secret(rng, 25), secret(rng, 31)]
                fields[index] = blank
                expected = HEALTHY.replace(f"{NAMES[index]}=<hidden>", f"{NAMES[index]}=<empty>")
                self.assertEqual(show(credentials(*fields)), expected)

    def test_no_file_makes_the_command_print_a_key(self):
        rng = random.Random(SEED)
        for _ in range(CASES):
            keys = (secret(rng, 25), secret(rng, 31))
            fields = list(keys)
            for index in rng.choice(((0,), (1,), (0, 1))):
                fields[index] = damage(rng, fields[index])
            contents = credentials(*fields)
            if rng.random() < 0.3:
                name = rng.choice(NAMES)
                spelling = rng.choice((f"{name} = ", f"  {name}=", f"{name}: ", f"{name.upper()}=", f"export {name}="))
                contents = contents.replace(f"{name}=", spelling)
            if rng.random() < 0.2:
                contents = contents.replace("\n", "\r\n")
            self.assert_hides(show(contents), keys, contents)

    def test_a_line_break_pasted_around_a_key_changes_what_is_shown(self):
        rng = random.Random(SEED)
        for _ in range(CASES // 5):
            fields = [secret(rng, 25), secret(rng, 31)]
            index = rng.randrange(2)
            fields[index] = rng.choice(("\n{}", "{}\n")).format(fields[index])
            contents = credentials(*fields)
            self.assertNotEqual(show(contents), HEALTHY, contents)


if __name__ == "__main__":
    unittest.main()
