"""Reports ZFS pool, vdev, SMART and scheduled task health from a TrueNAS host as Prometheus metrics.

It runs on the NAS as a TrueNAS cron job that apps/truenas installs, and uses
only what the appliance ships: python3 (standard library only), midclt and
smartctl. Pool and disk state come from the middleware (pool.query,
boot.get_state, disk.query), SMART from `smartctl -j`, because TrueNAS 25.10
removed its SMART API. Cloud sync, replication, snapshot and rsync tasks come
from their middleware queries, with the middleware's recent job history.

    python3 truenas-health.py print         write the metrics to stdout (a dry run)
    python3 truenas-health.py push <url>    POST them to a VictoriaMetrics /api/v1/import/prometheus URL

A source that fails (a middleware call, one disk) is reported as
truenas_health_collect_ok 0 and leaves its other series out, so one bad disk
does not hide the rest.
"""

from __future__ import annotations

import datetime
import json
import re
import subprocess
import sys
import time
import urllib.request

# Attribute id -> metric name for ATA disks. A disk that does not report an
# attribute (many SSDs) gets no series for it, never a zero.
ATA_ATTRIBUTES = {
    5: "truenas_smart_reallocated_sectors",
    187: "truenas_smart_reported_uncorrectable_errors",
    197: "truenas_smart_pending_sectors",
    198: "truenas_smart_offline_uncorrectable_sectors",
}
# SSDs report their remaining life as the normalized value (100 when new, falling
# toward 0) of a vendor attribute. The id differs by vendor and is reused for
# other things (231 is a temperature on some drives), so these are matched by the
# name smartctl prints: Samsung, Intel and Micron/Crucial.
SSD_LIFE_LEFT_ATTRIBUTES = {
    "Wear_Leveling_Count",
    "Media_Wearout_Indicator",
    "Percent_Lifetime_Remain",
    "SSD_Life_Left",
    "Remaining_Lifetime_Perc",
}


class Metrics:
    def __init__(self) -> None:
        self.lines: list[str] = []

    def add(self, name: str, value: float, **labels: object) -> None:
        text = ",".join(
            '%s="%s"' % (key, escape(labels[key]))
            for key in sorted(labels)
            if labels[key] not in (None, "")
        )
        self.lines.append("%s%s %s" % (name, "{%s}" % text if text else "", value))


def escape(value: object) -> str:
    return str(value).replace("\\", "\\\\").replace('"', '\\"').replace("\n", "\\n")


def run_json(argv: list[str], timeout: int = 60) -> dict | list:
    # smartctl exits non-zero to report a failing disk and still prints JSON,
    # so the exit status is not checked here.
    result = subprocess.run(
        argv, capture_output=True, text=True, timeout=timeout, check=False
    )
    return json.loads(result.stdout)


def seconds(value: object) -> float | None:
    """Middleware timestamps are {"$date": milliseconds}."""
    if isinstance(value, dict) and value.get("$date"):
        return value["$date"] / 1000
    return None


def collect_vdev(out, pool, device_class, node, parent, disks) -> None:
    labels = {
        "pool": pool,
        "class": device_class,
        "vdev": node["name"],
        "type": node["type"],
        "parent": parent,
    }
    if node["type"] == "DISK":
        missing = node.get("unavail_disk") or {}
        name = node.get("disk") or missing.get("name")
        labels["disk"] = name
        labels["serial"] = disks.get(name) or missing.get("serial")
    out.add("truenas_pool_vdev_state", 1, state=node["status"], **labels)
    stats = node.get("stats") or {}
    for kind in ("read", "write", "checksum"):
        out.add(
            "truenas_pool_vdev_errors", stats.get(kind + "_errors") or 0, kind=kind, **labels
        )
    for child in node.get("children") or []:
        collect_vdev(out, pool, device_class, child, node["name"], disks)


# pool.query and boot.get_state field -> metric name. The values are bytes of
# the whole pool as ZFS counts it (zpool list), so a RAIDZ pool's size includes
# parity. The middleware returns null for a value it cannot read, and the
# field may be absent on another TrueNAS version; either leaves its series out
# rather than reporting a zero.
POOL_CAPACITY = {
    "size": "truenas_pool_size_bytes",
    "allocated": "truenas_pool_allocated_bytes",
    "free": "truenas_pool_free_bytes",
}


