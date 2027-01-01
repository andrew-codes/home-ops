"""Removes the counted backup trial's two backup tasks and credential from the NAS.

Run by scripts/counted-backup-trial-remove.ts over SSH, as the admin user, with
{"keyId", "remove", "tasks", "credential", "endpoint", "region", "others"} as JSON on
standard input. "tasks" and "credential" are the IDs the inventory listed, and "others"
the digest of everything else, which a removal must still find. It runs after
counted-backup-trial-inventory.py in the same program and reads with its helpers.
Each object is read again before it is removed, and anything that is not as the
trial made it stops the run. It counts as removed once TrueNAS no longer lists it.
A run after an interrupted one finishes the rest. It touches no file, and prints one
JSON document of fixed words and nothing a command on the NAS wrote.
"""

import hashlib

STEPS.update({"cloud_backup.delete": 15, "cloudsync.credentials.delete": 16})


class Differs(Exception):
    """Its message is a word the command on the computer knows."""

    def __init__(self, word, listed=()):
        super().__init__(word)
        # The trial's things that TrueNAS was seen to list.
        self.listed = listed


def delete(method, listing, found, label, removed, still):
    output(method, ["midclt", "call", method, json.dumps(found["id"])])
    # A delete can answer without having deleted.
    if any(kept["id"] == found["id"] for kept in query(listing)):
        still.append(label)
        raise Differs("still-listed")
    removed.append(label)


def observe(settings):
    """The trial's tasks and credential, and a digest of everything else."""
    credentials = query("cloudsync.credentials.query")
    backups = query("cloud_backup.query")
    syncs = query("cloudsync.query")
    key_id, credential = settings["keyId"], settings["credential"]
    listed = dict(zip(TASKS, settings["tasks"]))

    # Found by ID as well as by name or key, so that a renamed one is not missed.
    ours = [
        c
        for c in credentials
        if c["id"] == credential or c["name"] == CREDENTIAL or (key_id and key_of(c) == key_id)
    ]
    if not all(
        c["id"] == credential
        and c["name"] == CREDENTIAL
        and c["provider"].get("type") == "S3"
        and key_id
        and key_of(c) == key_id
        for c in ours
    ):
        raise Differs("credential")
    if not all(
        (c["provider"].get("endpoint") or "").rstrip("/") == settings["endpoint"]
        and c["provider"].get("region") == settings["region"]
        for c in ours
    ):
        raise Differs("destination")
    ids = [c["id"] for c in ours]
    tasks = [t for t in backups if t["description"] in TASKS or t["id"] in listed.values()]
    if not all(listed.get(t["description"]) == t["id"] for t in tasks):
        raise Differs("task-id")
    for found in tasks:
        if found["credentials"]["id"] not in ids or not all(task(found)["asMade"].values()):
            raise Differs("task-made")
        if (found.get("job") or {}).get("state") in ("WAITING", "RUNNING"):
            raise Differs("task-running")
    rest = [t for t in backups if t not in tasks]
    if any(t["credentials"]["id"] in ids for t in rest + syncs):
        raise Differs("credential-used")

    def stable(found):
        kept = {k: v for k, v in found.items() if k not in ("job", "credentials")}
        return {**kept, "credentials": found["credentials"]["id"]}

    everything = [
        [stable(s) for s in syncs],
        [stable(t) for t in rest],
        [c for c in credentials if c["id"] not in ids],
    ]
    others = hashlib.sha256(json.dumps(everything, sort_keys=True).encode()).hexdigest()
    if settings.get("others") not in (None, others):
        raise Differs("changed")
    return tasks, ours, others


def label(task):
    return f'the task "{task["description"]}"'


def names(tasks, credentials):
    return [label(t) for t in tasks] + [f'the credential "{CREDENTIAL}"' for _ in credentials]


def remove(settings, removed, still):
    for name in TASKS:
        for found in observe(settings)[0]:
            if found["description"] == name:
                delete("cloud_backup.delete", "cloud_backup.query", found, label(found), removed, still)
    tasks, credentials, _ = observe(settings)
    if tasks:
        raise Differs("left", names(tasks, []))
    for found in credentials:
        method, listing = "cloudsync.credentials.delete", "cloudsync.credentials.query"
        delete(method, listing, found, f'the credential "{CREDENTIAL}"', removed, still)


def main():
    settings = json.load(sys.stdin)
    removed, still = [], []
    try:
        tasks, credentials, others = observe(settings)
        if settings["remove"]:
            remove(settings, removed, still)
            tasks, credentials, others = observe(settings)
            if tasks or credentials:
                raise Differs("left", names(tasks, credentials))
        print(json.dumps({"removed": removed, "present": names(tasks, credentials), "others": others}))
        return 0
    except Differs as error:
        stopped = str(error)
        still += [name for name in error.listed if name not in still]
    except Failed as error:
        stopped = next(step for step, status in STEPS.items() if status == error.status)
    except Exception:
        # Its message could quote what it read.
        stopped = "unexpected"
    print(json.dumps({"removed": removed, "still": still, "stopped": stopped}))
    return 1


if __name__ == "__main__":
    sys.exit(main())
