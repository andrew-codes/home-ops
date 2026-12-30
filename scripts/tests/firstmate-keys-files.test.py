"""The rules of the set-up command that must hold in every case, tried against the real code and scripts.

The set-up command keeps old logins and Andrew's own signing: installing a key and removing the crew's
block may touch nothing else. A write sent again after a lost answer changes nothing more, and Pi-hole 2's
host key is trusted only when its container's own files hold the one it presents.
"""
import functools
import importlib.machinery
import importlib.util
import itertools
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
from types import SimpleNamespace
import unittest
from unittest import mock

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


def whole_key(word):
    """One as long as a real one, which a saved host key has to be."""
    return f'{KEY}{word:A<43}'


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
                # What the command read before writing puts the marked lines back, however many there were.
                prior = [line for line in lines if line.split()[-1:] == [MARKER]]
                held = install(folder, '', mode='read')
                self.assertEqual([entry[4:] for entry in held.stdout.splitlines() if entry.startswith('WAS ')], [LINE])
                self.assertEqual(install(folder, '\n'.join(prior)).returncode, 0)
                restored = load(folder).splitlines()
                self.assertEqual([line for line in restored if line.split()[-1:] == [MARKER]], prior)
                self.assertEqual([line for line in restored if line.split()[-1:] != [MARKER]], others)
                again = install(folder, '', mode='read')
                self.assertEqual([entry[4:] for entry in again.stdout.splitlines() if entry.startswith('WAS ')], prior)
                self.assertEqual(install(folder).returncode, 0)
                # The one case that rewrites nothing: the right line is already the only one of this machine's.
                already = [line for line in lines if line.split()[-1:] == [MARKER]] == [LINE]
                self.assertEqual(after, lines if already else others + [LINE])
                self.assertEqual(first.stdout.split()[-1], 'PRESENT' if already else 'ADDED')
                stored = load(folder)
                second = install(folder)
                self.assertEqual((second.returncode, second.stdout.split()[-1], load(folder)), (0, 'PRESENT', stored))

    def script(self, system, name, account, line=LINE, mode=None):
        values = set_up.assignments(system, {'account': account, 'line': line, 'marker': MARKER,
                                             **({'mode': mode} if mode else {})})
        return values + (ROOT / 'scripts/bin/firstmate-keys' / name).read_text()

    def unix(self, folder, line=LINE, mode=None, **options):
        account = subprocess.run(['id', '-un'], capture_output=True, text=True).stdout.strip()
        return subprocess.run(['sh', '-s'], input=self.script('unix', 'authorize.sh', account, line, mode),
                              env={**os.environ, 'HOME': str(folder)}, capture_output=True, text=True, **options)

    def windows(self, folder, line=LINE, mode=None, env=(), **options):
        # The command line the set-up command sends, with the script on standard input.
        return subprocess.run(
            [shutil.which('pwsh'), *set_up.POWERSHELL[1:]],
            input=self.script('windows', 'authorize.ps1', 'ciadmin', line, mode),
            capture_output=True, text=True, **options,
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

    def truenas(self, folder, line=LINE, mode=None):
        return subprocess.run(
            [sys.executable, '-'], input=self.script('truenas', 'authorize-truenas.py', 'admin', line, mode),
            capture_output=True,
            text=True, env={**os.environ, 'MIDCLT_FOLDER': str(folder),
                            'PATH': f"{folder / 'bin'}{os.pathsep}{os.environ['PATH']}"})

    def test_through_truenas_middleware(self):
        self.check(self.truenas, self.truenas_save,
                   lambda folder: (folder / '.ssh/authorized_keys').read_text())


class UndoingAnInstall(unittest.TestCase):
    """A system that does not take the key keeps what it had: every account written is put back, or named."""

    OLD = f'{KEY}PlainOperator andrew@mbp\n'
    OWN = f'{KEY}ThisComputer'

    def nodes(self, folder):
        """Two nodes with their own accounts and one root file between them, as a Proxmox cluster holds it."""
        cluster = folder / 'cluster'
        cluster.mkdir()
        files = {'root': cluster / 'authorized_keys'}
        files['root'].write_text(self.OLD)
        for node in ('one', 'two'):
            for account in ('shared', 'admin'):
                (folder / node / account / '.ssh').mkdir(parents=True)
            (folder / node / 'shared/.ssh/authorized_keys').symlink_to(files['root'])
            files[f'admin on {node}'] = folder / node / 'admin/.ssh/authorized_keys'
            files[f'admin on {node}'].write_text(f'{self.OLD}restrict,from="10.0.0.4" {KEY}OldKey {MARKER}\n')
        (folder / 'bin').mkdir()
        (folder / 'bin/getent').write_text('#!/bin/sh\necho "$2:x:0:0::$STAND_IN_HOMES/$2:/bin/sh"\n')
        (folder / 'bin/getent').chmod(0o755)
        return files

    def install(self, folder, fail_at=None, how=None):
        """install_on against the real script, with one call that fails as `how` says."""
        calls = []

        def node(name):
            def run_script(_, script):
                index = len(calls)
                calls.append(name)
                if how == 'gone' and index > fail_at:
                    raise set_up.Failed('ssh failed: no answer')
                if how == 'refused' and index == fail_at:
                    return 1, ''
                done = subprocess.run(
                    ['sh', '-s'], input=script, capture_output=True, text=True,
                    env={**os.environ, 'PATH': f"{folder / 'bin'}{os.pathsep}{os.environ['PATH']}",
                         'STAND_IN_HOMES': str(folder / name), 'HOME': str(folder / 'nobody')})
                if index == fail_at:
                    # The script ran and its answer never came.
                    raise set_up.Failed('ssh failed: no answer')
                return done.returncode, done.stdout
            return run_script

        machine = SimpleNamespace(label='nodes', system='unix', route='ssh', accounts=['shared', 'admin'],
                                  entry={'also': 'andrew-mbp/public-key'}, snapshot=lambda: None)
        setup = set_up.Setup(SimpleNamespace(get=lambda _: self.OWN), SimpleNamespace(readable=lambda _: True))
        with mock.patch('builtins.print'):
            try:
                setup.install_on(machine, [('one', node('one')), ('two', node('two'))], LINE, MARKER)
            except (set_up.Failed, set_up.Refused) as error:
                return len(calls), error
        return len(calls), None

    # Intent: the review finding "restore all earlier changes on every later failure, including an unknown
    # result after dispatch, and report any state that cannot be confirmed", and the one on the shared root file.
    def test_every_failure_at_every_call_leaves_each_account_as_it_was_or_names_it(self):
        with tempfile.TemporaryDirectory() as folder:
            files = self.nodes(Path(folder))
            total, error = self.install(Path(folder))
            self.assertIsNone(error)
            for path in files.values():
                self.assertIn(LINE, path.read_text().splitlines())
            # This computer's own key goes to the first account alone.
            self.assertIn(self.OWN, files['root'].read_text().splitlines())
        for fail_at in range(total):
            for how in ('refused', 'lost', 'gone'):
                with self.subTest(fail_at=fail_at, how=how), tempfile.TemporaryDirectory() as folder:
                    files = self.nodes(Path(folder))
                    before = {name: path.read_text() for name, path in files.items()}
                    _, error = self.install(Path(folder), fail_at, how)
                    self.assertIsNotNone(error)
                    changed = [name for name, path in files.items() if path.read_text() != before[name]]
                    for name in changed:
                        # Root's one file is named by whichever node's write could not be confirmed.
                        self.assertIn('shared on' if name == 'root' else name, str(error))
                    if how != 'gone':
                        self.assertEqual(changed, [], error)


class BeforeAnyKeyIsWritten(unittest.TestCase):
    """What stops an install before it can change who signs in."""

    PIN = whole_key('SavedHostKey')

    def install(self, machine, fields, setup=None):
        """Setup.install with these vault fields: the machines written to, and what was said."""
        written, said = [], []
        setup = setup or self.setup_with(fields)
        setup.install_on = lambda _, places, *rest: written.extend(label for label, _ in places)
        with mock.patch('builtins.print', lambda *words, **_: said.append(' '.join(words))):
            setup.step(machine.label, lambda: setup.install(machine, '10.0.0.5'))
        return written, '\n'.join(said)

    def setup_with(self, fields):
        items = {title: {'public key': f'{KEY}Machine', **fields}
                 for title in ('k8s-main-firstmate-ssh', 'proxmox-firstmate-ssh')}
        return set_up.Setup(vault_over(items, []),
                            SimpleNamespace(readable=lambda _: True))

    def guest(self, **parts):
        return SimpleNamespace(name='k8s-main', label='k8s-main', item='k8s-main-firstmate-ssh', route='qm', entry={},
                               targets=[{'field': 'host-key', 'address': '10.0.0.9'}], **parts)

    # Intent: the approved host-key rule: "a known host-key failure must stop the affected write". The guest is
    # asked again by its number for every script, so each one checks who answers before it does anything.
    def test_a_guest_with_another_host_key_runs_no_script(self):
        self.assertIsNotNone(shutil.which('pwsh'), 'PowerShell is needed for the Windows script')
        for system, command in (('unix', ['sh', '-s']), ('windows', [shutil.which('pwsh'), *set_up.POWERSHELL[1:]])):
            with self.subTest(system=system), tempfile.TemporaryDirectory() as folder:
                host_key = Path(folder) / 'ssh/ssh_host_ed25519_key.pub'
                host_key.parent.mkdir()

                def execute(script):
                    # The guest's own key file, in the folder that stands for the guest.
                    script = script.replace('/etc/ssh/ssh_host_ed25519_key.pub', str(host_key))
                    done = subprocess.run(command, input=script.encode(), capture_output=True,
                                          env={**os.environ, 'ProgramData': folder})
                    return done.returncode, done.stdout

                run_script = self.setup_with({}).runner(
                    self.guest(system=system, execute=execute), {'field': 'host-key'}, self.PIN)
                host_key.write_text(f'{self.PIN} root@guest\n')
                self.assertEqual(run_script(system, 'echo wrote\n')[1].split(), ['wrote'])
                host_key.write_text(f'{KEY}AnotherHostKey root@guest\n')
                marker = Path(folder) / 'written'
                with self.assertRaisesRegex(set_up.Failed, 'another host key'):
                    run_script(system, f'echo > "{marker}"\n')
                self.assertFalse(marker.exists())

    def test_a_host_key_that_fails_the_check_while_saving_stops_the_install(self):
        answers = [f'{KEY}AnotherHostKey']
        machine = self.guest(system='unix', read_host_key=lambda: answers[0])
        fields = {'host-key': self.PIN, 'address': '10.0.0.9'}
        setup = self.setup_with(fields)
        with mock.patch('builtins.print'):
            setup.step(machine.label, lambda: setup.save_keys(machine))
        # The guest answering with the saved key again does not undo the failed check.
        answers[0] = self.PIN
        written, said = self.install(machine, fields, setup)
        self.assertEqual(written, [])
        self.assertIn('host key check failed', said)
        self.assertEqual(self.install(machine, fields)[0], ['k8s-main'])

    # Intent: the captain's choice on the review's question about the Proxmox pair, "Wait for both nodes; rerun
    # setup when the offline node returns", and the same for a node that is not verified.
    def test_one_proxmox_node_that_is_off_or_unverified_leaves_both_unwritten(self):
        nodes = SimpleNamespace(name='proxmox', label='Proxmox nodes', item='proxmox-firstmate-ssh', route='ssh',
                                login='root', entry={'nodes': ['pve-next', 'pve-node-2']}, targets=[
                                    {'field': f'host-key-{node}', 'node': node, 'address': node}
                                    for node in ('pve-next', 'pve-node-2')])
        both = {'host-key-pve-next': self.PIN, 'host-key-pve-node-2': self.PIN}

        off = set_up.Skip('it is off or unreachable')
        wrong_key = set_up.Failed('pve-node-2 did not present the host key saved for it')
        for fields, error in (({'host-key-pve-next': self.PIN}, None), (both, wrong_key), (both, off)):
            def connect(_, machine, target, host_key):
                if error and target['node'] == 'pve-node-2':
                    raise error

            with self.subTest(fields=sorted(fields), error=error):
                with mock.patch.object(set_up.Setup, 'runner', connect):
                    written, said = self.install(nodes, fields)
                self.assertEqual(written, [])
                self.assertIn('neither was changed', said)
        with mock.patch.object(set_up.Setup, 'runner', lambda *_: None):
            self.assertEqual(self.install(nodes, both)[0], ['pve-next', 'pve-node-2'])

    # Intent: the review finding that the bootstrap must reject a non-IPv4 firstmate address before writing.
    def test_an_address_that_is_not_ipv4_changes_nothing(self):
        with tempfile.TemporaryDirectory() as folder:
            folder = Path(folder)
            calls = folder / 'calls'
            item = json.dumps({'fields': [{'label': 'ip', 'value': 'fd00::5'}]})
            for tool in ('op', 'ssh', 'ssh-keygen', 'ssh-add', 'node', 'yarn'):
                answer = ''
                if tool == 'op':
                    answer = (f'case "$1 $2" in "item list") echo \'[{{"id":"a","title":"firstmate-vm"}}]\';; '
                              f'"item get") echo \'{item}\';; *) echo "{{}}";; esac')
                (folder / tool).write_text(f'#!/bin/sh\necho "{tool} $1 $2" >> \'{calls}\'\n{answer}\n')
                (folder / tool).chmod(0o755)
            # The computer running this test may run Infinitary, which the command would wait on.
            (folder / 'ps').write_text('#!/bin/sh\n')
            (folder / 'ps').chmod(0o755)
            done = subprocess.run([sys.executable, str(ROOT / 'scripts/bin/set-up-firstmate-keys')],
                                  env={'PATH': f'{folder}', 'HOME': str(folder)}, capture_output=True, text=True)
            self.assertEqual(done.returncode, 1, done.stdout + done.stderr)
            self.assertIn('Nothing was changed', done.stdout)
            self.assertEqual(calls.read_text().splitlines(), ['op vault get', 'op item list', 'op item get'])


class LostGuestAnswers(unittest.TestCase):
    """Proxmox loses some answers of a guest agent after the script has run."""

    OLD = f'{KEY}PlainOperator andrew@mbp\n'
    STALE = f'restrict,from="10.0.0.4" {KEY}OldKey {MARKER}\n'

    def send(self, folder, lost, mode=None):
        """Machine.execute with the real script, the answers marked in `lost` gone: (result or error, times sent)."""
        account = subprocess.run(['id', '-un'], capture_output=True, text=True).stdout.strip()
        script = set_up.assignments('unix', {'account': account, 'line': '' if mode else LINE, 'marker': MARKER,
                                             **({'mode': mode} if mode else {})})
        script += (ROOT / 'scripts/bin/firstmate-keys/authorize.sh').read_text()
        answers, sent = iter(lost), []

        def run(command, data=None, env=None, timeout=None):
            done = subprocess.run(['sh', '-s'], input=data, capture_output=True, env={**os.environ, 'HOME': str(folder)})
            sent.append(command)
            if next(answers):
                return subprocess.CompletedProcess(command, 1, b'', b"VM 30000 qga command 'guest-exec-status' "
                                                   b'failed - got timeout\n')
            answer = {'exited': 1, 'exitcode': done.returncode, 'out-data': done.stdout.decode()}
            return subprocess.CompletedProcess(command, 0, json.dumps(answer).encode(), b'')

        machine = SimpleNamespace(route='qm', system='unix', vmid='30000', lost=0, node=lambda: ('pve-next', ([], None)))
        with mock.patch.object(set_up, 'run', run), mock.patch.object(set_up.time, 'sleep'):
            try:
                return set_up.Machine.execute(machine, script), len(sent)
            except set_up.Failed as error:
                return error, len(sent)

    # Intent: "when a guest agent answer is lost, wait a few seconds and send the same script again, a limited number
    # of times. The read changes nothing and the write is safe to repeat".
    def test_every_pattern_of_lost_answers(self):
        tries = set_up.AGENT_TRIES
        for lost in itertools.product((False, True), repeat=tries):
            for text, mode in itertools.product((self.OLD, self.OLD + self.STALE, self.OLD + LINE + '\n'),
                                                (None, 'read')):
                with self.subTest(lost=lost, text=text, mode=mode), tempfile.TemporaryDirectory() as folder:
                    folder = Path(folder)
                    (folder / '.ssh').mkdir()
                    file = folder / '.ssh/authorized_keys'
                    file.write_text(text)
                    result, sent = self.send(folder, lost, mode)
                    self.assertEqual(file.read_text(), text if mode else self.OLD + LINE + '\n')
                    if all(lost):
                        self.assertIsInstance(result, set_up.Failed)
                        self.assertIn('got timeout', str(result))
                        self.assertEqual(sent, tries)
                    else:
                        self.assertEqual(result[0], 0, result)
                        self.assertEqual(sent, lost.index(False) + 1)

    # Intent: a refused install leaves the old keys as they were, and "The command names any account it could not
    # confirm it put back" (scripts/bin/home-ops-jobs.md). A write with a lost answer may still be running.
    def test_a_write_refused_after_a_lost_answer_is_named_as_unconfirmed(self):
        lost = b"VM 30200 qga command 'guest-exec-status' failed - got timeout\n"

        def answered(status, output):
            answer = {'exited': 1, 'exitcode': status, 'out-data': output}
            return subprocess.CompletedProcess([], 0, json.dumps(answer).encode(), b'')

        # The read, the write whose answer is lost, the same write refused, then the reading that checks it.
        answers = iter([answered(0, 'READ\n'), subprocess.CompletedProcess([], 1, b'', lost), answered(1, ''),
                        answered(0, 'READ\n')])
        machine = SimpleNamespace(route='qm', system='unix', vmid='30200', lost=0, label='CI cluster',
                                  node=lambda: ('pve-node-2', ([], None)))
        machine.execute = lambda script: set_up.Machine.execute(machine, script)
        setup = set_up.Setup(None, None)
        write = set_up.Write(setup.runner(machine, {}, f'{KEY}TheGuest'), 'unix', 'CI cluster', 'root', LINE, MARKER)
        with mock.patch.object(set_up, 'run', lambda *_, **__: next(answers)), \
                mock.patch.object(set_up.time, 'sleep'), mock.patch('builtins.print'):
            setup.step('CI cluster', lambda: (setup.look(write), setup.write_all([write])))
        self.assertIn('check the keys of root on CI cluster', ' '.join(setup.failed))


class AskingAHostForItsKey(unittest.TestCase):
    """What ssh said counts for the host that was asked, and not for a jump host on the way there."""

    # HOO-1363: a key is saved only once the machine at its address has shown it. The jump host's own ssh writes to the
    # error stream, and the one that asks to the file it is given.
    def test_every_answer_of_the_host_and_of_a_jump_host(self):
        refused, taken = 'Host key verification failed.\n', 'root@192.0.2.7: Permission denied (publickey).\n'
        lost = 'Connection closed by UNKNOWN port 65535\n'
        for host, jump in itertools.product((refused, taken, lost), (refused, taken, '')):
            def run(command, **_):
                Path(command[command.index('-E') + 1]).write_text(host)
                return subprocess.CompletedProcess(command, 255, b'', jump.encode())

            with self.subTest(host=host, jump=jump), tempfile.TemporaryDirectory() as folder, \
                    mock.patch.object(set_up, 'run', run):
                ask = functools.partial(set_up.Ssh(folder, None).reach, 'root@192.0.2.7', ['ssh'], 'it')
                if host == taken:
                    ask()
                else:
                    self.assertRaises(set_up.Failed if host == refused else set_up.Skip, ask)


def vault_over(items, writes, fault=lambda *_: None):
    """The command's own Vault, cache and all, over items held here. Only the 1Password program is stood in for: it
    edits no SSH Key item, as the real CLI does not, and fault raises for the calls it chooses."""
    def op(*words, data=None):
        verb = words[1]
        fault(verb)
        if verb == 'list':
            return json.dumps([{'id': title, 'title': title} for title in items]).encode()
        if verb == 'get':
            return json.dumps({'fields': [{'label': name, 'value': value}
                                          for name, value in items[words[2]].items()]}).encode()
        assigned = {name: value for name, _, value in (word.partition('[text]=') for word in words) if _}
        if verb == 'create':
            title = words[words.index('--title') + 1]
            items[title] = {'public key': f'{KEY}Machine', **assigned}
            writes.append((title, assigned))
        else:
            title = words[2]
            if title.endswith('-firstmate-ssh'):
                raise set_up.Failed('1Password (item edit) failed: SSH Key item editing in the CLI is not yet supported.')
            items[title].update(assigned)
            writes.extend((title, name, value) for name, value in assigned.items())
        return b'{}'

    vault = set_up.Vault('op')
    vault.op = op
    return vault


class TrustingTheContainersKey(unittest.TestCase):
    """Pi-hole 2's host key is saved only when its container's own files hold the one it presents."""

    OWN, STALE, OTHER = whole_key('ContainersOwn'), whole_key('BeforeTheRebuild'), whole_key('SomeoneElses')

    # Intent: "Never trust Pi-hole 2's new host key only because its address presents it: compare it with the key read
    # from the container's own files over the TrueNAS sign-in, and change nothing when they differ."
    # HOO-1426: one more run saves the current host key and installs the key, on a 1Password that edits no SSH Key item.
    def test_every_saved_presented_readable_and_vault_state(self):
        for saved, presented, nas, revoked, vault, key_item in itertools.product(
                (None, self.STALE, self.OWN, self.OTHER), (None, self.OWN, self.STALE, self.OTHER),
                ('answers', 'off', 'unreadable'), (False, True),
                ('works', 'lookup fails once', 'write fails', 'pin changes before install', 'pin gone before install',
                 'item gone before install'),
                (False, True)):
            with self.subTest(saved=saved, presented=presented, nas=nas, revoked=revoked, vault=vault,
                              key_item=key_item):
                writes, pinned, setup = self.save_and_install(saved, presented, nas, revoked, vault, key_item)
                trusted = nas == 'answers' and presented == self.OWN and not revoked
                written = [] if key_item else [('pihole2-firstmate-ssh', {})]
                if saved != self.OWN:
                    written.append(('pihole2', 'ssh-host-key', self.OWN))
                refused = vault == 'lookup fails once' or (vault == 'write fails' and trusted and bool(written))
                self.assertEqual(writes, written if trusted and vault not in ('lookup fails once', 'write fails') else [])
                # Another pin in the vault than the compared one, or none, is never used.
                changed = vault.endswith('before install') and trusted
                # The machine is signed in to only with the pin this run compared and the vault holds.
                self.assertEqual(pinned, [self.OWN] if trusted and not refused and not changed else [])
                # Only Pi-hole 2 being off is a skip: a comparison that could not be made or did not hold is a failure.
                self.assertEqual(bool(setup.failed),
                                 refused or changed or nas != 'answers' or revoked or presented not in (None, self.OWN),
                                 setup.failed)

    def save_and_install(self, saved, presented, nas, revoked, vault_state, key_item):
        """Pi-hole 2 saved and installed in one run: the vault writes, the pins signed in with, and the setup."""
        items = {'truenas-firstmate-ssh': {'host-key': whole_key('TheNas')},
                 'truenas': {'ip': '10.0.0.2', 'username': 'admin'},
                 'pihole2': {'ip': '10.0.0.3', **({'ssh-host-key': saved} if saved else {})}}
        if key_item:
            # An earlier run left the key from before the rebuild beside the key, where nothing reads it now.
            items['pihole2-firstmate-ssh'] = {'public key': f'{KEY}Machine', 'host-key': self.STALE}
        writes, pinned, lookups = [], [], []

        def fault(verb):
            lookups.extend([verb] if verb == 'list' else [])
            if vault_state == 'lookup fails once' and lookups == ['list']:
                lookups.append('failed')
                raise set_up.Failed('1Password (item list) failed')
            if vault_state == 'write fails' and verb in ('create', 'edit'):
                raise set_up.Failed(f'1Password (item {verb}) failed')

        vault = vault_over(items, writes, fault)

        def connect(login, address, host_key, **_):
            if address == '10.0.0.3':
                pinned.append(host_key)
            elif nas == 'off':
                raise set_up.Skip('it is off or unreachable')
            return [], None

        def reach(_, options, __):
            """OpenSSH's strict check of the key presented against the pinned one, which the rehearsal runs."""
            if presented is None:
                raise set_up.Skip('it is off or unreachable')
            if options[0] != f'{set_up.PINNED} {presented}\n':
                raise set_up.Failed('did not present the host key saved for it')

        ssh = SimpleNamespace(connect=connect, reach=reach, temporary=lambda text: text, base=lambda pin: [pin],
                              readable=lambda _: True,
                              routed=lambda _: 'config',
                              known_host_keys=lambda *_: (set(), {self.OWN} if revoked else set()))

        def remote(*_):
            return subprocess.CompletedProcess([], 1 if nas == 'unreadable' else 0, f'{self.OWN}\n'.encode(),
                                               b'sudo: a password is required\n')

        machine = SimpleNamespace(name='pihole2', label='Pi-hole 2', item='pihole2-firstmate-ssh', route='ssh',
                                  login='root', entry={'container': 'pihole2'},
                                  targets=[{'field': 'host-key', 'address': '10.0.0.3'}])
        setup = set_up.Setup(vault, ssh)
        setup.install_on = lambda *_: None
        with mock.patch.object(set_up, 'remote', remote), mock.patch('builtins.print'):
            setup.step(machine.label, lambda: setup.save_keys(machine))
            held = items['pihole2']
            if vault_state == 'pin changes before install' and 'ssh-host-key' in held:
                held['ssh-host-key'] = self.OTHER
            elif vault_state == 'pin gone before install':
                held.pop('ssh-host-key', None)
            elif vault_state == 'item gone before install':
                items.pop('pihole2-firstmate-ssh', None)
            setup.step(machine.label, lambda: setup.install(machine, '10.0.0.5'))
        return writes, pinned, setup


class KeepingAnSshKeyItemWhole(unittest.TestCase):
    """No run asks 1Password to edit an SSH Key item, and a rerun finishes a machine the first could not read."""

    HOST = whole_key('TheMachine')

    def run_twice(self, names, first_reads, second_reads):
        """Two saves of one machine, whose targets' host keys can be read or not on each."""
        items, reads = {}, []
        targets = [{'field': f'host-key-{name}', 'address': name, 'node': name} for name in names]
        machine = SimpleNamespace(name='proxmox', label='Proxmox nodes', item='proxmox-firstmate-ssh', route='ssh',
                                  system='unix', login='root', entry={'nodes': names}, targets=targets)

        def only_known_key(address, *_):
            if address not in reads:
                raise set_up.Skip(f'this computer knows no host key for {address}')
            return self.HOST

        said = []
        with mock.patch('builtins.print'):
            for readable in (first_reads, second_reads):
                reads[:] = readable
                # Each run of the command starts with nothing read.
                setup = set_up.Setup(vault_over(items, []), None)
                setup.only_known_key = only_known_key
                setup.step(machine.label, lambda: setup.save_keys(machine))
                said += setup.failed
        return items.get('proxmox-firstmate-ssh'), said

    # HOO-1426: the CLI's refusal to edit an SSH Key item. Bounded over one and two targets and every host key
    # readable or not on each of two runs.
    def test_every_way_a_host_key_is_unread_and_read_later(self):
        for count in (1, 2):
            names = ('pve-next', 'pve-node-2')[:count]
            subsets = [chosen for size in range(count + 1) for chosen in itertools.combinations(names, size)]
            for first, second in itertools.product(subsets, subsets):
                with self.subTest(names=names, first=first, second=second):
                    item, failed = self.run_twice(names, first, second)
                    self.assertEqual(failed, [])
                    if set(names) in (set(first), set(second)):
                        self.assertEqual({field: value for field, value in item.items() if field != 'public key'},
                                         {f'host-key-{name}': self.HOST for name in names})
                    else:
                        self.assertIsNone(item)

    # HOO-1426: "Delete no vault item without the captain's yes". The item holds the key firstmate signs in with, so a
    # run that finds no host key saved, or another one, leaves it. Bounded over every guest and every state of its two
    # fields: the one the deploys and the jobs read says what is right, and the older one only where that is missing.
    def test_every_state_of_a_guests_two_host_key_fields(self):
        stale = whole_key('BeforeTheRebuild')
        guests = [entry['name'] for entry in set_up.MACHINES if entry['route'] in ('qm', 'pct')]
        for name, own, older in itertools.product(guests, (None, stale, self.HOST, 'to be filled in'),
                                                  (None, stale, self.HOST)):
            place = set_up.PLACES.get(name)
            if own and not place:
                continue
            with self.subTest(name=name, own=own, older=older):
                item = f'{name}-firstmate-ssh'
                items = {item: {'public key': f'{KEY}Machine', 'address': '192.0.2.9',
                                **({'host-key': older} if older else {})}}
                if own:
                    title, field = place['hostKey'].split('/')
                    items[title] = {field: own}
                writes = []
                machine = SimpleNamespace(name=name, label=name, item=item, route='qm', entry={},
                                          targets=[{'field': 'host-key', 'address': '192.0.2.9'}],
                                          read_host_key=lambda: self.HOST)
                setup = set_up.Setup(vault_over(items, writes), None)
                with mock.patch('builtins.print'):
                    setup.step(machine.label, lambda: setup.save_keys(machine))
                self.assertEqual(writes, [])
                if (own or older) == self.HOST:
                    self.assertEqual((setup.failed, setup.distrusted), ([], {}))
                    continue
                [said] = setup.failed
                # One command saves it for a machine of the table. The others keep theirs in this item alone.
                self.assertIn(f'scripts/bin/save-host-key {name}' if place else '"To replace a key"', said)
                self.assertNotIn('delete', said)
                self.assertEqual(bool(own or older), name in setup.distrusted)


class RemovingTheCrewKey(unittest.TestCase):
    """The crew's signing files go only when nothing here can still sign with them."""

    CONFIG = f'[user]\n\tname = Andrew Smith\n{set_up.CREW_BEGIN}\n[includeIf "gitdir:~/work/"]\n{set_up.CREW_END}\n'

    def remove(self, home, programs):
        """remove_crew_key in a stand-in home, with ps printing these programs and lsof this process alone."""
        (home / 'bin').mkdir()
        for tool, script in (('ps', f"cat '{home}/programs'"), ('lsof', 'printf "p$PPID\\nn/\\n"')):
            (home / 'bin' / tool).write_text(f'#!/bin/sh\n{script}\n')
            (home / 'bin' / tool).chmod(0o755)
        (home / 'programs').write_text(''.join(f'{program}\n' for program in programs))
        with mock.patch.dict(os.environ, {'HOME': str(home), 'PATH': f"{home / 'bin'}{os.pathsep}{os.environ['PATH']}"}), \
                mock.patch('builtins.print'):
            set_up.remove_crew_key(set_up.Setup(None, None))

    def made(self, home):
        (home / '.ssh').mkdir()
        (home / set_up.CREW_KEY).write_text('stand-in\n')
        (home / '.gitconfig.local').write_text(self.CONFIG)

    # Intent: the review finding that an idle task has no process, so the README's "quit Infinitary first" is
    # enforced. The paths are those macOS and Linux list for the app.
    def test_nothing_is_removed_while_infinitary_runs(self):
        for program in ('/Applications/Infinitary.app/Contents/MacOS/Infinitary', 'infinitary'):
            with self.subTest(program=program), tempfile.TemporaryDirectory() as folder:
                home = Path(folder)
                self.made(home)
                with self.assertRaisesRegex(set_up.Skip, 'quit Infinitary'):
                    self.remove(home, ['/sbin/launchd', program])
                self.assertTrue((home / set_up.CREW_KEY).exists())
                self.assertEqual((home / '.gitconfig.local').read_text(), self.CONFIG)

    # Intent: the review finding "do not unlink the config lock after a successful rename": git may hold a new one.
    def test_a_lock_another_writer_takes_after_the_rename_stays(self):
        with tempfile.TemporaryDirectory() as folder:
            home = Path(folder)
            self.made(home)
            replace = os.replace

            def then_git_locks(source, target):
                replace(source, target)
                Path(source).write_text('held by git\n')

            with mock.patch.object(set_up.os, 'replace', then_git_locks):
                self.remove(home, ['/sbin/launchd'])
            self.assertFalse((home / set_up.CREW_KEY).exists())
            self.assertEqual((home / '.gitconfig.local').read_text(), '[user]\n\tname = Andrew Smith\n')
            self.assertEqual((home / '.gitconfig.local.lock').read_text(), 'held by git\n')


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
