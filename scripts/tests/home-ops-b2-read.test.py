# Source: the ask for a reviewed job that reads only the truenas-b2-verify item, is fixed to
# smith-simms-family-truenas and has read modes alone: the lifecycle rule, every version of the five folders, a current
# file and an older version downloaded with their SHA-1 compared; it prints no key.
import base64
import contextlib
import gzip
import hashlib
import importlib.machinery
import importlib.util
import io
import itertools
import json
import re
import subprocess
import unittest
import urllib.error
import urllib.parse
from pathlib import Path
from unittest import mock

BIN = Path(__file__).resolve().parents[1] / 'bin'
loader = importlib.machinery.SourceFileLoader('b2_read', str(BIN / 'home-ops-b2-read.py'))
module = importlib.util.module_from_spec(importlib.util.spec_from_loader(loader.name, loader))
loader.exec_module(module)

BUCKET = 'smith-simms-family-truenas'
BUCKET_ID = '98599c3ea130c1c8a3110819'
READ_ONLY = ['listBuckets', 'listFiles', 'readFiles']
SECRET = 'K004standInStandInStandInSta01'
TOKEN = '4_0089ce10183189_standInToken'
# The item fields the job may read, from its entry.
REFERENCES = json.loads((BIN / 'home-ops-jobs.json').read_text())['truenas:b2-read']['reads']
VALUES = dict(zip(REFERENCES, ('00089ce101831890000000012', SECRET)))
# The most a job's saved output may hold, as the launcher has it.
OUTPUT_LIMIT = int(re.search(r'^OUTPUT_LIMIT = (\d+) \* 1024 \* 1024$',
                             (BIN / 'with-home-ops-secrets').read_text(), re.M).group(1)) * 1024 * 1024
# As Backblaze returned it for this bucket.
RULES = [{'daysFromHidingToDeleting': 30, 'daysFromStartingToCancelingUnfinishedLargeFiles': None,
          'daysFromUploadingToHiding': None, 'fileNamePrefix': ''}]
# 04:00 in New York, when the first sync starts.
NIGHT = 1796115600000
DAY = 24 * 60 * 60 * 1000


def sha1(text):
    return hashlib.sha1(text.encode()).hexdigest()


def version(name, content, uploaded, action='upload'):
    return {'fileName': name, 'fileId': '4_z%s_f%s' % (BUCKET_ID, sha1('%s%d%s' % (name, uploaded, action))[:30]),
            'action': action, 'contentLength': 0 if action == 'hide' else len(content),
            'contentSha1': None if action == 'hide' else sha1(content), 'fileInfo': {}, 'uploadTimestamp': uploaded,
            'content': content}


CURRENT = version('tm-mba-13/mba-13.sparsebundle/bands/1a2', 'new', NIGHT)
OLDER = version('tm-mba-13/mba-13.sparsebundle/bands/1a2', 'old', NIGHT - DAY)
HIDDEN = version('gaming-pc/Documents/notes.txt', '', NIGHT, 'hide')
REMOVED = version('gaming-pc/Documents/notes.txt', 'notes', NIGHT - DAY)
# A large upload of the same name that never finished.
UNFINISHED = version('tm-mba-13/mba-13.sparsebundle/bands/1a2', '', NIGHT + DAY, 'start')
LICENSE = version('license-db/dump.sql', 'rows', NIGHT)


