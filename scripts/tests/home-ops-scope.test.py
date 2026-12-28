import fnmatch
import hashlib
import importlib.machinery
import importlib.util
import itertools
import json
import os
import random
import stat
import string
import subprocess
import sys
from datetime import datetime
from pathlib import Path, PurePosixPath
import unittest
from unittest import mock
from zoneinfo import ZoneInfo

ROOT = Path(__file__).resolve().parents[2]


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

    # HOO-1105: "no secret in arguments, output or files". Rule: from any cut on, the saved output is what was
    # printed without any character of an occurrence of a supplied value, however the occurrences overlap. A value
    # shorter than four characters is a setting, since a credential that short is refused before the job: its
    # occurrences are the ones that stand alone.
    def test_requested_no_supplied_value_survives_redaction(self):
        randomizer = random.Random(1105)
        # The shapes vault fields take: passwords with shell and JSON characters, short names, addresses,
        # multi-line files.
        alphabet = "ab01.-_ $'\"\\{}/="
        word = string.ascii_letters + string.digits
        for case in range(2000):
            def text(low, high):
                return "".join(randomizer.choices(alphabet, k=randomizer.randint(low, high)))
            values = [text(1, 24) for _ in range(randomizer.randint(1, 3))]
            values.append("\n".join(text(0, 30) for _ in range(randomizer.randint(2, 4))))
            pieces = [randomizer.choice(values + [text(0, 12), values[0][:-1] + values[0]])
                      for _ in range(randomizer.randint(1, 8))]
            output = randomizer.choice(["", " ", "\n"]).join(pieces)
            start = randomizer.choice([0, randomizer.randint(0, len(output))])
            hidden = set()
            for value in values:
                whole = [value.strip(), json.dumps(value.strip())[1:-1]]
                lines = value.splitlines()
                parts = whole + [line.strip() for line in lines] \
                    + [piece for line in lines for piece in line.split() if len(piece) >= 16]
                for at in range(len(output)):
                    for part in parts:
                        if len(part) >= 4 and output.startswith(part, at):
                            hidden.update(range(at, at + len(part)))
                    for part in whole:
                        end = at + len(part)
                        if 0 < len(part) < 4 and output.startswith(part, at) \
                                and not (at and output[at - 1] in word) \
                                and not (end < len(output) and output[end] in word):
                            hidden.update(range(at, end))
            result = module.redact(output.encode(), values, start)
            with self.subTest(case=case, values=values, output=output, start=start):
                self.assertEqual(result.replace(b"[redacted]", b""),
                                 "".join(output[at] for at in range(start, len(output)) if at not in hidden).encode())
                self.assertEqual(b"[redacted]" in result, any(at >= start for at in hidden))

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
        output = b"TASK [install nut-client]\nok: [192.0.2.50]\nadmin 2001\n"
        self.assertEqual(module.redact(output, ["s3cret pass", "monitor", "in", "20"]), output)
        self.assertEqual(module.redact(b"user in: 20, ok", ["in", "20"]), b"user [redacted]: [redacted], ok")

    # HOO-1105: "no secret in arguments, output or files" (review of 265d850c2, saved-output-redaction): a
    # credential the run accepts is replaced wherever it appears, also inside a longer word, so one too short for
    # that is refused before the job. A short setting, such as a user name, is no credential.
    def test_requested_a_credential_the_run_accepts_is_redacted_in_every_context(self):
        for field, value, accepted in (
                ("password", "ab", False), ("monitor-password", " abc\n", False), ("stream-api-token", "x", False),
                ("kubeconfig", "abc", False), ("credential", "abc", False), ("password", "abcd", True),
                ("monitor-password", "a1b2c3", True), ("username", "pi", True), ("backup-username", "bk", True),
                ("ip", "::1", True), ("host", "pi", True), ("hostname", "n1", True)):
            def op(*words, stage="VAULT_SCOPE"):
                if words[0] == "vault":
                    return json.dumps([{"name": "home-ops", "id": "h"}, {"name": "agents", "id": "a"}]).encode()
                return b'[{"title": "item", "id": "i"}]' if words[0] == "item" else value.encode()
            job = {"reads": ["op://home-ops/item/" + field]}
            with self.subTest(field=field, value=value):
                if not accepted:
                    with self.assertRaises(module.Stop) as stopped:
                        module.read_values(job, None, op)
                    self.assertEqual((stopped.exception.stage, stopped.exception.field),
                                     ("FIELD_FORMAT", "item/" + field))
                    continue
                [held] = module.read_values(job, None, op).values()
                if not field.endswith(("username", "ip", "host", "hostname")):
                    self.assertEqual(module.redact(("x%sy" % held).encode(), [held]), b"x[redacted]y")

    # HOO-1105: each entry names "vault fields ... it may load": the job's op reads those and nothing else.
    def test_requested_job_op_answers_only_its_fields(self):
        held = "op://home-ops/pbs/password"
        values = {held: "stand-in password"}
        for arguments, printed in ((["read", held], "stand-in password\n"),
                                   (["read", "--no-newline", held], "stand-in password"),
                                   (["read", held, "-n"], "stand-in password")):
            with self.subTest(arguments=arguments):
                self.assertEqual(module.answer_op(arguments, values), (0, printed))
        for arguments in ([], ["read"], [held], ["read", "op://home-ops/unifi/password"],
                          ["read", held + "?ssh-format=openssh"], ["read", held, "op://home-ops/unifi/password"],
                          ["read", "--reveal", held], ["read", "--out-file", "/tmp/out", held],
                          ["read", held, "--account", "home"], ["item", "get", held], ["inject", held],
                          ["run", "read", held], ["item", "list"], ["document", "get", held]):
            with self.subTest(arguments=arguments):
                self.assertEqual(module.answer_op(arguments, values), (1, ""))

    # HOO-1056: "no secret in arguments, output or files". An entry that would put one there is refused.
    def test_requested_an_entry_cannot_put_a_secret_on_a_command_line_or_in_saved_output(self):
        key = "op://home-ops/machine/private key?ssh-format=openssh"
        password = "op://home-ops/pbs/password"
        entry = {"changes": False, "timeoutSeconds": 60, "command": ["true"]}
        module.check_job(dict(entry, sshKeys=[key], reads=[password], output=True))
        for wrong in ({"args": ["--password={field:%s}" % password]},
                      {"sshKeys": [key], "reads": [key]},
                      {"env": {"KEY": "{field:%s}" % key}},
                      {"input": {"pattern": "1", "env": "ON"}, "inputReads": {"1": [key]}, "sshKeys": [key]},
                      {"inputReads": {"1": [password]}},
                      {"publicKeys": [password]},
                      {"sshKeys": [password]},
                      {"changes": True, "output": True},
                      {"reads": ["op://Private/andrew-mbp/public key"]},
                      {"timeoutSeconds": module.MAX_SECONDS + 1},
                      {"token": True}):
            with self.subTest(wrong=wrong), self.assertRaises(ValueError):
                module.check_job(dict(entry, **wrong))

    # HOO-1147: "Accept op, ansible-playbook, ansible-galaxy and kubectl from /nix/store on Linux with the same
    # ownership and sticky-bit checks HOO-1105 wrote for macOS. Loosen no check." Every mode, owner, group and
    # kind of entry below, on both platforms. Only root or the account may change an entry, apart from the sticky
    # Nix store that root owns, and on macOS the Homebrew folders its administrators write.
    def test_requested_only_root_or_the_account_can_change_an_accepted_entry(self):
        me = 501
        paths = [Path(path) for path in ("/nix/store", "/nix/store/package", "/opt/homebrew/bin", "/usr/bin")]
        modes = [(kind, bits, kind | bits) for kind in (stat.S_IFDIR, stat.S_IFREG) for bits in range(0o10000)]
        for platform in ("linux", "darwin"):
            wrong = []
            with mock.patch.object(module.sys, "platform", platform), \
                 mock.patch.object(module.os, "getuid", return_value=me):
                for path, owner, group in itertools.product(paths, (0, me, 502), (0, 80, 30000)):
                    for kind, bits, mode in modes:
                        others = {who for who, bit in (("group", 0o020), ("everyone", 0o002)) if bits & bit}
                        build_users = str(path) == "/nix/store" and owner == 0 and bits & 0o1000
                        administrators = platform == "darwin" and str(path).startswith("/opt/homebrew/") and group == 80
                        allowed = owner in (0, me) and (
                            not others or others == {"group"} and kind == stat.S_IFDIR
                            and bool(build_users or administrators))
                        info = os.stat_result((mode, 0, 0, 1, owner, group, 0, 0, 0, 0))
                        if module.held(path, info) != allowed:
                            wrong.append((str(path), owner, group, oct(mode)))
            with self.subTest(platform=platform):
                self.assertEqual(wrong[:5], [])

    # HOO-1147: "none starts if its time limit passes the 11:00 PM Infinitary update". The update is over within
    # the hour (resources/firstmate-vm/README.md, "Nightly update"), and no job may run for an hour, so a job
    # meets it exactly when its first or its last second falls in the eleventh hour of the evening in New York.
    def test_requested_a_job_that_may_run_into_the_update_is_in_its_way(self):
        randomizer = random.Random(1147)
        zone = ZoneInfo("America/New_York")
        first = datetime(2026, 1, 1, tzinfo=zone).timestamp()
        for case in range(5000):
            day = datetime.fromtimestamp(first + 86400 * randomizer.randrange(3 * 365), zone)
            # Most starts are around the update, where the answer changes; the rest are any time of day.
            hour, minute = randomizer.choice([(22, randomizer.randrange(20, 60)), (23, randomizer.randrange(60)),
                                              (0, randomizer.randrange(5)),
                                              (randomizer.randrange(24), randomizer.randrange(60))])
            now = day.replace(hour=hour, minute=minute, second=randomizer.randrange(60)).timestamp()
            seconds = randomizer.choice([1, 60, 120, 660, 1860, randomizer.randint(1, 1860)])
            meets = 23 in (datetime.fromtimestamp(now, zone).hour, datetime.fromtimestamp(now + seconds, zone).hour)
            with self.subTest(case=case, now=datetime.fromtimestamp(now, zone).isoformat(), seconds=seconds):
                self.assertEqual(module.update_in_the_way(now, seconds), meets)

    def test_requested_a_time_limit_that_ends_at_the_update_is_in_its_way(self):
        zone = ZoneInfo("America/New_York")
        for second, meets in ((59, False), (60, True)):
            with self.subTest(ends="22:59:59" if second == 59 else "23:00:00"):
                now = datetime(2026, 12, 28, 22, 0, tzinfo=zone).timestamp()
                self.assertEqual(module.update_in_the_way(now, 59 * 60 + second), meets)

    # The bound the rule above rests on.
    def test_requested_no_job_may_run_for_an_hour(self):
        self.assertLess(module.MAX_SECONDS + module.RUN_MARGIN, 3600)

    # HOO-1147: "Commit the Linux x64 packages the jobs need ... with checksums". Yarn needs every package of
    # the lock file that fits the computer, so a dependency change that moves one has to move its archive too.
    def test_requested_the_committed_linux_packages_are_the_lock_files(self):
        linux, darwin = [], []
        for block in (ROOT / "yarn.lock").read_text().split("\n\n"):
            lines = dict(line.strip().split(": ", 1) for line in block.splitlines()
                         if line.startswith("  ") and ": " in line)
            if "conditions" not in lines:
                continue
            terms = set(lines["conditions"].split(" & "))
            resolution = lines["resolution"].strip('"')
            name, _, protocol = resolution[1:].partition("@")
            slug = (resolution[0] + name).replace("/", "-") + "-" + protocol.split(":")[0] + "-"
            if protocol.startswith("npm:"):
                slug += lines["version"] + "-"
            if {"os=linux", "cpu=x64"} <= terms and "libc=musl" not in terms:
                linux.append(slug)
            # Yarn fetches what has a checksum on every computer, and the launcher has to leave that in place.
            if "os=darwin" in terms and "checksum" not in lines:
                darwin.append(slug)
        folder = ROOT / ".yarn/linux-x64"
        archives = sorted(path.name for path in folder.glob("*.zip"))
        self.assertTrue(linux)
        self.assertEqual(len(archives), len(linux), archives)
        for slug in linux:
            with self.subTest(package=slug):
                self.assertEqual(len([name for name in archives if name.startswith(slug)]), 1)
        recorded = dict(reversed(line.split("  ", 1)) for line in (folder / "checksums.sha512").read_text().splitlines())
        self.assertEqual(recorded, {name: hashlib.sha512((folder / name).read_bytes()).hexdigest()
                                    for name in archives})
        # What the launcher takes out of the cache on Linux is what only a Mac fetches.
        # The committed names, which a `yarn install` on Linux takes out of the folder.
        cache = [PurePosixPath(name).name for name in subprocess.run(
            ["git", "-C", str(ROOT), "ls-files", "-z", ".yarn/cache/*.zip"],
            capture_output=True, text=True, check=True).stdout.split("\0") if name]
        removed = {name for name in cache if any(fnmatch.fnmatch(name, pattern) for pattern in module.MAC_PACKAGES)}
        self.assertTrue(removed)
        self.assertEqual(removed, {name for name in cache if any(name.startswith(slug) for slug in darwin)})


if __name__ == "__main__":
    unittest.main()
