#!/usr/bin/env python3
"""Install the Infinitary crew signer without changing the personal signer."""

import os
import pathlib
import re
import signal
import stat
import subprocess
import sys
import tempfile

BEGIN = "# home-ops begin: Infinitary crew commit signing"
END = "# home-ops end: Infinitary crew commit signing"


def quote(value):
    return '"' + str(value).replace('\\', '\\\\').replace('"', '\\"') + '"'


def write(path, content, mode):
    path = pathlib.Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    content = content.encode() if isinstance(content, str) else content
    if path.is_symlink():
        raise ValueError("Refusing to replace a symbolic link")
    if path.is_file() and path.read_bytes() == content and (path.stat().st_mode & 0o777) == mode:
        return False
    fd, name = tempfile.mkstemp(prefix=".crew-signing-", dir=path.parent)
    try:
        os.fchmod(fd, mode)
        with os.fdopen(fd, "wb") as out:
            out.write(content)
        os.replace(name, path)
    finally:
        if os.path.exists(name):
            os.unlink(name)
    return True


def install(home, private):
    home = pathlib.Path(home).resolve()
    ssh = home / ".ssh"
    ssh.mkdir(mode=0o700, parents=True, exist_ok=True)
    key = ssh / "infinitary_crew_signing_ed25519"
    candidate = ssh / ".infinitary_crew_signing_ed25519.pending"
    crew = home / ".config" / "infinitary"
    config = crew / "crew-signing.gitconfig"
    signers = crew / "crew-allowed-signers"
    local = home / ".gitconfig.local"
    lock = pathlib.Path(str(local) + ".lock")

    # Defer termination until the Git lock is recorded for the cleanup below.
    previous_mask = signal.pthread_sigmask(signal.SIG_BLOCK, {signal.SIGTERM})
    fd = -1
    lock_identity = None
    lock_owned = False
    try:
        fd = os.open(lock, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        lock_identity = os.fstat(fd)
        lock_owned = True
        signal.pthread_sigmask(signal.SIG_SETMASK, previous_mask)
        if any(path.is_symlink() for path in (key, pathlib.Path(str(key) + '.pub'), signers, config, local)):
            raise ValueError("Refusing to replace a symbolic link")
        text = local.read_text() if local.exists() else ""
        original = text
        pattern = r"(?ms)^" + re.escape(BEGIN) + r"\n.*?^" + re.escape(END) + r"\n?"
        if text.count(BEGIN) != text.count(END) or text.count(BEGIN) > 1:
            raise ValueError("The existing crew signing block is malformed")
        if BEGIN in text and not re.search(pattern, text):
            raise ValueError("The existing crew signing block is malformed")
        text = re.sub(pattern, "", text)
        if text and not text.endswith("\n"):
            text += "\n"
        for section in ('[user]', '[commit]', '[gpg]', '[gpg "ssh"]'):
            if not re.search(r"(?m)^" + re.escape(section) + r"[ \t]*$", text):
                text += section + "\n"
        block = BEGIN + "\n"
        for directory in (home / "Library" / "Application Support" / "infinitary", crew):
            block += '[includeIf ' + quote('gitdir:' + str(directory) + '/') + ']\n\tpath = ' + quote(config) + '\n'
        block += END + "\n"
        # The block stays where it is unless a line below it overrides it, so that a repeat run changes
        # no file after unrelated settings are added. Git names the settings in those lines; the header
        # stands for the block's last section, which lines right after the block still belong to.
        _, found, below = original.partition(block)
        later = subprocess.run(["git", "config", "--file", "-", "--name-only", "--list"],
                               input=('[includeIf "below"]\n' + below).encode(),
                               stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, check=False)
        in_place = found and later.returncode == 0 and not re.search(
            rb"(?m)^(user\.signingkey|commit\.gpgsign|gpg\.format|gpg\.ssh\.(program|allowedsignersfile)|include(if)?\..*)$",
            later.stdout)
        updated = original if in_place else text + block
        local_mode = local.stat().st_mode & 0o777 if local.exists() else 0o600
        local_changed = not local.exists() or local.read_text() != updated

        # A prior interrupted run can leave a staging file; never follow a link to it.
        if candidate.exists() or candidate.is_symlink():
            info = candidate.lstat()
            if not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid() or info.st_nlink != 1:
                raise ValueError("Refusing an unsafe signing key staging file")
            candidate.unlink()
        candidate_fd = os.open(candidate, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        try:
            with os.fdopen(candidate_fd, "wb") as out:
                out.write(private)
            result = subprocess.run(["/usr/bin/ssh-keygen", "-y", "-f", str(candidate)],
                                    stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                                    stderr=subprocess.DEVNULL, check=False)
            if result.returncode or not result.stdout.startswith(b"ssh-ed25519 "):
                raise ValueError("The crew signing key is not a readable unencrypted ed25519 key")
            public = result.stdout.decode().strip() + "\n"
            settings = ('[commit]\n\tgpgSign = true\n[gpg]\n\tformat = ssh\n'
                        '[user]\n\tsigningKey = ' + quote(key) + '\n[gpg "ssh"]\n'
                        '\tprogram = /usr/bin/ssh-keygen\n\tallowedSignersFile = ' + quote(signers) + '\n')
            app_data = home / "Library" / "Application Support" / "infinitary"
            changed = not app_data.is_dir()
            app_data.mkdir(mode=0o700, parents=True, exist_ok=True)
            if not key.is_file() or key.read_bytes() != private or (key.stat().st_mode & 0o777) != 0o600:
                os.replace(candidate, key)
                changed = True
            changed |= write(pathlib.Path(str(key) + '.pub'), public, 0o644)
            # Crew commits can use different configured addresses; only this key is trusted here.
            changed |= write(signers, '* namespaces="git" ' + public, 0o644)
            changed |= write(config, settings, 0o644)
            if local_changed:
                os.fchmod(fd, local_mode)
                with os.fdopen(fd, "wb") as out:
                    fd = -1
                    out.write(updated.encode())
                os.replace(lock, local)
                lock_owned = False
                changed = True
            return changed
        finally:
            if candidate.exists():
                candidate.unlink()
    finally:
        # Termination must not interrupt release of our Git lock.
        signal.pthread_sigmask(signal.SIG_BLOCK, {signal.SIGTERM})
        if fd >= 0:
            os.close(fd)
        if lock_owned:
            try:
                current = lock.lstat()
                if (current.st_dev, current.st_ino) == (lock_identity.st_dev, lock_identity.st_ino):
                    lock.unlink()
            except FileNotFoundError:
                pass
        signal.pthread_sigmask(signal.SIG_SETMASK, previous_mask)


def main():
    if len(sys.argv) != 2:
        raise ValueError("Expected the user's home directory")
    private = sys.stdin.buffer.read()
    if not private.strip():
        print("SKIPPED")
        return
    print("CHANGED" if install(sys.argv[1], private.strip() + b'\n') else "UNCHANGED")


if __name__ == '__main__':
    def terminate(signum, _frame):
        raise SystemExit(128 + signum)

    signal.signal(signal.SIGTERM, terminate)
    try:
        main()
    except Exception:
        print("Crew signing setup failed; check the optional 1Password field and file permissions", file=sys.stderr)
        sys.exit(1)
