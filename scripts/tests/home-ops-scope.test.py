import base64
import importlib.machinery
import importlib.util
import itertools
import json
import os
import random
import stat
import string
import struct
import subprocess
import sys
import tempfile
from datetime import datetime, timedelta
from pathlib import Path
import re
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


def made_key(byte):
    """A public key line that OpenSSH reads, without a private key."""
    blob = b"".join(struct.pack(">I", len(part)) + part for part in (b"ssh-ed25519", bytes([byte]) * 32))
    return "ssh-ed25519 " + base64.b64encode(blob).decode()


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

    # HOO-1363: "The rebuild saves it, and the next deploy goes on". Rule: a job pins the key in the machine's own item
    # whenever that field holds one, and the older copy only when it is absent or empty; anything else stops the run.
    # Bounded over every pinned machine of the real list and every state of its two fields.
    def test_requested_a_job_pins_the_key_a_deploy_would(self):
        jobs = json.loads((ROOT / "scripts/bin/home-ops-jobs.json").read_text())
        pinned = {json.dumps(part): part for job in jobs.values() for part in module.file_parts(job)
                  if "olderHostKey" in part}
        self.assertTrue(pinned)
        new, old = (made_key(byte) for byte in (1, 2))
        absent, malformed = ("", "no field", "no item"), ("\n".join((new, old)), new[:40], "no key")
        states = (*absent, "fails", *malformed)
        for spec in pinned.values():
            # Alone, and as one machine of a file for several.
            for file, own, older in itertools.product((spec, [spec]), (new, new + " pve", *states), (old, *states)):
                fields = {spec["host"]: "192.0.2.7", spec["hostKey"]: own, spec["olderHostKey"]: older}
                titles = {}
                for name in fields:
                    title = name.split("/")[3]
                    titles[title] = titles.get(title, False) or fields[name] != "no item"

                def op(*words, stage="VAULT_SCOPE"):
                    if words[0] == "vault":
                        return json.dumps([{"name": name, "id": name} for name in ("home-ops", "agents")]).encode()
                    if words[0] == "item":
                        return json.dumps([{"title": title, "id": title} for title, held in titles.items() if held]
                                          ).encode()
                    value = fields[words[-1]]
                    if value in ("no field", "no item", "fails"):
                        raise module.Stop(stage, absent=value != "fails")
                    return value.encode()

                expected = own if own not in states else older if own in absent and older == old else None
                with self.subTest(host_key=spec["hostKey"], own=own, older=older):
                    try:
                        held = module.read_values({"files": {"known_hosts": file}}, None, op)[spec["hostKey"]]
                    except module.Stop as stop:
                        held = None
                        # The receipt names the field that save-host-key fills, unless the older one is the fault.
                        named = "olderHostKey" if own in absent and older not in absent else "hostKey"
                        self.assertEqual("op://home-ops/" + stop.field, spec[named])
                        self.assertEqual(stop.stage == "FIELD_FORMAT", (own if named == "hostKey" else older) in malformed)
                    self.assertEqual(held, expected)

    # A job that names another copy of a machine's key goes on refusing the machine after a rebuild has saved the new one.
    def test_requested_a_job_reads_the_two_fields_a_deploy_reads(self):
        jobs = json.loads((ROOT / "scripts/bin/home-ops-jobs.json").read_text())
        places = {"op://home-ops/" + place["address"]: {name: "op://home-ops/" + field for name, field in place.items()}
                  for place in json.loads((ROOT / "packages/ssh-public-keys/machines.json").read_text()).values()}
        found = [(job, part) for job, entry in jobs.items() for part in module.file_parts(entry)
                 if "hostKey" in part and part.get("host") in places]
        self.assertTrue(found)
        for job, part in found:
            with self.subTest(job=job, host=part["host"]):
                place = places[part["host"]]
                self.assertEqual({name: part.get(name) for name in ("hostKey", "olderHostKey")},
                                 {name: place.get(name) for name in ("hostKey", "olderHostKey")})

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
                      # HOO-1197: "Pin each to a reviewed checksum": a checksum that no file has would be a typo.
                      {"files": {"key": {"sha256": ""}}},
                      {"files": {"key": {"sha256": "0" * 63}}},
                      {"files": {"key": {"sha256": "0" * 64, "publicKey": "op://home-ops/machine/public key"}}},
                      {"token": True},
                      # HOO-1144: two pinned hosts and a private file, and nothing else in either.
                      {"files": {"known_hosts": []}},
                      {"files": {"known_hosts": [{"publicKey": "op://home-ops/machine/public key"}]}},
                      {"files": {"list": {"private": key}}, "sshKeys": [key]},
                      {"args": ["--count={state:count}"]},
                      {"env": {"COUNT": "{state:../count}"}},
                      {"notes": "yes"}):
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

    # HOO-1197: "no changing job starts if its time limit passes the 11:00 PM Infinitary update". Rule: a job may start
    # exactly when no second from its start to the end of its unit is in the hour the update begins. No unit lasts 23
    # hours, so it meets that hour when its first or last second is in it, or when it crossed midnight and ended at an
    # earlier hour than it began. Checked for the shortest and longest runs at every minute of a year, and for every
    # limit at every second of the five hours around the update on an ordinary day of either season and on the two days
    # the clocks change.
    def test_requested_a_job_that_may_run_into_the_update_is_in_its_way(self):
        timer = (ROOT / "resources/firstmate-vm/src/deployment/files/infinitary-update.timer").read_text()
        [(hour, zone)] = re.findall(r"^OnCalendar=\*-\*-\* (\d\d):00:00 (\S+)$", timer, re.MULTILINE)
        hour, zone = int(hour), ZoneInfo(zone)
        limits = (1, 60, 300, 600, 900, module.MAX_SECONDS, *module.LONGER_SECONDS.values())
        lengths = [module.longest_run({"timeoutSeconds": limit}) for limit in limits]
        self.assertLess(max(lengths), 86400 - 3600)

        def wrong(starts, lengths):
            for now in starts:
                first = datetime.fromtimestamp(now, zone).hour
                for seconds in lengths:
                    last = datetime.fromtimestamp(now + seconds, zone).hour
                    # A run of under 23 hours that ends at an earlier hour than it began crossed midnight, so it
                    # met the update's hour on the way.
                    meets = hour in (first, last) or last < first
                    if module.update_in_the_way(now, seconds) != meets:
                        yield datetime.fromtimestamp(now, zone).isoformat(), seconds, meets

        year = int(datetime(2027, 1, 1, tzinfo=zone).timestamp())
        with self.subTest("every minute of 2027"):
            self.assertEqual(list(itertools.islice(wrong(range(year, year + 365 * 86400, 60), (min(lengths), max(lengths))), 5)), [])
        for day in (datetime(2027, 1, 15), datetime(2027, 3, 14), datetime(2027, 7, 15), datetime(2027, 11, 7)):
            with self.subTest("every second around the update", day=day.date().isoformat()):
                start = int((day + timedelta(hours=hour - 4)).replace(tzinfo=zone).timestamp())
                self.assertEqual(list(itertools.islice(wrong(range(start, start + 5 * 3600), lengths), 5)), [])

    # The ask for the restore job: "rclone at one pinned version, installed by firstmate-vm's scripted deployment". The
    # launcher runs one store path, so the deploy must keep that very path.
    def test_requested_the_deploy_keeps_the_rclone_the_launcher_runs(self):
        kept = re.search(r"(?m)^rclone_store_path: (\S+)$",
                         (ROOT / "resources/firstmate-vm/src/deployment/vars/main.yml").read_text()).group(1)
        self.assertEqual(str(module.STORE_TOOLS["rclone"]), kept + "/bin/rclone")

    # HOO-1144, the captain's answer on the review's time budget: "Give deploy three hours and reset setup 45
    # minutes". Every other name keeps the 30 minutes.
    def test_requested_only_deploy_and_deploy_reset_may_run_past_30_minutes(self):
        entry = {"changes": True, "command": ["true"]}
        longer = {"windows-ci:deploy": 10800, "windows-ci:deploy-reset": 2700}
        listed = json.loads((ROOT / module.JOB_LIST).read_text())
        for name in [*module.FIRSTMATE_ROUTES, "no:such-job", None]:
            limit = longer.get(name, 1800)
            with self.subTest(name=name):
                module.check_job(dict(entry, timeoutSeconds=limit), name)
                with self.assertRaises(ValueError):
                    module.check_job(dict(entry, timeoutSeconds=limit + 1), name)
        for name, limit in longer.items():
            with self.subTest(listed=name):
                self.assertEqual(listed[name]["timeoutSeconds"], limit)

    # HOO-1144: "the App key given only to deploy-reset". Rule: of all entries the list could hold under the names
    # it has, only the one for deploy-reset may name the key, however it names it.
    def test_requested_only_deploy_reset_may_name_the_app_key(self):
        listed = json.loads((ROOT / "scripts/bin/home-ops-jobs.json").read_text())
        key = "op://home-ops/arc-github-app/github_app_private_key"
        holds = [name for name, job in listed.items() if "github_app_private_key" in json.dumps(job)]
        self.assertEqual(holds, ["windows-ci:deploy-reset"])
        for name, job in listed.items():
            ways = {"a read": {"reads": job.get("reads", []) + [key]},
                    "a variable": {"env": dict(job.get("env", {}), KEY="{field:%s}" % key)},
                    "a file": {"files": dict(job.get("files", {}), app_key={"private": key})},
                    "a read for one input": {"inputReads": {"1": [key]}, "input": {"pattern": "1", "env": "ON"}}}
            for way, more in ways.items():
                if name != "windows-ci:deploy-reset":
                    with self.subTest(job=name, way=way), self.assertRaises(ValueError):
                        module.check_job(dict(job, **more), name)

    # HOO-1144: "no secret reaches output or files", for the notes a job adds to its receipt. Rule: no note that
    # is kept holds a supplied value or an address. Inputs: 500 files of notes, built with seed 1144 from values of
    # the shapes the vault holds, alone and inside other words.
    def test_requested_no_receipt_note_holds_a_value_or_an_address(self):
        randomizer = random.Random(1144)
        alphabet = string.ascii_letters + string.digits
        for case in range(500):
            values = ["192.0.2.%d" % randomizer.randrange(255), "node-" + "".join(randomizer.choices(alphabet, k=6)),
                      "".join(randomizer.choices(alphabet, k=randomizer.randrange(8, 40))),
                      "-----BEGIN KEY-----\n%s\n-----END KEY-----\n" % "".join(randomizer.choices(alphabet, k=64))]
            secrets = [values[0], values[1], values[2], values[3].splitlines()[1]]
            addresses = ["10.%d.0.1" % randomizer.randrange(255), "02:11:22:33:44:%02x" % randomizer.randrange(256),
                         "fd00::%x" % randomizer.randrange(1, 65535)]
            unsafe = [randomizer.choice(["", "The node is ", "Saved "]) + word for word in secrets + addresses]
            safe = ["The VM is started", "Saved the snapshot clean-%d" % case]
            lines = unsafe + safe
            randomizer.shuffle(lines)
            with tempfile.NamedTemporaryFile("w") as file:
                file.write("\n".join(lines) + "\n")
                file.flush()
                notes = module.job_notes(file.name, values)
            with self.subTest(case=case):
                self.assertEqual(notes, [line for line in lines if line in safe])


if __name__ == "__main__":
    unittest.main()