def collect_pool_capacity(out, pool) -> None:
    for field, metric in POOL_CAPACITY.items():
        value = pool.get(field)
        if isinstance(value, (int, float)) and not isinstance(value, bool):
            out.add(metric, value, pool=pool["name"])


def collect_pool(out, pool, disks) -> None:
    name = pool["name"]
    out.add("truenas_pool_state", 1, pool=name, state=pool["status"])
    out.add("truenas_pool_healthy", int(bool(pool["healthy"])), pool=name)
    collect_pool_capacity(out, pool)
    scan = pool.get("scan") or {}
    out.add(
        "truenas_pool_scan_in_progress", int(scan.get("state") == "SCANNING"), pool=name
    )
    finished = seconds(scan.get("end_time"))
    if scan.get("state") == "FINISHED" and finished:
        function = scan.get("function")
        out.add(
            "truenas_pool_last_scan_end_timestamp_seconds", int(finished), pool=name, function=function
        )
        out.add(
            "truenas_pool_last_scan_errors", scan.get("errors") or 0, pool=name, function=function
        )
    for device_class, nodes in pool["topology"].items():
        for node in nodes:
            collect_vdev(out, name, device_class, node, "", disks)


def collect_pools(out, disks) -> None:
    for source, method in (("pool", "pool.query"), ("boot_pool", "boot.get_state")):
        try:
            data = run_json(["midclt", "call", method])
            for pool in data if isinstance(data, list) else [data]:
                collect_pool(out, pool, disks)
            out.add("truenas_health_collect_ok", 1, source=source)
        except Exception as error:  # a schema change must not stop the rest
            print("%s: %r" % (method, error), file=sys.stderr)
            out.add("truenas_health_collect_ok", 0, source=source)


def collect_smart(out, disk) -> None:
    labels = {"disk": disk["name"], "serial": disk.get("serial")}
    out.add("truenas_disk_info", 1, model=disk.get("model"), type=disk.get("type"), **labels)
    data = run_json(
        ["smartctl", "-j", "-a", "-n", "standby", "/dev/" + disk["name"]], timeout=30
    )
    if "STANDBY" in json.dumps(data.get("smartctl", {}).get("messages", [])):
        return  # asleep: leave it alone, the series just carry no new sample
    if data.get("smartctl", {}).get("exit_status", 0) & 3:
        raise RuntimeError("smartctl could not read the disk")
    passed = data.get("smart_status", {}).get("passed")
    if passed is not None:
        out.add("truenas_smart_healthy", int(passed), **labels)
    for attribute in data.get("ata_smart_attributes", {}).get("table", []):
        if attribute["id"] in ATA_ATTRIBUTES:
            out.add(ATA_ATTRIBUTES[attribute["id"]], attribute["raw"]["value"], **labels)
    # smartctl lists the newest test first, in "extended" or else "standard".
    log = data.get("ata_smart_self_test_log", {})
    tests = (log.get("extended") or log.get("standard") or {}).get("table", [])
    if tests:
        failed = tests[0]["status"].get("passed") is False
        out.add("truenas_smart_selftest_failed", int(failed), **labels)
    nvme = data.get("nvme_smart_health_information_log")
    if nvme:
        out.add("truenas_smart_nvme_critical_warning", nvme["critical_warning"], **labels)
        out.add("truenas_smart_nvme_media_errors", nvme["media_errors"], **labels)
        out.add("truenas_smart_nvme_percentage_used", nvme["percentage_used"], **labels)
    collect_drive_health(out, data, nvme, labels)


def number(value: object) -> float | None:
    """A number from smartctl's JSON, or None. Strings of digits count: a 128-bit counter may come as one."""
    if isinstance(value, bool):
        return None
    if isinstance(value, (int, float)):
        return value
    if isinstance(value, str) and value.strip().isdigit():
        return int(value)
    return None


