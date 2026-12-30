#!/usr/bin/python3 -I
"""The job pve-node-2:disk-sync (home-ops-jobs.md): whether the new drive fitted in pve-node-2 for VM disks completes
small synced writes fast enough for etcd, before the drive gets its storage and k8s-main moves there.

It signs in to pve-node-2 alone. It sends the reads of home-ops-pve-read.py that tell which drive is the new one, then
home-ops-disk-sync-node.py, which writes on that drive only while it is blank. The figures and the verdict stay on this
computer, since a job that changes something returns only its receipt. The job succeeds only on a pass."""
from importlib.util import module_from_spec, spec_from_file_location
import json
import math
import os
from pathlib import Path
import pwd
import re
import shlex
import subprocess
import sys
import tempfile
import time

BIN = Path(__file__).resolve().parent
PROGRAM = BIN / 'home-ops-disk-sync-node.py'


def load(path):
    """The module in a file whose name Python cannot import."""
    spec = spec_from_file_location(path.stem.replace('-', '_'), path)
    module = module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


READ, ON_NODE = load(BIN / 'home-ops-pve-read.py'), load(PROGRAM)

NODE = 'pve-node-2'
# How the fitted drive names its model, before its size. Linux numbers NVMe drives in the order it finds them, so a new
# drive can take the name that another one had.
MODEL = 'WD_BLACK SN850X '
# The account's home as the system records it: the job's HOME goes with the run.
STATE = Path(pwd.getpwuid(os.getuid()).pw_dir) / '.local/state/home-ops/disk-sync'
# Of each of the two parts, and of the whole test on the node. The rest is for the look whether the drive is blank and
# the last writes of a slow drive. This computer waits MARGIN longer, for the sign-in and the answer.
SECONDS, LIMIT, MARGIN = 60, 180, 15
# The test ends itself after this long without a sign of this job, which gives one every second.
SILENT = 15
# Near the most any guest of the node wrote over five minutes in the week before this was set, 61 MB/s.
LOAD_MIB_PER_SECOND = 64

# What stops the move, set before the drive was ever measured. In microseconds.
# etcd's guidance: 99 of 100 syncs of its log should take less than 10 ms (https://etcd.io/docs/v3.6/faq/, on
# etcd_disk_wal_fsync_duration_seconds).
SLOW = 10000
# The EtcdSlowFsync warning's threshold (deployments/base/alerting/vmrules.yaml), which only a stalled drive reaches.
# The warning looks at 99 of 100 syncs, which SLOW already holds far lower, so here no sync at all may take that long.
STALLED = 500000
# Of the load, in percent. With less, the second part does not show how the drive syncs beside that load.
LEAST_LOAD = 90


class Unproven(Exception):
    """The test has no result, so nothing shows that the drive is fast enough."""


def empty_nvme_drives(tree):
    """The path and number of each NVMe drive of an `lsblk` tree that has no partition and no volume on it."""
    return {one['path']: one['maj:min'] for one in tree
            if one['type'] == 'disk' and one['path'].startswith('/dev/nvme') and not one.get('children')}


def new_drive():
    """The path and number of the new drive, once it is certain that one drive alone can be it. Whether it is blank is
    for the program on the node, which looks while it holds the drive."""
    tree = json.loads(READ.answer(NODE, ['lsblk', '-J', '--tree', '-o', 'PATH,TYPE,MAJ:MIN']))['blockdevices']
    found = [one for one in empty_nvme_drives(tree).items()
             if str(READ.smartctl(NODE, '-i', '-H', '-A', one[0]).get('model_name')).startswith(MODEL)]
    if len(found) != 1:
        raise Unproven(f'{len(found) or "no"} empty {MODEL.strip()} drives were found in {NODE}, and there has to be one')
    return found[0]


def run_test(drive, number):
    """What the program on the node answered: its exit status and what it printed."""
    words = ['/usr/bin/python3', '-I', '-c', PROGRAM.read_text(), drive, number,
             *map(str, (SECONDS, LOAD_MIB_PER_SECOND, LIMIT, SILENT))]
    # The program ends when its stdin closes or stays silent. This process alone holds the writing end, so that happens
    # when the job ends in any way, also when it is killed and ssh is not. It holds the reading end too, so that a write
    # never fails because ssh has just ended.
    stdin, held = os.pipe()
    with subprocess.Popen([*READ.sign_in(NODE), ' '.join(shlex.quote(word) for word in words)], stdin=stdin,
                          stdout=subprocess.PIPE, stderr=subprocess.DEVNULL) as running:
        try:
            for _ in range(LIMIT + MARGIN):
                os.write(held, b'.')
                try:
                    printed, _ = running.communicate(timeout=1)
                    return running.returncode, printed
                except subprocess.TimeoutExpired:
                    pass
            raise Unproven('the test did not end in time')
        finally:
            running.kill()
            os.close(stdin)
            os.close(held)


