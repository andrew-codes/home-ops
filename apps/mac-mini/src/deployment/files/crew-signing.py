#!/usr/bin/env python3
"""Install the Infinitary crew signer without changing the personal signer."""

import os
import pathlib
import re
import shutil
import signal
import stat
import subprocess
import sys
import tempfile

BEGIN = "# home-ops begin: Infinitary crew commit signing"
END = "# home-ops end: Infinitary crew commit signing"
# The deploy names the Git by its full path: on a Mac the search path this program is given is not the one it keeps,
# since Apple's /usr/bin/python3 may put the folder of its own older Git ahead.
GIT = os.environ.get("CREW_GIT", "git")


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


def git_scopes_by_checkout():
    """Whether that Git reads an includeIf "worktree:" condition, new in Git 2.56. An older Git skips it
    without a word, which would leave every crew commit unsigned."""
    with tempfile.TemporaryDirectory() as folder:
        folder = pathlib.Path(folder).resolve()
        repository, included, probe = folder / "repository", folder / "included", folder / "config"
        included.write_text("[crew]\n\tprobe = read\n")
        # A trailing slash matches the checkouts below a folder, never the folder itself, as for the crew's two.
        probe.write_text('[includeIf ' + quote('worktree:' + str(folder) + '/') + ']\n\tpath = '
                         + quote(included) + '\n')
        env = dict(os.environ, GIT_CONFIG_GLOBAL=str(probe), GIT_CONFIG_NOSYSTEM="1")
        subprocess.run([GIT, "-c", "init.templateDir=", "init", "-q", str(repository)], env=env,
                       stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, check=True)
        read = subprocess.run([GIT, "-C", str(repository), "config", "--get", "crew.probe"], env=env,
                              stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, check=False)
        return read.stdout.strip() == b"read"


def may_reach_crew(condition, base, home, folders):
    """Whether an includeIf condition can hold in a checkout under one of these folders. Only "worktree:" is about
    the checkout's folder: a linked checkout there can have its .git directory and its branch's rules anywhere."""
    kind, _, pattern = condition.partition(":")
    if kind not in ("worktree", "worktree/i"):
        return True
    if pattern.startswith("~/"):
        pattern = str(home) + pattern[1:]
    elif pattern.startswith("./"):
        pattern = str(base) + pattern[1:]
    fixed = re.split(r"[*?[]", pattern)[0]
    # Git matches a pattern that is no full path at any depth.
    if not fixed.startswith("/"):
        return True
    if kind == "worktree/i":
        fixed, folders = fixed.lower(), [folder.lower() for folder in folders]
    return any(folder.startswith(fixed) or fixed.startswith(folder) for folder in folders)


def overrides_signing(text, base, home, folders, signer):
    """Whether config text read after the signer, with the files it includes, can leave a setting of it with another
    value in a crew checkout. A condition may hold or not, so every combination is read."""
    pending, tried = [frozenset()], set()
    while pending:
        holding = pending.pop()
        met, effective = set(), dict(signer)
        if not apply_signing(text, base, home, folders, signer, holding, met, effective) or effective != signer:
            return True
        for condition in met - holding:
            if holding | {condition} not in tried:
                tried.add(holding | {condition})
                pending.append(holding | {condition})
        # Moving the block is always safe, so too many combinations to read count as an override.
        if len(tried) > 64:
            return True
    return False


def git_seen(home):
    """The version, path and program folder of the Git that ran, for a failure to say. The folder tells which installed
    Git answered, whatever path was called."""
    def ask(flag):
        answer = subprocess.run([GIT, flag], stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, check=False)
        return answer.stdout.decode(errors="replace").strip()

    version = re.search(r"\d+\.\d+\.\d+", ask("--version"))
    folder = ask("--exec-path").replace(str(home), "home")
    return [version[0] if version else "unknown", shutil.which(GIT) or GIT, folder]