def collect_drive_health(out, data: dict, nvme: dict | None, labels: dict) -> None:
    """Wear, spare, temperature, age and size, the same facts for an SSD, an NVMe drive and a hard disk.

    A drive that does not report one of them has no series for it, never a zero.
    """
    for metric, value in (
        ("truenas_smart_power_on_hours", (data.get("power_on_time") or {}).get("hours")),
        ("truenas_smart_temperature_celsius", (data.get("temperature") or {}).get("current")),
        ("truenas_disk_capacity_bytes", (data.get("user_capacity") or {}).get("bytes")),
    ):
        if number(value) is not None:
            out.add(metric, number(value), **labels)
    used = None
    if nvme:
        # NVMe reports the share of rated endurance used, and may exceed 100.
        used = number(nvme.get("percentage_used"))
        for metric, field in (
            ("truenas_smart_spare_percent", "available_spare"),
            ("truenas_smart_spare_threshold_percent", "available_spare_threshold"),
            ("truenas_smart_nvme_data_units_written", "data_units_written"),
        ):
            if number(nvme.get(field)) is not None:
                out.add(metric, number(nvme[field]), **labels)
        # smartctl prints temperature and hours at the top level for most drives; the log is the fallback.
        for metric, field, parent, key in (
            ("truenas_smart_temperature_celsius", "temperature", "temperature", "current"),
            ("truenas_smart_power_on_hours", "power_on_hours", "power_on_time", "hours"),
        ):
            if number((data.get(parent) or {}).get(key)) is None and number(nvme.get(field)) is not None:
                out.add(metric, number(nvme[field]), **labels)
    else:
        for attribute in data.get("ata_smart_attributes", {}).get("table", []):
            if attribute.get("name") in SSD_LIFE_LEFT_ATTRIBUTES and number(attribute.get("value")) is not None:
                used = max(0, 100 - attribute["value"])
                break
    if used is not None:
        out.add("truenas_smart_wear_used_percent", used, **labels)


def cron_field(text: object, low: int, high: int, names: dict[str, int] | None = None) -> set[int]:
    """Expands one cron field ("*", "5", "1,3", "0-6", "*/15", "mon-fri") to its values."""

    def number(item: str) -> int:
        value = (names or {}).get(item)
        return int(item) if value is None else value

    values: set[int] = set()
    for part in str(text).strip().lower().split(","):
        spec, slash, step_text = part.partition("/")
        step = int(step_text) if slash else 1
        if step < 1:
            raise ValueError("bad step in %r" % (text,))
        if spec in ("", "*"):
            start, end = low, high
        elif "-" in spec:
            first, last = spec.split("-", 1)
            start, end = number(first), number(last)
        else:
            start = number(spec)
            end = high if slash else start
        if start < low or end > high or start > end:
            raise ValueError("%r is outside %d-%d" % (text, low, high))
        values.update(range(start, end + 1, step))
    return values


def clock_minutes(text: object, default: int) -> int:
    """"HH:MM" (a snapshot window edge) as minutes after midnight."""
    if not text:
        return default
    hour, minute = str(text).split(":")[:2]
    return int(hour) * 60 + int(minute)


def last_scheduled(schedule: dict, now: datetime.datetime) -> float | None:
    """The newest time at or before `now` that a TrueNAS cron schedule fires.

    The schedule is {minute, hour, dom, month, dow} plus, for snapshot and
    replication tasks, a daily window {begin, end}. It is read in the host's
    local time zone, which is what TrueNAS runs cron in. None when the schedule
    has not fired in the last 400 days.
    """
    minutes = sorted(cron_field(schedule.get("minute", "*"), 0, 59), reverse=True)
    hours = sorted(cron_field(schedule.get("hour", "*"), 0, 23), reverse=True)
    months = cron_field(schedule.get("month", "*"), 1, 12, MONTHS)
    days = cron_field(schedule.get("dom", "*"), 1, 31)
    # cron accepts both 0 and 7 for Sunday
    weekdays = {day % 7 for day in cron_field(schedule.get("dow", "*"), 0, 7, WEEKDAYS)}
    any_day = str(schedule.get("dom", "*")).strip() == "*"
    any_weekday = str(schedule.get("dow", "*")).strip() == "*"
    begin = clock_minutes(schedule.get("begin"), 0)
    end = clock_minutes(schedule.get("end"), 24 * 60 - 1)
    for back in range(400):
        day = now.date() - datetime.timedelta(days=back)
        if day.month not in months:
            continue
        by_day, by_weekday = day.day in days, day.isoweekday() % 7 in weekdays
        # cron fires on either match when both day fields are restricted
        if any_day and any_weekday:
            fires = True
        elif any_day:
            fires = by_weekday
        elif any_weekday:
            fires = by_day
        else:
            fires = by_day or by_weekday
        if not fires:
            continue
        for hour in hours:
            for minute in minutes:
                moment = datetime.datetime(day.year, day.month, day.day, hour, minute)
                if moment <= now and begin <= hour * 60 + minute <= end:
                    return time.mktime(moment.timetuple())
    return None


