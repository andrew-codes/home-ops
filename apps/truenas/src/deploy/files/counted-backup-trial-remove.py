"""Removes from the NAS what the counted backup trial of 1 January 2027 left there.

Run by scripts/counted-backup-trial-remove.ts over SSH, as the admin user, with the
trial's Backblaze key ID as {"keyId": ...} on standard input. It touches only the
objects named below, and changes nothing unless every one it finds is the trial's
own. A run after a run that stopped part way finishes the rest.
"""

import json
import os
import stat
import subprocess
import sys

BUCKET = "smith-simms-family-truenas"
CREDENTIAL = "Backblaze B2 counted backups"
FIXTURE = "/mnt/tank/counted-backup-trial-fixture"
# Each task's folder in the bucket and what it backs up.
TASKS = {
    "Counted backup trial - gaming-pc": ("counted/gaming-pc-trial", "/mnt/tank/backups/windows/gaming-pc"),
    "Counted backup trial - failed attempt": ("counted/failed-attempt-trial", FIXTURE),
}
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


def our_credential(key_id):
    found = midclt("cloudsync.credentials.query", [["name", "=", CREDENTIAL]])
    if len(found) > 1:
        raise Refused(f'two credentials are named "{CREDENTIAL}"')
    for credential in found:
        provider = credential["provider"]
        if provider.get("type") != "S3" or provider.get("access_key_id") != key_id:
            raise Refused(f'the credential "{CREDENTIAL}" does not hold the trial\'s key')
    ids = {c["id"] for c in found}
    backups = [t for t in midclt("cloud_backup.query") if t["description"] not in TASKS]
    for task in backups + midclt("cloudsync.query"):
        if task["credentials"]["id"] in ids:
            raise Refused(f'the task "{task["description"]}" also uses the credential "{CREDENTIAL}"')
    return found


def trial_tasks():
    return [t for t in midclt("cloud_backup.query") if t["description"] in TASKS]


def our_tasks(credentials):
    found = trial_tasks()
    if len({t["description"] for t in found}) != len(found):
        raise Refused("two backup tasks have the same name of the trial")
    for task in found:
        name = task["description"]
        folder, path = TASKS[name]
        attributes = task["attributes"]
        as_made = (
            attributes.get("bucket") == BUCKET
            and (attributes.get("folder") or "").strip("/") == folder
            and task["path"] == path
            and task["enabled"] is False
            and task["keep_last"] == 4
            and not task["pre_script"]
            and not task["post_script"]
            and task["credentials"]["id"] in [c["id"] for c in credentials]
        )
        if not as_made:
            raise Refused(f'the task "{name}" is not as the trial made it')
        if (task.get("job") or {}).get("state") in ("WAITING", "RUNNING"):
            raise Refused(f'the task "{name}" is running')
    return found


def our_cron_jobs():
    jobs = midclt("cronjob.query", [["description", "=", CRON]])
    for job in jobs:
        if job["command"] != f"rmdir {FIXTURE}" or job["user"] != "root" or job["enabled"] is not False:
            raise Refused(f'the cron job "{CRON}" is not the one this command makes')
    return jobs


def everything_else():
    """Every cloud sync, and every other backup task and credential."""
    fields = ("id", "description", "path", "direction", "transfer_mode", "enabled", "schedule", "attributes")
    syncs = [
        {**{k: s.get(k) for k in fields}, "credentials": s["credentials"]["id"]}
        for s in midclt("cloudsync.query")
    ]
    backups = [t["id"] for t in midclt("cloud_backup.query") if t["description"] not in TASKS]
    credentials = [c["id"] for c in midclt("cloudsync.credentials.query") if c["name"] != CREDENTIAL]
    return syncs, sorted(backups), sorted(credentials)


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
        key_id = json.load(sys.stdin)["keyId"]
        before = everything_else()
        credentials = our_credential(key_id)
        tasks = our_tasks(credentials)
        jobs = our_cron_jobs()
        names = fixture_files()
        for task in tasks:
            midclt("cloud_backup.delete", task["id"])
            print(f'Deleted the task "{task["description"]}".')
        for credential in credentials:
            midclt("cloudsync.credentials.delete", credential["id"])
            print(f'Deleted the credential "{CREDENTIAL}".')
        # Left by a run that stopped before it could delete its own.
        for job in jobs:
            midclt("cronjob.delete", job["id"])
            print(f'Deleted the cron job "{CRON}".')
        if names is not None:
            for name in names:
                os.remove(f"{FIXTURE}/{name}")
            remove_folder()
            print(f"Deleted {FIXTURE}.")
        left = (
            trial_tasks()
            or midclt("cloudsync.credentials.query", [["name", "=", CREDENTIAL]])
            or midclt("cronjob.query", [["description", "=", CRON]])
            or os.path.lexists(FIXTURE)
        )
        if left:
            raise Refused("TrueNAS still holds something of the trial")
        if everything_else() != before:
            raise Refused("a cloud sync task or another credential changed while this ran")
    except (Refused, OSError) as error:
        print(f"Stopped on the NAS: {error}")
        return 1
    print(f"Read back: no task, credential, cron job or folder of the trial; {len(before[0])} cloud sync task(s) unchanged.")
    print("The NAS holds nothing of the trial.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
