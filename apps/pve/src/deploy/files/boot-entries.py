#!/usr/bin/env python3
"""Print the proxmox-boot-tool loader entries, which is what systemd-boot boots from.

Read-only. Each ESP listed in /etc/kernel/proxmox-boot-uuids is mounted read-only on a
temporary directory, its loader/entries/proxmox-*.conf files are printed, and it is
unmounted again. Prints nothing when there is no ESP or it cannot be read; the caller
treats that as "the entries need refreshing".
"""

import glob
import os
import subprocess
import sys
import tempfile


def main():
    uuids_file = "/etc/kernel/proxmox-boot-uuids"
    try:
        uuids = [line.strip() for line in open(uuids_file) if line.strip() and not line.startswith("#")]
    except OSError:
        return 0
    for uuid in uuids:
        with tempfile.TemporaryDirectory() as mount_point:
            mounted = subprocess.run(
                ["mount", "-o", "ro", f"/dev/disk/by-uuid/{uuid}", mount_point],
                capture_output=True,
            )
            if mounted.returncode != 0:
                continue
            try:
                for entry in sorted(glob.glob(os.path.join(mount_point, "loader/entries/proxmox-*.conf"))):
                    sys.stdout.write(open(entry).read() + "\n")
            finally:
                subprocess.run(["umount", mount_point], capture_output=True)
    return 0


if __name__ == "__main__":
    sys.exit(main())
