#!/usr/bin/env python3
"""The counted backup trial on the NAS, run by scripts/counted-backup-trial.ts.

Backs up the gaming-pc dataset 5 times with TrueNAS's restic backup (cloud_backup,
keep_last 4) and restores one file. It reads its settings, secrets included, as JSON
on standard input, and hands secrets to midclt the same way, never as arguments.
It writes no file into the dataset and deletes nothing itself.
"""

import hashlib
import json
import posixpath
import subprocess
import sys
import time

DATASET_PATH = "/mnt/tank/backups/windows/gaming-pc"
FOLDER = "counted/gaming-pc-trial"
NAME = "Counted backup trial - gaming-pc"
CREDENTIAL = "Backblaze B2 counted backups"
KEEP = 4
RUNS = 5
MAX_LISTINGS = 200
secrets = []


class Failed(Exception):
    pass


def say(line):
    print(line, flush=True)


def scrub(text):
    for secret in secrets:
        text = text.replace(secret, "(hidden)")
    return text


def midclt(method, *args, job=False, secret=None):
    """Calls the middleware. `secret` goes last, on standard input."""
    command = ["midclt", "call"] + (["-j"] if job else []) + [method]
    command += [a if isinstance(a, str) else json.dumps(a) for a in args]
    if secret is not None:
        command.append("-")
    done = subprocess.run(
        command,
        input=None if secret is None else json.dumps(secret),
        capture_output=True,
        text=True,
    )
    if done.returncode != 0:
        tail = "\n".join((done.stderr or done.stdout).strip().splitlines()[-15:])
        raise Failed(f"{method} failed: {scrub(tail)}")
    if job:
        return None
    try:
        return json.loads(done.stdout)
    except json.JSONDecodeError:
        return done.stdout.strip()


def moment(value):
    return value["$date"] if isinstance(value, dict) else value


def kept_wrongly(before, after):
    """Why `after` is not what one more backup must leave of `before`, or None.

    Both are snapshot IDs, oldest first. One backup adds one new ID, and what stays
    is the newest KEEP.
    """
    new = [i for i in after if i not in before]
    if len(new) != 1:
        return f"the backup added {len(new)} snapshots, not 1"
    expected = (before + new)[-KEEP:]
    if after != expected:
        return f"{len(after)} snapshots stayed, not the newest {len(expected)}"
    return None


def credential(settings):
    provider = {
        "type": "S3",
        "access_key_id": settings["keyId"],
        "secret_access_key": settings["key"],
        "endpoint": settings["endpoint"],
        "region": settings["region"],
    }
    payload = {"name": CREDENTIAL, "provider": provider}
    found = midclt("cloudsync.credentials.query", [["name", "=", CREDENTIAL]])
    if not found:
        return midclt("cloudsync.credentials.create", secret=payload)["id"]
    live = found[0]["provider"]
    if any(live.get(name) != value for name, value in provider.items()):
        midclt("cloudsync.credentials.update", found[0]["id"], secret=payload)
    return found[0]["id"]


def task(settings, credential_id):
    wanted = {
        "description": NAME,
        "path": DATASET_PATH,
        "attributes": {"bucket": settings["bucket"], "folder": FOLDER},
        "keep_last": KEEP,
        "enabled": False,
        "snapshot": True,
    }
    found = midclt("cloud_backup.query", [["description", "=", NAME]])
    if not found:
        payload = {**wanted, "credentials": credential_id, "password": settings["password"]}
        return midclt("cloud_backup.create", secret=payload)["id"]
    live = found[0]
    attributes = {k: live["attributes"].get(k) for k in wanted["attributes"]}
    differing = [
        name
        for name, value in wanted.items()
        if (attributes if name == "attributes" else live.get(name)) != value
    ]
    if live["credentials"]["id"] != credential_id:
        differing.append("credentials")
    if differing:
        raise Failed(f'the task "{NAME}" exists and differs in {", ".join(differing)}')
    # A run that was cut off can leave its exclusion behind.
    midclt("cloud_backup.update", live["id"], {"exclude": []})
    return live["id"]


