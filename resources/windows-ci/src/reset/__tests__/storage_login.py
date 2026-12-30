"""Prints the shell script set-up-firstmate-keys runs on k8s-main for the storage check's login:
`prepare`, or `authorize <line>`."""
import base64
import importlib.machinery
import importlib.util
import sys
from pathlib import Path

BIN = Path(__file__).resolve().parents[5] / 'scripts/bin'
loader = importlib.machinery.SourceFileLoader('set_up', str(BIN / 'set-up-firstmate-keys'))
set_up = importlib.util.module_from_spec(importlib.util.spec_from_loader('set_up', loader))
sys.dont_write_bytecode = True
loader.exec_module(set_up)
entry = next(one for one in set_up.MACHINES if one['name'] == 'k8s-main-storage')
account = entry['accounts'][0]
if sys.argv[1] == 'prepare':
    values = {'account': account, 'target': set_up.STORAGE_AGENT,
              'agent': base64.b64encode(set_up.storage_agent().encode()).decode()}
    name = entry['prepare']
else:
    source, public = sys.argv[2:]
    line = f'restrict,from="{source}",command="{entry["command"]}" {public} {set_up.MARKER}{entry["name"]}'
    values = {'account': account, 'line': line, 'marker': set_up.MARKER + entry['name']}
    name = 'authorize.sh'
sys.stdout.write(set_up.assignments('unix', values) + (BIN / 'firstmate-keys' / name).read_text())
