#!/usr/bin/env python3
# Source: the ask to find which Backblaze key the NAS uses by comparing key IDs only, through the reviewed 1Password
# path, without printing a key, and to see that nothing else uses a key before it is revoked.
import contextlib
import importlib.machinery
import importlib.util
import io
import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'packages/test-leftovers'))
import leftovers  # noqa: E402

leftovers.begin()

BIN = Path(__file__).resolve().parents[1] / 'bin'
loader = importlib.machinery.SourceFileLoader('b2_key_ids', str(BIN / 'home-ops-b2-key-ids.py'))
module = importlib.util.module_from_spec(importlib.util.spec_from_loader(loader.name, loader))
loader.exec_module(module)

SECRET = 'K004standInStandInStandInSta01'
NARROW_ID = '00089ce10183189000000000c'
WIDE_ID = '00089ce10183189000000000b'


def credential(name, kind, account):
    """As `midclt call cloudsync.credentials.query` answers on TrueNAS 27."""
    return {'id': 1, 'name': name, 'provider': {'type': kind, 'account': account, 'key': SECRET}}


def task(description, used):
    return {'id': 1, 'description': description, 'credentials': used}


ON_NAS = credential('Backblaze B2', 'B2', NARROW_ID)
ANSWERS = {
    'cloudsync.credentials.query': [ON_NAS, credential('Old B2', 'B2', WIDE_ID), credential('Mail', 'SFTP', 'x')],
    'cloudsync.query': [task('Backblaze B2 - /mnt/tank/replicas', ON_NAS)],
    'cloud_backup.query': [],
}
ENDPOINTS = [{'id': 'backblaze-offsite', 'access-key': '00089ce101831890000000009', 'secret-key': SECRET}]


class KeyIdsTest(unittest.TestCase):
    def run_job(self, answers=ANSWERS, endpoints=ENDPOINTS, down=(), saved={}):
        """The job's output and exit status. Each machine's script really runs, against stand-ins for its programs."""
        with tempfile.TemporaryDirectory() as folder:
            programs = Path(folder)
            (programs / 'midclt').write_text('#!/usr/bin/python3\nimport json, sys\n'
                                             'print(json.dumps(%r[sys.argv[2]]))\n' % answers)
            (programs / 'proxmox-backup-manager').write_text('#!/bin/sh\ncat <<\'END\'\n%s\nEND\n'
                                                            % json.dumps(endpoints))
            for one in programs.iterdir():
                one.chmod(0o755)
            real = subprocess.run
            commands = []

            def ssh(argv, input, **options):
                commands.append(argv)
                host = argv[-2]
                if host in down:
                    said = 'ssh: connect to host %s\nFAIL %s' % (host, SECRET)
                    return subprocess.CompletedProcess(argv, 255, b'', said.encode())
                return real(['/usr/bin/python3', '-I', '-'], input=input, env={'PATH': '%s:/usr/bin:/bin' % programs},
                            **options)

            env = {name: '/fixture/' + name for name in (
                'HOME_OPS_CHECK_IDENTITY', 'HOME_OPS_CHECK_KNOWN_HOSTS', 'HOME_OPS_PBS_IDENTITY',
                'HOME_OPS_PBS_KNOWN_HOSTS', 'SSH_AUTH_SOCK')}
            env.update(HOME_OPS_CHECK_HOST='192.0.2.5', HOME_OPS_CHECK_USER='admin', HOME_OPS_PBS_HOST='192.0.2.6',
                       HOME_OPS_PBS_USER='root@pam', HOME_OPS_B2_TRUENAS_KEY_ID='00089ce101831890000000011\n',
                       HOME_OPS_B2_VELERO_KEY_ID='00089ce10183189000000000e',
                       HOME_OPS_B2_TERRAFORM_KEY_ID='00089ce10183189000000000f')
            env.update(saved)
            printed = io.StringIO()
            with mock.patch.dict(os.environ, env), mock.patch.object(module.subprocess, 'run', ssh), \
                    contextlib.redirect_stdout(printed):
                status = module.main()
        self.commands = commands
        return printed.getvalue(), status

    def test_each_place_is_named_with_the_ending_of_its_key_and_nothing_else(self):
        output, status = self.run_job()
        self.assertEqual(status, 0)
        self.assertEqual(output.splitlines(), [
            'NAS credential "Backblaze B2": key ...000c',
            'NAS credential "Old B2": key ...000b',
            'NAS cloud sync task "Backblaze B2 - /mnt/tank/replicas": credential "Backblaze B2"',
            'backup server S3 endpoint "backblaze-offsite": key ...0009',
            '1Password truenas/b2-key-id: key ...0011',
            '1Password velero/key-id: key ...000e',
            '1Password terraform-state/key-id: key ...000f',
        ])
        self.assertNotIn(SECRET, output)
        # The backup server's account without its realm.
        self.assertEqual([command[command.index('-l') + 1] for command in self.commands], ['admin', 'root'])

    def test_a_source_that_was_not_read_fails_the_job_and_says_which(self):
        output, status = self.run_job(down=('192.0.2.6',))
        self.assertEqual(status, 1)
        self.assertIn('FAIL  the backup server was not read: ssh ended with status 255', output)
        self.assertNotIn('192.0.2.6', output)
        self.assertNotIn(SECRET, output)
        self.assertIn('NAS credential "Backblaze B2": key ...000c', output)

    def test_a_machine_whose_answer_cannot_be_read_quotes_none_of_it(self):
        # A shape the script does not know, holding a key.
        answers = {**ANSWERS, 'cloudsync.credentials.query': [{'name': 'Backblaze B2', 'provider': SECRET}]}
        output, status = self.run_job(answers=answers)
        self.assertEqual(status, 1)
        self.assertIn('FAIL  the NAS was not read: FAIL TypeError', output)
        self.assertNotIn(SECRET, output)

    def test_a_field_that_holds_a_key_where_its_id_belongs_shows_none_of_it(self):
        answers = {**ANSWERS, 'cloudsync.credentials.query': [credential('Backblaze B2', 'B2', SECRET)]}
        output, status = self.run_job(answers=answers, saved={'HOME_OPS_B2_VELERO_KEY_ID': SECRET})
        self.assertEqual(status, 0)
        self.assertIn('NAS credential "Backblaze B2": not a Backblaze key ID', output)
        self.assertIn('1Password velero/key-id: not a Backblaze key ID', output)
        self.assertNotIn(SECRET[-4:], output)

    def test_an_answer_with_a_name_that_is_not_a_plain_name_is_not_printed(self):
        answers = {**ANSWERS, 'cloud_backup.query': [task('x\nkey=' + SECRET, ON_NAS)]}
        output, status = self.run_job(answers=answers)
        self.assertEqual(status, 1)
        self.assertIn('FAIL  the NAS was not read: its answer is not in the expected shape', output)
        self.assertNotIn(SECRET, output)


if __name__ == '__main__':
    unittest.main()
