#!/usr/bin/python
# A module the plays of this repository share: Ansible finds it through the `library`
# link beside each playbook that uses it.

DOCUMENTATION = r"""
module: secret_file
short_description: Writes a file that holds a secret, without a copy of it in a file on either computer
description:
  - Writes O(content) to O(dest) with the given mode, owner and group, and changes nothing when the
    file already holds that content with those attributes.
  - M(ansible.builtin.copy) and M(ansible.builtin.template) put the content in a temporary file on the
    computer that runs Ansible, and in another on the host, before the module moves it into place; a
    run that is killed leaves both behind. This module takes the content as an argument instead, so
    when the task runs pipelined (C(ansible_pipelining) true) the content travels to the host inside
    the module, through ssh, and no file holds it but O(dest).
  - Run every task that uses it with C(no_log) and with C(ansible_pipelining) true, since an
    unpipelined module is itself a file holding its arguments on the host.
  - The new content is written to a private temporary file in the folder of O(dest), which gets its
    owner, group and mode before it takes the name of O(dest), so the content is never readable by
    more than the final file allows.
options:
  content:
    description: The text the file holds, written as is (UTF-8). Add a final newline when one is wanted.
    type: str
    required: true
  dest:
    description: The file to write. Its folder must exist.
    type: path
    required: true
  mode:
    description: The file's permissions, as for M(ansible.builtin.file). Required, so a secret file never
      gets the umask's default.
    type: raw
    required: true
extends_documentation_fragment:
  - ansible.builtin.files
"""

RETURN = r"""
dest:
  description: The file written.
  type: str
  returned: always
"""

import os
import tempfile

from ansible.module_utils.basic import AnsibleModule
from ansible.module_utils.common.text.converters import to_bytes, to_native


def holds(path, data):
    try:
        with open(path, "rb") as f:
            return f.read() == data
    except FileNotFoundError:
        return False


def replace(module, file_args, data):
    """Writes data next to the destination and moves it into place, attributes first."""
    dest = file_args["path"]
    folder = os.path.dirname(dest) or "."
    # mkstemp's file is 0600 and owned by the user the module runs as.
    fd, temporary = tempfile.mkstemp(dir=folder, prefix=".secret_file-")
    try:
        with os.fdopen(fd, "wb") as f:
            f.write(data)
            f.flush()
            os.fsync(f.fileno())
        module.set_fs_attributes_if_different(dict(file_args, path=temporary), False)
        os.replace(temporary, dest)
    except BaseException:
        if os.path.exists(temporary):
            os.unlink(temporary)
        raise
    # The rename lasts through a power cut only once the folder itself is on disk.
    folder_fd = os.open(folder, os.O_RDONLY)
    try:
        os.fsync(folder_fd)
    finally:
        os.close(folder_fd)


def main():
    module = AnsibleModule(
        argument_spec=dict(
            content=dict(type="str", required=True, no_log=True),
            dest=dict(type="path", required=True),
        ),
        add_file_common_args=True,
        supports_check_mode=True,
    )
    dest = module.params["dest"]
    if module.params["mode"] is None:
        module.fail_json(msg="secret_file needs a mode, such as '0600'.", dest=dest)
    if os.path.isdir(dest):
        module.fail_json(msg=f"{dest} is a folder.", dest=dest)
    if not os.path.isdir(os.path.dirname(dest) or "."):
        module.fail_json(msg=f"The folder of {dest} does not exist.", dest=dest)

    data = to_bytes(module.params["content"], errors="surrogate_or_strict")
    file_args = module.load_file_common_arguments(module.params, path=dest)
    if holds(dest, data):
        changed = module.set_fs_attributes_if_different(file_args, False)
    else:
        changed = True
        if not module.check_mode:
            try:
                replace(module, file_args, data)
            except OSError as error:
                module.fail_json(msg=f"Could not write {dest}: {to_native(error)}", dest=dest)
    module.exit_json(changed=changed, dest=dest)


if __name__ == "__main__":
    main()
