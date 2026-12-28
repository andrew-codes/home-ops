"""The two rules of the set-up command about other people's lines, tried on generated files against the real scripts.

The set-up command keeps old logins and Andrew's own signing: installing a key and removing the crew's
block may touch nothing else.
"""
import importlib.machinery
import importlib.util
import json
import os
from pathlib import Path
import random
import resource
import shutil
import signal
import subprocess
import sys
import tempfile
import unittest

TESTS = Path(__file__).resolve().parent
ROOT = TESTS.parents[1]
sys.dont_write_bytecode = True
sys.path.insert(0, str(ROOT / 'packages/test-leftovers'))
import leftovers  # noqa: E402

leftovers.begin()

loader = importlib.machinery.SourceFileLoader('set_up', str(ROOT / 'scripts/bin/set-up-firstmate-keys'))
set_up = importlib.util.module_from_spec(importlib.util.spec_from_loader('set_up', loader))
loader.exec_module(set_up)

SEED = 1148
CASES = 40
KEY = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAI'
MARKER = 'home-ops-firstmate:mac-mini'
LINE = f'restrict,from="10.0.0.5" {KEY}TheNewKey {MARKER}'
# The shapes an authorized_keys file holds, none of them this machine's own line.
OTHERS = (
    f'{KEY}PlainOperator andrew@mbp', f'{KEY}NoComment', f'from="10.0.0.9",restrict {KEY}Scoped backup job',
    f'command="/usr/bin/true" {KEY}Forced pihole phone', '# keys for this account', '', '   ',
    f'restrict,from="10.0.0.5" {KEY}OtherMachine home-ops-firstmate:mac-mini2',
    f'{KEY}Mentions {MARKER} in the middle',
    f'ssh-rsa AAAAB3NzaC1yc2EAAAADAQABAAABAQ+old/key= root@old')


def generated(random_):
    others = [random_.choice(OTHERS) for _ in range(random_.randrange(0, 7))]
    lines = list(others)
    for _ in range(random_.choice((0, 0, 1, 2))):
        stale = random_.choice((LINE, f'restrict,from="10.0.0.4" {KEY}OldKey {MARKER}', f'{KEY}TheNewKey {MARKER}'))
        lines.insert(random_.randrange(len(lines) + 1), stale)
    ending = random_.choice(('\n', '\n', ''))
    return lines, others, ('\n'.join(lines) + ending) if lines else ''


