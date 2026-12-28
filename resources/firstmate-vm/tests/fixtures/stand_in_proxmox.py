#!/usr/bin/env python3
"""Stands in for qm, pvesh, pvesm, lvs and hostname on a Proxmox host with one VM, for test_resize_disk.py.

It answers from the state file in STAND_IN_FOLDER, whose sizes the growing commands change as the real
ones do, and records every call with whether it changes the VM. The guest's flock takes a real lock.
"""

import fcntl
import json
import os
import pathlib
import sys
import time

GIB = 1024**3
FOLDER = pathlib.Path(os.environ["STAND_IN_FOLDER"])
STATE = json.loads((FOLDER / "state.json").read_text())
GUEST = STATE["guest"]
NAME = os.path.basename(sys.argv[0])
ARGUMENTS = sys.argv[1:]


def record(command, changes):
    with (FOLDER / "calls.jsonl").open("a") as log:
        log.write(json.dumps({"command": " ".join(command), "changes": changes}) + "\n")


def save():
    (FOLDER / "state.json").write_text(json.dumps(STATE))


def fail(message, code=255):
    sys.stderr.write(message + "\n")
    sys.exit(code)


def lsblk():
    def device(name, size, **known):
        shape = dict.fromkeys(("pkname", "partn", "start", "serial", "fstype", "pttype"))
        return {"name": name, "type": "part", "size": size, "mountpoints": [None], **shape, **known}

    part = {"pkname": "sda", "pttype": "gpt"}
    return json.dumps({"blockdevices": [
        device("sda", GUEST["disk_bytes"], **{"type": "disk", "serial": "drive-scsi0", "pttype": "gpt", **GUEST["disk"]}),
        device("sda1", GUEST["root_bytes"], **{**part, "partn": 1, "start": 2099200, "fstype": "ext4", "mountpoints": ["/"], **GUEST["root"]}),
        device("sda14", 4194304, **part, partn=14, start=2048),
        device("sda15", 111149056, **part, partn=15, start=10240, fstype="vfat", mountpoints=["/boot/efi"]),
        device("sr0", 4194304, type="rom", serial="QM00003", fstype="iso9660"),
        device("sda16", 957350400, **part, partn=16, start=227328, fstype="ext4", mountpoints=["/boot"]),
    ]})


def guest_locks(command):
    """Takes the lock the guest's flock asks for, or says that another command holds it."""
    if command[1:4] != ["--nonblock", "--conflict-exit-code", "75"]:
        sys.exit(f"the stand-in guest does not know: {command}")
    # Open until this process ends, which is when the command has.
    lock = os.open(FOLDER / os.path.basename(command[4]), os.O_CREAT | os.O_RDONLY)
    try:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError:
        return False
    return True


def wait_for_the_other_run(command):
    """Keeps the command at work until the other run has asked the guest for the same one."""
    until = time.monotonic() + 30
    while (FOLDER / "calls.jsonl").read_text().count(f'"{" ".join(command)}"') < 2:
        if time.monotonic() > until:
            sys.exit("the other run never came")
        time.sleep(0.02)


def guest_run(command):
    """What the command prints in the guest and its exit code."""
    if command == ["pgrep", "--exact", "--list-name", "growpart|resize2fs"]:
        running = GUEST.get("running", [])
        return "".join(f"{4100 + i} {name}\n" for i, name in enumerate(running)), 0 if running else 1
    if command == ["hostname"]:
        return GUEST["name"] + "\n", 0
    if command[0] == "lsblk":
        return lsblk(), 0
    if command == ["cat", "/sys/fs/ext4/sda1/errors_count"]:
        return f"{GUEST['errors']}\n", 0
    if command == ["dumpe2fs", "-h", "/dev/sda1"]:
        blocks = GUEST["filesystem_blocks"]
        return f"Filesystem state:         clean\nBlock count:              {blocks}\nReserved block count:     0\nBlock size:               4096\nFragment size:            4096\n", 0
    if command == ["sh", "-c", "echo 1 > /sys/class/block/sda/device/rescan"]:
        if not GUEST.get("needs_restart"):
            GUEST["disk_bytes"] = STATE["volume_bytes"]
            save()
        return "", 0
    if command[0] == "growpart" and command[-2:] == ["/dev/sda", "1"]:
        if GUEST.get("growpart") == "missing":
            fail("Agent error: Guest agent command failed, error was 'Failed to execute child process “growpart” (No such file or directory)'", 29)
        dry_run = "--dry-run" in command
        if not dry_run and GUEST.get("growpart") == "fails":
            return "FAILED: failed to resize\n", 2
        full = GUEST["disk_bytes"] - (2099200 + 33) * 512
        if full - GUEST["root_bytes"] <= 1048576:
            return f"NOCHANGE: partition 1 is size {GUEST['root_bytes'] // 512}. it cannot be grown\n", 1
        if not dry_run:
            GUEST["root_bytes"] = full
            save()
        return "CHANGED: partition=1 start=2099200\n", 0
    if command == ["resize2fs", "/dev/sda1"]:
        if GUEST.get("resize2fs") == "fails":
            return "resize2fs: Permission denied to resize filesystem\n", 1
        # Its answer also when the guest's kernel has not taken over the partition's new size.
        if GUEST.get("resize2fs") == "sees-the-old-partition" or GUEST["filesystem_blocks"] == GUEST["root_bytes"] // 4096:
            return f"The filesystem is already {GUEST['filesystem_blocks']} (4k) blocks long.  Nothing to do!\n", 0
        GUEST["filesystem_blocks"] = GUEST["root_bytes"] // 4096
        save()
        return f"The filesystem on /dev/sda1 is now {GUEST['filesystem_blocks']} (4k) blocks long.\n", 0
    sys.exit(f"the stand-in guest does not know: {command}")