class World:
    """Backblaze and 1Password, as far as the job uses them. `versions` are ordered as Backblaze lists them: by name,
    then newest first."""

    def __init__(self, versions=()):
        self.versions = list(versions)
        self.by_id = {v['fileId']: v for v in self.versions}
        self.capabilities = READ_ONLY
        self.scope, self.prefix = [{'id': BUCKET_ID, 'name': BUCKET}], None
        self.calls = []
        # Returned for a download in place of the stored bytes.
        self.served = None

    def run(self, command, **_):
        self.calls.append(' '.join(command))
        value = VALUES.get(command[-1])
        return subprocess.CompletedProcess(command, 0 if value else 1, value or '', '')

    def urlopen(self, request, timeout):
        url = urllib.parse.urlsplit(request.full_url)
        name = url.path.rsplit('/', 1)[-1]
        self.calls.append(name)
        if name == 'b2_download_file_by_id':
            stored = self.by_id[urllib.parse.parse_qs(url.query)['fileId'][0]]['content']
            return io.BytesIO((self.served or stored).encode())
        if request.data is not None:
            assert request.get_header('Content-type') == 'application/json'
        return io.BytesIO(json.dumps(self.answer(name, request)).encode())

    def answer(self, name, request):
        if name == 'b2_authorize_account':
            return {'accountId': '89ce10183189', 'authorizationToken': TOKEN, 'apiInfo': {'storageApi': {
                'apiUrl': 'https://api004.backblazeb2.com', 'downloadUrl': 'https://f004.backblazeb2.com',
                'allowed': {'buckets': self.scope, 'capabilities': self.capabilities, 'namePrefix': self.prefix}}}}
        body = json.loads(request.data)
        if name == 'b2_list_buckets':
            return {'buckets': [{'bucketId': BUCKET_ID, 'bucketName': BUCKET, 'lifecycleRules': RULES}]}
        if name == 'b2_get_file_info':
            return {k: v for k, v in self.by_id[body['fileId']].items() if k != 'content'}
        if name == 'b2_list_file_names':
            newest = {}
            for one in self.versions:
                if one['action'] != 'start' and one['fileName'].startswith(body['prefix']):
                    newest.setdefault(one['fileName'], one)
            visible = [{k: v for k, v in one.items() if k != 'content'} for one in newest.values()
                       if one['action'] == 'upload' and one['fileName'] >= body['startFileName']]
            return {'files': visible[:body['maxFileCount']]}
        if name == 'b2_list_file_versions':
            matching = [v for v in self.versions if v['fileName'].startswith(body['prefix'])]
            first = 0
            # The names it hands out as cursors end in a space, which no stored name here does.
            if body.get('startFileName', '').endswith(' '):
                first = int(body['startFileId'].removeprefix('cursor_'))
                assert body['startFileName'] == matching[first - 1]['fileName'] + ' '
            to = first + body['maxFileCount']
            after = to < len(matching)
            return {'files': [{k: v for k, v in one.items() if k != 'content'} for one in matching[first:to]],
                    'nextFileName': matching[to - 1]['fileName'] + ' ' if after else None,
                    'nextFileId': 'cursor_%d' % to if after else None}
        raise urllib.error.HTTPError(request.full_url, 401, '', {}, io.BytesIO(b'{"code": "unauthorized"}'))


