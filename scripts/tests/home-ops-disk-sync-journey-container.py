"""Runs inside home-ops-disk-sync-journey.sh's containers.

HOO-1558's goal: "extend the reviewed disk-sync job so that it can target only a separately installed VM storage drive on
pve", with the agreed limits "alone and under load". Starts the committed entry by its name, with nothing of the job
changed."""
from importlib.machinery import SourceFileLoader
import json
from pathlib import Path
import shutil
import subprocess
import unittest

HERE = Path(__file__).parent
harness = SourceFileLoader("harness", str(HERE / "home-ops-jobs-container.py")).load_module()
disk = SourceFileLoader("disk", str(HERE / "home-ops-disk-sync-container.py")).load_module()
setUpModule = disk.setUpModule
NAME = "pve-node-2:disk-sync"
PART = (r": (\d+) of 3000 syncs made, half within (?:[0-9.]+ ms|never), 99 of 100 within (?:[0-9.]+ ms|never), "
        r"the longest [0-9.]+ ms")


class Journey(disk.SentToTheNode):
    @classmethod
    def setUpClass(cls):
        harness.start_user_manager()
        for folder in (harness.VAULT, harness.STORE, harness.PROFILE, harness.NODE_PROGRAM.parent,
                       harness.FIXTURE / "out"):
            folder.mkdir(parents=True, exist_ok=True)
        shutil.copy("/usr/local/bin/node", harness.NODE_PROGRAM)
        (harness.STORE / "op").write_text(harness.OP)
        (harness.STORE / "op").chmod(0o755)
        (harness.PROFILE / "op").symlink_to(harness.STORE / "op")
        # The launcher's clock alone, which decides whether a job may start before the nightly update.
        with open("/etc/python3.12/sitecustomize.py", "a") as site:
            site.write("import sys, time\nif any(word.endswith('/with-home-ops-secrets') for word in sys.orig_argv):\n"
                       "    time.time = lambda: %d\n" % harness.NOON)
        for folder in ("scripts/bin", "resources/k8s/src/provision"):
            shutil.copytree("/source/" + folder, harness.REPO / folder)
        git = ["git", "-C", str(harness.REPO), "-c", "user.name=test", "-c", "user.email=test@example.invalid"]
        for words in (["init", "-q"], ["add", "-A"], ["commit", "-qm", "fixture"]):
            subprocess.run(git + words, check=True)
        cls.revision = subprocess.run(git + ["rev-parse", "HEAD"], check=True, capture_output=True, text=True).stdout.strip()

    def launch(self, drive=None, without=None):
        """The exit status and the receipt of a run through the launcher, without one field of the node's sign-in."""
        state = disk.nodes.healthy()
        disk.fit(state, self.drive)
        (disk.nodes.FIXTURE / "state.json").write_text(json.dumps(state))
        if drive:
            disk.ENVIRONMENT.write_text("".join("export %s=%s\n" % one for one in drive.items()))
        text = lambda name: (disk.nodes.FIXTURE / name).read_text()
        found = {"pve-node-2": {"host": disk.nodes.HOSTS["pve-node-2"]},
                 "proxmox-firstmate-ssh": {"public key": text("job.pub").strip(), "private key": text("job"),
                                           "host-key-pve-node-2": " ".join(text("host-pve-node-2.pub").split()[:2])}}
        if without:
            del found["proxmox-firstmate-ssh"][without]
        vaults = {"home-ops": found, "agents": {}}
        (harness.VAULT / "items.json").write_text(json.dumps(
            {"token": harness.TOKEN, "vaults": vaults, "titles": {name: list(held) for name, held in vaults.items()}}))
        receipt = harness.FIXTURE / "out/receipt"
        # The launcher never writes over one.
        receipt.unlink(missing_ok=True)
        done = subprocess.run([str(harness.REPO / "scripts/bin/with-home-ops-secrets"), "--revision", self.revision,
                               "--receipt", str(receipt), "--job", NAME], cwd=harness.REPO, capture_output=True, text=True,
                              env={"PATH": "/usr/bin:/bin", "HOME": "/root", "OP_SERVICE_ACCOUNT_TOKEN": harness.TOKEN})
        self.assertEqual(done.stdout + done.stderr, "")
        said = dict(line.split("=", 1) for line in receipt.read_text().splitlines())
        print(receipt.read_text().replace("\n", " "), flush=True)
        return done.returncode, said

    def run_entry(self, drive=None):
        """The exit status, the receipt and the kept result of a whole run."""
        code, said = self.launch(drive)
        self.assertTrue(disk.KEPT.is_dir(), "the job kept no result")
        [kept] = disk.KEPT.iterdir()
        print(kept.read_text(), flush=True)
        return code, said, kept.read_text()

    def assertMeasuredInItsPlace(self, kept):
        for part in ("alone", "beside the load"):
            self.assertRegex(kept, "(?m)^" + part + PART + "$")
        self.assertRegex(kept, r"(?m)^load: [0-9.]+ of 64 MiB a second$")
        # The stand-in's address and the token are nowhere in what stays on this computer.
        self.assertNotIn(harness.TOKEN, kept)
        self.assertNotRegex(kept, r"(?:\d{1,3}\.){3}\d{1,3}")
        self.assertEqual(self.drive.holders(), set())
        # At its real length too, all the program wrote is in the one place.
        used = sorted(self.drive.used())
        self.assertTrue(used and disk.GIB <= used[0] and used[-1] < disk.GIB + disk.PLACE, (used[:1], used[-1:]))
        self.assertSentOnly("60", "64", "180", "15")

    def test_a_fast_drive(self):
        code, receipt, kept = self.run_entry({"LD_PRELOAD": disk.SLOW_DRIVE, "SYNC_US": 1000})
        self.assertMeasuredInItsPlace(kept)
        self.assertRegex(kept, r"\nPASS  the new WD_BLACK SN850X of pve-node-2 [^\n]* in these 120 seconds\n\Z")
        self.assertEqual((code, receipt["STAGE"], receipt["CHANGES"]), (0, "OK", "yes"))

    def test_a_slow_drive(self):
        code, receipt, kept = self.run_entry({"LD_PRELOAD": disk.SLOW_DRIVE, "SYNC_US": 6000})
        self.assertMeasuredInItsPlace(kept)
        self.assertIn("FAIL  do not move k8s-main: alone, 99 of 100 syncs must end in under 10.00 ms", kept)
        self.assertEqual((code, receipt["STAGE"], receipt["CHANGES"]), (1, "JOB", "yes"))

    def test_a_missing_vault_field_reaches_no_node(self):
        # The node's own host key field is absent in this vault, so without the older copy it has none.
        for field, named in (("private key", "proxmox-firstmate-ssh/private key"),
                             ("host-key-pve-node-2", "pve-node-2/ssh-host-key")):
            with self.subTest(field):
                code, receipt = self.launch(without=field)
                self.assertEqual((code, receipt["STAGE"], receipt.get("FIELD")), (1, "VAULT_READ", named))
                self.assertEqual((self.sent(), disk.KEPT.exists()), ([], False))

    def test_a_real_disk(self):
        code, receipt, kept = self.run_entry()
        self.assertMeasuredInItsPlace(kept)
        # This computer's disk can be too slow for etcd, and is then rightly refused.
        passed = "\nPASS  " in kept
        self.assertEqual("\nFAIL  " in kept, not passed)
        self.assertEqual((code, receipt["STAGE"], receipt["CHANGES"]), (0, "OK", "yes") if passed else (1, "JOB", "yes"))


if __name__ == "__main__":
    unittest.main()
