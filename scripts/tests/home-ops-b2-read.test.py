# Source: the ask for a reviewed job that reads with a read-only key kept in Infinitary Secrets, is fixed to
# smith-simms-family-truenas and has read modes alone: the lifecycle rule, every version of the five folders, a current
# file and an older version downloaded with their SHA-1 compared; it prints no key. The restore's source: the ask for a
# read-only job that restores one small older version with rclone as of a point in time, picked when the job runs from
# the versions replaced less than 3 days before, compares its SHA-1 with the listing, keeps nothing, and cannot write
# to, hide or delete anything in the bucket.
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
import sys
import tempfile
import unittest
import urllib.error
import urllib.parse
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / 'packages/test-leftovers'))
import leftovers  # noqa: E402

leftovers.begin()

BIN = ROOT / 'scripts/bin'
loader = importlib.machinery.SourceFileLoader('b2_read', str(BIN / 'home-ops-b2-read.py'))
module = importlib.util.module_from_spec(importlib.util.spec_from_loader(loader.name, loader))
loader.exec_module(module)

BUCKET = 'smith-simms-family-truenas'
BUCKET_ID = '98599c3ea130c1c8a3110819'
READ_ONLY = ['listBuckets', 'listFiles', 'readFiles']
# As Backblaze's key list showed the key its website made as Read Only for this bucket.
WEBSITE_KEY = ['listBuckets', 'listFiles', 'readBucketEncryption', 'readBucketLifecycleRules', 'readBucketLogging',
               'readBucketNotifications', 'readBucketReplications', 'readBuckets', 'readFiles', 'shareFiles']
# Backblaze's application key capabilities that no Read Only key on one bucket has.
FURTHER_RIGHTS = ['listAllBucketNames', 'listKeys', 'readBucketRetentions', 'readFileLegalHolds',
                  'readFileRetentions', 'bypassGovernance', 'deleteBuckets', 'deleteFiles', 'deleteKeys',
                  'writeBuckets', 'writeBucketEncryption', 'writeBucketLifecycleRules', 'writeBucketLogging',
                  'writeBucketNotifications', 'writeBucketReplications', 'writeBucketRetentions', 'writeFiles',
                  'writeFileLegalHolds', 'writeFileRetentions', 'writeKeys']
SECRET = 'K004standInStandInStandInSta01'
TOKEN = '4_0089ce10183189_standInToken'
# The kept values the job is handed, under the names its entry gives them.
KEPT = json.loads((BIN / 'home-ops-jobs.json').read_text())['truenas:b2-read']['kept']
VALUES = dict(zip(KEPT, ('00089ce101831890000000012', SECRET)))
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
# A file that each night's sync replaces, by its last two uploads: 09:00:14.250 UTC on each day.
INFO = 'tm-mba-13/mba-13.sparsebundle/Info.plist'
TONIGHT, LAST_NIGHT = NIGHT - DAY + 14_250, NIGHT - 2 * DAY + 14_250
REPLACED = [version(INFO, 'tonight', TONIGHT), version(INFO, 'last night', LAST_NIGHT)]
# rclone 1.76.0, as far as the job uses it: copies the newest upload at the time it is given, nothing when an
# unfinished one is newer then, and records how it was called.
RCLONE = """#!%s -I
import datetime, json, os, pathlib, sys
here = pathlib.Path(__file__).parent
bucket = json.loads((here / 'bucket.json').read_text())
(here / 'called.json').write_text(json.dumps({'argv': sys.argv[1:], 'env': dict(os.environ)}))
if bucket['exit'] is not None:
    sys.exit(bucket['exit'])
*options, copy, source, folder = sys.argv[1:]
assert copy == 'copy'
moment = dict(zip(options[::2], options[1::2]))['--b2-version-at']
moment = datetime.datetime.strptime(moment + '+0000', '%%Y-%%m-%%dT%%H:%%M:%%SZ%%z').timestamp() * 1000
name = source.removeprefix('b2:' + bucket['name'] + '/')
then = [one for one in bucket['versions'] if one['fileName'] == name and one['uploadTimestamp'] <= moment]
if then and then[0]['action'] == 'upload':
    pathlib.Path(folder, name.rsplit('/', 1)[-1]).write_text(bucket['served'] or then[0]['content'])
""" % sys.executable


