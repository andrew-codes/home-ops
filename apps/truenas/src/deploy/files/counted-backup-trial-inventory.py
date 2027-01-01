"""Reads what the counted backup trial of 1 January 2027 may have left on the NAS.

Run by scripts/counted-backup-trial-inventory.ts over SSH, as the admin user, with
the trial's {"keyId", "key", "password", "openRepository"} as JSON on standard
input. It changes nothing and prints one JSON document of IDs, times, numbers and
yes or no answers: a task's scripts, a cron job's command or a credential's name
can hold a secret. Of a command that fails it says only which, by its own exit status.
"""

import json
import os
import re
import stat
import subprocess
import sys

BUCKET = "smith-simms-family-truenas"
REPOSITORY = "counted/failed-attempt-trial"
CREDENTIAL = "Backblaze B2 counted backups"
FIXTURE = "/mnt/tank/counted-backup-trial-fixture"
TASKS = ("Counted backup trial - gaming-pc", "Counted backup trial - failed attempt")
CRON = "Remove the counted backup trial folder"
# The exit status that names the command that failed.
STEPS = {
    "cloudsync.credentials.query": 10,
    "cloud_backup.query": 11,
    "cloudsync.query": 12,
    "cronjob.query": 13,
    "restic": 14,
}
# Each restic command opens the repository anew, so the number of them is bounded.
MOST_INDEXES = 10


EXPECTED = {
    TASKS[0]: ("counted/gaming-pc-trial", "/mnt/tank/backups/windows/gaming-pc"),
    TASKS[1]: (REPOSITORY, FIXTURE),
}


class Failed(Exception):
    def __init__(self, status=1):
        super().__init__()
        self.status = status


def output(step, command, **options):
    done = subprocess.run(command, capture_output=True, text=True, timeout=120, **options)
    if done.returncode != 0:
        raise Failed(STEPS[step])
    return done.stdout


def query(method, *filters):
    return json.loads(output(method, ["midclt", "call", method, *(json.dumps(f) for f in filters)]))


def key_of(credential):
    provider = credential["provider"]
    # An S3 credential names the key one way, a Backblaze B2 one another.
    return provider.get("access_key_id") or provider.get("account")


def as_written(folder, name, found):
    """Whether the file holds what the trial wrote. Only a file that could be the
    trial's own is read: None for any other, or for one replaced meanwhile."""
    number = re.fullmatch(r"file-([012])\.txt", name)
    if not number:
        return None
    expected = f"failed attempt trial, file {number[1]}\n".encode()

    def eligible(file):
        return (
            stat.S_ISREG(file.st_mode)
            and file.st_uid == os.geteuid()
            and file.st_nlink == 1
            and file.st_size == len(expected)
        )

    if not eligible(found):
        return None
    try:
        opened = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=folder)
    except OSError:
        return None
    with os.fdopen(opened, "rb") as handle:
        # What was opened is checked itself: the name may point elsewhere by now.
        now = os.fstat(handle.fileno())
        if not eligible(now) or (now.st_dev, now.st_ino) != (found.st_dev, found.st_ino):
            return None
        return handle.read(len(expected) + 1) == expected