MONTHS = {
    name: number
    for number, name in enumerate(
        "jan feb mar apr may jun jul aug sep oct nov dec".split(), start=1
    )
}
WEEKDAYS = {name: number for number, name in enumerate("sun mon tue wed thu fri sat".split())}

# Middleware state -> the one vocabulary the metrics use.
JOB_STATES = {
    "SUCCESS": "SUCCESS",
    "FAILED": "FAILED",
    "RUNNING": "RUNNING",
    "ABORTED": "ABORTED",
    "WAITING": "PENDING",
}
TASK_STATES = {
    "FINISHED": "SUCCESS",
    "ERROR": "FAILED",
    "RUNNING": "RUNNING",
    "PENDING": "PENDING",
    "WAITING": "PENDING",
    "HOLD": "PENDING",
}

# (type label, middleware query, field that names the task)
TASK_SOURCES = (
    ("cloudsync", "cloudsync.query", ("description",)),
    ("replication", "replication.query", ("name",)),
    ("snapshot", "pool.snapshottask.query", ("dataset",)),
    ("rsync", "rsynctask.query", ("desc", "path")),
)


def task_status(task: dict) -> tuple[str, float | None]:
    """The last result and when it ran, from the task's `state` or its last `job`.

    Cloud sync and rsync tasks carry the last middleware job. Snapshot and
    replication tasks carry the replication engine's state, which TrueNAS keeps
    in memory (a task shows PENDING again after a reboot), so a replication task
    falls back to its last job.
    """
    state = task.get("state") or {}
    job = task.get("job") or {}
    status = TASK_STATES.get(str(state.get("state")).upper()) if state else None
    if status and status != "PENDING":
        return status, seconds(state.get("datetime"))
    if job.get("state"):
        raw = str(job["state"]).upper()
        return JOB_STATES.get(raw, raw), seconds(job.get("time_started"))
    return status or "PENDING", seconds(state.get("datetime"))


