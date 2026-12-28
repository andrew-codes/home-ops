#!/usr/bin/env python3
"""Proves on a real sshd what the line set-up-firstmate-keys installs allows and refuses.

The containers of set-up-firstmate-keys.test.sh stand in for macOS and Windows with Linux's sshd. This
runs on the real systems, in the firstmate-key-options workflow: macOS with its own sshd, started here as
this user on a high port, and Windows with its OpenSSH service and authorize.ps1 under Windows PowerShell.
It writes to this account's authorized keys, so run it only on a computer that is thrown away, or on
Linux, where the sshd it starts reads a key file in a temporary folder.
"""
import getpass
import os
from pathlib import Path
import shutil
import socket
import subprocess
import sys
import tempfile
import time

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'packages/test-leftovers'))
import leftovers  # noqa: E402

SCRIPTS = Path(__file__).resolve().parents[1] / 'bin/firstmate-keys'
WINDOWS = os.name == 'nt'
MARKER = 'home-ops-firstmate:options-check'


def run(argv, **kwargs):
    return subprocess.run(argv, capture_output=True, text=True, timeout=60, **kwargs)


def tool(name):
    return shutil.which(name) or f'/usr/sbin/{name}'


def free_port():
    with socket.socket() as probe:
        probe.bind(('127.0.0.1', 0))
        return probe.getsockname()[1]


def authorize(folder, account, line):
    """Installs the line with the script the setup command sends to that system."""
    values = {'account': account, 'line': line, 'marker': MARKER}
    if WINDOWS:
        script = folder / 'authorize.ps1'
        script.write_text(''.join(f"${name} = '{value}'\n" for name, value in values.items())
                          + (SCRIPTS / 'authorize.ps1').read_text())
        done = run(['powershell', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', str(script)])
    else:
        script = ''.join(f"{name}='{value}'\n" for name, value in values.items()) + (SCRIPTS / 'authorize.sh').read_text()
        home = {'HOME': str(folder)} if sys.platform == 'linux' else {}
        done = run(['sh', '-s'], input=script, env={**os.environ, **home})
    assert done.returncode == 0 and done.stdout.split()[-1:] in (['ADDED'], ['PRESENT']), done.stdout + done.stderr


def main():
    # Before the temporary folder and sshd, so that a killed run's are removed by the next.
    leftovers.begin()
    folder = Path(tempfile.mkdtemp(prefix='firstmate-key-options-'))
    account = getpass.getuser()
    server = None
    try:
        key = folder / 'key'
        subprocess.run(['ssh-keygen', '-q', '-t', 'ed25519', '-N', '', '-C', 'check', '-f', str(key)], check=True)
        public = ' '.join(Path(f'{key}.pub').read_text().split()[:2])
        if WINDOWS:
            port = 22
        else:
            port = free_port()
            subprocess.run(['ssh-keygen', '-q', '-t', 'ed25519', '-N', '', '-f', str(folder / 'host')], check=True)
            # On Linux authorize.sh finds the account's home in the password database, so sshd is pointed
            # at a copy there only on macOS, where this account is thrown away with the computer.
            keys = str(folder / '.ssh/authorized_keys') if sys.platform == 'linux' else '.ssh/authorized_keys'
            config = folder / 'sshd_config'
            config.write_text(f'Port {port}\nListenAddress 127.0.0.1\nHostKey {folder}/host\n'
                              f'PidFile {folder}/sshd.pid\nAuthorizedKeysFile {keys}\nPasswordAuthentication no\n'
                              'KbdInteractiveAuthentication no\nUsePAM no\nStrictModes no\nSubsystem sftp internal-sftp\n')
            server = subprocess.Popen([tool('sshd'), '-D', '-e', '-f', str(config)],
                                      stderr=(folder / 'sshd.log').open('w'))
        base = ['-F', os.devnull, '-i', str(key), '-o', 'IdentitiesOnly=yes', '-o', 'IdentityAgent=none',
                '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=no', '-o', f'UserKnownHostsFile={folder}/known']

        def ssh(*arguments, command='hostname'):
            return run(['ssh', *base, '-p', str(port), *arguments, f'{account}@127.0.0.1', command])

        authorize(folder, account, f'restrict,from="127.0.0.1" {public} {MARKER}')
        for _ in range(100):
            allowed = ssh()
            if allowed.returncode == 0:
                break
            time.sleep(0.2)
        assert allowed.returncode == 0 and allowed.stdout.strip(), f'the key was refused: {allowed.stderr}'
        print('PASS  runs a command from the named address')

        terminal = ssh('-tt')
        assert 'PTY allocation request failed' in terminal.stderr, f'got a terminal: {terminal.stderr}'
        print('PASS  refuses a terminal')

        forward = ssh('-o', 'ExitOnForwardFailure=yes', '-R', f'{free_port()}:127.0.0.1:{port}')
        assert forward.returncode != 0 and 'forwarding failed' in forward.stderr, f'forwarded: {forward.stderr}'
        print('PASS  refuses to forward a port')

        # Ansible copies files to both systems this way.
        source, copy = folder / 'source', folder / 'copy'
        source.write_text('copied\n')
        batch = f'put "{source.as_posix()}" "{copy.as_posix()}"\n'
        copied = run(['sftp', *base, '-P', str(port), '-b', '-', f'{account}@127.0.0.1'], input=batch)
        assert copied.returncode == 0 and copy.read_text() == 'copied\n', f'no file copy: {copied.stderr}'
        print('PASS  copies a file')

        authorize(folder, account, f'restrict,from="192.0.2.70" {public} {MARKER}')
        elsewhere = ssh()
        assert elsewhere.returncode != 0 and 'Permission denied' in elsewhere.stderr, \
            f'signed in from another address: {elsewhere.stdout}{elsewhere.stderr}'
        print('PASS  refuses another address')
    finally:
        if server:
            server.terminate()
            server.wait(timeout=30)
        shutil.rmtree(folder, ignore_errors=True)


if __name__ == '__main__':
    main()
