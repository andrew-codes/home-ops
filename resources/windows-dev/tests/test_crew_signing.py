"""Checks of src/deployment/files/crew-signing.ps1 under pwsh, with real git and ssh-keygen
and a scratch home. No host contact.

The user's ask these hold: a rebuilt windows-dev signs the Infinitary crew's commits the way
the hand-made setup does - with the crew's own key, only for repositories under Infinitary's
folder, with no prompt - and a rerun changes nothing.
"""

import os
import pathlib
import shutil
import subprocess
import tempfile
import unittest

import leftovers

leftovers.begin()

APP = pathlib.Path(__file__).resolve().parent.parent
SCRIPT = APP / "src" / "deployment" / "files" / "crew-signing.ps1"
PWSH = shutil.which("pwsh")
GIT = shutil.which("git")
KEYGEN = shutil.which("ssh-keygen")


@unittest.skipUnless(PWSH and GIT and KEYGEN, "pwsh, git and ssh-keygen are needed")
class CrewSigningTests(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        # git matches an includeIf gitdir against real paths and cannot resolve a pattern whose
        # folder does not exist yet, so the scratch folder must not sit behind a symlink (macOS /var).
        self.tmp = pathlib.Path(self._tmp.name).resolve()
        self.home = self.tmp / "home"
        self.appdata = self.tmp / "appdata"
        self.home.mkdir()
        # A throwaway key; it exists only in this folder.
        self.key = self.tmp / "key"
        subprocess.run([KEYGEN, "-q", "-t", "ed25519", "-N", "", "-C", "", "-f", str(self.key)], check=True)
        self.private = self.key.read_text()
        # A pwsh from nix sets a library path its children inherit, which the system's
        # ssh-keygen cannot load; the wrapper only clears it.
        self.keygen = self.tmp / "ssh-keygen"
        self.keygen.write_text(f'#!/bin/sh\nunset LD_LIBRARY_PATH\nexec "{KEYGEN}" "$@"\n')
        self.keygen.chmod(0o755)
        # icacls.exe exists only on Windows. The stand-in records its arguments and does what
        # the real call is for here: leaving the file readable by its owner alone.
        self.bin = self.tmp / "bin"
        self.bin.mkdir()
        self.icacls_log = self.tmp / "icacls.log"
        icacls = self.bin / "icacls.exe"
        icacls.write_text(f'#!/bin/sh\necho "$@" >> "{self.icacls_log}"\nchmod 600 "$1"\n')
        icacls.chmod(0o755)

    def install(self, private=None, fail=False):
        harness = self.tmp / "harness.ps1"
        harness.write_text(
            f". '{SCRIPT}'\n$r = Install-CrewSigning -PrivateKey @'\n{private or self.private}\n'@"
            f" -UserHome '{self.home}' -AppData '{self.appdata}' -SshKeygen '{self.keygen}'\n$r\n")
        env = {**os.environ, "PATH": f"{self.bin}:{os.environ['PATH']}", "USERNAME": "tester"}
        done = subprocess.run([PWSH, "-NoProfile", "-NonInteractive", "-File", str(harness)],
                              capture_output=True, text=True, stdin=subprocess.DEVNULL, timeout=120, env=env)
        self.assertNotIn(self.private.splitlines()[1], done.stdout + done.stderr)
        if fail:
            self.assertNotEqual(done.returncode, 0)
            return done.stdout + done.stderr
        self.assertEqual(done.returncode, 0, done.stdout + done.stderr)
        return done.stdout.strip()

    def git(self, cwd, *args):
        env = {"HOME": str(self.home), "PATH": "/usr/bin:/bin", "GIT_CONFIG_NOSYSTEM": "1",
               "GIT_TERMINAL_PROMPT": "0", "GIT_AUTHOR_NAME": "a", "GIT_AUTHOR_EMAIL": "a@example.com",
               "GIT_COMMITTER_NAME": "a", "GIT_COMMITTER_EMAIL": "a@example.com"}
        return subprocess.run([GIT, "-C", str(cwd), *args], env=env, capture_output=True, text=True,
                              stdin=subprocess.DEVNULL, timeout=60)

    def repo(self, path):
        path.mkdir(parents=True)
        self.assertEqual(self.git(path, "init", "-q").returncode, 0)
        return path

    def local_config(self):
        return (self.home / ".gitconfig.local").read_text()

    def test_a_crew_commit_is_signed_and_verifies(self):
        # What devtools leaves behind: signing on everywhere, the local file included.
        (self.home / ".gitconfig").write_text(
            "[commit]\n\tgpgsign = true\n[gpg]\n\tformat = ssh\n[include]\n\tpath = ~/.gitconfig.local\n")
        (self.home / ".gitconfig.local").write_text('[url "x"]\n\tinsteadOf = y\n')
        self.assertEqual(self.install(), "True")
        repo = self.repo(self.appdata / "infinitary" / "worktrees" / "task")
        commit = self.git(repo, "commit", "-q", "--allow-empty", "-m", "crew")
        self.assertEqual(commit.returncode, 0, commit.stderr)
        verified = self.git(repo, "verify-commit", "HEAD")
        self.assertEqual(verified.returncode, 0, verified.stderr)
        self.assertIn("Good", verified.stderr)
        fingerprint = subprocess.run([KEYGEN, "-lf", str(self.key)], capture_output=True, text=True).stdout.split()[1]
        self.assertIn(fingerprint, verified.stderr)

    def test_a_repository_outside_infinitary_keeps_its_own_signer(self):
        (self.home / ".gitconfig").write_text(
            "[commit]\n\tgpgsign = true\n[gpg]\n\tformat = ssh\n[include]\n\tpath = ~/.gitconfig.local\n")
        self.install()
        outside = self.repo(self.tmp / "elsewhere")
        self.assertEqual(self.git(outside, "config", "--get", "user.signingkey").stdout, "")
        self.assertNotEqual(self.git(outside, "commit", "-q", "--allow-empty", "-m", "x").returncode, 0)

    def test_lines_added_with_git_config_survive_the_next_run_and_land_above_the_include(self):
        # devtools and the author email step add their lines with `git config --file`.
        (self.home / ".gitconfig").write_text("[include]\n\tpath = ~/.gitconfig.local\n")
        (self.home / ".gitconfig.local").write_text('[url "x"]\n\tinsteadOf = y\n')
        self.install()
        for key, value in (("user.email", "me@example.com"), ("user.signingkey", "personal"), ("gpg.ssh.program", "1password")):
            self.assertEqual(self.git(self.home, "config", "--file", ".gitconfig.local", key, value).returncode, 0)
        self.install()
        text = self.local_config()
        for kept in ("me@example.com", "personal", "1password", "insteadOf = y"):
            self.assertTrue(text.index(kept) < text.index("includeIf"), kept)
        self.assertTrue(text.rstrip().endswith("home-ops end: Infinitary crew commit signing"))
        self.assertEqual(text.count("includeIf"), 1)
        self.assertEqual(text.count("[user]"), 1)
        crew = self.repo(self.appdata / "infinitary" / "w")
        self.assertTrue(self.git(crew, "config", "--get", "user.signingkey").stdout.strip().endswith(".pub"))
        outside = self.repo(self.tmp / "elsewhere")
        self.assertEqual(self.git(outside, "config", "--get", "user.signingkey").stdout.strip(), "personal")
        self.assertEqual(self.git(outside, "config", "--get", "user.email").stdout.strip(), "me@example.com")

    def test_a_key_ssh_keygen_cannot_read_leaves_the_working_key_in_place(self):
        self.install()
        keyfile = self.home / ".ssh" / "infinitary_crew_signing_ed25519"
        before = keyfile.read_bytes()
        out = self.install("not a key\n", fail=True)
        self.assertIn("crew-signing-key", out)
        self.assertEqual(keyfile.read_bytes(), before)
        self.assertEqual(sorted(p.name for p in keyfile.parent.iterdir()),
                         ["infinitary_crew_signing_ed25519", "infinitary_crew_signing_ed25519.pub"])

    def test_the_private_key_is_restricted_with_icacls_to_its_user_system_and_the_administrators(self):
        self.install()
        calls = self.icacls_log.read_text().splitlines()
        keyfile = str(self.home / ".ssh" / "infinitary_crew_signing_ed25519")
        self.assertEqual(calls, [f"{keyfile}.new /inheritance:r /grant:r tester:F SYSTEM:F Administrators:F"])

    def test_a_second_run_changes_nothing(self):
        self.assertEqual(self.install(), "True")
        before = {p: p.read_bytes() for p in self.home.rglob("*") if p.is_file()}
        self.assertEqual(self.install(), "False")
        after = {p: p.read_bytes() for p in self.home.rglob("*") if p.is_file()}
        self.assertEqual(before, after)

    def test_a_crlf_key_from_1password_is_stored_with_lf(self):
        self.install(self.private.replace("\n", "\r\n"))
        stored = (self.home / ".ssh" / "infinitary_crew_signing_ed25519").read_bytes()
        self.assertNotIn(b"\r", stored)
        self.assertEqual(stored.decode(), self.private)


if __name__ == "__main__":
    unittest.main()
