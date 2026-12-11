#!/usr/bin/env python3
"""Replaces the deprecated `lxc.cgroup.devices.allow` with `lxc.cgroup2.devices.allow` in LXC configs.

LXC deprecated the cgroup v1 key `lxc.cgroup.devices.allow`; Proxmox prints "lxc.cgroup.devices.allow
is deprecated, this will be a hard error in the future!" whenever such a container is stopped.
For each /etc/pve/lxc/*.conf that carries the deprecated key, in every section (the main one and each
snapshot), this:

  - turns the deprecated line into the `lxc.cgroup2.devices.allow` line with the same value, or
  - drops it when that section already holds the cgroup2 line with the same value.

Every other line, its order and the file's trailing newline stay as they were. A config is backed up
into --backup-dir before it is rewritten, and only configs that need a change are touched. It reads
and writes files only: it never starts, stops or otherwise drives a container.

    pve-lxc-cgroup.py --conf-dir /etc/pve/lxc --backup-dir /var/backups/pve-lxc-cgroup [--check]

It prints one line per config that needs (or got) a change, then "changed" or "unchanged", and exits 0.
With --check it changes nothing and still reports.
"""

import argparse
import glob
import os
import re
import shutil
import sys
import time

DEPRECATED = re.compile(r"^lxc\.cgroup\.devices\.allow:[ \t]*(.*?)[ \t]*$")
CURRENT = re.compile(r"^lxc\.cgroup2\.devices\.allow:[ \t]*(.*?)[ \t]*$")
SECTION = re.compile(r"^\[.*\]\s*$")


def migrate(text):
    """Returns `text` with the deprecated device allow lines replaced, section by section."""
    lines = text.split("\n")
    # Section boundaries: a new section starts at the top and at each [name] header.
    bounds = [0] + [i for i, line in enumerate(lines) if SECTION.match(line) and i > 0] + [len(lines)]
    out = []
    for start, end in zip(bounds, bounds[1:]):
        section = lines[start:end]
        present = {m.group(1) for m in map(CURRENT.match, section) if m}
        for line in section:
            m = DEPRECATED.match(line)
            if not m:
                out.append(line)
            elif m.group(1) not in present:
                present.add(m.group(1))
                out.append(f"lxc.cgroup2.devices.allow: {m.group(1)}")
    return "\n".join(out)


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    parser.add_argument("--conf-dir", default="/etc/pve/lxc")
    parser.add_argument("--backup-dir", default="/var/backups/pve-lxc-cgroup")
    parser.add_argument("--check", action="store_true", help="report only, change nothing")
    args = parser.parse_args(argv)

    stamp = time.strftime("%Y%m%dT%H%M%S")
    changed = False
    for path in sorted(glob.glob(os.path.join(args.conf_dir, "*.conf"))):
        with open(path) as f:
            text = f.read()
        fixed = migrate(text)
        if fixed == text:
            continue
        changed = True
        print(f"{path}: deprecated lxc.cgroup.devices.allow")
        if args.check:
            continue
        os.makedirs(args.backup_dir, mode=0o700, exist_ok=True)
        shutil.copy2(path, os.path.join(args.backup_dir, f"{os.path.basename(path)}.{stamp}"))
        # Rewritten in place: /etc/pve is the cluster file system, which does not take temp-file renames.
        with open(path, "w") as f:
            f.write(fixed)
    print("changed" if changed else "unchanged")
    return 0


if __name__ == "__main__":
    sys.exit(main())
