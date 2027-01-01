#!/usr/bin/env python3
"""The counted backup trial on the NAS, run by scripts/counted-backup-trial.ts.

Checks first, on a few small files of its own, that a night that ends with a partial
backup still leaves the last 4 successful ones of TrueNAS's restic backup (cloud_backup,
keep_last 4). Only then does it back up the gaming-pc dataset 5 times and restore one
file. It
reads its settings, secrets included, as JSON on standard input, and hands secrets to
midclt and restic there or in the environment, never as arguments. It writes no file
into the dataset and deletes nothing itself.

With {"mode": "preflight"} it only reads: it checks that it can make a failed night and
read a file's hash, and prints where the gaming-pc dataset is backed up today.

It exits 0 when everything held, 2 when the failed night did not and the dataset was
therefore not uploaded, else 1.
"""

import hashlib
import http.client
import json
import os
import posixpath
import ssl
import stat
import subprocess
import sys
import time
from datetime import datetime

DATASET_PATH = "/mnt/tank/backups/windows/gaming-pc"
FOLDER = "counted/gaming-pc-trial"
NAME = "Counted backup trial - gaming-pc"
CREDENTIAL = "Backblaze B2 counted backups"
NIGHT_FOLDER = "counted/failed-attempt-trial"
NIGHT_NAME = "Counted backup trial - failed attempt"
# A world-readable file of the NAS, to try the download that the restore is judged by.
PROBE = "/etc/hosts"
KEEP = 4
RUNS = 5
MAX_LISTINGS = 200
secrets = []


class Failed(Exception):
    pass


class NightLost(Failed):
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


def gaming_pc_sync():
    """Where the cloud sync backs the dataset up today: the bucket and its folder."""
    syncs = midclt("cloudsync.query")
    found = [s for s in syncs if s["path"] == DATASET_PATH]
    if len(found) != 1:
        raise Failed(f"{len(found)} cloud sync tasks back up {DATASET_PATH}, not 1")
    bucket = found[0]["attributes"].get("bucket")
    for sync in syncs:
        folder = (sync["attributes"].get("folder") or "").strip("/")
        if sync["attributes"].get("bucket") == bucket and folder.split("/")[0] in ("", "counted"):
            raise Failed(f'the cloud sync "{sync["description"]}" writes into the trial\'s folder')
    return {"bucket": bucket, "folder": found[0]["attributes"].get("folder")}


def trial_objects():
    credentials = midclt("cloudsync.credentials.query", [["name", "=", CREDENTIAL]])
    tasks = midclt("cloud_backup.query")
    ours = {t["description"]: t for t in tasks if t["description"] in (NAME, NIGHT_NAME)}
    return credentials, tasks, ours


def exists(path):
    # As TrueNAS sees it: this user cannot look into the health directory.
    try:
        midclt("filesystem.stat", path)
    except Failed:
        return False
    return True


def unprivileged():
    # root reads every file, so it could not make a partial backup.
    if os.geteuid() == 0:
        raise Failed("signed in as root: the failed night needs an account that a file can refuse")


def check_fixture(source, files):
    """Refuses a folder that holds anything but what the trial writes there: it would
    be overwritten or uploaded. Nothing is followed through a link."""
    foreign = Failed(f"{source} exists and is not the trial's: nothing in it was changed")
    mine = os.geteuid()
    found = os.lstat(source)
    if not stat.S_ISDIR(found.st_mode) or found.st_uid != mine:
        raise foreign
    for name in os.listdir(source):
        path = f"{source}/{name}"
        found = os.lstat(path)
        if name not in files or not stat.S_ISREG(found.st_mode):
            raise foreign
        if found.st_uid != mine or found.st_nlink != 1:
            raise foreign
        # What cannot be read cannot be shown to be the trial's.
        try:
            with open(path, "rb") as handle:
                if handle.read(len(files[name]) + 1) != files[name]:
                    raise foreign
        except PermissionError:
            raise foreign


def make_fixture(source):
    """A few files of this user's own, one of which it can refuse itself."""
    unprivileged()
    files = {f"file-{n}.txt": f"failed attempt trial, file {n}\n".encode() for n in range(3)}
    if os.path.lexists(source):
        check_fixture(source, files)
    else:
        midclt("filesystem.mkdir", {"path": source})
        owner = {"path": source, "uid": os.geteuid(), "gid": os.getegid()}
        midclt("filesystem.chown", owner, job=True)
    for name, content in files.items():
        if not os.path.lexists(f"{source}/{name}"):
            with open(f"{source}/{name}", "xb") as handle:
                handle.write(content)
    unreadable = f"{source}/file-0.txt"
    os.chmod(unreadable, 0)
    try:
        open(unreadable).close()
    except PermissionError:
        return
    finally:
        os.chmod(unreadable, 0o600)
    raise Failed(f"this user can still read {unreadable} without the permission to")


