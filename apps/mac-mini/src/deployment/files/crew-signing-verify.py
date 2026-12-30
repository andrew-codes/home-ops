#!/usr/bin/env python3
"""Check the installed crew signer with disposable repositories."""

import os
import pathlib
import subprocess
import sys
import tempfile


# The deploy names the Git by its full path, since Apple's /usr/bin/python3 does not keep the search path it is given.
GIT = os.environ.get("CREW_GIT", "git")


class VerificationFailure(Exception):
    pass


def run(args, env, cwd=None, allowed=(0,)):
    result = subprocess.run(args, cwd=cwd, env=env, stdin=subprocess.DEVNULL,
                            stdout=subprocess.PIPE, stderr=subprocess.PIPE, check=False)
    if result.returncode not in allowed:
        raise VerificationFailure("A signing verification command failed")
    return result.stdout.decode().strip()


def verify(home):
    home = pathlib.Path(home).resolve()
    key = home / '.ssh' / 'infinitary_crew_signing_ed25519'
    if not key.is_file() or key.stat().st_mode & 0o077:
        raise VerificationFailure("The signing key is missing or accessible to other users")
    env = dict(os.environ, HOME=str(home))
    derived = run(['/usr/bin/ssh-keygen', '-y', '-f', str(key)], env).split()
    published = pathlib.Path(str(key) + '.pub').read_text().split()
    if len(derived) < 2 or derived[:2] != published[:2]:
        raise VerificationFailure("The public key does not match the signing key")
    with tempfile.TemporaryDirectory(prefix='.crew-signing-personal-', dir=home) as personal_repo:
        run([GIT, '-c', 'init.templateDir=', 'init', '-q', personal_repo], env)
        personal = run([GIT, '-C', personal_repo, 'config', '--get', 'user.signingkey'],
                       env, allowed=(0, 1))
        if personal == str(key):
            raise VerificationFailure("The personal Git configuration selects the crew key")
    for parent in (home / 'Library' / 'Application Support' / 'infinitary',
                   home / '.config' / 'infinitary'):
        with tempfile.TemporaryDirectory(prefix='.crew-signing-verify-', dir=parent) as temporary:
            repo = str(pathlib.Path(temporary) / 'repo')
            worktree = str(pathlib.Path(temporary) / 'worktree')
            run([GIT, '-c', 'init.templateDir=', 'init', '-q', repo], env)
            selected = run([GIT, '-C', repo, 'config', '--get', 'user.signingkey'], env)
            if selected != str(key):
                raise VerificationFailure("An Infinitary repository does not select the crew key")
            commit = ['-c', 'core.hooksPath=/dev/null', '-c', 'user.name=Infinitary verification',
                      '-c', 'user.email=infinitary@localhost', 'commit', '--allow-empty',
                      '-qm', 'Verify signing']
            run([GIT, '-C', repo] + commit, env)
            run([GIT, '-C', repo, 'verify-commit', 'HEAD'], env)
            run([GIT, '-C', repo, '-c', 'core.hooksPath=/dev/null', 'worktree', 'add',
                 '-q', '-b', 'verify-worktree', worktree], env)
            run([GIT, '-C', worktree] + commit, env)
            run([GIT, '-C', worktree, 'verify-commit', 'HEAD'], env)

            # The checkout's folder decides, not the folder of its main repository, in both directions.
            unsigned = ['-c', 'commit.gpgsign=false'] + commit
            with tempfile.TemporaryDirectory(prefix='.crew-signing-outside-', dir=home) as outside:
                checkout = str(pathlib.Path(outside) / 'checkout')
                run([GIT, '-C', repo, '-c', 'core.hooksPath=/dev/null', 'worktree', 'add',
                     '-q', '-b', 'verify-outside', checkout], env)
                if run([GIT, '-C', checkout, 'config', '--get', 'user.signingkey'],
                       env, allowed=(0, 1)) == str(key):
                    raise VerificationFailure("A checkout outside Infinitary selects the crew key")
                personal = str(pathlib.Path(outside) / 'repo')
                inside = str(pathlib.Path(temporary) / 'inside')
                run([GIT, '-c', 'init.templateDir=', 'init', '-q', personal], env)
                run([GIT, '-C', personal] + unsigned, env)
                run([GIT, '-C', personal, '-c', 'core.hooksPath=/dev/null', 'worktree', 'add',
                     '-q', '-b', 'verify-inside', inside], env)
                if run([GIT, '-C', inside, 'config', '--get', 'user.signingkey'],
                       env, allowed=(0, 1)) != str(key):
                    raise VerificationFailure("A checkout inside Infinitary does not select the crew key")
                run([GIT, '-C', inside] + commit, env)
                run([GIT, '-C', inside, 'verify-commit', 'HEAD'], env)


if __name__ == '__main__':
    try:
        if len(sys.argv) != 2:
            raise ValueError("Expected the user's home directory")
        verify(sys.argv[1])
        print('PASS: Infinitary crew signing')
    except VerificationFailure as error:
        print(f'FAIL: Infinitary crew signing: {error}', file=sys.stderr)
        sys.exit(1)
    except Exception:
        print('FAIL: Infinitary crew signing; check the key and Git configuration', file=sys.stderr)
        sys.exit(1)