def config_entries(text, home):
    """The names and values of config text, without the files it includes, or None when Git would refuse the text."""
    # From standard input Git follows includes by itself, and fails on a relative one.
    listed = subprocess.run([GIT, "config", "--file", "-", "--no-includes", "--null", "--list"], input=text,
                            stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, check=False)
    if listed.returncode:
        return None
    entries = []
    for entry in filter(None, listed.stdout.decode(errors="surrogateescape").split("\0")):
        name, separator, value = entry.partition("\n")
        if value.startswith("~/"):
            value = str(home) + value[1:]
        if name == "commit.gpgsign" and (not separator or value.lower() in ("true", "yes", "on", "1")):
            # A name without a value, and each of these words, is true to Git.
            value = "true"
        entries.append((name, value))
    return entries


INCLUDE = re.compile(r"include(?:if\.(.*))?\.path", re.DOTALL)


def can_override(path, home, folders, signer, depth=0):
    """Whether any line of this file, or of a file it can include, gives a setting of `signer` another value."""
    entries = config_entries(path.read_bytes(), home)
    # Git itself refuses includes deeper than ten.
    if entries is None or depth > 10:
        return True
    for name, value in entries:
        if name in signer and value != signer[name]:
            return True
        include = INCLUDE.fullmatch(name)
        if include and (include[1] is None or may_reach_crew(include[1], path.parent, home, folders)):
            if (path.parent / value).is_file() and can_override(path.parent / value, home, folders, signer, depth + 1):
                return True
    return False


def apply_signing(text, base, home, folders, signer, holding, met, effective, depth=0):
    """Apply config text to `effective`, the signer's settings as they stand, in Git's order, following the
    conditional includes in `holding` and adding each one that can change the verdict to `met`. False when Git
    would refuse the text."""
    entries = config_entries(text, home)
    # Git itself refuses includes deeper than ten.
    if entries is None or depth > 10:
        return False
    for name, value in entries:
        include = INCLUDE.fullmatch(name)
        if name in effective:
            effective[name] = value
        elif include:
            # Scope comes before the file: a personal include may name a path this user cannot even look up.
            if include[1] is not None and not may_reach_crew(include[1], base, home, folders):
                continue
            path = base / value
            if not path.is_file():
                continue
            if include[1] is not None:
                # Git reads "./" from the folder of the file that holds the condition.
                condition = (include[1], str(base) if ":./" in include[1] else "")
                # A condition none of whose files gives a setting another value changes no verdict, so it takes no
                # part in the combinations. One that does brings all of its files.
                if can_override(path, home, folders, signer):
                    met.add(condition)
                if condition not in holding:
                    continue
            if not apply_signing(path.read_bytes(), path.parent, home, folders, signer, holding, met,
                                 effective, depth + 1):
                return False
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
        folders = [home / "Library" / "Application Support" / "infinitary", crew]
        block = BEGIN + "\n"
        for directory in folders:
            # Git matches the condition against the checkout's real path only.
            header = '[includeIf ' + quote('worktree:' + str(directory.resolve()) + '/') + ']\n'
            block += header + '\tpath = ' + quote(config) + '\n'
        block += END + "\n"
        # The block stays where it is unless a line below it overrides it, so that a repeat run changes
        # no file after unrelated settings and includes are added. Lines right after the block still belong
        # to its last section, so they are read under that header.
        _, found, below = original.partition(block)
        signer = {"commit.gpgsign": "true", "gpg.format": "ssh", "user.signingkey": str(key),
                  "gpg.ssh.program": "/usr/bin/ssh-keygen", "gpg.ssh.allowedsignersfile": str(signers)}
        in_place = found and not overrides_signing(
            (header + below).encode(), home, home, [str(folder.resolve()) + "/" for folder in folders], signer)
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
            key_changed = (not key.is_file() or key.read_bytes() != private
                           or (key.stat().st_mode & 0o777) != 0o600)
            if key_changed:
                os.replace(candidate, key)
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
            return "CHANGED" if key_changed else "SETTINGS" if changed else "UNCHANGED"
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
    if not git_scopes_by_checkout():
        print("\n".join(["OLD GIT", *git_seen(sys.argv[1])]))
        return
    print(install(sys.argv[1], private.strip() + b'\n'))


if __name__ == '__main__':
    def terminate(signum, _frame):
        raise SystemExit(128 + signum)

    signal.signal(signal.SIGTERM, terminate)
    try:
        main()
    except Exception:
        print("Crew signing setup failed; check the optional 1Password field and file permissions", file=sys.stderr)
        sys.exit(1)
