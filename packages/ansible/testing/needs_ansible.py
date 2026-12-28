"""Marks a unittest class whose tests run ansible-playbook.

    from needs_ansible import needs_ansible     beside a link or import bridge to this file

    @needs_ansible
    class DeployTests(unittest.TestCase):

Where ansible-playbook is missing, the class fails and says so. A skip would let a run pass that tested almost
nothing. Only a person who runs the tests where Ansible is not expected, such as on native Windows, sets
HOME_OPS_TESTS_WITHOUT_ANSIBLE=1: the class is then skipped. Where ansible-playbook is installed, the variable
changes nothing.

needs-ansible.ts beside this file is the same check for Jest.
"""

import os
import shutil
import unittest

ANSIBLE = shutil.which("ansible-playbook")
SWITCH = "HOME_OPS_TESTS_WITHOUT_ANSIBLE"


def needs_ansible(test_class):
    if ANSIBLE:
        return test_class
    if os.environ.get(SWITCH) == "1":
        return unittest.skip(f"ansible-playbook is not installed, and {SWITCH}=1 allows that")(test_class)

    def fail(cls):
        raise AssertionError(
            "ansible-playbook is not on PATH, and these tests need it. Install Ansible, or set "
            f"{SWITCH}=1 to skip them on a computer where Ansible is not expected.")

    # unittest reports this once for the class, and never calls it for a class that something else skips.
    test_class.setUpClass = classmethod(fail)
    return test_class
