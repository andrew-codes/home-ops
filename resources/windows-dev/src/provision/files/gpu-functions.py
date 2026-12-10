#!/usr/bin/env python3
"""Reports the NVIDIA PCI functions of this host and whether they can be passed to a VM.

Read-only. It walks sysfs (the root is an argument so a test can point it at a
fake tree) and prints one JSON document:

  functions  every NVIDIA function: address, ids, kind (gpu or audio), the driver
             that holds it and the IOMMU group with its other members
  problems   what stops the card being passed through, in words; empty when ready

Nothing here is hardcoded to one card: the ids are read from the devices that are
there, as apps/pve/src/deploy/tasks/gpu-passthrough.yml does when it binds them.
"""

import argparse
import json
import os
import sys

NVIDIA = "0x10de"
# PCI base class and subclass (the first four hex digits of the class code).
DISPLAY = "0x03"
AUDIO = "0x0403"
# Bridges and the host bridge may share a group with the card without harm.
HARMLESS = ("0x0600", "0x0604")


def read(path):
    try:
        with open(path) as handle:
            return handle.read().strip().lower()
    except OSError:
        return ""


def link_name(path):
    return os.path.basename(os.path.realpath(path)) if os.path.islink(path) else ""


def kind_of(device_class):
    if device_class.startswith(DISPLAY):
        return "gpu"
    if device_class.startswith(AUDIO):
        return "audio"
    return "other"


def scan(sysfs):
    devices = os.path.join(sysfs, "bus", "pci", "devices")
    functions = []
    if not os.path.isdir(devices):
        return functions
    for bdf in sorted(os.listdir(devices)):
        directory = os.path.join(devices, bdf)
        if read(os.path.join(directory, "vendor")) != NVIDIA:
            continue
        device_class = read(os.path.join(directory, "class"))
        group = link_name(os.path.join(directory, "iommu_group"))
        members = []
        if group:
            group_devices = os.path.join(sysfs, "kernel", "iommu_groups", group, "devices")
            for member in sorted(os.listdir(group_devices)) if os.path.isdir(group_devices) else []:
                members.append(
                    {
                        "bdf": member,
                        "class": read(os.path.join(devices, member, "class")),
                    }
                )
        functions.append(
            {
                "bdf": bdf,
                "id": f"{NVIDIA[2:]}:{read(os.path.join(directory, 'device'))[2:]}",
                "subsystem_id": "{}:{}".format(
                    read(os.path.join(directory, "subsystem_vendor"))[2:],
                    read(os.path.join(directory, "subsystem_device"))[2:],
                ),
                "class": device_class,
                "kind": kind_of(device_class),
                "driver": link_name(os.path.join(directory, "driver")),
                "iommu_group": group,
                "group_members": members,
            }
        )
    return functions


def problems_of(functions):
    if not functions:
        return ["No NVIDIA PCI function is on this host. Install the RTX 5080 and check that the BIOS lists it."]
    problems = []
    for kind, label in (("gpu", "graphics"), ("audio", "audio")):
        if sum(1 for f in functions if f["kind"] == kind) != 1:
            problems.append(
                f"Expected exactly one NVIDIA {label} function, found "
                f"{sum(1 for f in functions if f['kind'] == kind)}. This is written for one card."
            )
    own = {f["bdf"] for f in functions}
    groups_reported = set()
    for function in functions:
        if function["driver"] != "vfio-pci":
            problems.append(
                f"{function['bdf']} ({function['kind']}) is held by "
                f"{function['driver'] or 'no driver'}, not vfio-pci. Run `nx run pve:deploy` "
                "(tag gpu) and reboot the host from its console, see apps/pve/README.md."
            )
        if not function["iommu_group"]:
            problems.append(f"{function['bdf']} has no IOMMU group: the IOMMU is off in the running kernel.")
            continue
        strangers = [
            member
            for member in function["group_members"]
            if member["bdf"] not in own and not member["class"].startswith(HARMLESS)
        ]
        if strangers and function["iommu_group"] not in groups_reported:
            groups_reported.add(function["iommu_group"])
            problems.append(
                f"{function['bdf']} shares IOMMU group {function['iommu_group']} with "
                + ", ".join(member["bdf"] for member in strangers)
                + ". Passing the card through would hand those devices to the VM too: try another PCIe slot."
            )
    return problems


def main(argv):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--sysfs", default="/sys")
    arguments = parser.parse_args(argv)
    functions = scan(arguments.sysfs)
    json.dump({"functions": functions, "problems": problems_of(functions)}, sys.stdout, indent=2)
    sys.stdout.write("\n")


if __name__ == "__main__":
    main(sys.argv[1:])