def provision(settings):
    """The trial's credential and two tasks, made where missing. Nothing is changed
    unless everything that is there already is the trial's own and at rest."""
    if gaming_pc_sync()["bucket"] != settings["bucket"]:
        raise Failed("the gaming-pc cloud sync no longer uploads to the bucket of the key")
    provider = {
        "type": "S3",
        "access_key_id": settings["keyId"],
        "secret_access_key": settings["key"],
        "endpoint": settings["endpoint"],
        "region": settings["region"],
    }
    wanted = {
        NAME: (DATASET_PATH, FOLDER, True),
        NIGHT_NAME: (settings["nightSource"], NIGHT_FOLDER, False),
    }
    wanted = {
        name: {
            "description": name,
            "path": path,
            "attributes": {"bucket": settings["bucket"], "folder": folder},
            "keep_last": KEEP,
            "enabled": False,
            "snapshot": snapshot,
            # Anything set here would run, or be written or read, beside the backup.
            "pre_script": "",
            "post_script": "",
            "args": "",
            "include": [],
            "cache_path": None,
            "absolute_paths": False,
        }
        for name, (path, folder, snapshot) in wanted.items()
    }
    credentials, tasks, ours = trial_objects()
    names = [t["description"] for t in tasks if t["description"] in wanted]
    if len(credentials) > 1 or len(names) > len(ours):
        raise Failed("the NAS holds the trial's credential or a task of it twice")
    if credentials:
        live = credentials[0]["provider"]
        if any(live.get(k) != v for k, v in provider.items() if live.get(k) != "********"):
            raise Failed(f'the credential "{CREDENTIAL}" exists and is not the trial\'s')
    for task in tasks:
        attributes = task["attributes"]
        if (
            task["description"] not in wanted
            and attributes.get("bucket") == settings["bucket"]
            and (attributes.get("folder") or "").strip("/").split("/")[0] in ("", "counted")
        ):
            raise Failed(f'the task "{task["description"]}" writes into the trial\'s folder')
    for name, task in ours.items():
        want = wanted[name]
        live = {**task, "attributes": {k: task["attributes"].get(k) for k in want["attributes"]}}
        differing = [k for k, v in want.items() if live.get(k) != v]
        if not credentials or task["credentials"]["id"] != credentials[0]["id"]:
            differing.append("credentials")
        if task.get("password") not in (None, "********", settings["password"]):
            differing.append("password")
        if differing:
            raise Failed(f'the task "{name}" exists and differs in {", ".join(differing)}')
        if (task.get("job") or {}).get("state") in ("WAITING", "RUNNING"):
            raise Failed(f'the task "{name}" is running')

    make_fixture(settings["nightSource"])
    if credentials:
        credential_id = credentials[0]["id"]
    else:
        payload = {"name": CREDENTIAL, "provider": provider}
        credential_id = midclt("cloudsync.credentials.create", secret=payload)["id"]
    ids = {}
    for name, want in wanted.items():
        if name in ours:
            ids[name] = ours[name]["id"]
            # A run that was cut off can leave its exclusion behind.
            midclt("cloud_backup.update", ids[name], {"exclude": []})
        else:
            payload = {**want, "credentials": credential_id, "password": settings["password"]}
            ids[name] = midclt("cloud_backup.create", secret=payload)["id"]
    return ids


def snapshots(task_id):
    try:
        found = midclt("cloud_backup.list_snapshots", task_id)
    except Failed as error:
        # Only a task's first backup makes its repository.
        if "Is there a repository at the following location?" not in str(error):
            raise
        return []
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
    """The file left out of the later backups, so prune has data to delete, and the one restored:
    the smallest other one that the dataset still holds as it was backed up."""
    if files:
        left_out = max(files, key=lambda f: f["size"])
        others = [f for f in files if f["name"] != left_out["name"] and f["size"] < 1 << 30]
        for chosen in sorted(others, key=lambda f: f["size"]):
            if unchanged(chosen):
                return left_out, chosen
    raise Failed("the snapshot does not hold two unchanged files with different names to test with")


def seconds(value):
    value = moment(value)
    if isinstance(value, str):
        return datetime.fromisoformat(value).timestamp()
    # midclt prints a time as milliseconds; stat gives seconds.
    return value / 1000 if value > 1e11 else value


def sha256(path):
    """Of the file's content, read by TrueNAS itself, which may read every file."""
    _, url = midclt("core.download", "filesystem.get", [path], "counted-backup-trial")
    web = midclt("system.general.config")
    host = web["ui_address"][0]
    if host == "0.0.0.0":
        host = "127.0.0.1"
    # The NAS's own web server, at its own address. http.client takes no proxy from
    # the environment and follows no redirect, so the token and the file stay here.
    if web["ui_httpsredirect"]:
        # Its certificate names another host.
        context = ssl._create_unverified_context()
        connection = http.client.HTTPSConnection(
            host, web["ui_httpsport"], context=context, timeout=60
        )
    else:
        connection = http.client.HTTPConnection(host, web["ui_port"], timeout=60)
    digest = hashlib.sha256()
    try:
        connection.request("GET", url)
        response = connection.getresponse()
        if response.status != 200:
            raise Failed(f"TrueNAS answered {response.status} to its own download")
        for block in iter(lambda: response.read(1 << 20), b""):
            digest.update(block)
    finally:
        connection.close()
    return digest.hexdigest()