def fixture():
    if not os.path.lexists(FIXTURE):
        return None
    if not stat.S_ISDIR(os.lstat(FIXTURE).st_mode):
        return {"isFolder": False, "ownedByMe": False, "files": []}
    # Held open, so that every file is looked up in this folder and no other.
    folder = os.open(FIXTURE, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        files = []
        for name in sorted(os.listdir(folder)):
            found = os.stat(name, dir_fd=folder, follow_symlinks=False)
            files.append(
                {
                    "trialName": name if re.fullmatch(r"file-[012]\.txt", name) else None,
                    "ownedByMe": found.st_uid == os.geteuid(),
                    "links": found.st_nlink,
                    "asWritten": as_written(folder, name, found),
                }
            )
        return {"isFolder": True, "ownedByMe": os.fstat(folder).st_uid == os.geteuid(), "files": files}
    finally:
        os.close(folder)


def hex_id(value):
    if not (isinstance(value, str) and re.fullmatch(r"[0-9a-f]{64}", value)):
        raise Failed(STEPS["restic"])
    return value


def repository(holders, settings):
    """What restic, with the trial's password, finds in the failed night's repository."""
    if not (settings["openRepository"] and settings["password"] and len(holders) == 1):
        return {"opened": False}
    provider = holders[0]["provider"]
    endpoint = (provider.get("endpoint") or "").rstrip("/")
    if not re.fullmatch(r"https://s3\.[a-z0-9-]+\.backblazeb2\.com", endpoint):
        return {"opened": False}
    env = {
        **os.environ,
        "AWS_ACCESS_KEY_ID": settings["keyId"],
        "AWS_SECRET_ACCESS_KEY": settings["key"],
        "RESTIC_PASSWORD": settings["password"],
    }

    def restic(*args):
        # No lock, no cache: neither the repository nor the NAS is written to.
        target = f"s3:{endpoint}/{BUCKET}/{REPOSITORY}"
        return output("restic", ["restic", "--no-lock", "--no-cache", "-r", target, *args], env=env)

    restic("cat", "config")
    indexes = [hex_id(i) for i in restic("list", "index").split()]
    if len(indexes) > MOST_INDEXES:
        return {"opened": False}
    packs = [hex_id(p["id"]) for i in indexes for p in json.loads(restic("cat", "index", i))["packs"]]
    snapshots = json.loads(restic("snapshots", "--json"))
    return {
        "opened": True,
        "snapshots": [
            {
                "id": hex_id(s["id"]),
                "time": s["time"] if re.fullmatch(r"[0-9T:.+Z-]{1,40}", s["time"]) else None,
                "ofTheFixture": s.get("paths") == [FIXTURE],
            }
            for s in snapshots
        ],
        # The names that the password vouches for: the config, the indexes, the
        # packs they name and the snapshots.
        "files": ["config"]
        + [f"index/{i}" for i in indexes]
        + [f"data/{p[:2]}/{p}" for p in packs]
        + [f"snapshots/{hex_id(s['id'])}" for s in snapshots],
    }


def task(found):
    """A trial task as yes, no and numbers, beside what the trial made it with."""
    folder, path = EXPECTED[found["description"]]
    attributes = found.get("attributes") or {}
    return {
        "id": int(found["id"]),
        "trialName": found["description"],
        "credential": int(found["credentials"]["id"]),
        "asMade": {
            "bucket": attributes.get("bucket") == BUCKET,
            "folder": (attributes.get("folder") or "").strip("/") == folder,
            "path": found.get("path") == path,
            "disabled": found.get("enabled") is False,
            "snapshot": found.get("snapshot") is (path != FIXTURE),
            "keepLast4": found.get("keep_last") == 4,
            **{
                f"no_{name}": not found.get(name)
                for name in ("pre_script", "post_script", "args", "include", "exclude", "cache_path", "absolute_paths")
            },
        },
    }


def inventory(settings):
    key_id = settings["keyId"]
    credentials = query("cloudsync.credentials.query")
    backups = query("cloud_backup.query")
    syncs = query("cloudsync.query")

    def holds_key(credential):
        return bool(key_id) and key_of(credential) == key_id

    ours = [c for c in credentials if c["name"] == CREDENTIAL or holds_key(c)]
    ids = {c["id"] for c in ours}
    holders = [
        c for c in ours if c["name"] == CREDENTIAL and c["provider"].get("type") == "S3" and holds_key(c)
    ]
    return {
        "tasks": [task(t) for t in backups if t["description"] in TASKS],
        "credentials": [
            {
                "id": int(c["id"]),
                "trialName": c["name"] == CREDENTIAL,
                "s3": c["provider"].get("type") == "S3",
                "holdsTrialKey": holds_key(c),
            }
            for c in ours
        ],
        "usersOfThoseCredentials": [
            {"kind": kind, "id": int(t["id"]), "trialTask": kind == "backup" and t["description"] in TASKS}
            for kind, found in (("backup", backups), ("sync", syncs))
            for t in found
            if t["credentials"]["id"] in ids
        ],
        "cloudSyncs": [
            {"id": int(s["id"]), "enabled": s["enabled"] is True, "credential": int(s["credentials"]["id"])}
            for s in syncs
        ],
        "cronJobs": [
            {
                "id": int(j["id"]),
                "removesTheFixture": j.get("command") == f"rmdir {FIXTURE}",
                "asRoot": j.get("user") == "root",
                "enabled": j.get("enabled") is True,
            }
            for j in query("cronjob.query", [["description", "=", CRON]])
        ],
        "fixture": fixture(),
        "repository": repository(holders, settings),
    }


def main():
    try:
        print(json.dumps(inventory(json.load(sys.stdin))))
    except Failed as error:
        return error.status
    except Exception:
        # Its message could quote what it read.
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
