"""Prints the shell script set-up-firstmate-keys runs on k8s-main for the storage check's login:
`prepare <target> <stand-in>`, or `authorize <source> <public key>`. `prepare` installs the agent
with the fixture's own endpoint in place of the real target, so that no test dials that."""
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
    target, stand_in = (f"STORAGE_TARGET = '{value}'" for value in sys.argv[2:])
    agent = set_up.storage_agent()
    assert agent.count(target) == 1, 'the installed agent does not name the storage target'
    values = {'account': account, 'target': set_up.STORAGE_AGENT,
              'agent': base64.b64encode(agent.replace(target, stand_in).encode()).decode()}
    name = entry['prepare']
else:
    source, public = sys.argv[2:]
    line = set_up.login_line(entry['name'], entry, source, public)
    values = {'account': account, 'line': line, 'marker': set_up.MARKER + entry['name']}
    name = 'authorize.sh'
sys.stdout.write(set_up.assignments('unix', values) + (BIN / 'firstmate-keys' / name).read_text())