ERROR_MAX_LENGTH = 300
# Anything that looks like a credential: the password in a web address,
# key=value style assignments, bearer or basic auth headers, and long opaque
# strings (API keys, tokens, hashes).
# Paths are left alone: "/" is not part of the opaque string pattern.
SECRET_NAME = r"[\w.-]*(?:key|token|secret|passw(?:or)?d|pass|auth|credential)[\w.-]*"
# Error messages do not reliably percent-encode a password in an address, not
# even a line break. The job hides everything from the password's start to the
# last "@", and withholds the whole of those lines where what it would keep reads as an address end but
# a later "@" says it may all be password.
DOTTED_HOST = r"""(?:\[[0-9a-f:.%]*\]|[\w-]+(?:\.[\w-]+)+)"""
# An address with a port and no password that is a whole string value. Only
# trusted in text that parses as JSON: prose puts the same punctuation around a
# quote.
FIELD_ADDRESS = re.compile(
    r"""(?i)([:\[,{]\s*)"[a-z][\w+.-]*://(?:\[[0-9a-f:.%]*\]|[\w.-]+)"""
    r""":\d{1,5}(?:/[^\s@"]*)?"(?=\s*[,}\]])"""
)
# What follows the "@" where a password reads as ending: a host, then a port, a
# path, a colon or a closing mark. A host followed by a bare space may be more of
# the password.
ADDRESS_END = r"""(?:$|["',)\]}](?!\S*@))"""
HOST_AFTER_PASSWORD = (
    r"(?=(?:" + DOTTED_HOST + r"|[\w-]+)"
    r"(?::\d{1,5}(?=\s|:|" + ADDRESS_END + r")|(?::\d{1,5})?"
    r"""(?:[/?#][^\s@"']*(?=\s|""" + ADDRESS_END + r")|(?=:\s|" + ADDRESS_END + r"))))"
)
# A credential set after a complete address is left to SECRET_ASSIGNMENT, so the
# address is hidden only up to the "@" before it.
NEXT_CREDENTIAL = (
    r"""[\s,;&{]["']?""" + SECRET_NAME + r"""["']?(?:[:=]|\s*[:=]\s*\\*["'])"""
)
# An address that reads as ended, with a password or with only a port, followed by
# another "@", which the group reaches.
EITHER_WAY = re.compile(
    r"(?i)(?:://(?!\[)[^\s/:]*:[^\s@]*@" + HOST_AFTER_PASSWORD
    + r"|://" + DOTTED_HOST + r""":\d{1,5}(?:/[^\s@"']*:(?=\s)|(?:/[^\s@"']*)?["']))"""
    r"(?=((?:(?!" + NEXT_CREDENTIAL + r")[\s\S])*@))"
)
SECRET_IN_ADDRESS = re.compile(
    r"(?i)(://(?!\[)[^\s/:]*:)(?:(?:(?!" + NEXT_CREDENTIAL + r")[\s\S])*@|[\s\S]*@)"
)
REASON_WITHHELD = "reason withheld: it may hold a password"
# A quoted value ends at its own closing quote, or at the end of a message that
# was cut off. The first form is JSON carried inside a JSON string.
QUOTED_VALUE = "|".join(
    (
        r"""\\"(?:\\\\(?:\\"|\\\\|[^\\])|\\[^"\\]|[^\\])*(?:\\"|\\?$)""",
        r""""(?:\\.|[^"\\])*(?:"|\\?$)""",
        r"""'(?:\\.|[^'\\])*(?:'|\\?$)""",
    )
)
SECRET_VALUE = QUOTED_VALUE + r"|\S+"
# A quoted key with a quoted value, as JSON writes them. These are redacted before
# addresses, so that no address can take one's key with it and leave its value.
SECRET_FIELD = re.compile(
    r"""(?is)(\\*["']""" + SECRET_NAME + r"""\\*["'])\s*:\s*(?:""" + QUOTED_VALUE + ")"
)
# The quote after the key is the one that closes a quoted key.
SECRET_ASSIGNMENT = re.compile(
    r"(?is)\b(" + SECRET_NAME + r"""(?:\\?["'])?)"""
    r"\s*[=:]\s*(?:(?:bearer|basic)\s+)?(?:" + SECRET_VALUE + ")"
)
SECRET_HEADER = re.compile(r"(?i)\b(bearer|basic)\s+\S+")
SECRET_OPAQUE = re.compile(r"(?<![\w/.-])[A-Za-z0-9_+=-]{20,}(?![\w/.-])")


# rclone's progress report, which cloud sync puts in front of the real error.
RCLONE_PROGRESS = re.compile(
    r"^(checks|transferred|errors|deleted|renamed|elapsed time|server side \w+)\s*:", re.I
)
RCLONE_PREFIX = re.compile(r"^\d{4}/\d\d/\d\d \d\d:\d\d:\d\d (?:NOTICE|ERROR|CRITICAL)\s*:\s*", re.I)
RCLONE_CAUSE = re.compile(r"last error was:\s*(.+)", re.I)


def error_summary(text: object) -> str:
    """The part of a failure message that says what went wrong.

    A failed cloud sync reports rclone's whole output: a progress block
    (Checks, Transferred, Elapsed time) and then the error, so the start of the
    message says nothing. When that block is there, keep the last line after it
    without rclone's timestamp, and the cause when rclone summarises ("Failed
    to sync with 3 errors: last error was: ..."). Other messages are unchanged.
    """
    lines = [line.strip() for line in str(text).splitlines() if line.strip()]
    kept = [line for line in lines if not RCLONE_PROGRESS.match(line)]
    if not kept or len(kept) == len(lines):
        return str(text)
    message = RCLONE_PREFIX.sub("", kept[-1])
    cause = RCLONE_CAUSE.search(message)
    return cause.group(1) if cause else message