def snapshots(task_id):
    found = midclt("cloud_backup.list_snapshots", task_id)
    return [s["id"] for s in sorted(found, key=lambda s: moment(s["time"]))]


def backup(task_id, number):
    before = snapshots(task_id)
    started = time.monotonic()
    midclt("cloud_backup.sync", task_id, job=True)
    after = snapshots(task_id)
    wrong = kept_wrongly(before, after)
    if wrong:
        raise Failed(f"after backup {number}, {wrong}")
    say(f"Backup {number}: {len(after)} kept, took {time.monotonic() - started:.0f} s.")
    jobs = midclt("core.get_jobs", [["method", "=", "cloud_backup.sync"]])
    if isinstance(jobs, list) and jobs and jobs[-1].get("logs_excerpt"):
        wanted = ("files_new", "files_unmodified", "data_added")
        for line in jobs[-1]["logs_excerpt"].splitlines():
            if line.startswith(wanted):
                say(f"  {line}")
    return after[-1]


def files_in(task_id, snapshot_id):
    """Files of the snapshot, folder by folder from the top, up to MAX_LISTINGS folders."""
    folders, files = ["/"], []
    for _ in range(MAX_LISTINGS):
        if not folders:
            break
        folder = folders.pop(0)
        for item in midclt("cloud_backup.list_snapshot_directory", task_id, snapshot_id, folder):
            if item["path"] == folder:
                continue
            if item["type"] == "dir":
                folders.append(item["path"])
            # A name with a pattern character cannot be excluded or included alone.
            elif item.get("size") and not set('*?[]\\') & set(item["name"]):
                files.append(item)
    return files


def choose(files):
    """The file left out of the later backups, so prune has data to delete, and the one restored."""
    if files:
        left_out = max(files, key=lambda f: f["size"])
        others = [f for f in files if f["name"] != left_out["name"] and f["size"] < 1 << 30]
        if others:
            return left_out, min(others, key=lambda f: f["size"])
    raise Failed("the snapshot does not hold two files with different names to test with")


def sha256(path):
    digest = hashlib.sha256()
    try:
        with open(path, "rb") as handle:
            for block in iter(lambda: handle.read(1 << 20), b""):
                digest.update(block)
    except OSError:  # not readable by this user, or gone since the backup
        return None
    return digest.hexdigest()


def restore(task_id, snapshot_id, chosen, directory):
    target = f"{directory}/restore-{int(time.time())}"
    for path in (directory, target):
        if not exists(path):
            midclt("filesystem.mkdir", {"path": path})
    folder, name = posixpath.split(chosen["path"])
    midclt(
        "cloud_backup.restore",
        task_id,
        snapshot_id,
        folder,
        target,
        {"include": ["/" + name]},
        job=True,
    )
    restored = f"{target}/{name}"
    size = midclt("filesystem.stat", restored)["size"]
    if size != chosen["size"]:
        raise Failed(f"the restored file has {size} bytes, not {chosen['size']}")
    got, source = sha256(restored), sha256(DATASET_PATH + chosen["path"])
    if got and source and got != source:
        raise Failed("the restored file's SHA-256 differs from the file in the dataset")
    how = "SHA-256 and size match" if got and source else "size matches; the file in the dataset could not be read for a SHA-256"
    say(f"Restore: 1 file restored to {target}, {how}.")


def exists(path):
    try:
        midclt("filesystem.stat", path)
    except Failed:
        return False
    return True


def trial(settings):
    task_id = task(settings, credential(settings))
    first = backup(task_id, 1)
    left_out, chosen = choose(files_in(task_id, first))
    say(f"Backups 2 to {RUNS} leave out one file of {left_out['size']} bytes, so prune has data to delete.")
    midclt("cloud_backup.update", task_id, {"exclude": [left_out["name"]]})
    try:
        for number in range(2, RUNS + 1):
            newest = backup(task_id, number)
        restore(task_id, newest, chosen, settings["restoreDir"])
    finally:
        midclt("cloud_backup.update", task_id, {"exclude": []})


def main():
    settings = json.load(sys.stdin)
    secrets.extend([settings["key"], settings["password"]])
    try:
        trial(settings)
    except Failed as error:
        say(f"TRIAL FAILED: {error}")
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