def read_answer(status, printed):
    """The two lists of times and the bytes of load, when the answer holds exactly those."""
    try:
        answer = json.loads(printed)
    except ValueError:
        answer = None
    if not isinstance(answer, dict):
        raise Unproven('the test gave no readable answer')
    # Only a few plain words of the node's are repeated.
    if re.fullmatch(r'[A-Za-z0-9 ]{1,40}', str(answer.get('stopped', ''))):
        raise Unproven('the test stopped on the node: %s' % answer['stopped'])
    due, load = SECONDS * ON_NODE.SYNCS_PER_SECOND, SECONDS * LOAD_MIB_PER_SECOND * ON_NODE.MIB
    if (status != 0 or set(answer) != {'alone', 'loaded', 'load_bytes'} or type(answer['load_bytes']) is not int
            or answer['load_bytes'] not in range(0, load + 1, ON_NODE.MIB)
            or not all(isinstance(times, list) and len(times) <= due and all(type(one) is int and one > 0 for one in times)
                       for times in (answer['alone'], answer['loaded']))):
        raise Unproven('the test gave no readable answer')
    return answer


def shown(microseconds):
    return 'never' if microseconds == math.inf else '%.2f ms' % (microseconds / 1000)


def judge(answer):
    """The figures of the answer, and each reason it gives not to move etcd there."""
    due = SECONDS * ON_NODE.SYNCS_PER_SECOND
    figures, stops = [], []
    for name, times in (('alone', answer['alone']), ('beside the load', answer['loaded'])):
        # In the figures, a sync that was due and not made is one that never ended.
        ordered = sorted(times) + [math.inf] * (due - len(times))
        half, most, longest = ordered[(due + 1) // 2 - 1], ordered[(99 * due + 99) // 100 - 1], max(times, default=math.inf)
        figures.append(f'{name}: {len(times)} of {due} syncs made, half within {shown(half)}, '
                       f'99 of 100 within {shown(most)}, the longest {shown(longest)}')
        if len(times) < due:
            stops.append(f'{name}, not every sync was made: {len(times)} of {due}')
        # When too many syncs are missing to tell, only the line above says so: these two are always measured times.
        if SLOW <= most < math.inf:
            stops.append(f'{name}, 99 of 100 syncs must end in under {shown(SLOW)}, etcd\'s own guidance')
        if STALLED <= longest < math.inf:
            stops.append(f'{name}, a sync took {shown(longest)}, and EtcdSlowFsync warns at {shown(STALLED)}')
    written, wanted = answer['load_bytes'], SECONDS * LOAD_MIB_PER_SECOND * ON_NODE.MIB
    figures.append('load: %.1f of %d MiB a second' % (written / SECONDS / ON_NODE.MIB, LOAD_MIB_PER_SECOND))
    if written * 100 < wanted * LEAST_LOAD:
        stops.append(f'the drive took less than {LEAST_LOAD} percent of the load')
    return figures, stops


def test():
    """The lines to keep, and whether the drive passed."""
    try:
        figures, stops = judge(read_answer(*run_test(*new_drive())))
    except (KeyError, ValueError, OSError, Unproven, READ.Refused, READ.Unread, subprocess.TimeoutExpired) as error:
        # The other types' text can carry what a node or a tool said.
        why = str(error) if isinstance(error, (Unproven, READ.Refused, READ.Unread)) else type(error).__name__
        return [f'FAIL  do not move k8s-main: nothing shows that etcd can run on {NODE}. {why}'], False
    if stops:
        return figures + [f'FAIL  do not move k8s-main: {stop}' for stop in stops], False
    return figures + [f'PASS  the new {MODEL.strip()} of {NODE} was fast enough for etcd in these '
                      f'{2 * SECONDS} seconds'], True


def main():
    os.umask(0o077)
    STATE.mkdir(parents=True, exist_ok=True)
    # Made before the test, so that a result which cannot be kept stops the job before it writes on the node.
    kept, _ = tempfile.mkstemp(prefix=time.strftime('%Y%m%dT%H%M%SZ-', time.gmtime()), suffix='.txt', dir=STATE)
    with open(kept, 'w') as result:
        lines, passed = test()
        result.write('\n'.join(lines) + '\n')
    return 0 if passed else 1


if __name__ == '__main__':
    sys.exit(main())
