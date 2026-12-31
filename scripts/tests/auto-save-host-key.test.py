#!/usr/bin/env python3
"""scripts/bin/save-host-key against its own code, over every machine and every state of the vault.

It may save a key only when the host that holds the machine vouched for it, or a person said the machine's own
screen shows it. The rehearsal beside this file runs the same command against real sshd servers.
"""
import contextlib
import importlib.machinery
import importlib.util
import io
import itertools
import json
from pathlib import Path
import subprocess
import sys
import unittest
from unittest import mock

ROOT = Path(__file__).resolve().parents[2]
sys.dont_write_bytecode = True
loader = importlib.machinery.SourceFileLoader('save_host_key', str(ROOT / 'scripts/bin/save-host-key'))
command = importlib.util.module_from_spec(importlib.util.spec_from_loader('save_host_key', loader))
loader.exec_module(command)
set_up = command.set_up

PLACES = json.loads((ROOT / 'packages/ssh-public-keys/machines.json').read_text())
def key(word):
    return f'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAI{word:A<43}'


OLD, NEW = key('Old'), key('New')
# What a deploy refuses to take for a key: words, two keys, and one cut short in a copy.
NO_KEYS = ('to be filled in', f'{NEW}\n{OLD}', NEW[:-4])
VALUES = {'pihole/ip': '192.0.2.11', 'pihole2/ip': '192.0.2.12', 'k8s/ip': '192.0.2.13', 'tailscale/ip': '192.0.2.14',
          'windows-dev/ip': '192.0.2.15', 'windows-dev/username': 'dev', 'firstmate-vm/ip': '192.0.2.16',
          'truenas/username': 'admin', 'gaming-pc/username': 'gamer', 'gaming-pc/user': 'Gamer', 'pbs/username': 'root'}
GUESTS = {'pihole', 'pihole2', 'k8s-main', 'tailscale', 'windows-dev', 'firstmate-vm'}


def split(name):
    title, _, field = name.rpartition('/')
    return title, field


def vault_with(values):
    """The command's own Vault over these values. The program is stood in for: it edits no SSH Key item, as the real
    one does not."""
    items, writes = {}, []
    for name, value in values.items():
        title, field = split(name)
        items.setdefault(title, {})[field] = value

    def op(*words, data=None):
        if words[1] == 'list':
            return json.dumps([{'id': title, 'title': title} for title in items]).encode()
        if words[1] == 'get':
            return json.dumps({'fields': [{'label': name, 'value': value} for name, value in items[words[2]].items()]}
                              ).encode()
        if words[1] == 'create':
            note = json.loads(data)
            written = {field['label']: field['value'] for field in note['fields']}
            title = note['title']
            assert title not in items, f'a second item titled {title}'
        else:
            title = words[2]
            if title.endswith('-ssh'):
                raise set_up.Failed('SSH Key item editing in the CLI is not yet supported.')
            written = {name: value for name, _, value in (word.partition('[text]=') for word in words) if _}
        items.setdefault(title, {}).update(written)
        writes.extend((f'{title}/{name}', value) for name, value in written.items())
        return b'{}'

    vault = set_up.Vault('op')
    vault.op = op
    return vault, writes