def qm():
    if ARGUMENTS[:3] == ["guest", "exec", "30100"]:
        command = ARGUMENTS[ARGUMENTS.index("--") + 1:]
        if command[0] == "flock":
            locked, command = guest_locks(command), command[5:]
            if not locked:
                record(command, False)
                print(json.dumps({"exitcode": 75, "exited": 1}))
                return
        record(command, command[0] == "resize2fs" or (command[0] == "growpart" and "--dry-run" not in command))
        if GUEST.get("two_runs_meet_at") == command[0] and "--dry-run" not in command:
            wait_for_the_other_run(command)
        if GUEST.get("silent"):
            fail("QEMU guest agent is not running")
        if command[0] in ("growpart", "resize2fs") and "--dry-run" not in command:
            # qm stops waiting for a command that goes on in the guest: for a slow one after the timeout,
            # where 0 is none, and for any when the guest agent misses a question.
            timed_out = GUEST.get("slow") and ARGUMENTS[ARGUMENTS.index("--timeout") + 1] != "0"
            if timed_out or GUEST.get("agent_lost_during") == command[0]:
                GUEST["running"] = [command[0]]
                save()
                if not timed_out:
                    fail("VM 30100 qga command 'guest-exec-status' failed - got timeout")
                sys.stderr.write("timeout reached, returning pid\n")
                print(json.dumps({"pid": 4100}))
                return
        output, code = guest_run(command)
        print(json.dumps({"exitcode": code, "exited": 1, **({"out-data": output} if output else {})}))
    elif ARGUMENTS[:4] == ["disk", "resize", "30100", "scsi0"]:
        record([NAME, *ARGUMENTS], True)
        if ARGUMENTS[5:] != ["--digest", STATE["config"]["digest"]]:
            fail("detected modified configuration - file changed by other user? Try again.")
        wanted = int(ARGUMENTS[4].removesuffix("G")) * GIB
        if wanted < STATE["volume_bytes"]:
            fail("shrinking disks is not supported")
        STATE["volume_bytes"] = wanted
        save()
    else:
        sys.exit(f"the stand-in qm does not know: {ARGUMENTS}")


def pvesh():
    record([NAME, *ARGUMENTS], False)
    node, vm = "/nodes/pve-next", "/nodes/pve-next/qemu/30100"
    if ARGUMENTS[:2] == ["get", vm + "/status/current"]:
        if STATE["vm"] is None:
            fail("Configuration file 'nodes/pve-next/qemu-server/30100.conf' does not exist")
        answer = {"vmid": 30100, "qmpstatus": STATE["vm"]["status"], **STATE["vm"]}
    elif ARGUMENTS[:2] == ["get", vm + "/config"]:
        answer = {"name": STATE["vm"]["name"], **STATE["config"]}
    elif ARGUMENTS[:2] == ["get", node + "/storage/pbs-nas/content"]:
        if STATE["backup_ages_hours"] is None:
            fail("pbs-nas: error fetching datastores - 500 Can't connect to the server")
        # Proxmox gives a backup without a manifest, one still being written, the size 1.
        size = 1 if STATE.get("unfinished_backup") else 536871442524
        answer = [{"vmid": 30100, "content": "backup", "format": "pbs-vm", "size": size, "ctime": int(time.time() - age * 3600)}
                  for age in STATE["backup_ages_hours"]]
    elif ARGUMENTS[:2] == ["get", node + "/storage/local-lvm/status"]:
        answer = {"type": "lvmthin", "total": 1710 * GIB, "avail": round(STATE["pool_free_gib"] * GIB)}
    else:
        sys.exit(f"the stand-in pvesh does not know: {ARGUMENTS}")
    print(json.dumps(answer))


def pvesm():
    record([NAME, *ARGUMENTS], False)
    print("/dev/pve/" + ARGUMENTS[1].split(":")[1])


def lvs():
    record([NAME, *ARGUMENTS], False)
    written = f"{100 * STATE['written_gib'] * GIB / STATE['volume_bytes']:.2f}"
    print(json.dumps({"report": [{"lv": [{"lv_size": str(STATE["volume_bytes"]), "data_percent": written}]}]}))


def hostname():
    record([NAME, *ARGUMENTS], False)
    print(STATE["node"])


{"qm": qm, "pvesh": pvesh, "pvesm": pvesm, "lvs": lvs, "hostname": hostname}[NAME]()