def blank_field_addresses(message: str) -> str:
    """The message with each address that FIELD_ADDRESS can trust blanked out,
    every other character where it was."""
    decoder, end = json.JSONDecoder(), 0
    for opener in re.finditer(r"[\[{]", message):
        start = opener.start()
        if start < end:
            continue
        try:
            end = decoder.raw_decode(message, start)[1]
        # RecursionError: brackets nested deeper than the parser goes.
        except (ValueError, RecursionError):
            continue
        blanked = FIELD_ADDRESS.sub(
            lambda m: m[1] + " " * (len(m[0]) - len(m[1])), message[start:end]
        )
        message = message[:start] + blanked + message[end:]
    return message


def redact(message: str) -> str:
    # The value stays quoted, so that SECRET_ASSIGNMENT ends at its quote too.
    message = SECRET_FIELD.sub(lambda m: m.group(1) + ': "<redacted>"', message)
    # (start, end, replacement), in offsets of this message. No rule edits it
    # until all have looked, and what any of them finds is hidden, so that no rule
    # can take away the name or the "@" that another needs.
    found = []
    # An address needs an "@" to hold a password, and without this check a long
    # line of addresses is rescanned whole for each one.
    if "@" in message:
        addresses = blank_field_addresses(message)
        # Nothing past the last "@" can have a later one.
        for m in EITHER_WAY.finditer(addresses, 0, addresses.rfind("@") + 1):
            # Whole lines, so that a cause rclone reports on another line stays.
            start = message.rfind("\n", 0, m.start()) + 1
            end = message.find("\n", m.end(1))
            found.append((start, len(message) if end < 0 else end, REASON_WITHHELD))
        found += [
            (m.end(1), m.end(), "<redacted>@")
            for m in SECRET_IN_ADDRESS.finditer(addresses)
        ]
    found += [(m.end(1), m.end(), "=<redacted>") for m in SECRET_ASSIGNMENT.finditer(message)]
    found += [(m.end(1), m.end(), " <redacted>") for m in SECRET_HEADER.finditer(message)]
    parts, hidden_to = [], 0
    for start, end, replacement in sorted(found):
        if start >= hidden_to:
            parts += [message[hidden_to:start], replacement]
        hidden_to = max(hidden_to, end)
    parts.append(message[hidden_to:])
    return SECRET_OPAQUE.sub("<redacted>", "".join(parts))


def scrub_error(text: object) -> str:
    """A task's failure message, for a label.

    One line, the credentials the job recognises replaced with <redacted>, cut to
    ERROR_MAX_LENGTH. A line where it cannot tell a password from the reason
    reads REASON_WITHHELD.
    """
    # Redact first: summarizing cuts lines, and can cut off the quote or key
    # that marks a value as a secret.
    message = " ".join(error_summary(redact(str(text))).split())
    if len(message) > ERROR_MAX_LENGTH:
        message = message[: ERROR_MAX_LENGTH - 3] + "..."
    return message


def task_error(task: dict) -> str | None:
    """The message of the failed last run, from the task's state or its last job."""
    for source in (task.get("state") or {}, task.get("job") or {}):
        if isinstance(source, dict) and source.get("error"):
            return scrub_error(source["error"])
    return None


def collect_task(out, kind: str, name_fields: tuple[str, ...], task: dict, now: float) -> None:
    name = next((task[field] for field in name_fields if task.get(field)), "#%s" % task["id"])
    labels = {"type": kind, "task": name, "id": task["id"]}
    enabled = bool(task.get("enabled"))
    status, ran = task_status(task)
    out.add("truenas_task_enabled", int(enabled), **labels)
    out.add("truenas_task_state", 1, state=status, **labels)
    out.add("truenas_task_failed", int(status == "FAILED"), **labels)
    out.add("truenas_task_running", int(status == "RUNNING"), **labels)
    if status == "FAILED":
        # Only while the task is failed, so the label changes at most once per
        # failure and the alert can show why it fired.
        message = task_error(task)
        if message:
            out.add("truenas_task_error", 1, error=message, **labels)
    if ran:
        out.add("truenas_task_last_run_timestamp_seconds", int(ran), **labels)
    schedule = task.get("schedule")
    if enabled and isinstance(schedule, dict):
        try:
            due = last_scheduled(schedule, datetime.datetime.fromtimestamp(now))
        except Exception as error:  # a schedule we cannot read only loses its overdue check
            print("%s %s schedule: %r" % (kind, name, error), file=sys.stderr)
            due = None
        if due:
            out.add("truenas_task_last_scheduled_timestamp_seconds", int(due), **labels)