class Saving(unittest.TestCase):
    def run_command(self, name, own, copy, answers=NEW, typed=None, holder=None, op=None):
        """One run as (writes, output, whether it ended well). `answers` is the key read, or None for no answer, and
        `op` wraps the program of the vault."""
        place = PLACES[name]
        values = {**VALUES, **{split_place['address']: VALUES.get(split_place['address'], '192.0.2.9')
                               for split_place in PLACES.values()}}
        values.update({place['hostKey']: own} if own else {})
        values.update({place['olderHostKey']: copy} if copy else {})
        vault, writes = vault_with(values)
        vault.op = op(vault.op) if op else vault.op

        def read(*_):
            if answers is None:
                raise set_up.Skip('it is off')
            return answers

        asked = []

        def type_in(prompt):
            asked.append(prompt)
            if typed is None:
                raise EOFError
            return typed

        output = io.StringIO()
        with mock.patch.multiple(set_up.Setup, node_route=lambda *_: ([], None), container_host_key=read), \
                mock.patch.object(set_up.Machine, 'read_host_key', read), \
                mock.patch.object(command, 'presented', read), mock.patch('builtins.input', type_in), \
                contextlib.redirect_stdout(output):
            try:
                command.update(set_up.Setup(vault, None, saved_only=True), name, 0, holder)
                ended = True
            except (set_up.Failed, set_up.Skip):
                ended = False
        return writes, output.getvalue(), ended, bool(asked)

    # HOO-1363: "The rebuild saves it, and the next deploy goes on" for a machine another host vouches for, and the
    # other machines' keys compared on their own screens. Bounded over every machine, no, an old, the new and no usable
    # key in each of its two places, a key read or no answer, and every answer of the person.
    def test_every_machine_and_every_state_of_the_vault(self):
        self.assertEqual({name for name in PLACES if command.vouched_for(name)}, GUESTS)
        for name, own, copy, answers, typed in itertools.product(
                PLACES, (None, OLD, NEW, *NO_KEYS), (None, OLD, NEW, *NO_KEYS), (None, NEW), (None, 'yes', 'no', '')):
            place = PLACES[name]
            if copy and 'olderHostKey' not in place:
                continue
            with self.subTest(name=name, own=own, copy=copy, answers=answers, typed=typed):
                writes, output, ended, asked = self.run_command(name, own, copy, answers, typed)
                saved = (own or copy) == NEW
                trusted = answers and (name in GUESTS or typed == 'yes')
                self.assertEqual(writes, [(place['hostKey'], NEW)] if trusted and not saved else [])
                self.assertEqual(ended, bool(answers and (saved or trusted)))
                self.assertEqual(asked, bool(answers and not saved and name not in GUESTS))

    # An unread vault may hold a key, so nothing is compared with, or saved over, what it did not say.
    def test_a_vault_that_cannot_be_read_stops_the_command(self):
        for name in PLACES:
            for failing in itertools.count():
                calls = []

                def breaking(op):
                    def broken(*words, **more):
                        calls.append(words)
                        if len(calls) == failing + 1:
                            raise set_up.Failed(f'1Password (item {words[1]}) failed: no connection')
                        return op(*words, **more)
                    return broken

                writes, _, ended, asked = self.run_command(name, OLD, None, typed='yes', op=breaking)
                if len(calls) <= failing:
                    self.assertTrue(ended)
                    break
                with self.subTest(name=name, call=calls[failing]):
                    self.assertFalse(ended)
                    if not any(words[1] in ('create', 'edit') for words in calls):
                        self.assertEqual((writes, asked), ([], False))
            self.assertGreater(failing, 1)

    # The Proxmox host fields may hold a host name. What ssh could take for an option or a pattern is asked nothing.
    def test_a_machine_is_asked_at_its_address_or_host_name_and_nothing_else(self):
        for address, taken in (('192.0.2.7', True), ('pbs.example', True), ('-oProxyCommand=x', False),
                               ('192.0.2.*', False), ('192.0.2.7 192.0.2.8', False)):
            with self.subTest(address=address):
                asked = []
                vault, writes = vault_with({'pbs/ip': address})
                with mock.patch.object(command, 'presented', lambda _, at: asked.append(at) or NEW), \
                        mock.patch('builtins.input', lambda _: 'yes'), contextlib.redirect_stdout(io.StringIO()), \
                        contextlib.suppress(set_up.Failed):
                    command.update(set_up.Setup(vault, None, saved_only=True), 'pbs', 0)
                self.assertEqual((asked, bool(writes)), ([address] if taken else [], taken))

    # The rebuild's own key, so the host that made the machine is the only one that can say what it is.
    def test_only_a_host_that_can_hold_the_machine_is_asked(self):
        for name, holder in itertools.product(PLACES, PLACES):
            with self.subTest(name=name, holder=holder):
                writes, _, ended, asked = self.run_command(name, OLD, None, typed='yes', holder=holder)
                can = name in GUESTS and holder in (('truenas',) if name == 'pihole2'
                                                    else ('pve-next', 'pve-node-2'))
                self.assertEqual((bool(writes), ended, asked), (can, can, False))

    # A second login of a machine is a row of its own, whose item keeps the host key it was made with.
    def test_setting_up_every_login_of_a_rebuilt_guest_takes_the_key_the_rebuild_saved(self):
        rows = [row for row in set_up.MACHINES if row['route'] == 'qm' and any(
            row.get('address') == '{%s}' % place['address'] for place in PLACES.values())]
        self.assertGreater(len(rows), len({row['address'] for row in rows}))
        for row in rows:
            item = f"{row['name']}-firstmate-ssh"
            [place] = [place for place in PLACES.values() if row['address'] == '{%s}' % place['address']]
            with self.subTest(row=row['name']), contextlib.redirect_stdout(io.StringIO()), \
                    mock.patch.object(set_up.Machine, 'read_host_key', lambda _: NEW):
                vault, writes = vault_with({**VALUES, place['hostKey']: NEW, f'{item}/public key': OLD,
                                            f'{item}/host-key': OLD, f'{item}/address': 'saved'})
                setup = set_up.Setup(vault, None)
                setup.save_keys(set_up.Machine(row, setup))
                self.assertEqual(writes, [])

    def test_a_vault_that_does_not_give_the_key_back_is_a_failure(self):
        vault, _ = vault_with({'k8s/ip': '192.0.2.13'})
        vault.set_text = lambda *_: None
        with self.assertRaisesRegex(set_up.Failed, 'does not give it back'):
            command.save(vault, 'k8s/ssh-host-key', NEW)


