#!/usr/bin/python3
"""Stand-in zfs: `get` of one dataset's mount point, which only root reads here."""
import json
import os
import sys

if os.geteuid() != 0 or sys.argv[1:-1] != ['get', '-H', '-p', '-o', 'value', 'mountpoint']:
    sys.exit(f'the stand-in zfs has no {sys.argv[1:]} for this user')
with open('/etc/stand-in/midclt.json') as handle:
    datasets = {found['dataset'] for found in json.load(handle)['containers']}
if sys.argv[-1] not in datasets:
    sys.exit(f"cannot open '{sys.argv[-1]}': dataset does not exist")
pool, _, *rest = sys.argv[-1].split('/')
print('/'.join(['/mnt/.truenas_containers', pool, *rest]))
