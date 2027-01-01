"""Reads what the counted backup trial of 1 January 2027 may have left on the NAS.

Run by scripts/counted-backup-trial-inventory.ts over SSH, as the admin user, with
the trial's {"keyId", "key", "password"} as JSON on standard input. It changes
nothing, prints one JSON document and no secret. Of a command that fails it says
only which and its exit status, since what that command says can quote a secret.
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


class Failed(Exception):
    pass


def output(command, **options):
    done = subprocess.run(command, capture_output=True, text=True, timeout=120, **options)
    if done.returncode != 0:
        name = " ".join(command[:3] if command[0] == "midclt" else command[:1])
        raise Failed(f"{name} exited {done.returncode}")
    return done.stdout


def query(method, *filters):
    return json.loads(output(["midclt", "call", method, *(json.dumps(f) for f in filters)]))


def key_of(credential):
    provider = credential["provider"]
    # An S3 credential names the key one way, a Backblaze B2 one another.
    return provider.get("access_key_id") or provider.get("account")


def fixture():
    if not os.path.lexists(FIXTURE):
        return None
    folder = os.lstat(FIXTURE)
    files = []
    for name in sorted(os.listdir(FIXTURE)) if stat.S_ISDIR(folder.st_mode) else []:
        path = f"{FIXTURE}/{name}"
        found = os.lstat(path)
        content = None
        if stat.S_ISREG(found.st_mode) and found.st_size < 100:
            with open(path, "rb") as handle:
                content = handle.read()
        number = re.fullmatch(r"file-([012])\.txt", name)
        files.append(
            {
                "name": name,
                "ownedByMe": found.st_uid == os.geteuid(),
                "links": found.st_nlink,
                "asWritten": bool(number)
                and content == f"failed attempt trial, file {number[1]}\n".encode(),
            }
        )
    return {
        "isFolder": stat.S_ISDIR(folder.st_mode),
        "ownedByMe": folder.st_uid == os.geteuid(),
        "files": files,
    }


def repository(credential, settings):
    """What restic, with the trial's password, finds in the failed night's repository."""
    if not (credential and settings["password"]):
        return {"opened": False, "why": "no credential with the trial's key, or no saved password"}
    endpoint = (credential["provider"].get("endpoint") or "").rstrip("/")
    if not re.fullmatch(r"https://s3\.[a-z0-9-]+\.backblazeb2\.com", endpoint):
        return {"opened": False, "why": "the credential's endpoint is not Backblaze's"}
    env = {
        **os.environ,
        "AWS_ACCESS_KEY_ID": settings["keyId"],
        "AWS_SECRET_ACCESS_KEY": settings["key"],
        "RESTIC_PASSWORD": settings["password"],
    }

    def restic(*args):
        # No lock, no cache: neither the repository nor the NAS is written to.
        target = f"s3:{endpoint}/{BUCKET}/{REPOSITORY}"
        return output(["restic", "--no-lock", "--no-cache", "-r", target, *args], env=env)

    restic("cat", "config")
    indexes = restic("list", "index").split()
    packs = [p["id"] for i in indexes for p in json.loads(restic("cat", "index", i))["packs"]]
    snapshots = json.loads(restic("snapshots", "--json"))
    return {
        "opened": True,
        "snapshots": [{k: s.get(k) for k in ("id", "time", "paths", "hostname")} for s in snapshots],
        # Only what the password authenticates: its config, its indexes, the
        # packs they name and its snapshots. A file of any other name is not shown.
        "files": ["config"]
        + [f"index/{i}" for i in indexes]
        + [f"data/{p[:2]}/{p}" for p in packs]
        + [f"snapshots/{s['id']}" for s in snapshots],
    }


def inventory(settings):
    credentials = query("cloudsync.credentials.query")
    backups = query("cloud_backup.query")
    syncs = query("cloudsync.query")
    ours = [
        c
        for c in credentials
        if c["name"] == CREDENTIAL or (settings["keyId"] and key_of(c) == settings["keyId"])
    ]
    ids = {c["id"] for c in ours}
    holder = next((c for c in ours if settings["keyId"] and key_of(c) == settings["keyId"]), None)
    task_fields = (
        "id", "description", "path", "enabled", "snapshot", "keep_last", "pre_script",
        "post_script", "args", "include", "exclude", "cache_path", "absolute_paths", "attributes",
    )  # fmt: skip
    return {
        "tasks": [
            {**{k: t.get(k) for k in task_fields}, "credential": t["credentials"]["id"]}
            for t in backups
            if t["description"] in TASKS
        ],
        "credentials": [
            {
                "id": c["id"],
                "name": c["name"],
                "type": c["provider"].get("type"),
                "holdsTrialKey": bool(settings["keyId"]) and key_of(c) == settings["keyId"],
            }
            for c in ours
        ],
        "usersOfThoseCredentials": [
            t["description"] for t in backups + syncs if t["credentials"]["id"] in ids
        ],
        "cloudSyncs": [
            {
                "id": s["id"],
                "description": s["description"],
                "enabled": s["enabled"],
                "credential": s["credentials"]["id"],
            }
            for s in syncs
        ],
        "cronJobs": [
            {k: j.get(k) for k in ("id", "command", "user", "enabled")}
            for j in query("cronjob.query", [["description", "=", CRON]])
        ],
        "fixture": fixture(),
        "repository": repository(holder, settings),
    }


def main():
    try:
        print(json.dumps(inventory(json.load(sys.stdin))))
    except Failed as error:
        print(f"Stopped on the NAS: {error}", file=sys.stderr)
        return 1
    except Exception as error:
        # Its message could quote what it read.
        print(f"Stopped on the NAS: {type(error).__name__}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