class AskingTheHolder(unittest.TestCase):
    """Which host is asked for a guest's key, and under which key of its own."""

    # HOO-1363's plan: a rebuilt guest's key is read "over the checked host that holds it". Bounded over every guest,
    # every holder a run can name and none, and every state of the holders' two saved keys, known by an address or a host
    # name, with the same guest number on every node, so that a search would find another guest first.
    def test_every_guest_is_read_through_the_named_holder_under_its_saved_key(self):
        holders = ('pve-next', 'pve-node-2', 'truenas')
        for name, holder, own, older, named in itertools.product(sorted(GUESTS), (None, *holders),
                                                                 (None, 'own', 'unusable'), (None, 'older'),
                                                                 (False, True)):
            wanted = ('truenas',) if name == 'pihole2' else holders[:2]
            if holder and holder not in wanted:
                continue
            values = dict(VALUES)
            keys = {}
            for number, host in enumerate(holders):
                place = PLACES[host]
                values[place['address']] = f'{host}.example' if named else f'192.0.2.{20 + number}'
                held = {'hostKey': own, 'olderHostKey': older if 'olderHostKey' in place else None}
                values.update({place[part]: 'to be filled in' if word == 'unusable' else
                               key(host.replace('-', '') + word) for part, word in held.items() if word})
                # One that no deploy can use stops the run, whatever the older copy says.
                keys[values[place['address']]] = None if own == 'unusable' else next(
                    (values[place[part]] for part, word in held.items() if word), None)
            asked = []

            def connect(login, address, host_key, **_):
                asked.append((address, host_key))
                return [address], None

            def remote(route, line, *_):
                return subprocess.CompletedProcess([], 0, b'status: running' if ' status ' in line else (
                    f'{NEW} of {route[0][0]}'.encode()), b'')

            def execute(machine, *_):
                return 0, f'{NEW} of {machine.node()[1][0][0]}'.encode()

            vault, _ = vault_with(values)
            # A key this computer has learned is no key a deploy would trust.
            ssh = mock.Mock(connect=connect, known_host_keys=lambda *_: ({OLD}, set()))
            with self.subTest(name=name, holder=holder, own=own, older=older, named=named), \
                    mock.patch.object(set_up, 'remote', remote), \
                    mock.patch.object(set_up.Machine, 'execute', execute), \
                    mock.patch.object(set_up.Setup, 'container_host_key',
                                      lambda setup, machine, _: setup.read_container_key('pihole2')):
                saved = [address for address, pin in keys.items() if pin]
                asks = [values[PLACES[host]['address']] for host in ([holder] if holder else wanted)]
                try:
                    command.read_from_holder(set_up.Setup(vault, ssh, saved_only=True), name, 0, holder)
                    read = True
                except set_up.Failed as error:
                    read = False
                    self.assertIn('scripts/bin/save-host-key', str(error))
                self.assertEqual(read, any(address in saved for address in asks))
                self.assertTrue({address for address, _ in asked} <= set(asks))
                self.assertTrue(all(pin == keys[address] for address, pin in asked))


class WaitingForAGuest(unittest.TestCase):
    def wait_for(self, name, answers, wait, nodes=lambda *_: ([], None)):
        """Reads with one answer after the other, on a clock that only the pauses move."""
        now, left = [0], list(answers)

        def read(*_):
            answer = left.pop(0) if len(left) > 1 else left[0]
            if isinstance(answer, Exception):
                raise answer
            return answer

        vault, _ = vault_with(VALUES)
        with mock.patch.multiple(set_up.Setup, node_route=nodes, container_host_key=read), \
                mock.patch.object(set_up.Machine, 'read_host_key', read), \
                mock.patch.object(command.time, 'monotonic', lambda: now[0]), \
                mock.patch.object(command.time, 'sleep', lambda seconds: now.__setitem__(0, now[0] + seconds)), \
                contextlib.redirect_stdout(io.StringIO()):
            try:
                return command.read_from_holder(set_up.Setup(vault, None), name, wait)[0], now[0]
            except set_up.Failed as error:
                return str(error), now[0]

    def test_a_guest_that_still_starts_is_waited_for_and_no_longer(self):
        off, no_agent = set_up.Skip('it is off'), set_up.Failed('its guest agent does not answer')
        for name in sorted(GUESTS):
            with self.subTest(name=name):
                self.assertEqual(self.wait_for(name, [off, no_agent, NEW], 300), (NEW, 20))
                self.assertEqual(self.wait_for(name, [off], 25), ('it is off', 25))
                self.assertEqual(self.wait_for(name, [no_agent], 0), ('its guest agent does not answer', 0))

    def test_nodes_that_refuse_this_computer_are_not_waited_for(self):
        def refuse(_, node):
            raise set_up.Failed('did not present the host key saved for it')

        said, waited = self.wait_for('k8s-main', [NEW], 300, refuse)
        self.assertEqual(waited, 0)
        self.assertIn('pve-next: did not present the host key saved for it', said)


if __name__ == '__main__':
    unittest.main()
