"""Runs inside home-ops-mac-mini-journey.sh's container, on the checkout's files in /fixture/repo."""
from importlib.machinery import SourceFileLoader
import hashlib
import json
import re
import os
from pathlib import Path
import shutil
import subprocess
import threading
import unittest

harness = SourceFileLoader("harness", str(Path(__file__).with_name("home-ops-jobs-container.py"))).load_module()

MAC = Path("/mac")
CALLS = MAC / "state/calls"
SSHD_LOG = harness.FIXTURE / "sshd.log"
ACCOUNT = Path("/root/.ssh")
STAND_IN = harness.REPO / "apps/mac-mini/scripts/__tests__/fixtures/crew-tools-stand-in.sh"
# Ansible and the rest of the container keep the real time.
LAUNCHER_CLOCK = """
import sys, time
if any(word.endswith("/with-home-ops-secrets") for word in sys.orig_argv):
    time.time = lambda: %d
""" % harness.NOON


def run(*command, **options):
    return subprocess.run(command, check=True, capture_output=True, text=True, **options).stdout


def let_in(*public_keys):
    (MAC / "home/.ssh/authorized_keys").write_text("".join(key + "\n" for key in public_keys))


def secret_line(private_key):
    """A line of an OpenSSH private key that holds private bytes: its first lines are the same in every key."""
    return private_key.strip().splitlines()[-3]


class SeenInArguments:
    """Reads every process's arguments for as long as the block runs, and says whether any held one of the lines."""

    def __init__(self, lines):
        self.lines = [line.encode() for line in lines]
        self.found, self.done = False, threading.Event()

    def watch(self):
        while not self.done.is_set():
            for path in Path("/proc").glob("[0-9]*/cmdline"):
                try:
                    words = path.read_bytes()
                except OSError:
                    continue
                self.found = self.found or any(line in words for line in self.lines)

    def __enter__(self):
        self.thread = threading.Thread(target=self.watch)
        self.thread.start()
        return self

    def __exit__(self, *error):
        self.done.set()
        self.thread.join()


def files_holding(lines, folders, but):
    """The files under `folders` that hold one of the lines, leaving out those `but` names."""
    found = []
    for folder in folders:
        for root, _, names in os.walk(folder):
            for name in names:
                path = Path(root) / name
                if any(str(path).startswith(str(skip)) for skip in but) or path.is_symlink() or not path.is_file():
                    continue
                data = path.read_bytes()
                if any(line.encode() in data for line in lines):
                    found.append(str(path))
    return found


def start_mac(host_key):
    """A stand-in for the Mac at 127.0.0.1: OpenSSH's own server, and an account whose tools are the ones the crew-tools
    tests stand in for."""
    run("bash", str(STAND_IN), "setup", str(MAC))
    Path("/Users").mkdir()
    Path("/Users/operator").symlink_to(MAC / "home")
    # Ubuntu already has a group of this name, so the account gets none of its own.
    run("useradd", "--no-user-group", "--home-dir", "/Users/operator", "--shell", "/bin/bash", "--password", "*", "operator")
    Path("/bin/zsh").symlink_to(MAC / "shell")
    Path("/opt/homebrew/bin").mkdir(parents=True, exist_ok=True)
    Path("/opt/homebrew/bin/brew").symlink_to(STAND_IN)
    Path("/opt/homebrew/bin/git-lfs").symlink_to("/usr/bin/git-lfs")
    (MAC / "home/.ssh").mkdir()
    (MAC / "home/.ssh/config").write_text('Include "/Users/operator/.ssh/config.local"\n')
    let_in()
    run("chown", "-R", "operator", str(MAC))
    key = harness.FIXTURE / "mac_host_key"
    key.write_text(host_key)
    key.chmod(0o600)
    config = harness.FIXTURE / "sshd_config"
    config.write_text("ListenAddress 127.0.0.1\nHostKey %s\nPasswordAuthentication no\nLogLevel VERBOSE\n"
                      "SetEnv CREW_TOOLS_STAND_IN=%s PATH=%s:/usr/bin:/bin\n" % (key, MAC / "state", MAC / "bin"))
    Path("/run/sshd").mkdir(exist_ok=True)
    run("/usr/sbin/sshd", "-f", str(config), "-E", str(SSHD_LOG))