class ReadTest(unittest.TestCase):
    def run_job(self, world, request):
        """The job's output, and why it failed if it did."""
        printed, failure = io.StringIO(), None
        with mock.patch.object(module.urllib.request, 'urlopen', world.urlopen), \
                mock.patch.object(module.subprocess, 'run', world.run), \
                mock.patch.dict(module.os.environ, {'HOME_OPS_B2_REQUEST': request}), \
                contextlib.redirect_stdout(printed):
            try:
                module.main()
            except SystemExit as stopped:
                failure = stopped.code
        output = printed.getvalue()
        for secret in (SECRET, TOKEN):
            self.assertNotIn(secret, output + str(failure))
        return output, failure

    def rows(self, output):
        # As `sed -n 's/^gz://p' | base64 -d | gunzip` reads the saved output.
        encoded = ''.join(line[3:] for line in output.splitlines() if line.startswith('gz:'))
        return [line.split('\t') for line in gzip.decompress(base64.b64decode(encoded)).decode().splitlines()]

    def test_reads_the_lifecycle_rule(self):
        output, failure = self.run_job(World(), 'rule')
        self.assertIsNone(failure)
        self.assertIn('lifecycleRules: %s' % json.dumps(RULES), output)

    def test_lists_a_large_folder_in_parts_that_each_fit_a_jobs_output(self):
        bands = sorted((version('tm-mbp-14/mbp-14.sparsebundle/bands/%x' % i, 'band %d' % i, NIGHT)
                        for i in range(80_000)), key=lambda v: v['fileName'])
        self.list_in_parts(bands)

    def test_loses_no_row_to_long_names_that_do_not_compress(self):
        # Names near Backblaze's 1024 bytes: one full page of them is over a part's room on its own.
        long = sorted((version('tm-mbp-14/' + base64.urlsafe_b64encode(hashlib.shake_256(b'%d' % i).digest(750)).decode(),
                               'x', NIGHT) for i in range(9_000)), key=lambda v: v['fileName'])
        self.list_in_parts(long)

    def list_in_parts(self, bands):
        world = World([CURRENT, *bands])
        listed, request, parts = [], 'list:tm-mbp-14', 0
        while request:
            output, failure = self.run_job(world, request)
            self.assertIsNone(failure)
            self.assertLess(len(output.encode()), OUTPUT_LIMIT)
            listed += [row[5] for row in self.rows(output)]
            more = re.search(r'^more: (\S+)$', output, re.M)
            request, parts = more and more.group(1), parts + 1
        self.assertGreater(parts, 1)
        self.assertEqual(listed, [v['fileId'] for v in bands])

    def test_shows_each_versions_action_size_time_and_sha1(self):
        output, _ = self.run_job(World([HIDDEN, REMOVED]), 'list:gaming-pc')
        self.assertEqual(self.rows(output), [
            [HIDDEN['fileName'], 'hide', '0', '2026-12-01T09:00:00Z', '-', HIDDEN['fileId']],
            [REMOVED['fileName'], 'upload', '5', '2026-11-30T09:00:00Z', sha1('notes'), REMOVED['fileId']]])
        self.assertIn('complete: the last part', output)

    def test_compares_a_current_files_download_with_its_listed_sha1(self):
        output, failure = self.run_job(World([CURRENT, OLDER]), 'download:' + CURRENT['fileId'])
        self.assertIsNone(failure)
        self.assertIn('downloaded SHA-1: %s\nmatch: yes\nthis version is the current one' % sha1('new'), output)

    def test_says_that_an_older_version_differs_from_the_current_one(self):
        output, _ = self.run_job(World([CURRENT, OLDER]), 'download:' + OLDER['fileId'])
        self.assertIn('downloaded SHA-1: %s\nmatch: yes\n' % sha1('old'), output)
        self.assertIn('current SHA-1: %s (differs)' % sha1('new'), output)

    def test_calls_the_visible_version_current_past_an_unfinished_upload(self):
        world = World([UNFINISHED, CURRENT, OLDER])
        output, _ = self.run_job(world, 'download:' + CURRENT['fileId'])
        self.assertIn('this version is the current one', output)
        output, _ = self.run_job(world, 'download:' + OLDER['fileId'])
        self.assertIn('current SHA-1: %s (differs)' % sha1('new'), output)

    def test_calls_no_version_current_once_the_file_is_hidden(self):
        output, _ = self.run_job(World([HIDDEN, REMOVED]), 'download:' + REMOVED['fileId'])
        self.assertIn('the file is now hidden, so none is current', output)

    def test_fails_when_the_downloaded_bytes_are_not_the_listed_ones(self):
        world = World([CURRENT])
        world.served = 'other bytes'
        output, failure = self.run_job(world, 'download:' + CURRENT['fileId'])
        self.assertIn('match: NO', output)
        self.assertIn('not the listed one', failure)

    def test_downloads_nothing_outside_the_sync_folders(self):
        world = World([LICENSE])
        _, failure = self.run_job(world, 'download:' + LICENSE['fileId'])
        self.assertIn('none of the sync folders', failure)
        self.assertNotIn('b2_download_file_by_id', world.calls)

    def test_uses_no_key_that_can_do_more_than_read(self):
        world = World([CURRENT])
        world.capabilities = [*READ_ONLY, 'writeFiles']
        _, failure = self.run_job(world, 'list:tm-mba-13')
        self.assertIn('Nothing was read', failure)
        self.assertEqual(world.calls[-1], 'b2_authorize_account')

    def test_signs_in_only_a_key_that_can_do_nothing_but_read_the_bucket(self):
        # The rule, for every case below: a key is used only if its rights are exactly these three, and it is limited
        # to this bucket alone, with no name prefix.
        reads = ['listBuckets', 'listFiles', 'readFiles']
        # Backblaze's other application key capabilities.
        others = ['bypassGovernance', 'deleteBuckets', 'deleteFiles', 'deleteKeys', 'listKeys', 'readBuckets',
                  'readBucketEncryption', 'readBucketLogging', 'readBucketNotifications', 'readBucketReplications',
                  'readBucketRetentions', 'readFileLegalHolds', 'readFileRetentions', 'shareFiles', 'writeBuckets',
                  'writeBucketEncryption', 'writeBucketLifecycleRules', 'writeBucketLogging',
                  'writeBucketNotifications', 'writeBucketReplications', 'writeBucketRetentions', 'writeFiles',
                  'writeFileLegalHolds', 'writeFileRetentions', 'writeKeys', 'listAllBucketNames']
        own, other = {'id': BUCKET_ID, 'name': BUCKET}, {'id': '1' * 24, 'name': 'smith-simms-family-pbs'}
        scopes = [None, [], [own], [other], [own, other]]
        held = [list(some) for size in range(len(reads) + 1) for some in itertools.combinations(reads, size)]
        for rights, extra, buckets, prefix in itertools.product(held, [None, *others], scopes, (None, 'license-db/')):
            world = World()
            world.capabilities = rights + ([extra] if extra else [])
            world.scope, world.prefix = buckets, prefix
            with mock.patch.object(module.urllib.request, 'urlopen', world.urlopen):
                try:
                    module.Bucket('id', SECRET)
                    used = True
                except module.Refused:
                    used = False
            self.assertEqual(used, rights == reads and extra is None and buckets == [own] and prefix is None,
                             (world.capabilities, buckets, prefix))

    def test_refuses_another_request_before_reading_the_key(self):
        for request in ('', 'delete:4_z0', 'list:license-db', 'rule:all', 'list:gaming-pc:a:b'):
            with self.subTest(request=request):
                world = World()
                _, failure = self.run_job(world, request)
                self.assertIn('HOME_OPS_B2_REQUEST is', failure)
                self.assertEqual(world.calls, [])


if __name__ == '__main__':
    unittest.main()
