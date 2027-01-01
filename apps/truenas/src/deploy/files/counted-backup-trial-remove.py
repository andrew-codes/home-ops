"""Removes the counted backup trial's two backup tasks and credential from the NAS.

Run by scripts/counted-backup-trial-remove.ts over SSH, as the admin user, with
{"keyId", "remove", "tasks", "credential"} as JSON on standard input, the last two
the IDs the inventory listed. It runs after
counted-backup-trial-inventory.py in the same program and reads with its helpers.
Each object is read again before it is removed, and anything that is not as the
trial made it stops the run. A run after a run that stopped finishes the rest. It
touches no file, and prints one JSON document and nothing a command on the NAS wrote.
"""

import hashlib

STEPS.update({"cloud_backup.delete": 15, "cloudsync.credentials.delete": 16})


class Differs(Exception):
    pass


def delete(method, found):
    output(method, ["midclt", "call", method, json.dumps(found["id"])])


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
        raise Differs("a credential with the trial's ID, name or key is not the listed one")
    ids = [c["id"] for c in ours]
    tasks = [t for t in backups if t["description"] in TASKS or t["id"] in listed.values()]
    if not all(listed.get(t["description"]) == t["id"] for t in tasks):
        raise Differs("a backup task with a trial task's ID or name is not the listed one")
    for found in tasks:
        name = found["description"]
        if found["credentials"]["id"] not in ids or not all(task(found)["asMade"].values()):
            raise Differs(f'the task "{name}" is not as the trial made it')
        if (found.get("job") or {}).get("state") in ("WAITING", "RUNNING"):
            raise Differs(f'the task "{name}" is running')
    rest = [t for t in backups if t not in tasks]
    if any(t["credentials"]["id"] in ids for t in rest + syncs):
        raise Differs("something else uses the trial's credential")

    def stable(found):
        kept = {k: v for k, v in found.items() if k not in ("job", "credentials")}
        return {**kept, "credentials": found["credentials"]["id"]}

    everything = [
        [stable(s) for s in syncs],
        [stable(t) for t in rest],
        [c for c in credentials if c["id"] not in ids],
    ]
    others = hashlib.sha256(json.dumps(everything, sort_keys=True).encode()).hexdigest()
    return tasks, ours, others


def names(tasks, credentials):
    found = [f'the task "{t["description"]}"' for t in tasks]
    return found + [f'the credential "{CREDENTIAL}"' for _ in credentials]


def remove(settings, removed):
    for name in TASKS:
        for found in observe(settings)[0]:
            if found["description"] == name:
                delete("cloud_backup.delete", found)
                removed.append(f'the task "{name}"')
    tasks, credentials, _ = observe(settings)
    if tasks:
        raise Differs("a task of the trial is still there")
    for found in credentials:
        delete("cloudsync.credentials.delete", found)
        removed.append(f'the credential "{CREDENTIAL}"')


def main():
    settings = json.load(sys.stdin)
    removed = []
    try:
        tasks, credentials, others = observe(settings)
        if settings["remove"]:
            remove(settings, removed)
            tasks, credentials, others = observe(settings)
            if tasks or credentials:
                raise Differs("TrueNAS still holds a task or the credential of the trial")
        print(json.dumps({"removed": removed, "present": names(tasks, credentials), "others": others}))
        return 0
    except Differs as error:
        stopped = str(error)
    except Failed as error:
        stopped = next(f"{step} failed" for step, status in STEPS.items() if status == error.status)
    except Exception:
        # Its message could quote what it read.
        stopped = "an unexpected error"
    print(json.dumps({"removed": removed, "stopped": stopped}))
    return 1


if __name__ == "__main__":
    sys.exit(main())
