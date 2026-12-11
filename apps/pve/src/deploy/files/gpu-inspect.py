#!/usr/bin/env python3
"""Reports what the running host looks like to the GPU passthrough tasks.

Read-only. It walks sysfs and /proc/cmdline (both are arguments so a test can point
them at a fake tree) and prints one JSON document of facts, with no verdict:

  kernel_release     `uname -r` of the running kernel
  cmdline            the command line the running kernel booted with
  iommu_group_count  how many IOMMU groups the running kernel has (0 = IOMMU off)
  functions          every NVIDIA PCI function: address, vendor:device id, class,
                     kind (gpu, audio or other), the driver that holds it, its
                     reset_method, and its IOMMU group with every other member

The decisions made from these facts (is the card isolated, is it bound, does the
host need a reboot) live in filter_plugins/pve_host.py, where unit tests cover them.
Nothing here is hardcoded to one card: whatever NVIDIA function is installed shows up.
"""

import argparse
import json
import os
import subprocess
import sys

NVIDIA_VENDOR = "0x10de"
# PCI base class and subclass, the first four hex digits of the class code.
DISPLAY_CLASS = "0x03"
AUDIO_CLASS = "0x0403"


def read(path, lower=True):
    """The stripped text of a sysfs file (lowercased unless `lower` is off), or None when it is not there."""
    try:
        with open(path) as handle:
            text = handle.read().strip()
    except OSError:
        return None
    return text.lower() if lower else text


def link_name(path):
    return os.path.basename(os.path.realpath(path)) if os.path.islink(path) else ""


def kind_of(device_class):
    if device_class.startswith(DISPLAY_CLASS):
        return "gpu"
    if device_class.startswith(AUDIO_CLASS):
        return "audio"
    return "other"


def describe(address):
    """The `lspci -nns` line for a device, for the report. Empty when lspci is not there."""
    try:
        result = subprocess.run(
            ["lspci", "-nns", address], capture_output=True, text=True, timeout=10
        )
    except (OSError, subprocess.SubprocessError):
        return ""
    return result.stdout.strip() if result.returncode == 0 else ""


def member_of(devices, address):
    directory = os.path.join(devices, address)
    return {
        "bdf": address,
        "vendor": read(os.path.join(directory, "vendor")) or "",
        "class": read(os.path.join(directory, "class")) or "",
        "driver": link_name(os.path.join(directory, "driver")),
        "description": describe(address),
    }


def scan(sysfs):
    devices = os.path.join(sysfs, "bus", "pci", "devices")
    functions = []
    if not os.path.isdir(devices):
        return functions
    for address in sorted(os.listdir(devices)):
        directory = os.path.join(devices, address)
        if read(os.path.join(directory, "vendor")) != NVIDIA_VENDOR:
            continue
        device_class = read(os.path.join(directory, "class")) or ""
        group = link_name(os.path.join(directory, "iommu_group"))
        members = []
        if group:
            group_devices = os.path.join(sysfs, "kernel", "iommu_groups", group, "devices")
            if os.path.isdir(group_devices):
                members = [member_of(devices, name) for name in sorted(os.listdir(group_devices))]
        device_id = read(os.path.join(directory, "device")) or "0x0000"
        functions.append(
            {
                "bdf": address,
                "id": f"{NVIDIA_VENDOR[2:]}:{device_id[2:]}",
                "class": device_class,
                "kind": kind_of(device_class),
                "description": describe(address),
                "driver": link_name(os.path.join(directory, "driver")),
                # None: the kernel offers no reset_method for this function.
                "reset_method": read(os.path.join(directory, "reset_method")),
                "iommu_group": group,
                "group_members": members,
            }
        )
    return functions


def count_iommu_groups(sysfs):
    groups = os.path.join(sysfs, "kernel", "iommu_groups")
    return len(os.listdir(groups)) if os.path.isdir(groups) else 0


def main(argv):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--sysfs", default="/sys")
    parser.add_argument("--cmdline-file", default="/proc/cmdline")
    parser.add_argument("--kernel-release", default=os.uname().release)
    arguments = parser.parse_args(argv)
    facts = {
        "kernel_release": arguments.kernel_release,
        "cmdline": read(arguments.cmdline_file, lower=False) or "",
        "iommu_group_count": count_iommu_groups(arguments.sysfs),
        "functions": scan(arguments.sysfs),
    }
    json.dump(facts, sys.stdout, indent=2)
    sys.stdout.write("\n")


if __name__ == "__main__":
    main(sys.argv[1:])
