#!/usr/bin/python3 -I
"""Reads the TrueNAS Backblaze bucket with a read-only key kept in Infinitary Secrets, to check the backups. Run by
the jobs `truenas:b2-read` and `truenas:b2-restore` of scripts/bin/with-home-ops-secrets, so it has no mode that
writes or deletes and prints no key. HOME_OPS_B2_REQUEST is one of

  rule                     the bucket's lifecycle rules
  list:<folder>            every version in one folder, first part
  list:<folder>:<cursor>   the next part, as the `more:` line of the one before names it
  download:<file id>       downloads this version, keeps none of it, and compares its SHA-1 with the listed one
  restore                  restores one small older version with rclone, as of a time when it was the current one, keeps
                           none of it, and compares its SHA-1 with the listed one
"""

import base64
import gzip
import hashlib
import itertools
import json
import os
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime, timezone
from pathlib import Path

BUCKET = 'smith-simms-family-truenas'
# The job's entry names these; the launcher hands them over.
KEY_ID = 'HOME_OPS_KEPT_B2_KEY_ID'
KEY = 'HOME_OPS_KEPT_B2_KEY'
# The folders of the five cloud sync tasks.
FOLDERS = ('backup-home-assistant', 'gaming-pc', 'tank-replicas', 'tm-mba-13', 'tm-mbp-14')
# The counted backup trial's folder, whose versions are listed and never downloaded.
LIST_ONLY = ('counted/gaming-pc-trial',)
# The rights the modes need, and the further ones Backblaze's website gives a Read Only key on one bucket. A key with
# any other right is not used: listAllBucketNames and listKeys reach past the bucket even on such a key.
NEEDED = {'listBuckets', 'listFiles', 'readFiles'}
ALLOWED = NEEDED | {'readBuckets', 'readBucketEncryption', 'readBucketLifecycleRules', 'readBucketLogging',
                    'readBucketNotifications', 'readBucketReplications', 'shareFiles'}
# The key is temporary: Backblaze ends it at most this long after it is made. The slack is for this computer's clock.
LIFETIME = 14 * 24 * 60 * 60
CLOCK_SLACK = 5 * 60
AUTHORIZE = 'https://api.backblazeb2.com/b2api/v4/b2_authorize_account'
# A job's saved output is cut to its last 4 MiB, and base64 adds a third.
PART_BYTES = 2 * 1024 * 1024
PAGE = 5000
# A file to compare, not a restore. Above the Home Assistant database dumps, the smallest files of their folder and
# over 500 MB each.
DOWNLOAD_LIMIT = 1000 * 1000 * 1000
# `restore` looks here alone: each night's sync replaces small files that describe the Mac's disk image, and they are
# listed before its content.
RESTORE_FOLDERS = ('tm-mba-13', 'tm-mbp-14')
RESTORE_LIMIT = 1000 * 1000
# The bucket keeps every version at least this long after it was replaced.
KEPT_FOR = 3 * 24 * 60 * 60 * 1000


class Refused(Exception):
    """Why nothing more is read. It holds no key or token."""


def open_url(url, authorization, body=None):
    headers = {'Authorization': authorization}
    if body is not None:
        headers['Content-Type'] = 'application/json'
    request = urllib.request.Request(url, data=None if body is None else json.dumps(body).encode(), headers=headers)
    try:
        return urllib.request.urlopen(request, timeout=60)
    except urllib.error.HTTPError as error:
        try:
            code = json.load(error).get('code')
        except ValueError:
            code = None
        raise Refused('Backblaze refused %s: %s %s'
                      % (urllib.parse.urlsplit(url).path.rsplit('/', 1)[-1], error.code, code)) from None