def unchanged(chosen):
    """Whether the file in the dataset is still as the snapshot lists it."""
    try:
        live = midclt("filesystem.stat", DATASET_PATH + chosen["path"])
    except Failed:
        return False
    return live["size"] == chosen["size"] and abs(seconds(live["mtime"]) - seconds(chosen["mtime"])) < 1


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
    if not unchanged(chosen):
        raise Failed("the file in the dataset changed during the restore; run the trial again")
    if got != source:
        raise Failed("the restored file's content differs from the file in the dataset")
    say(f"Restore: 1 file restored to {target}; its SHA-256 matches the file in the dataset.")


def partial_backup(settings):
    """A backup by restic itself, as this user, who cannot read one of the files: restic
    saves the snapshot without it and exits 3, which fails a TrueNAS job before it
    forgets anything."""
    source = settings["nightSource"]
    unreadable = f"{source}/file-0.txt"
    os.chmod(unreadable, 0)
    try:
        done = subprocess.run(
            ["restic", "--no-cache", "-r",
             f"s3:{settings['endpoint']}/{settings['bucket']}/{NIGHT_FOLDER}", "backup", "."],
            cwd=source,
            env={
                **os.environ,
                "AWS_ACCESS_KEY_ID": settings["keyId"],
                "AWS_SECRET_ACCESS_KEY": settings["key"],
                "RESTIC_PASSWORD": settings["password"],
            },
            capture_output=True,
            text=True,
        )
    finally:
        os.chmod(unreadable, 0o600)
    if done.returncode != 3:
        raise Failed(f"could not make a partial backup: restic exited {done.returncode}, not 3")


def failed_night(task_id, settings):
    """4 good backups, one that ends partial, then a good one: the last 4 good ones must stay."""
    say("A failed night, on a few small files of the trial's own:")
    good = [backup(task_id, number) for number in range(1, KEEP + 1)]
    before = snapshots(task_id)
    partial_backup(settings)
    failed = snapshots(task_id)
    if not set(good) <= set(failed):
        raise NightLost("the partial backup removed a successful one")
    partial = [i for i in failed if i not in before]
    if len(partial) != 1:
        raise Failed(f"the partial backup added {len(partial)} snapshots, not 1")
    midclt("cloud_backup.sync", task_id, job=True)
    after = snapshots(task_id)
    newest = [i for i in after if i not in before + partial]
    wanted = (good + newest)[-KEEP:]
    held = sum(i in after for i in wanted)
    if len(newest) != 1 or set(after) != set(wanted):
        raise NightLost(
            f"after a partial backup {held} of the last {KEEP} successful backups remain, "
            f"among {len(after)} snapshots"
        )
    say(f"Failed night: the last {KEEP} successful backups remain.")


def trial(settings):
    ids = provision(settings)
    failed_night(ids[NIGHT_NAME], settings)
    task_id = ids[NAME]
    first = backup(task_id, 1)
    files = files_in(task_id, first)
    left_out, chosen = choose(files)
    say(f"Backups 2 to {RUNS} leave out one file of {left_out['size']} bytes, so prune has data to delete.")
    midclt("cloud_backup.update", task_id, {"exclude": [left_out["name"]]})
    try:
        for number in range(2, RUNS + 1):
            newest = backup(task_id, number)
        restore(task_id, newest, chosen, settings["restoreDir"])
    finally:
        midclt("cloud_backup.update", task_id, {"exclude": []})
    say("Five backups: passed.")


def main():
    settings = json.load(sys.stdin)
    secrets.extend(settings[k] for k in ("key", "password") if k in settings)
    try:
        if settings.get("mode") == "preflight":
            unprivileged()
            with open(PROBE, "rb") as handle:
                if sha256(PROBE) != hashlib.sha256(handle.read()).hexdigest():
                    raise Failed(f"TrueNAS's download of {PROBE} is not the file")
            sync = gaming_pc_sync()
            credentials, _, ours = trial_objects()
            folders = [t["attributes"].get("folder", "").strip("/") for t in ours.values()]
            say(json.dumps({**sync, "provisioned": bool(credentials or ours), "folders": folders}))
        else:
            trial(settings)
    except NightLost as error:
        say(f"TRIAL FAILED: {error}")
        return 2
    except (Failed, OSError, http.client.HTTPException) as error:
        say(f"TRIAL FAILED: {scrub(str(error))}")
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
