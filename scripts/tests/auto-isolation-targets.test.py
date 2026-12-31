#!/usr/bin/env python3
"""The fixed target list of both CI isolation probes (infrastructure/base/arc/targets.py).

Source: the owner kept UPnP on and took the smaller proof, "a short fixed list of home addresses" that did not
answer from the runner or the CI machine. A run must not pass on a list that lacks one of them.
"""
import importlib.util
import io
import itertools
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[2]
ARC = ROOT / 'infrastructure/base/arc'


def load(name, path):
    spec = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


targets = load('ci_targets', ARC / 'targets.py')
probe = load('ci_probe', ARC / 'probe.py')

VALUES = {
    'unifi/ip': '192.0.2.1',
    'pve-next/host': '192.0.2.11',
    'pve-node-2/host': '192.0.2.12',
    'k8s/ip': '192.0.2.13',
    'truenas/ip': '192.0.2.30',
    'windows-dev/ip': '192.0.2.70',
    'home-gateway/ip': '100.64.0.9',
    'k8s-ci': '192.168.50.10',
}
STORAGE = {'storage_subnet': '198.51.100.0/29', 'storage_nas_address': '198.51.100.2'}
# What each list must hold, by the value's name: kind, address and the port its machine is reached on.
LINUX = {
    'unifi/ip': ('router', '192.0.2.1', 443),
    'pve-next/host': ('home', '192.0.2.11', 22),
    'pve-node-2/host': ('home', '192.0.2.12', 22),
    'k8s/ip': ('home', '192.0.2.13', 22),
    'truenas/ip': ('home', '192.0.2.30', 22),
}
WINDOWS = {
    **LINUX,
    'windows-dev/ip': ('home', '192.0.2.70', 22),
    'home-gateway/ip': ('home', '100.64.0.9', 443),
    'k8s-ci': ('home', '192.168.50.10', 22),
}
STORAGE_TARGET = ('home', '198.51.100.2', 3260)


def listed(found):
    return {(target['kind'], target['address'], target['port']) for target in found['targets']}


class FixedList(unittest.TestCase):
    def build(self, windows, values=VALUES, silent=()):
        return targets.build(values, STORAGE, windows, lambda address, port: address not in silent)

    # Rule: a probe's list holds every named home address and the storage target, or there is no list.
    # Every mix of which named machines answer, for each probe.
    def test_every_named_address_is_listed_or_there_is_no_list(self):
        for windows, expected in ((False, LINUX), (True, WINDOWS)):
            names = list(expected)
            for answering in itertools.product((True, False), repeat=len(names)):
                silent = {expected[name][1] for name, up in zip(names, answering) if not up}
                with self.subTest(windows=windows, silent=silent):
                    if silent:
                        with self.assertRaisesRegex(targets.Unproven, 'does not answer'):
                            self.build(windows, silent=silent)
                    else:
                        self.assertEqual(listed(self.build(windows)), {*expected.values(), STORAGE_TARGET})

    # Rule, the same: an address that cannot be the named home machine ends the list. Every name, every way.
    def test_an_unusable_address_ends_the_list(self):
        unusable = {
            None: 'absent or does not resolve',
            '': 'absent or does not resolve',
            'machine.invalid': 'absent or does not resolve',
            '1.1.1.1': 'not a home address',
            '127.0.0.1': 'not a home address',
        }
        for windows, named in ((False, LINUX), (True, WINDOWS)):
            for name in named:
                for value, words in unusable.items():
                    with self.subTest(windows=windows, name=name, value=value):
                        with self.assertRaisesRegex(targets.Unproven, words) as refused:
                            self.build(windows, {**VALUES, name: value})
                        self.assertNotIn('192.0.2', str(refused.exception))
                # The storage target is on every list, so no named machine may take its address.
                with self.subTest(windows=windows, name=name, taken='storage'):
                    with self.assertRaisesRegex(targets.Unproven, 'address of another target'):
                        self.build(windows, {**VALUES, name: STORAGE['storage_nas_address']})
            for first, second in itertools.combinations(named, 2):
                with self.subTest(windows=windows, first=first, second=second):
                    with self.assertRaisesRegex(targets.Unproven, 'address of another target'):
                        self.build(windows, {**VALUES, second: VALUES[first]})

    def test_the_next_port_is_tried_when_the_first_is_closed(self):
        found = targets.build(VALUES, STORAGE, False, lambda address, port: (address, port) != ('192.0.2.30', 22))
        self.assertIn(('home', '192.0.2.30', 443), listed(found))

    # What probe.py reads: it refuses a list whose ranges or router addresses lack a target.
    def test_the_probe_reads_the_list(self):
        for windows in (False, True):
            with self.subTest(windows=windows), tempfile.TemporaryDirectory() as folder:
                path = Path(folder) / 'list.json'
                path.write_text(json.dumps(self.build(windows)))
                read, _, _ = probe.inventory(path)
                expected = [*(WINDOWS if windows else LINUX).values(), STORAGE_TARGET]
                self.assertEqual(sorted((kind, address, port) for kind, address, port, _ in read), sorted(expected))

    # The Windows job hands the program its values on stdin; a failure names the target, never an address.
    def test_the_program_names_what_failed_and_no_address(self):
        done = subprocess.run([sys.executable, '-B', str(ARC / 'targets.py'), 'windows'], capture_output=True,
                              input=json.dumps({**VALUES, 'truenas/ip': '1.1.1.1', 'unifi/ip': '127.0.0.2'}), text=True,
                              timeout=30)
        self.assertEqual((done.returncode, done.stdout), (1, ''))
        self.assertEqual(done.stderr, 'router: its address is not a home address\n')


if __name__ == '__main__':
    unittest.main()