class Installing(unittest.TestCase):
    """Every other line stays, in order; exactly one line is this machine's; a second install changes nothing."""

    def check(self, install, save, load):
        random_ = random.Random(SEED)
        for case in range(CASES):
            lines, others, text = generated(random_)
            with self.subTest(case=case, text=text), tempfile.TemporaryDirectory() as folder:
                folder = Path(folder)
                save(folder, text)
                first = install(folder)
                self.assertEqual(first.returncode, 0, first.stderr)
                after = load(folder).splitlines()
                # The one case that rewrites nothing: the right line is already the only one of this machine's.
                already = [line for line in lines if line.split()[-1:] == [MARKER]] == [LINE]
                self.assertEqual(after, lines if already else others + [LINE])
                self.assertEqual(first.stdout.split()[-1], 'PRESENT' if already else 'ADDED')
                stored = load(folder)
                second = install(folder)
                self.assertEqual((second.returncode, second.stdout.split()[-1], load(folder)), (0, 'PRESENT', stored))

    def script(self, system, name, account, line=LINE):
        values = set_up.assignments(system, {'account': account, 'line': line, 'marker': MARKER})
        return values + (ROOT / 'scripts/bin/firstmate-keys' / name).read_text()

    def unix(self, folder, line=LINE, **options):
        account = subprocess.run(['id', '-un'], capture_output=True, text=True).stdout.strip()
        return subprocess.run(['sh', '-s'], input=self.script('unix', 'authorize.sh', account, line),
                              env={**os.environ, 'HOME': str(folder)}, capture_output=True, text=True, **options)

    def windows(self, folder, env=(), **options):
        # The command line the set-up command sends, with the script on standard input.
        return subprocess.run(
            [shutil.which('pwsh'), *set_up.POWERSHELL[1:]],
            input=self.script('windows', 'authorize.ps1', 'ciadmin'), capture_output=True, text=True, **options,
            env={**os.environ, **dict(env), 'ProgramData': str(folder / 'ProgramData'),
                 'PUBLIC': str(folder / 'Users/Public')})

    def test_on_linux_and_macos(self):
        def save(folder, text):
            (folder / '.ssh').mkdir()
            (folder / '.ssh/authorized_keys').write_text(text)

        self.check(self.unix, save, lambda folder: (folder / '.ssh/authorized_keys').read_text())

    def test_on_windows_scripts(self):
        self.assertIsNotNone(shutil.which('pwsh'), 'PowerShell is needed for the Windows script')

        def save(folder, text):
            (folder / 'Users/Public').mkdir(parents=True)
            (folder / 'ProgramData/ssh').mkdir(parents=True)
            (folder / 'ProgramData/ssh/sshd_config').write_text('Match Group administrators\n')
            (folder / 'ProgramData/ssh/administrators_authorized_keys').write_text(text)

        self.check(self.windows, save,
                   lambda folder: (folder / 'ProgramData/ssh/administrators_authorized_keys').read_text())

    # Intent: "keep old logins", also when the disk fills or a write fails halfway.
    def test_a_write_that_fails_keeps_every_login(self):
        # Long enough that no other file either shell writes reaches the limit.
        old = f'{KEY}PlainOperator {"a" * 200000}\nrestrict,from="10.0.0.4" {KEY}OldKey {MARKER}\n{KEY}Last phone\n'

        def limited():
            signal.signal(signal.SIGXFSZ, signal.SIG_IGN)
            resource.setrlimit(resource.RLIMIT_FSIZE, (100000, 100000))

        for system, file, install in (
                ('unix', '.ssh/authorized_keys', self.unix),
                ('windows', 'ProgramData/ssh/administrators_authorized_keys', lambda folder, **options: self.windows(
                    # .NET maps its code through a file larger than the limit unless this is off.
                    folder, env={'DOTNET_EnableWriteXorExecute': '0'}, **options))):
            with self.subTest(system=system), tempfile.TemporaryDirectory() as folder:
                path = Path(folder) / file
                path.parent.mkdir(parents=True)
                path.write_text(old)
                if system == 'windows':
                    (path.parent / 'sshd_config').write_text('Match Group administrators\n')
                done = install(Path(folder), preexec_fn=limited)
                self.assertNotEqual(done.returncode, 0, done.stdout)
                self.assertEqual(path.read_text(), old)
                self.assertEqual(sorted(entry.name for entry in path.parent.iterdir() if 'firstmate' in entry.name), [])

    # Intent: a system that refuses is left out, so the accounts already written get back what they had.
    def test_a_written_account_can_be_put_back(self):
        stale = f'restrict,from="10.0.0.4" {KEY}OldKey {MARKER}'
        for before in ([f'{KEY}PlainOperator andrew@mbp'], [f'{KEY}PlainOperator andrew@mbp', stale]):
            with self.subTest(before=before), tempfile.TemporaryDirectory() as folder:
                path = Path(folder) / '.ssh/authorized_keys'
                path.parent.mkdir()
                path.write_text('\n'.join(before) + '\n')
                done = self.unix(Path(folder))
                was = [line[4:] for line in done.stdout.splitlines() if line.startswith('WAS ')]
                self.assertEqual(was, before[1:])
                self.assertEqual(self.unix(Path(folder), line=was[-1] if was else '').returncode, 0)
                self.assertEqual(path.read_text(), '\n'.join(before) + '\n')

    # Intent: the same, for TrueNAS, whose middleware can store something other than what it was given.
    def test_truenas_gets_its_keys_back_after_a_bad_update(self):
        before = f'{KEY}PlainOperator andrew@mbp\n{KEY}Last phone\n'
        for drops, status, kept in (('once', 1, True), ('always', 4, False)):
            with self.subTest(drops=drops), tempfile.TemporaryDirectory() as folder:
                folder = Path(folder)
                self.truenas_save(folder, before)
                (folder / f'drop-{drops}').touch()
                self.assertEqual(self.truenas(folder).returncode, status)
                user, = json.loads((folder / 'midclt.json').read_text())['users']
                self.assertEqual(user['sshpubkey'] == before, kept)

    def truenas_save(self, folder, text):
        (folder / 'bin').mkdir()
        shutil.copy(TESTS / 'firstmate-keys/midclt.py', folder / 'bin/midclt')
        (folder / 'bin/midclt').chmod(0o755)
        (folder / '.ssh').mkdir()
        (folder / '.ssh/authorized_keys').write_text(text)
        (folder / 'midclt.json').write_text(json.dumps(
            {'users': [{'id': 70, 'username': 'admin', 'home': str(folder), 'sshpubkey': text}]}))

    def truenas(self, folder):
        return subprocess.run(
            [sys.executable, '-'], input=self.script('truenas', 'authorize-truenas.py', 'admin'), capture_output=True,
            text=True, env={**os.environ, 'MIDCLT_FOLDER': str(folder),
                            'PATH': f"{folder / 'bin'}{os.pathsep}{os.environ['PATH']}"})

    def test_through_truenas_middleware(self):
        self.check(self.truenas, self.truenas_save,
                   lambda folder: (folder / '.ssh/authorized_keys').read_text())


class RemovingTheCrewBlock(unittest.TestCase):
    """Only the marked block goes: every other line of ~/.gitconfig.local stays byte for byte."""

    def test_only_the_block_goes(self):
        outside = ('[user]\n', '\tsigningkey = ssh-ed25519 AAAAown\n', '[commit]\r\n', '\tgpgsign = true\n', '\n',
                   '[includeIf "gitdir:~/src/"]\n', '# home-ops begin: something else\n',
                   '# home-ops end: something else\n', f'  {set_up.CREW_BEGIN}\n', '\tname = Andrew Smith\n')
        inside = ('[includeIf "gitdir:~/work/"]\n', '\tpath = ~/.config/infinitary/crew-signing.gitconfig\n')
        random_ = random.Random(SEED)
        for case in range(300):
            before = [random_.choice(outside) for _ in range(random_.randrange(0, 6))]
            after = [random_.choice(outside) for _ in range(random_.randrange(0, 6))]
            block = [f'{set_up.CREW_BEGIN}\n', *random_.sample(inside, random_.randrange(0, 3)),
                     f'{set_up.CREW_END}\n']
            with self.subTest(case=case, before=before, after=after):
                self.assertEqual(set_up.without_crew_block(''.join(before + block + after)), ''.join(before + after))
                self.assertIsNone(set_up.without_crew_block(''.join(before + after)))
                with self.assertRaises(set_up.Failed):
                    set_up.without_crew_block(''.join(before + block[:-1] + after))


if __name__ == '__main__':
    unittest.main()