class World:
    """Backblaze, as far as the job uses it. `versions` are ordered as Backblaze lists them: by name, then newest
    first."""

    def __init__(self, versions=()):
        self.versions = list(versions)
        self.by_id = {v['fileId']: v for v in self.versions}
        self.capabilities = READ_ONLY
        self.expires = NIGHT + 13 * DAY
        self.scope, self.prefix = [{'id': BUCKET_ID, 'name': BUCKET}], None
        self.calls = []
        # Returned for a download in place of the stored bytes.
        self.served = None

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
            return {'accountId': '89ce10183189', 'authorizationToken': TOKEN,
                    'applicationKeyExpirationTimestamp': self.expires, 'apiInfo': {'storageApi': {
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
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        # The job's HOME, and the only folder on its PATH.
        self.home, self.programs = Path(folder.name, 'home'), Path(folder.name, 'bin')
        self.home.mkdir()
        self.programs.mkdir()

    def run_job(self, world, request):
        """The job's output, and why it failed if it did."""
        printed, failure = io.StringIO(), None
        with mock.patch.object(module.urllib.request, 'urlopen', world.urlopen), \
                mock.patch.object(module.time, 'time', return_value=NIGHT / 1000), \
                mock.patch.dict(module.os.environ, {**VALUES, 'HOME_OPS_B2_REQUEST': request, 'HOME': str(self.home),
                                                     'PATH': str(self.programs)}), \
                contextlib.redirect_stdout(printed):
            try:
                module.main()
            except SystemExit as stopped:
                failure = stopped.code
        output = printed.getvalue()
        for secret in (SECRET, TOKEN):
            self.assertNotIn(secret, output + str(failure))
        return output, failure

    def restore(self, world, exits=None):
        """The restore's output, why it failed if it did, and how it called rclone, if it did. With `exits`, rclone
        restores nothing and exits so."""
        (self.programs / 'rclone').write_text(RCLONE)
        (self.programs / 'rclone').chmod(0o755)
        (self.programs / 'bucket.json').write_text(json.dumps(
            {'name': BUCKET, 'versions': world.versions, 'served': world.served, 'exit': exits}))
        output, failure = self.run_job(world, 'restore')
        # "keeps nothing"
        self.assertEqual(list(self.home.iterdir()), [])
        called = self.programs / 'called.json'
        return output, failure, json.loads(called.read_text()) if called.exists() else None

    def rows(self, output):
        # As `sed -n 's/^gz://p' | base64 -d | gunzip` reads the saved output.
        encoded = ''.join(line[3:] for line in output.splitlines() if line.startswith('gz:'))
        return [line.split('\t') for line in gzip.decompress(base64.b64decode(encoded)).decode().splitlines()]

    def test_reads_the_lifecycle_rule(self):
        output, failure = self.run_job(World(), 'rule')
        self.assertIsNone(failure)
        self.assertIn('lifecycleRules: %s' % json.dumps(RULES), output)
        self.assertIn('key capabilities: listBuckets, listFiles, readFiles\n', output)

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

    def test_lists_the_counted_trials_folder(self):
        pack = version('counted/gaming-pc-trial/data/ab/pack', 'pack', NIGHT)
        output, failure = self.run_job(World([pack]), 'list:counted/gaming-pc-trial')
        self.assertIsNone(failure)
        self.assertEqual([row[0] for row in self.rows(output)], [pack['fileName']])

    def test_downloads_nothing_from_the_counted_trial(self):
        pack = version('counted/gaming-pc-trial/data/ab/pack', 'pack', NIGHT)
        world = World([pack])
        _, failure = self.run_job(world, 'download:' + pack['fileId'])
        self.assertIn('none of the sync folders', failure)
        self.assertNotIn('b2_download_file_by_id', world.calls)

    def test_compares_a_current_files_download_with_its_listed_sha1(self):
        output, failure = self.run_job(World([CURRENT, OLDER]), 'download:' + CURRENT['fileId'])
        self.assertIsNone(failure)
        self.assertIn('downloaded SHA-1: %s\nmatch: yes\nthis version is the current one' % sha1('new'), output)

    def test_downloads_a_home_assistant_dump_of_the_size_the_bucket_holds(self):
        # The read checks one file of every sync folder. 573307099 bytes was the smallest current file of this one.
        dump = {**version('backup-home-assistant/home-assistant.dump', 'dump', NIGHT), 'contentLength': 573307099}
        output, failure = self.run_job(World([dump]), 'download:' + dump['fileId'])
        self.assertIsNone(failure)
        self.assertIn('match: yes', output)

    def test_starts_no_download_of_a_file_over_1_gb(self):
        # The download's approved cost is at most 1 GB.
        dump = {**version('backup-home-assistant/home-assistant.dump', 'dump', NIGHT), 'contentLength': 1000000001}
        world = World([dump])
        output, failure = self.run_job(world, 'download:' + dump['fileId'])
        self.assertIn('choose a smaller one', failure)
        self.assertNotIn('b2_download_file_by_id', world.calls)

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

    def test_reads_with_the_key_the_website_made(self):
        world = World()
        world.capabilities = WEBSITE_KEY
        output, failure = self.run_job(world, 'rule')
        self.assertIsNone(failure)
        self.assertIn('lifecycleRules: ', output)

    def test_uses_only_a_key_that_ends_within_14_days(self):
        # A minute ahead of this computer's clock is the clock's doing; a key made to last longer is not.
        for expires, used in ((None, False), (NIGHT - 1000, False), (NIGHT, False), (NIGHT + 1000, True),
                              (NIGHT + 14 * DAY + 60_000, True), (NIGHT + 15 * DAY, False),
                              (NIGHT + 1000 * DAY, False)):
            with self.subTest(expires=expires):
                world = World()
                world.expires = expires
                _, failure = self.run_job(world, 'rule')
                self.assertEqual(failure is None, used, failure)
                if not used:
                    self.assertIn('does not end within 14 days', failure)
                    self.assertEqual(world.calls, ['b2_authorize_account'])

    def test_signs_in_only_a_key_that_reads_this_bucket_alone(self):
        # The rule, for every case below: a key is used only if it may list buckets, list files and read files, holds
        # no right beyond those of a Read Only key on one bucket, and is limited to this bucket alone, with no name
        # prefix.
        reads = ['listBuckets', 'listFiles', 'readFiles']
        # What a Read Only key on one bucket also holds.
        further = ['readBuckets', 'readBucketEncryption', 'readBucketLifecycleRules', 'readBucketLogging',
                   'readBucketNotifications', 'readBucketReplications', 'shareFiles']
        own, other = {'id': BUCKET_ID, 'name': BUCKET}, {'id': '1' * 24, 'name': 'smith-simms-family-pbs'}
        scopes = [None, [], [own], [other], [own, other]]
        held = [list(some) for size in range(len(reads) + 1) for some in itertools.combinations(reads, size)]
        for rights, extra, buckets, prefix in itertools.product(held, [None, *further, *FURTHER_RIGHTS], scopes, (None, 'license-db/')):
            world = World()
            world.capabilities = rights + ([extra] if extra else [])
            world.scope, world.prefix = buckets, prefix
            with mock.patch.object(module.urllib.request, 'urlopen', world.urlopen), \
                    mock.patch.object(module.time, 'time', return_value=NIGHT / 1000):
                try:
                    module.Bucket('id', SECRET)
                    used = True
                except module.Refused:
                    used = False
            self.assertEqual(used, rights == reads and extra not in FURTHER_RIGHTS and buckets == [own] and prefix is None,
                             (world.capabilities, buckets, prefix))

    def test_restores_a_replaced_version_as_of_the_last_second_it_was_the_current_one(self):
        output, failure, called = self.restore(World(REPLACED))
        self.assertIsNone(failure)
        # The plan's adverse case: the replacing upload, by its exact time and its different content, and the time asked.
        self.assertIn('replaced: 2026-11-30T09:00:14.250Z\nrestored as of: 2026-11-30T09:00:14Z\n', output)
        self.assertIn('  2026-11-30T09:00:14.250Z upload %s\n  2026-11-29T09:00:14.250Z upload %s\n'
                      % (sha1('tonight'), sha1('last night')), output)
        self.assertIn('current SHA-1:  %s (differs)\nrestored SHA-1: %s\nmatch: yes\n'
                      % (sha1('tonight'), sha1('last night')), output)
        # "one small older version": rclone gets one attempt, opens no file over this one's 10 bytes, and copies nothing
        # from under the name when it does not find the file.
        self.assertEqual(called['argv'][:-1],
                         ['--b2-version-at', '2026-11-30T09:00:14Z', '--exclude', '**', '--max-transfer', '11B',
                          '--cutoff-mode', 'cautious', '--retries', '1', '--low-level-retries', '1',
                          'copy', 'b2:%s/%s' % (BUCKET, INFO)])
        # The remote gets the kept key without a command line or a settings file that holds it.
        self.assertNotIn(SECRET, ' '.join(called['argv']))
        self.assertEqual({name: value for name, value in called['env'].items() if name.startswith('RCLONE_')},
                         {'RCLONE_CONFIG': '/dev/null', 'RCLONE_CONFIG_B2_TYPE': 'b2',
                          'RCLONE_CONFIG_B2_ACCOUNT': VALUES[KEPT[0]], 'RCLONE_CONFIG_B2_KEY': SECRET})

    def test_looks_for_the_version_to_restore_past_a_full_page_and_an_unchanged_folder(self):
        unchanged = [version('tm-mbp-14/a/%04x' % i, 'band %d' % i, NIGHT) for i in range(module.PAGE)]
        later = [version('tm-mbp-14/b', 'tonight', TONIGHT), version('tm-mbp-14/b', 'last night', LAST_NIGHT)]
        output, failure, _ = self.restore(World([version(INFO, 'tonight', TONIGHT), *unchanged, *later]))
        self.assertIsNone(failure)
        self.assertIn('file: tm-mbp-14/b\n', output)

    def test_finds_the_one_replaced_file_among_names_that_start_the_same(self):
        names = (INFO, INFO + '-old', INFO + '/x')
        for replaced in names:
            with self.subTest(replaced=replaced):
                output, failure, _ = self.restore(World(
                    [version(name, content, at) for name in names
                     for content, at in (('tonight', TONIGHT), ('last night', LAST_NIGHT))
                     if name == replaced or at == TONIGHT]))
                self.assertIsNone(failure)
                self.assertIn('file: %s\n' % replaced, output)

    def test_fails_when_the_restore_is_not_the_older_version(self):
        other = World(REPLACED)
        other.served = 'tonight'
        # rclone exits 0 when it finds no version from before the time.
        for reason, world, exits in (('is not the listed one', other, None),
                                     ('did not restore the file: exit 1', World(REPLACED), 1),
                                     ('did not restore the file: exit 0', World(REPLACED), 0),
                                     ('was replaced in the last 3 days', World(REPLACED[:1]), None)):
            with self.subTest(reason=reason):
                output, failure, _ = self.restore(world, exits)
                self.assertIn(reason, failure)
                self.assertNotIn('match: yes', output)

    def test_picks_only_a_version_whose_restore_proves_something(self):
        # The rule, for every history below: at the time named, the version picked is the newest row, unfinished uploads
        # counted, because rclone looks no further than that row. An upload replaced it less than 3 days before, it is
        # small and not empty, and it has a listed SHA-1 that no other version of the file has. The current version is
        # an upload with a listed SHA-1. When a version of the history is so, one is picked.
        # Histories: each of one to four versions of a file, at eight times around the 3-day limit and the edges of a
        # second, where a version is one of two contents, empty, too large, without a SHA-1, a hide marker or unfinished.
        uploads, listed = ('a', 'b', 'empty', 'large', 'none'), ('a', 'b', 'empty', 'large')
        times = [NIGHT - 3 * DAY - 5000, NIGHT - 3 * DAY, NIGHT - 3 * DAY + 1, NIGHT - DAY - 1, NIGHT - DAY,
                 NIGHT - DAY + 1, NIGHT - DAY + 1000, NIGHT - 1]
        kinds = {'a': {}, 'b': {}, 'empty': {'contentLength': 0}, 'large': {'contentLength': module.RESTORE_LIMIT + 1},
                 'none': {'contentSha1': 'none'}, 'hide': None, 'start': None}
        made = {(kind, at): {**version(INFO, kind, at, kind if more is None else 'upload'), **(more or {})}
                for kind, more in kinds.items() for at in times}
        before, after = version(INFO[:-1], 'a', NIGHT - DAY), version(INFO + 'x', 'b', NIGHT - 2 * DAY)
        tried = 0
        with mock.patch.object(module.time, 'time', return_value=NIGHT / 1000):
            for size in range(1, 5):
                for when in itertools.combinations(reversed(times), size):
                    # Every whole second at which one of them can be the newest.
                    seconds = {at // 1000 * 1000 + more for at in when for more in (-1000, 0, 1000)}
                    for which in itertools.product(kinds, repeat=size):
                        history = [made[one] for one in zip(which, when)]
                        done = [(kind, at) for kind, at in zip(which, when) if kind != 'start']
                        right = {}
                        for second in seconds:
                            until = [one for one in zip(which, when) if one[1] <= second]
                            since = [one for one in done if one[1] > second]
                            if (until and since and until[0][0] in ('a', 'b') and since[-1][0] in uploads
                                    and since[-1][1] > NIGHT - 3 * DAY and done[0][0] in listed
                                    and [kind for kind, _ in done].count(until[0][0]) == 1):
                                right.setdefault(until[0], set()).add(second)
                        found = module.replaced_lately([before, *history, after])
                        tried += 1
                        if not right:
                            self.assertIsNone(found, history)
                            continue
                        self.assertIsNotNone(found, history)
                        older, newer, known, moment = found
                        picked = next(one for one in done if made[one] is older)
                        self.assertIn(picked, right, history)
                        self.assertIs(newer, made[done[done.index(picked) - 1]], history)
                        self.assertEqual(known, [made[one] for one in done], history)
                        self.assertEqual(moment, max(right[picked]), history)
        self.assertEqual(tried, 8 * 7 + 28 * 7**2 + 56 * 7**3 + 70 * 7**4)

    def test_starts_no_rclone_with_a_key_that_can_do_more_than_read(self):
        for right in FURTHER_RIGHTS:
            with self.subTest(right=right):
                world = World(REPLACED)
                world.capabilities = [*WEBSITE_KEY, right]
                _, failure, called = self.restore(world)
                self.assertIn('Nothing was read', failure)
                self.assertIsNone(called)

    def test_refuses_another_request_before_signing_in(self):
        for request in ('', 'delete:4_z0', 'list:license-db', 'rule:all', 'restore:all', 'list:gaming-pc:a:b'):
            with self.subTest(request=request):
                world = World()
                _, failure = self.run_job(world, request)
                self.assertIn('HOME_OPS_B2_REQUEST is', failure)
                self.assertEqual(world.calls, [])


if __name__ == '__main__':
    unittest.main()