class Bucket:
    """The bucket, signed in with a key that was found to only read it."""

    def __init__(self, key_id, key):
        basic = base64.b64encode(('%s:%s' % (key_id, key)).encode()).decode()
        with open_url(AUTHORIZE, 'Basic ' + basic) as response:
            account = json.load(response)
        storage = account['apiInfo']['storageApi']
        allowed = storage['allowed']
        buckets = allowed['buckets'] or []
        rights = set(allowed['capabilities'])
        if (not NEEDED <= rights <= ALLOWED or allowed['namePrefix'] is not None
                or [one['name'] for one in buckets] != [BUCKET]):
            raise Refused('Nothing was read: the kept key is not read-only for %s alone' % BUCKET)
        expires = account.get('applicationKeyExpirationTimestamp')
        if expires is None or not 0 < expires / 1000 - time.time() <= LIFETIME + CLOCK_SLACK:
            raise Refused('Nothing was read: the kept key does not end within 14 days')
        self.capabilities = sorted(rights)
        self.account_id, self.token = account['accountId'], account['authorizationToken']
        self.api_url, self.download_url = storage['apiUrl'], storage['downloadUrl']
        self.id = buckets[0]['id']

    def call(self, name, **body):
        with open_url('%s/b2api/v4/%s' % (self.api_url, name), self.token, body) as response:
            return json.load(response)

    def download(self, file_id):
        query = urllib.parse.urlencode({'fileId': file_id})
        return open_url('%s/b2api/v4/b2_download_file_by_id?%s' % (self.download_url, query), self.token)


def listed_sha1(version):
    """A large file has its SHA-1 only where the uploader put it."""
    listed = version.get('contentSha1')
    if not listed or listed == 'none':
        listed = (version.get('fileInfo') or {}).get('large_file_sha1')
    return listed.removeprefix('unverified:') if listed else None


