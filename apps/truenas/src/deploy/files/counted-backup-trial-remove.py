"""Removes from the NAS what the counted backup trial of 1 January 2027 left there.

Run by scripts/counted-backup-trial-remove.ts over SSH, as the admin user. It touches
only the objects named below, and changes nothing unless every one it finds is the
trial's own. A run after a run that stopped part way finishes the rest.
"""

import json
import os
import stat
import subprocess
import sys

BUCKET = "smith-simms-family-truenas"
TASKS = {
    "Counted backup trial - gaming-pc": "counted/gaming-pc-trial",
    "Counted backup trial - failed attempt": "counted/failed-attempt-trial",
}
CREDENTIAL = "Backblaze B2 counted backups"
FIXTURE = "/mnt/tank/counted-backup-trial-fixture"
FILES = {f"file-{n}.txt": f"failed attempt trial, file {n}\n".encode() for n in range(3)}
# Only root can remove a folder from the pool's root, and TrueNAS has no call for it.
CRON = "Remove the counted backup trial folder"


class Refused(Exception):
    pass


def midclt(method, *args, job=False):
    command = ["midclt", "call"] + (["-j"] if job else []) + [method]
    command += [a if isinstance(a, str) else json.dumps(a) for a in args]
    done = subprocess.run(command, capture_output=True, text=True)
    if done.returncode != 0:
        tail = "\n".join((done.stderr or done.stdout).strip().splitlines()[-5:])
        raise Refused(f"{method} failed: {tail}")
    return None if job else json.loads(done.stdout)


def our_tasks():
    tasks = midclt("cloud_backup.query")
    found = [t for t in tasks if t["description"] in TASKS]
    for task in found:
        attributes = task["attributes"]
        folder = (attributes.get("folder") or "").strip("/")
        if attributes.get("bucket") != BUCKET or folder != TASKS[task["description"]]:
            raise Refused(f'the task "{task["description"]}" does not upload where the trial did')
        if (task.get("job") or {}).get("state") in ("WAITING", "RUNNING"):
            raise Refused(f'the task "{task["description"]}" is running')
    return found


def our_credential(ours):
    found = midclt("cloudsync.credentials.query", [["name", "=", CREDENTIAL]])
    ids = {c["id"] for c in found}
    own = {t["id"] for t in ours}
    others = [t for t in midclt("cloud_backup.query") if t["id"] not in own]
    for task in others + midclt("cloudsync.query"):
        if task["credentials"]["id"] in ids:
            raise Refused(f'the task "{task["description"]}" also uses the credential "{CREDENTIAL}"')
    return found


def fixture_files():
    """The fixture's files, or None when the folder is gone. Refuses anything the
    trial did not write."""
    if not os.path.lexists(FIXTURE):
        return None
    foreign = Refused(f"{FIXTURE} holds something that is not the trial's")
    found = os.lstat(FIXTURE)
    if not stat.S_ISDIR(found.st_mode) or found.st_uid != os.geteuid():
        raise foreign
    names = os.listdir(FIXTURE)
    for name in names:
        path = f"{FIXTURE}/{name}"
        if name not in FILES or not stat.S_ISREG(os.lstat(path).st_mode):
            raise foreign
        with open(path, "rb") as handle:
            if handle.read(len(FILES[name]) + 1) != FILES[name]:
                raise foreign
    return names


def remove_folder():
    for job in midclt("cronjob.query", [["description", "=", CRON]]):
        midclt("cronjob.delete", job["id"])
    made = midclt(
        "cronjob.create",
        {"description": CRON, "command": f"rmdir {FIXTURE}", "user": "root", "enabled": False},
    )
    try:
        midclt("cronjob.run", made["id"], job=True)
    finally:
        midclt("cronjob.delete", made["id"])
    if os.path.lexists(FIXTURE):
        raise Refused(f"{FIXTURE} is empty and still there")


def main():
    try:
        tasks = our_tasks()
        credentials = our_credential(tasks)
        names = fixture_files()
        for task in tasks:
            midclt("cloud_backup.delete", task["id"])
            print(f'Deleted the task "{task["description"]}".')
        for credential in credentials:
            midclt("cloudsync.credentials.delete", credential["id"])
            print(f'Deleted the credential "{CREDENTIAL}".')
        if names is not None:
            for name in names:
                os.remove(f"{FIXTURE}/{name}")
            remove_folder()
            print(f"Deleted {FIXTURE}.")
        if our_tasks() or midclt("cloudsync.credentials.query", [["name", "=", CREDENTIAL]]):
            raise Refused("TrueNAS still lists a trial task or the credential")
    except (Refused, OSError) as error:
        print(f"Stopped on the NAS: {error}")
        return 1
    print("The NAS holds nothing of the trial.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