def collect_tasks(out, now: float) -> None:
    for kind, method, name_fields in TASK_SOURCES:
        source = "tasks_" + kind
        try:
            tasks = run_json(["midclt", "call", method])
            for task in tasks:
                collect_task(out, kind, name_fields, task, now)
            out.add("truenas_health_collect_ok", 1, source=source)
        except Exception as error:  # one task type changing must not stop the rest
            print("%s: %r" % (method, error), file=sys.stderr)
            out.add("truenas_health_collect_ok", 0, source=source)


def collect_job_history(out) -> None:
    """The middleware's recent jobs, summarised per method.

    Covers anything the task types above do not (a manual run, a scrub, a
    replication started by hand): the newest result per method and how many of
    each state are still in the history.
    """
    try:
        options = {
            "order_by": ["-id"],
            "limit": 1000,
            "select": ["id", "method", "state", "time_finished"],
        }
        jobs = run_json(["midclt", "call", "core.get_jobs", "[]", json.dumps(options)])
        newest: dict[str, dict] = {}
        counts: dict[tuple[str, str], int] = {}
        for job in jobs:  # newest first
            method = job["method"]
            raw = str(job["state"]).upper()
            state = JOB_STATES.get(raw, raw)
            newest.setdefault(method, {**job, "state": state})
            counts[(method, state)] = counts.get((method, state), 0) + 1
        for method, job in newest.items():
            out.add("truenas_job_last_state", 1, method=method, state=job["state"])
            finished = seconds(job.get("time_finished"))
            if finished:
                out.add(
                    "truenas_job_last_finished_timestamp_seconds", int(finished), method=method
                )
        for (method, state), count in counts.items():
            out.add("truenas_job_history_jobs", count, method=method, state=state)
        out.add("truenas_health_collect_ok", 1, source="job_history")
    except Exception as error:
        print("core.get_jobs: %r" % (error,), file=sys.stderr)
        out.add("truenas_health_collect_ok", 0, source="job_history")


def collect(out) -> None:
    now = time.time()
    try:
        disks = run_json(["midclt", "call", "disk.query"])
        out.add("truenas_health_collect_ok", 1, source="disks")
    except Exception as error:
        print("disk.query: %r" % (error,), file=sys.stderr)
        out.add("truenas_health_collect_ok", 0, source="disks")
        disks = []
    collect_pools(out, {disk["name"]: disk.get("serial") for disk in disks})
    collect_tasks(out, now)
    collect_job_history(out)
    for disk in disks:
        try:
            collect_smart(out, disk)
            out.add("truenas_smart_collect_ok", 1, disk=disk["name"], serial=disk.get("serial"))
        except Exception as error:
            print("smartctl %s: %r" % (disk["name"], error), file=sys.stderr)
            out.add("truenas_smart_collect_ok", 0, disk=disk["name"], serial=disk.get("serial"))


def main(argv: list[str]) -> int:
    if not argv or argv[0] not in ("print", "push") or (argv[0] == "push" and len(argv) != 2):
        print(__doc__, file=sys.stderr)
        return 2
    started = time.time()
    out = Metrics()
    collect(out)
    out.add("truenas_health_collect_duration_seconds", round(time.time() - started, 3))
    # The heartbeat goes last, so it only appears when the run got this far.
    out.add("truenas_health_push_timestamp_seconds", int(time.time()))
    body = "\n".join(out.lines) + "\n"
    if argv[0] == "print":
        sys.stdout.write(body)
        return 0
    request = urllib.request.Request(argv[1], data=body.encode(), method="POST")
    with urllib.request.urlopen(request, timeout=30) as response:
        response.read()
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