def utc(milliseconds):
    return datetime.fromtimestamp(milliseconds // 1000, timezone.utc).strftime('%Y-%m-%dT%H:%M:%SZ')


def time_of(version):
    return utc(version['uploadTimestamp'])


def exact_time_of(version):
    return '%s.%03dZ' % (time_of(version)[:-1], version['uploadTimestamp'] % 1000)


def folder_of(name):
    for folder in FOLDERS:
        if name.startswith(folder + '/'):
            return folder
    raise Refused('%s is in none of the sync folders' % name)


def print_rule(bucket):
    [found] = bucket.call('b2_list_buckets', accountId=bucket.account_id, bucketName=BUCKET)['buckets']
    print('bucket: %s' % BUCKET)
    print('key capabilities: %s' % ', '.join(bucket.capabilities))
    print('lifecycleRules: %s' % json.dumps(found['lifecycleRules']))


def cursor_of(page):
    """Backblaze's nextFileName and nextFileId, as one request word. Neither need name an existing version, so both
    are passed back as they came."""
    both = json.dumps([page['nextFileName'], page['nextFileId']], ensure_ascii=False, separators=(',', ':'))
    return base64.urlsafe_b64encode(both.encode()).decode().rstrip('=')


def start_of(cursor):
    try:
        name, file_id = json.loads(base64.urlsafe_b64decode(cursor + '=' * (-len(cursor) % 4)))
    except (ValueError, TypeError):
        raise Refused('The cursor is not one a `more:` line printed') from None
    return {'startFileName': name, **({'startFileId': file_id} if file_id else {})}


def print_list(bucket, folder, cursor):
    """The versions of one folder, as gzipped tab-separated lines in base64. A name's versions come newest first; its
    first line that is not an unfinished upload (start) says whether it is current (upload) or hidden (hide)."""
    start = start_of(cursor) if cursor else {}
    packed, count, size, more = b'', 0, PAGE, None
    while True:
        page = bucket.call('b2_list_file_versions', bucketId=bucket.id, prefix=folder + '/', maxFileCount=size,
                           **start)
        rows = ''.join('\t'.join((v['fileName'], v['action'], str(v['contentLength']), time_of(v),
                                  listed_sha1(v) or '-', v['fileId'])) + '\n' for v in page['files'])
        # Each page is its own gzip member; gunzip reads them as one.
        member = gzip.compress(rows.encode())
        if len(packed) + len(member) > PART_BYTES:
            # This page waits for the next part, unless it is too big to be any part: then ask for less of it.
            if packed:
                break
            size //= 2
            continue
        packed += member
        count += len(page['files'])
        if not page['nextFileName']:
            more = None
            break
        more = cursor_of(page)
        start = start_of(more)
    print('folder: %s' % folder)
    print('versions in this part: %d' % count)
    print('more: list:%s:%s' % (folder, more) if more else 'complete: the last part')
    print('columns: name, action, bytes, uploaded, sha1, file id')
    encoded = base64.b64encode(packed).decode()
    for at in range(0, len(encoded), 200):
        print('gz:' + encoded[at:at + 200])


def print_download(bucket, file_id):
    version = bucket.call('b2_get_file_info', fileId=file_id)
    name = version['fileName']
    folder_of(name)
    listed = listed_sha1(version)
    if version['action'] != 'upload' or not listed:
        raise Refused('This version is no file with a listed SHA-1')
    if version['contentLength'] > DOWNLOAD_LIMIT:
        raise Refused('This version is over %d bytes; choose a smaller one' % DOWNLOAD_LIMIT)
    # Lists only what is visible: no hidden file and no unfinished upload. Other names can start with this one.
    files = bucket.call('b2_list_file_names', bucketId=bucket.id, prefix=name, startFileName=name,
                        maxFileCount=1)['files']
    current = files[0] if files and files[0]['fileName'] == name else None

    digest = hashlib.sha1()
    with bucket.download(file_id) as response:
        for chunk in iter(lambda: response.read(1024 * 1024), b''):
            digest.update(chunk)
    downloaded = digest.hexdigest()

    print('file: %s' % name)
    print('version: %s, %d bytes, %s' % (time_of(version), version['contentLength'], file_id))
    print('listed SHA-1:     %s' % listed)
    print('downloaded SHA-1: %s' % downloaded)
    print('match: %s' % ('yes' if downloaded == listed else 'NO'))
    if current and current['fileId'] == file_id:
        print('this version is the current one')
    elif current:
        sha1 = listed_sha1(current)
        print('older version; current SHA-1: %s (%s)'
              % (sha1 or 'not listed', 'same content' if sha1 == downloaded else 'differs'))
    else:
        print('older version; the file is now hidden, so none is current')
    if downloaded != listed:
        raise Refused('The downloaded SHA-1 is not the listed one')


def versions_in(bucket, folder):
    start = {}
    while True:
        page = bucket.call('b2_list_file_versions', bucketId=bucket.id, prefix=folder + '/', maxFileCount=PAGE, **start)
        yield from page['files']
        if not page['nextFileName']:
            return
        start = start_of(cursor_of(page))


def replaced_lately(versions):
    """A small version that an upload replaced in the last 3 days, that upload, every version of the file, and the last
    whole second, in milliseconds, at which rclone finds the older one. No other version of the file has its content,
    the current one included, so a restore of another one cannot pass for it. Nothing when there is none."""
    for _, same_name in itertools.groupby(versions, key=lambda version: version['fileName']):
        # Newest first, as Backblaze lists them. An unfinished upload (start) replaces nothing.
        rows = list(same_name)
        known = [row for row in rows if row['action'] in ('upload', 'hide')]
        contents = [listed_sha1(version) for version in known]
        for newer, older in zip(known, known[1:]):
            # rclone takes the first row that is not later than its time, and fails when that one is unfinished.
            moment = (rows[rows.index(older) - 1]['uploadTimestamp'] - 1) // 1000 * 1000
            if (older['action'] == newer['action'] == 'upload' and 0 < older['contentLength'] <= RESTORE_LIMIT
                    and contents[0] and listed_sha1(older) and contents.count(listed_sha1(older)) == 1
                    and next((row for row in rows if row['uploadTimestamp'] <= moment), None) is older
                    and time.time() * 1000 - newer['uploadTimestamp'] < KEPT_FOR):
                return older, newer, known, moment
    return None


def print_restore(bucket):
    for folder in RESTORE_FOLDERS:
        found = replaced_lately(versions_in(bucket, folder))
        if found:
            break
    else:
        raise Refused('No small version in %s was replaced in the last 3 days' % ' or '.join(RESTORE_FOLDERS))
    version, newer, known, moment = found
    name, listed = version['fileName'], listed_sha1(version)
    print('key capabilities: %s' % ', '.join(bucket.capabilities))
    print('file: %s' % name)
    print('listed versions:')
    for one in known:
        print('  %s %s %s' % (exact_time_of(one), one['action'], listed_sha1(one) or '-'))
    print('version: %s, %d bytes, %s' % (exact_time_of(version), version['contentLength'], version['fileId']))
    print('replaced: %s' % exact_time_of(newer))
    print('restored as of: %s' % utc(moment), flush=True)

    # The same command a person restores a file with, so that the run proves it, held to one download of this file.
    # rclone copies all that is under a name it does not find as a file: the filter leaves none of that, and does not
    # reach a file that rclone finds. A cautious cutoff compares a file's size with the limit before it opens the file,
    # and refuses one that reaches the limit, so the limit is a byte more than this version.
    # The remote `b2` is in the environment, because a command line can be read by other accounts.
    command = ['rclone', '--b2-version-at', utc(moment), '--exclude', '**',
               '--max-transfer', '%dB' % (version['contentLength'] + 1), '--cutoff-mode', 'cautious',
               '--retries', '1', '--low-level-retries', '1', 'copy', 'b2:%s/%s' % (BUCKET, name)]
    remote = {'RCLONE_CONFIG': os.devnull, 'RCLONE_CONFIG_B2_TYPE': 'b2',
              'RCLONE_CONFIG_B2_ACCOUNT': os.environ[KEY_ID], 'RCLONE_CONFIG_B2_KEY': os.environ[KEY]}
    # The job's own HOME, which the launcher removes even after a run that was killed.
    with tempfile.TemporaryDirectory(dir=os.environ['HOME']) as folder:
        copied = subprocess.run([*command, folder], env={**os.environ, **remote})
        file = Path(folder, name.rsplit('/', 1)[-1])
        if copied.returncode or not file.is_file():
            raise Refused('rclone did not restore the file: exit %d' % copied.returncode)
        restored = hashlib.sha1(file.read_bytes()).hexdigest()

    print('listed SHA-1:   %s' % listed)
    print('current SHA-1:  %s (differs)' % listed_sha1(known[0]))
    print('restored SHA-1: %s' % restored)
    print('match: %s' % ('yes' if restored == listed else 'NO'))
    if restored != listed:
        raise Refused('The restored SHA-1 is not the listed one')


def run(request):
    mode, *rest = request.split(':')
    if not (mode in ('rule', 'restore') and not rest
            or mode == 'list' and len(rest) in (1, 2) and rest[0] in FOLDERS + LIST_ONLY
            or mode == 'download' and len(rest) == 1 and rest[0]):
        raise Refused('HOME_OPS_B2_REQUEST is rule, restore, list:<folder>[:<cursor>] or download:<file id>; the '
                      'folders are ' + ', '.join(FOLDERS + LIST_ONLY))
    bucket = Bucket(os.environ[KEY_ID], os.environ[KEY])
    if mode == 'rule':
        print_rule(bucket)
    elif mode == 'restore':
        print_restore(bucket)
    elif mode == 'list':
        print_list(bucket, rest[0], rest[1] if len(rest) == 2 else None)
    else:
        print_download(bucket, rest[0])


def main():
    try:
        run(os.environ.get('HOME_OPS_B2_REQUEST', ''))
    except Refused as refused:
        sys.stdout.flush()
        sys.exit(str(refused))


if __name__ == '__main__':
    main()