class Journey(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        harness.start_user_manager()
        for folder in (harness.VAULT, harness.STORE, harness.PROFILE, harness.NODE_PROGRAM.parent,
                       harness.FIXTURE / "out"):
            folder.mkdir(parents=True, exist_ok=True)
        with open("/etc/python3.12/sitecustomize.py", "a") as site:
            site.write(LAUNCHER_CLOCK)
        shutil.copy("/usr/local/bin/node", harness.NODE_PROGRAM)
        # The launcher starts a tool only from the Nix store.
        for name, text in (("op", harness.OP), ("ansible-playbook", '#!/bin/sh\nexec /usr/bin/ansible-playbook "$@"\n')):
            (harness.STORE / name).write_text(text)
            (harness.STORE / name).chmod(0o755)
            (harness.PROFILE / name).symlink_to(harness.STORE / name)
        cls.host_private, cls.host_public = harness.key_pair("mac")
        cls.job_private, cls.job_public = harness.key_pair("job")
        cls.other_public = harness.key_pair("another machine")[1]
        cls.operator_public = harness.key_pair("operator")[1].strip()
        cls.crew_private, cls.crew_public = harness.key_pair("crew signing")
        # The line set-up-firstmate-keys installs for the job's key: no terminal, and only from firstmate's address.
        cls.job_line = 'restrict,from="127.0.0.1" %s home-ops-firstmate:mac-mini' % " ".join(cls.job_public.split()[:2])
        start_mac(cls.host_private)
        _, repository_host = harness.key_pair("repository host")
        repository_host = " ".join(repository_host.split()[:2]) + "\n"
        cls.handed = harness.FIXTURE / "repository-host.pub"
        cls.handed.write_text(repository_host)
        checksum = hashlib.sha256(repository_host.encode()).hexdigest()
        listing = harness.REPO / "scripts/bin/home-ops-jobs.json"
        jobs = json.loads(listing.read_text())
        for name in ("saved_host_key", "windows_host_key"):
            jobs["mac-mini:deploy-repository"]["files"][name]["sha256"] = checksum
        listing.write_text(json.dumps(jobs, indent=2))
        host_reader = harness.REPO / "apps/mac-mini/scripts/repository-host-key.ts"
        fingerprint = run("ssh-keygen", "-lf", "-", input=repository_host).split()[1]
        source, replacements = re.subn(r'const expectedFingerprint = "[^"]+"',
                                        'const expectedFingerprint = "%s"' % fingerprint, host_reader.read_text())
        if replacements != 1:
            raise RuntimeError("The repository host fingerprint was not found once.")
        host_reader.write_text(source)
        # A key of the account's own, where ssh looks by itself and where the account's configuration names it.
        account_private, cls.account_public = harness.key_pair("account")
        cls.account = {"id_ed25519": account_private, "config": "Host *\n  IdentityFile %s/id_ed25519\n" % ACCOUNT}
        ACCOUNT.mkdir(mode=0o700, exist_ok=True)
        for name, text in cls.account.items():
            (ACCOUNT / name).write_text(text)
            (ACCOUNT / name).chmod(0o600)
        git = ["git", "-C", str(harness.REPO), "-c", "user.name=test", "-c", "user.email=test@example.invalid"]
        run(*git, "init", "-q")
        run(*git, "add", "-A")
        run(*git, "commit", "-qm", "fixture")
        cls.revision = run(*git, "rev-parse", "HEAD").strip()

    def setUp(self):
        let_in(self.job_line, self.account_public)
        SSHD_LOG.write_text("")

    def run_job(self, job, *extra, host_key, signing=None):
        """`signing` is the signing item's fields, {} for no item; the crew's registered pair without it."""
        if signing is None:
            signing = {"private-key": self.crew_private, "public-key": self.crew_public}
        vault = {"mac-mini": {"ip": "127.0.0.1", "username": "operator"},
                 "windows-dev": {"ip": "192.0.2.70", "repository-path": "git/design-project.git"},
                 "mac-mini-firstmate-ssh": {"host-key": host_key, "public key": self.job_public,
                                            "private key": self.job_private},
                 "firstmate-vm": {"public": self.operator_public, "ip": "127.0.0.1"}}
        if signing:
            vault["mac-mini-crew-signing"] = signing
        vaults = {"home-ops": vault, "agents": {}}
        (harness.VAULT / "items.json").write_text(json.dumps(
            {"token": harness.TOKEN, "vaults": vaults, "titles": {name: list(found) for name, found in vaults.items()}}))
        for path in (harness.FIXTURE / "out").iterdir():
            path.unlink()
        CALLS.write_text("")
        SSHD_LOG.write_text("")
        receipt = harness.FIXTURE / "out/receipt"
        if job == "mac-mini:deploy-repository":
            extra = (*extra, "--handed", "saved_host_key", str(self.handed),
                     "--handed", "windows_host_key", str(self.handed))
        done = subprocess.run([str(harness.REPO / "scripts/bin/with-home-ops-secrets"), "--revision", self.revision,
                               "--receipt", str(receipt), "--job", job, *extra], cwd=harness.REPO,
                              env={"PATH": "/usr/bin:/bin", "HOME": "/root", "OP_SERVICE_ACCOUNT_TOKEN": harness.TOKEN},
                              capture_output=True, text=True)
        self.assertFalse(done.stdout or done.stderr, "the launcher printed something")
        # "The launcher writes a pinned known_hosts beside its empty job home": the account's own folder gets nothing.
        self.assertEqual({path.name: path.read_text() for path in ACCOUNT.iterdir()}, self.account)
        self.assertEqual(list(Path("/tmp").glob("hop*")), [])
        return done.returncode, dict(line.split("=", 1) for line in receipt.read_text().splitlines())

    def accepted(self):
        """The fingerprints of the keys the Mac let in."""
        return {line.split()[-1] for line in SSHD_LOG.read_text().splitlines() if "Accepted publickey for operator" in line}

    # HOO-1197: "Let ... the Mac mini deploy HOO-1180 needs, run from firstmate as reviewed jobs".
    def test_requested_the_deploy_logs_in_with_its_own_key_and_installs_the_crew_tools(self):
        code, receipt = self.run_job("mac-mini:deploy-crew-tools", host_key=self.host_public)
        self.assertEqual((code, receipt["STAGE"], receipt["CHANGES"]), (0, "OK", "yes"), SSHD_LOG.read_text())
        calls = CALLS.read_text()
        for installed in ("npm install --global --ignore-scripts corepack@", "brew install --formula goimports",
                          "playwright install chromium webkit", "launchctl bootstrap com.mac-mini.docker-desktop.plist"):
            self.assertIn(installed, calls)
        fingerprint = run("ssh-keygen", "-lf", "-", input=self.job_public).split()[1]
        self.assertEqual(self.accepted(), {fingerprint})

    def signing_mac(self):
        """The stand-in's home with the include devtools writes, and no crew signing from an earlier test."""
        home = MAC / "home"
        for path in (home / ".gitconfig.local", home / ".gitconfig.local.lock", *(home / ".ssh").glob("*crew_signing*")):
            path.unlink(missing_ok=True)
        shutil.rmtree(home / ".config/infinitary", ignore_errors=True)
        (home / ".gitconfig").write_text("[user]\n\tname = Operator\n\temail = operator@example.invalid\n"
                                         "[include]\n\tpath = ~/.gitconfig.local\n")
        shutil.chown(home / ".gitconfig", "operator")
        return home

    def held(self, home):
        """Everything in the stand-in Mac's home, with what shows a file that was written again."""
        return {str(path.relative_to(home)): (path.read_bytes(), path.stat().st_mode, path.stat().st_mtime_ns)
                for path in home.rglob("*") if path.is_file() and not path.is_symlink()}

    def assert_key_nowhere(self, lines, seen, installed):
        self.assertFalse(seen.found, "a process had the private key in its arguments")
        self.assertEqual(files_holding(lines, [harness.FIXTURE, "/tmp", "/var/log", "/run", MAC],
                                       [harness.VAULT, installed]), [])

    # The task's goal: "so a rebuild of the Mac mini restores the same crew signing key. A deploy must restore that
    # same key and never make another, and must change nothing when the key is already in place. Never print the key."
    def test_requested_the_signing_job_restores_the_vaults_key_and_then_changes_nothing(self):
        home = self.signing_mac()
        installed = home / ".ssh/infinitary_crew_signing_ed25519"
        lines = [secret_line(self.crew_private)]
        files = None
        for said in ("changed", "already in place"):
            with SeenInArguments(lines) as seen:
                code, receipt = self.run_job("mac-mini:deploy-crew-signing", host_key=self.host_public)
            self.assertEqual((code, receipt["STAGE"], receipt.get("NOTE")), (0, "OK", "crew signing was " + said),
                             SSHD_LOG.read_text())
            self.assertTrue(installed.read_text().strip() == self.crew_private.strip(), "another key is installed")
            self.assertEqual(installed.stat().st_mode & 0o777, 0o600)
            self.assert_key_nowhere(lines, seen, installed)
            if files is not None:
                self.assertEqual(sorted(name for name, content in self.held(home).items() if files.get(name) != content),
                                 [])
            files = self.held(home)

    # The same goal: "Never print the key", where the run fails with the key already on its way to the Mac.
    def test_requested_a_failed_signing_job_leaves_no_copy_of_the_key(self):
        home = self.signing_mac()
        (home / ".gitconfig.local.lock").write_text("another Git writer")
        lines = [secret_line(self.crew_private)]
        with SeenInArguments(lines) as seen:
            code, receipt = self.run_job("mac-mini:deploy-crew-signing", host_key=self.host_public)
        self.assertEqual((code, receipt["STAGE"]), (1, "JOB"))
        self.assertEqual(len(self.accepted()), 1)
        self.assert_key_nowhere(lines, seen, home / ".ssh/infinitary_crew_signing_ed25519")

    # The same goal: "restore that same key and never make another". Without it, the Mac is not even logged in to.
    def test_requested_a_signing_job_without_the_registered_key_never_reaches_the_mac(self):
        home = self.signing_mac()
        other = harness.key_pair("another signer")[0]
        # The launcher itself stops a job whose item or field is not there; the part judges a key it was given.
        cases = {
            "no item": ({}, "ITEM_LOOKUP"),
            "an empty field": ({"private-key": "", "public-key": self.crew_public}, "VAULT_READ"),
            "no key in the field": ({"private-key": "not a key", "public-key": self.crew_public}, "JOB"),
            "another signer": ({"private-key": other, "public-key": self.crew_public}, "JOB"),
        }
        before = self.held(home)
        for what, (signing, stage) in cases.items():
            with self.subTest(what):
                code, receipt = self.run_job("mac-mini:deploy-crew-signing", host_key=self.host_public,
                                             signing=signing)
                self.assertEqual((code, receipt["STAGE"]), (1, stage))
                self.assertNotIn("Connection", SSHD_LOG.read_text())
                self.assertEqual(sorted(set(self.held(home).items()) ^ set(before.items())), [])

    # "Without ... weakening an SSH check".
    def test_requested_a_mac_with_another_host_key_is_never_logged_in_to(self):
        for job, extra in (("mac-mini:deploy-crew-tools", []), ("mac-mini:deploy-crew-signing", []),
                           ("mac-mini:verify", []), ("mac-mini:deploy-repository", []), ("mac-mini:verify-repository", [])):
            with self.subTest(job=job):
                code, receipt = self.run_job(job, *extra, host_key=self.other_public)
                self.assertEqual((code, receipt["STAGE"]), (1, "JOB"))
                self.assertIn("Connection", SSHD_LOG.read_text())
                self.assertEqual((self.accepted(), CALLS.read_text()), (set(), ""))

    # A standing rule of this repository: crew ssh "uses only the keys that scripts/bin/with-home-ops-secrets loads for
    # one approved job". This Mac knows a key of the account's and not the job's.
    def test_requested_a_job_never_logs_in_with_a_key_of_the_account(self):
        let_in(self.account_public)
        run("ssh", "-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=no", "-o", "UserKnownHostsFile=/dev/null",
            "operator@127.0.0.1", "true")
        self.assertEqual(len(self.accepted()), 1)
        for job in ("mac-mini:deploy-crew-tools", "mac-mini:deploy-crew-signing", "mac-mini:verify",
                    "mac-mini:deploy-repository", "mac-mini:verify-repository"):
            with self.subTest(job=job):
                code, receipt = self.run_job(job, host_key=self.host_public)
                self.assertEqual((code, receipt["STAGE"]), (1, "JOB"))
                self.assertIn("Connection", SSHD_LOG.read_text())
                self.assertEqual((self.accepted(), CALLS.read_text()), (set(), ""))

    # HOO-1148: "keep the new keys through Mac mini deploys". The line is one of the keys verify expects.
    def test_requested_verify_passes_the_keys_with_firstmates_restricted_line(self):
        mac_only = (harness.REPO / "apps/mac-mini/authorized-keys/firstmate.pub").read_text().splitlines()
        let_in(self.operator_public, *[line for line in mac_only if line and not line.startswith("#")], self.job_line)
        output = harness.FIXTURE / "out/output"
        self.run_job("mac-mini:verify", "--output", str(output), host_key=self.host_public)
        # The account is called operator, and the launcher redacts its name.
        self.assertRegex(output.read_text(), r"PASS - authorized_keys holds the \S+ keys, and no other")

    # HOO-991: the reviewed repository jobs configure and check the Mac without a Windows login.
    def test_requested_repository_setup_and_verify_run_through_the_launcher(self):
        code, receipt = self.run_job("mac-mini:deploy-repository", host_key=self.host_public)
        self.assertEqual((code, receipt["STAGE"], receipt["CHANGES"]), (0, "OK", "yes"), receipt)
        fingerprint = run("ssh-keygen", "-lf", "-", input=self.job_public).split()[1]
        self.assertEqual(self.accepted(), {fingerprint})
        output = harness.FIXTURE / "out/output"
        code, receipt = self.run_job("mac-mini:verify-repository", "--output", str(output), host_key=self.host_public)
        self.assertEqual((code, receipt["STAGE"], receipt["CHANGES"]), (0, "OK", "no"), receipt)
        self.assertEqual(self.accepted(), {fingerprint})
        readings = output.read_text()
        self.assertRegex(readings, r"MAC_REPO_KEY=SHA256:[A-Za-z0-9+/]+")
        for name in ("SSH_CONFIG", "SSH_LOCAL", "GIT_CONFIG"):
            self.assertRegex(readings, name + r"_UNMANAGED_SHA256=[0-9a-f]{64}")

    # HOO-1180 runs the deploy "then its verify". The stand-in has none of the Mac's settings, so verify fails, and
    # its output names what it found.
    def test_requested_verify_reads_the_mac_and_returns_what_it_found(self):
        output = harness.FIXTURE / "out/output"
        code, receipt = self.run_job("mac-mini:verify", "--output", str(output), host_key=self.host_public)
        self.assertEqual((code, receipt["STAGE"], receipt["CHANGES"]), (1, "JOB", "no"))
        self.assertEqual(len(self.accepted()), 1)
        found = output.read_text()
        self.assertIn("PASS - Corepack 0.37.0 answers", found)
        self.assertIn("FAIL - the Mac answers SSH and Screen Sharing at its tailnet address from here", found)


if __name__ == "__main__":
    unittest.main()
