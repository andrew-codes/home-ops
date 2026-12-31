#!/usr/bin/python3
"""Stand-in 1Password: the item commands the setup command uses, over a JSON file. It records every call."""
import json
import os
import subprocess
import sys
import tempfile
import uuid

STATE = '/tmp/vault.json'
words = sys.argv[1:]
with open('/tmp/op.log', 'a') as log:
    log.write(json.dumps({'argv': words, 'token': 'OP_SERVICE_ACCOUNT_TOKEN' in os.environ}) + '\n')
with open(STATE) as handle:
    state = json.load(handle)
# What the job launcher puts before a command, and the vault id it then names.
if words[:2] == ['--cache=false', '--config']:
    words = words[3:]
IDS = {'vhomeops': 'home-ops', 'vagents': 'agents'}


def option(name):
    value = words[words.index(name) + 1]
    return IDS.get(value, value)


def save():
    with open(STATE, 'w') as handle:
        json.dump(state, handle, indent=1)


def find(vault, wanted):
    found = [item for item in state[vault] if wanted in (item['id'], item['title'])]
    if len(found) != 1:
        sys.exit(f'[ERROR] "{wanted}" isn\'t an item in the "{vault}" vault')
    return found[0]


def assign(item, assignment):
    name, value = assignment.split('=', 1)
    name = name.split('[')[0]
    item['fields'] = [field for field in item['fields'] if field['label'] != name]
    item['fields'].append({'id': name, 'label': name, 'type': 'STRING', 'value': value})


def add(vault, title, category, fields):
    # 1Password never gives an id twice, also after an item is removed.
    item = {'id': uuid.uuid4().hex, 'title': title, 'category': category, 'fields': fields}
    state[vault].append(item)
    return item


if words[:2] == ['vault', 'get']:
    print('{}')
elif words[:2] == ['vault', 'list']:
    print(json.dumps([{'id': key, 'name': name} for key, name in IDS.items()]))
elif words[:1] == ['read']:
    vault, title, field = words[-1][len('op://'):].split('?')[0].split('/')
    values = [f['value'] for f in find(IDS.get(vault, vault), title)['fields'] if field in (f['id'], f['label'])]
    if not values:
        sys.exit(f"[ERROR] could not read secret: item '{vault}/{title}' does not have a field '{field}'")
    sys.stdout.write(values[0] if '--no-newline' in words or values[0].endswith('\n') else values[0] + '\n')
elif words[:2] == ['item', 'list']:
    print(json.dumps([{key: item[key] for key in ('id', 'title', 'category')} for item in state[option('--vault')]]))
elif words[:2] == ['item', 'get']:
    # An item of the Private vault holds Andrew's private keys, so only single fields of it may be read.
    if option('--vault') == 'Private':
        sys.exit('[ERROR] the stand-in refuses to hand out a whole Private item')
    print(json.dumps(find(option('--vault'), words[2])))
elif words[:2] == ['item', 'edit']:
    item = find(option('--vault'), words[2])
    # The real CLI's own refusal of this category.
    if item['category'] == 'SSH_KEY':
        sys.exit('SSH Key item editing in the CLI is not yet supported.')
    for word in words[3:]:
        if '[text]=' in word:
            assign(item, word)
    save()
    print(json.dumps(item))
elif words[:2] == ['item', 'create'] and words[-1] == '-':
    template = json.load(sys.stdin)
    fields = [{'id': field['label'], **field} for field in template['fields']]
    add(option('--vault'), template['title'], template['category'], fields)
    save()
elif words[:2] == ['item', 'create']:
    with tempfile.TemporaryDirectory() as folder:
        path = f'{folder}/key'
        subprocess.run(['/usr/bin/ssh-keygen', '-q', '-t', option('--ssh-generate-key'), '-N', '', '-C', '', '-f', path],
                       check=True)
        with open(path) as private, open(f'{path}.pub') as public:
            fields = [{'id': 'public_key', 'label': 'public key', 'type': 'STRING', 'value': public.read().strip()},
                      {'id': 'private_key', 'label': 'private key', 'type': 'SSHKEY', 'value': private.read()}]
    item = add(option('--vault'), option('--title'), 'SSH_KEY', fields)
    for word in words:
        if '[text]=' in word:
            assign(item, word)
    save()
    print(json.dumps(item))
else:
    sys.exit(f'[ERROR] the stand-in has no command {words}')
