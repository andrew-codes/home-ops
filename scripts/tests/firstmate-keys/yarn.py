#!/usr/bin/python3
"""Stand-in yarn for the router step: unifi:ci-verify passes only for the addresses the rule holds."""
import json
import os
import sys

words = sys.argv[1:]
addresses = sorted(filter(None, os.environ.get('CI_MACBOOK_IPS', '').split(',')))
with open('/tmp/yarn.log', 'a') as log:
    log.write(json.dumps({'argv': words, 'addresses': addresses, 'apply': os.environ.get('UNIFI_CI'),
                          'vault': os.environ.get('OP_VAULT'),
                          'fingerprint': os.environ.get('UNIFI_TLS_FINGERPRINT')}) + '\n')
if words[:1] == ['install']:
    sys.exit(0)
with open('/tmp/router.json') as handle:
    rule = json.load(handle)
if words[2] == 'unifi:ci-apply' and os.environ.get('UNIFI_CI') == 'apply':
    with open('/tmp/router.json', 'w') as handle:
        json.dump(addresses, handle)
    print('applied')
elif words[2] == 'unifi:ci-verify':
    print('PASS  the CI policies are in place' if rule == addresses else 'FAIL  the CI policies differ')
    sys.exit(0 if rule == addresses else 1)
else:
    sys.exit(f'the stand-in has no {words}')
