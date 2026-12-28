# Source this first in a shell test that runs ansible-playbook, before it builds or starts anything:
#
#   . ../../packages/ansible/testing/needs-ansible.sh
#
# Where ansible-playbook is missing, it ends the test: with a failure that says so, or with success when
# HOME_OPS_TESTS_WITHOUT_ANSIBLE=1 allows that. It is the same check as needs_ansible.py and needs-ansible.ts.

if ! command -v ansible-playbook >/dev/null; then
  if [ "${HOME_OPS_TESTS_WITHOUT_ANSIBLE:-}" = 1 ]; then
    echo 'skip - ansible-playbook is not installed, and HOME_OPS_TESTS_WITHOUT_ANSIBLE=1 allows that'
    exit 0
  fi
  echo 'FAIL - ansible-playbook is not on PATH, and this test needs it. Install Ansible, or set HOME_OPS_TESTS_WITHOUT_ANSIBLE=1 to skip it on a computer where Ansible is not expected.' >&2
  exit 1
fi
