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


CREDENTIAL_LABEL = f'the credential "{CREDENTIAL}"'


def label(name):
    return f'the task "{name}"'


def read(settings, method, there):
    """A query that first notes, by ID alone, which of the trial's things it lists."""
    found = query(method)
    listed = {
        "cloud_backup.query": {label(name): i for name, i in zip(TASKS, settings["tasks"])},
        "cloudsync.credentials.query": {CREDENTIAL_LABEL: settings["credential"]},
    }[method]
    there.update({what: any(kept["id"] == i for kept in found) for what, i in listed.items()})
    return found


def delete(settings, method, listing, found, what, removed, there):
    # Nothing is known of it until the next read: a lost answer may have deleted it.
    there.pop(what, None)
    output(method, ["midclt", "call", method, json.dumps(found["id"])])
    # A delete can answer without having deleted.
    read(settings, listing, there)
    if there[what]:
        raise Differs("still-listed")
    removed.append(what)


def observe(settings, there):
    """The trial's tasks and credential, and a digest of everything else."""
    credentials = read(settings, "cloudsync.credentials.query", there)
    backups = read(settings, "cloud_backup.query", there)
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


def names(tasks, credentials):
    return [label(t["description"]) for t in tasks] + [CREDENTIAL_LABEL for _ in credentials]


def remove(settings, removed, there):
    for name in TASKS:
        for found in observe(settings, there)[0]:
            if found["description"] == name:
                methods = "cloud_backup.delete", "cloud_backup.query"
                delete(settings, *methods, found, label(name), removed, there)
    tasks, credentials, _ = observe(settings, there)
    if tasks:
        raise Differs("left")
    for found in credentials:
        methods = "cloudsync.credentials.delete", "cloudsync.credentials.query"
        delete(settings, *methods, found, CREDENTIAL_LABEL, removed, there)


def main():
    settings = json.load(sys.stdin)
    removed, there = [], {}
    try:
        tasks, credentials, others = observe(settings, there)
        if settings["remove"]:
            remove(settings, removed, there)
            tasks, credentials, others = observe(settings, there)
            if tasks or credentials:
                raise Differs("left")
        print(json.dumps({"removed": removed, "present": names(tasks, credentials), "others": others}))
        return 0
    except Differs as error:
        stopped = str(error)
    except Failed as error:
        stopped = next(step for step, status in STEPS.items() if status == error.status)
    except Exception:
        # Its message could quote what it read.
        stopped = "unexpected"
    # The latest read of each thing decides what is said of it.
    removed = [what for what in removed if not there.get(what)]
    still = [what for what, listed in there.items() if listed]
    print(json.dumps({"removed": removed, "still": still, "stopped": stopped}))
    return 1


if __name__ == "__main__":
    sys.exit(main())
