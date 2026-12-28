"""Marks the unittest tests that run ansible-playbook: a whole class, or one test of a mixed class.

    from needs_ansible import needs_ansible     beside a link or import bridge to this file

    @needs_ansible
    class DeployTests(unittest.TestCase):

Where ansible-playbook is missing, what it marks fails and says so. A skip would let a run pass that tested
almost nothing. Only a person who runs the tests where Ansible is not expected, such as on native Windows, sets
HOME_OPS_TESTS_WITHOUT_ANSIBLE=1: what it marks is then skipped, so leave a test that does not need Ansible
unmarked. Where ansible-playbook is installed, the variable changes nothing.

needs-ansible.ts and needs-ansible.sh beside this file are the same check for Jest and for shell tests.
"""

import functools
import os
import shutil
import unittest

ANSIBLE = shutil.which("ansible-playbook")
SWITCH = "HOME_OPS_TESTS_WITHOUT_ANSIBLE"


def needs_ansible(marked):
    if ANSIBLE:
        return marked
    if os.environ.get(SWITCH) == "1":
        return unittest.skip(f"ansible-playbook is not installed, and {SWITCH}=1 allows that")(marked)

    def fail(_):
        raise AssertionError(
            "ansible-playbook is not on PATH, and these tests need it. Install Ansible, or set "
            f"{SWITCH}=1 to skip them on a computer where Ansible is not expected.")

    if not isinstance(marked, type):
        return functools.wraps(marked)(fail)
    # unittest reports this once for the class, and never calls it for a class that something else skips.
    marked.setUpClass = classmethod(fail)
    return marked
