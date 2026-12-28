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
import shutil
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

    def script(self, system, name, account):
        values = set_up.assignments(system, {'account': account, 'line': LINE, 'marker': MARKER})
        return values + (ROOT / 'scripts/bin/firstmate-keys' / name).read_text()

    def test_on_linux_and_macos(self):
        account = subprocess.run(['id', '-un'], capture_output=True, text=True).stdout.strip()

        def save(folder, text):
            (folder / '.ssh').mkdir()
            (folder / '.ssh/authorized_keys').write_text(text)

        self.check(lambda folder: subprocess.run(['sh', '-s'], input=self.script('unix', 'authorize.sh', account),
                                                 env={**os.environ, 'HOME': str(folder)}, capture_output=True,
                                                 text=True),
                   save, lambda folder: (folder / '.ssh/authorized_keys').read_text())

    def test_on_windows_scripts(self):
        pwsh = shutil.which('pwsh')
        self.assertIsNotNone(pwsh, 'PowerShell is needed for the Windows script')

        def save(folder, text):
            (folder / 'Users/Public').mkdir(parents=True)
            (folder / 'ProgramData/ssh').mkdir(parents=True)
            (folder / 'ProgramData/ssh/sshd_config').write_text('Match Group administrators\n')
            (folder / 'ProgramData/ssh/administrators_authorized_keys').write_text(text)

        def install(folder):
            # The command line the set-up command sends, with the script on standard input.
            return subprocess.run(
                [pwsh, *set_up.POWERSHELL[1:]],
                input=self.script('windows', 'authorize.ps1', 'ciadmin'), capture_output=True, text=True,
                env={**os.environ, 'ProgramData': str(folder / 'ProgramData'), 'PUBLIC': str(folder / 'Users/Public')})

        self.check(install, save,
                   lambda folder: (folder / 'ProgramData/ssh/administrators_authorized_keys').read_text())

    def test_through_truenas_middleware(self):
        def save(folder, text):
            (folder / 'bin').mkdir()
            shutil.copy(TESTS / 'firstmate-keys/midclt.py', folder / 'bin/midclt')
            (folder / 'bin/midclt').chmod(0o755)
            (folder / '.ssh').mkdir()
            (folder / '.ssh/authorized_keys').write_text(text)
            (folder / 'midclt.json').write_text(json.dumps(
                {'users': [{'id': 70, 'username': 'admin', 'home': str(folder), 'sshpubkey': text}]}))

        self.check(lambda folder: subprocess.run(
            [sys.executable, '-'], input=self.script('truenas', 'authorize-truenas.py', 'admin'), capture_output=True,
            text=True, env={**os.environ, 'MIDCLT_FOLDER': str(folder),
                            'PATH': f"{folder / 'bin'}{os.pathsep}{os.environ['PATH']}"}),
            save, lambda folder: (folder / '.ssh/authorized_keys').read_text())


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
