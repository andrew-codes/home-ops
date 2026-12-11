#!/usr/bin/env python3
"""Presses a key on the console of a VM that has only just started.

The Windows 11 ISO boots with `bootmgr` from `efisys.bin`, which waits for a key
("Press any key to boot from CD or DVD...") for a few seconds and, on a disk that
is still empty, gives up, leaving OVMF with "No bootable option or device was
found". Nobody is there to press it, so this does, on the host with `qm sendkey`.

It only sends while the VM is running and has been up for less than --window
seconds, so a VM that is already installed (or one stopped on purpose) is never
typed into. The prompt appears once OVMF has started the guest, which takes longer
with a passed-through card, so the key is repeated every --interval seconds for the
whole window instead of sent once.

The key is ctrl by default: any key answers the prompt, but once Setup is up a
repeated Enter, Space or Tab would activate the focused control (the Product key
page's Support link), while ctrl alone does nothing.

Prints one JSON document: pressed (how many keys were sent) and reason.
"""

import argparse
import json
import subprocess
import sys
import time


def vm_status(node, vmid):
    """The running state and uptime in seconds of the VM, from the Proxmox API."""
    out = subprocess.run(
        ["pvesh", "get", f"/nodes/{node}/qemu/{vmid}/status/current", "--output-format", "json"],
        capture_output=True,
        text=True,
        check=True,
    ).stdout
    current = json.loads(out)
    return current.get("status", ""), int(current.get("uptime", 0))


def send_key(vmid, key):
    subprocess.run(["qm", "sendkey", str(vmid), key], check=True, capture_output=True, text=True)


def press(node, vmid, key, window, interval, status=vm_status, send=send_key, sleep=time.sleep):
    pressed = 0
    while True:
        state, uptime = status(node, vmid)
        if state != "running":
            return {"pressed": pressed, "reason": f"the VM is {state or 'not running'}"}
        if uptime >= window:
            return {"pressed": pressed, "reason": f"the VM has been up for {uptime}s, past the {window}s window"}
        send(vmid, key)
        pressed += 1
        sleep(interval)


def main():
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--node", required=True)
    parser.add_argument("--vmid", required=True)
    parser.add_argument("--key", default="ctrl")
    parser.add_argument("--window", type=int, default=150)
    parser.add_argument("--interval", type=float, default=2)
    args = parser.parse_args()
    json.dump(press(args.node, args.vmid, args.key, args.window, args.interval), sys.stdout)
    sys.stdout.write("\n")


if __name__ == "__main__":
    main()
