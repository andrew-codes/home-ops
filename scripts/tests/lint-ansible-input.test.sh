#!/usr/bin/env bash
#
# Checks that every lint command that runs ansible-playbook gives it an input of its own.
#
# Nx hands every task in a run the same input. A Node process makes that input
# non-blocking while it starts, and Ansible exits at once when its input is
# non-blocking. So a command that passes the shared input on fails whenever a
# Node process starts beside it at the wrong moment.
#
# Asks the real nx for the commands and runs each as nx does, in a shell in the
# project's folder, on an input made non-blocking. `ansible-playbook` is a stub
# that refuses such an input, as the real one does, and checks nothing else.
#
#   scripts/tests/lint-ansible-input.test.sh
#
# Requires jq and python3.

set -uo pipefail

TESTS_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$TESTS_DIR/../.." && pwd)"
. "$TESTS_DIR/../../packages/test-leftovers/leftovers.sh"
WORK="$(mktemp -d "$TMPDIR/tmp.XXXXXXXX")"

mkdir "$WORK/bin"
cat >"$WORK/bin/ansible-playbook" <<'STUB'
#!/usr/bin/env python3
import os, sys
sys.exit(0 if os.get_blocking(0) else "Ansible requires blocking IO on stdin")
STUB
chmod +x "$WORK/bin/ansible-playbook"

# A daemon left running by another nx command may hold an older graph.
(cd "$ROOT" && NX_DAEMON=false yarn nx graph --print) >"$WORK/graph.json" ||
  { echo "FAIL  nx printed no project graph"; exit 1; }
jq -r '.graph.nodes | to_entries[] | .key as $project | .value.data.targets.lint.options // empty
  | .cwd as $cwd | (.command, .commands[]?) | (.command? // .) | strings | select(contains("ansible-playbook"))
  | $project, $cwd // ".", .' "$WORK/graph.json" >"$WORK/commands" ||
  { echo "FAIL  the project graph could not be read"; exit 1; }

# Opened for reading and writing, so that opening it waits for no writer.
mkfifo "$WORK/input"
exec 3<>"$WORK/input"
python3 -c 'import os; os.set_blocking(3, False)'
if PATH="$WORK/bin:$PATH" ansible-playbook <&3 2>/dev/null; then
  echo "FAIL  the stub accepts a non-blocking input, so this test would find nothing"
  exit 1
fi

checked=0
failed=0
while IFS= read -r project && IFS= read -r cwd && IFS= read -r command; do
  checked=$((checked + 1))
  if ! (cd "$ROOT/$cwd" && PATH="$WORK/bin:$PATH" sh -c "$command" <&3 >"$WORK/output" 2>&1); then
    failed=$((failed + 1))
    echo "FAIL  $project:lint passes the shared input on, add </dev/null to: $command"
    sed 's/^/      /' "$WORK/output"
  fi
done <"$WORK/commands"

[ "$checked" -gt 0 ] || { echo "FAIL  no lint command runs ansible-playbook, so there is nothing to check"; exit 1; }
[ "$failed" -eq 0 ] || { echo "$failed of $checked lint commands failed"; exit 1; }
echo "ok    all $checked lint commands that run ansible-playbook give it an input of its own"
