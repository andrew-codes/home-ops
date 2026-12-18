# For tests only: point ANSIBLE_CONNECTION_PLUGINS at this folder and set ansible_connection
# to staging.
DOCUMENTATION = """
name: staging
short_description: local, keeping a copy of every file put on the target
description:
  - Runs tasks on this computer like the local connection. Every file Ansible puts on the
    target is first copied into the folder that STAGED_FILES names, numbered in order.
  - Ansible stages an unpipelined module with its arguments, and the content of copy and
    template tasks, in a temporary file on the computer that runs it before it puts it on
    the host; a run killed then leaves that file behind. A test reads the copies to check
    that none holds a secret.
extends_documentation_fragment: [connection_pipelining]
"""

import os
import shutil

from ansible.plugins.connection.local import Connection as Local


class Connection(Local):
    def put_file(self, in_path, out_path):
        staged = os.environ["STAGED_FILES"]
        copy = os.path.join(staged, f"{len(os.listdir(staged)):03d}-{os.path.basename(out_path)}")
        shutil.copyfile(in_path, copy)
        super().put_file(in_path, out_path)
