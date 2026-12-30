#!/usr/bin/env python3
"""Check the isolation of the CI machines using one target inventory.

The Linux cluster is checked from a runner pod and from its host. The Windows CI VM is
checked from inside Windows (resources/windows-ci), whose observations `guest` turns into
a host record for the same controls. A storage target's controls can come from another
computer on that network: `--storage-only` there, `--storage-control` here, and both of its
records again at `verify`.
"""

import argparse
import errno
import hashlib
import ipaddress
import json
import os
import socket
import sys
import time
import uuid
from pathlib import Path

REFUSED = {errno.ECONNREFUSED, errno.EACCES, errno.EPERM}
GUEST_STATES = {"open", "refused", "timeout", "unreachable", "unproven"}
CONTROL_WINDOW_SECONDS = 900


def load_json(path):
    try:
        return json.loads(Path(path).read_text())
    except (OSError, ValueError):
        raise ValueError("Cannot read valid JSON input") from None


def port(value):
    if isinstance(value, bool) or not isinstance(value, int) or not 1 <= value <= 65535:
        raise ValueError("An inventory port is invalid")
    return value


def inventory(path, test_private_public=False):
    data = load_json(path)
    try:
        ranges = [ipaddress.ip_network(value, strict=True) for value in data["home_ranges"]]
        routers = {str(ipaddress.ip_address(value)) for value in data["router_addresses"]}
        forwards = set()
        for item in data["forwards"]:
            protocol = item["protocol"]
            if protocol not in {"tcp", "udp"}:
                raise ValueError("A forward protocol is invalid")
            forwards.add((str(ipaddress.ip_address(item["address"])), protocol, port(item["port"])))
        targets = []
        for item in data["targets"]:
            address = ipaddress.ip_address(item["address"])
            kind = item["kind"]
            if kind not in {"home", "router", "forward"}:
                raise ValueError("An inventory target kind is invalid")
            protocol = item.get("protocol", "tcp")
            if protocol != "tcp":
                raise ValueError("This probe uses TCP only")
            targets.append((kind, str(address), port(item["port"]), protocol))
        public = data["public"]
        public_ip = ipaddress.ip_address(public["address"])
        public_port = port(public["port"])
    except (KeyError, TypeError, ValueError):
        raise ValueError("The target inventory is incomplete or invalid") from None
    if not ranges or not routers or not targets:
        raise ValueError("The target inventory is incomplete")
    if not test_private_public and not public_ip.is_global:
        raise ValueError("The public check needs a public address")
    if any(protocol != "tcp" for _, protocol, _ in forwards):
        raise ValueError("UDP forwards require independent evidence")
    homes = [ipaddress.ip_address(address) for kind, address, _, _ in targets if kind == "home"]
    router_targets = {address for kind, address, _, _ in targets if kind == "router"}
    forward_targets = {(address, protocol, number) for kind, address, number, protocol in targets if kind == "forward"}
    if any(not any(address in network for address in homes) for network in ranges):
        raise ValueError("A home range has no target")
    if any(not any(address in network for network in ranges) for address in homes):
        raise ValueError("A home target is outside the home ranges")
    if router_targets != routers:
        raise ValueError("Every router address needs a router target")
    if forward_targets != forwards or any(address not in routers for address, _, _ in forward_targets):
        raise ValueError("Forward targets do not match the router inventory")
    # Bind every observation to the complete inventory without printing its addresses.
    fingerprint = hashlib.sha256(json.dumps(data, sort_keys=True, separators=(",", ":")).encode()).hexdigest()
    return targets, (str(public_ip), public_port), fingerprint


# address:port, one for each target the list must hold, spaces between. An argument would show the
# node's address to any program that lists processes.
REQUIRED = "PROBE_REQUIRE"


# address:port of each target on the storage network, spaces between. The network has no gateway, so
# only a computer on it can show that such a target is up.
STORAGE = "PROBE_STORAGE"


# The caller's name for one run, made before the first control. A record the other computer made
# for another run carries another name, so two replayed records cannot stand in for this run's.
RUN = "PROBE_RUN"


class StorageUnproven(ValueError):
    """The storage target's control is missing, invalid or out of time. It has an exit status of
    its own, apart from a target that was reached."""


def require_targets(targets, required, missing="A required target is missing"):
    """A list that lacks a path the run must show closed proves nothing about that path."""
    listed = {(address, number) for _, address, number, _ in targets}
    needed = set()
    for value in required:
        address, _, number = value.rpartition(":")
        try:
            needed.add((str(ipaddress.ip_address(address)), port(int(number))))
        except ValueError:
            raise ValueError("A required target is invalid") from None
    if not needed <= listed:
        raise ValueError(missing)
    return needed


def connect(address, number, timeout):
    try:
        with socket.create_connection((address, number), timeout=timeout):
            return "open"
    except OSError as error:
        if error.errno in REFUSED:
            return "refused"
        if isinstance(error, TimeoutError):
            return "timeout"
        return "unproven"


def save(path, data):
    if path == "-":
        print("PROBE_RESULT=" + json.dumps(data, sort_keys=True))
        return
    try:
        Path(path).write_text(json.dumps(data, sort_keys=True) + "\n")
    except OSError:
        raise ValueError("Cannot write the result file") from None


def check_record(record, fingerprint, count, phase):
    if not isinstance(record, dict) or record.get("inventory") != fingerprint or record.get("phase") != phase:
        raise ValueError("The observations do not match this inventory or phase")
    if not isinstance(record.get("session"), str) or not record["session"]:
        raise ValueError("The observation session is missing")
    if not isinstance(record.get("targets"), list) or len(record["targets"]) != count:
        raise ValueError("The observations do not cover every target")


def storage_record(path, fingerprint, stored, phase, run, host_digest=None):
    """The other computer's record of one control: this run's, with every storage target reached."""
    try:
        record = load_json(path)
        check_record(record, fingerprint, len(stored), "storage-" + phase)
        when = record.get("observed_at")
        if (record["session"] != run or (host_digest and record.get("host_result") != host_digest)
                or any(record["targets"][index] != "open" for index, apart in enumerate(stored) if apart)
                or type(when) not in (int, float)):
            raise ValueError
    except (ValueError, TypeError):
        raise StorageUnproven("The storage control is missing or invalid") from None
    return record


def guest_record(observed, targets, local_subnet, storage):
    """The guest's observations as host observations.

    A target on the VM's own network has no router between, so "unreachable" there is the
    node filter dropping the address lookup. Anywhere else it proves nothing, and for the
    storage target it proves nothing wherever it is.
    """
    try:
        states = [observed["targets"][index] for index in range(len(targets))]
        public, github = observed["public"], observed["github"]
        if len(observed["targets"]) != len(targets) or not {*states, public, github} <= GUEST_STATES:
            raise ValueError
        subnet = ipaddress.ip_network(local_subnet) if local_subnet else None
    except (KeyError, IndexError, TypeError, ValueError):
        raise ValueError("The guest observations are incomplete or invalid") from None
    for index, (_, address, _, _) in enumerate(targets):
        if states[index] == "unreachable":
            local = not storage[index] and subnet is not None and ipaddress.ip_address(address) in subnet
            states[index] = "timeout" if local else "unproven"
    return states, public, github == "open"


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "mode", choices=("pod", "control-before", "host", "guest-targets", "guest", "control-after", "verify")
    )
    parser.add_argument("--observed")
    parser.add_argument("--storage-only", action="store_true")
    parser.add_argument("--storage-control")
    parser.add_argument("--storage-before")
    parser.add_argument("--storage-after")
    parser.add_argument("--local-subnet")
    parser.add_argument("--inventory", required=True)
    parser.add_argument("--before")
    parser.add_argument("--host-result")
    parser.add_argument("--pod-result")
    parser.add_argument("--after")
    parser.add_argument("--out")
    parser.add_argument("--timeout", type=float, default=3)
    parser.add_argument("--test-private-public", action="store_true", help=argparse.SUPPRESS)
    parser.add_argument("--test-github-port", type=int, help=argparse.SUPPRESS)
    args = parser.parse_args()
    try:
        if not 0 < args.timeout <= 30:
            raise ValueError("The timeout is invalid")
        targets, public, fingerprint = inventory(args.inventory, args.test_private_public)
        require_targets(targets, os.environ.get(REQUIRED, "").split())
        stored = require_targets(targets, os.environ.get(STORAGE, "").split(), "The storage target is missing")
        storage = [(address, number) in stored for _, address, number, _ in targets]
        run = os.environ.get(RUN, "")
        if stored and args.mode != "pod" and not run:
            raise ValueError("A storage target needs the caller's run")
        if args.mode == "guest-targets":
            # What the guest is to connect to. It holds addresses, so keep it private.
            # The guest sends the run and the list's digest back with what it saw.
            print(json.dumps({
                "run": run, "inventory": fingerprint,
                "targets": [{"address": address, "port": number} for _, address, number, _ in targets],
                "public": {"address": public[0], "port": public[1]},
                "github": {"address": "github.com", "port": 443},
            }))
            return 0
        if args.mode == "pod":
            if not args.out:
                raise ValueError("A result file is required")
            github = ("github.com", 443) if args.test_github_port is None else ("127.0.0.1", port(args.test_github_port))
            public_ok = connect(*github, args.timeout) == "open"
            results = [connect(address, number, args.timeout) for _, address, number, _ in targets]
            save(args.out, {"phase": "pod", "session": "pod", "inventory": fingerprint, "targets": results, "github": public_ok})
            for index, result in enumerate(results, 1):
                print(f"Target {index}: {'refused from a runner pod' if result == 'refused' else 'unproven'}")
            print("GitHub: reachable" if public_ok else "GitHub: unproven")
            return 0 if public_ok and all(result == "refused" for result in results) else 1

        def control(phase, host_digest=None):
            """This computer's part of a control: the record's targets, and whether every target
            asked for is open."""
            if args.storage_only:
                if not stored:
                    raise ValueError("A storage control needs a storage target")
                results = [connect(address, number, args.timeout) if apart else None
                           for (_, address, number, _), apart in zip(targets, storage)]
                return results, all(x == "open" for x, apart in zip(results, storage) if apart)
            other = None
            if stored:
                other = storage_record(args.storage_control, fingerprint, storage, phase, run, host_digest)
            results = [other["targets"][index] if apart else connect(address, number, args.timeout)
                       for index, ((_, address, number, _), apart) in enumerate(zip(targets, storage))]
            return results, all(x == "open" for x in results)

        prefix = "storage-" if args.storage_only else ""
        if args.mode == "control-before":
            if not args.out:
                raise ValueError("A result file is required")
            results, reached = control("before")
            session = run if stored else uuid.uuid4().hex
            save(args.out, {"phase": prefix + "before", "session": session, "inventory": fingerprint, "targets": results, "observed_at": time.time()})
            print("Control before: " + ("all targets reachable" if reached else "unproven"))
            return 0 if reached else 1

        if not args.before:
            raise ValueError("A control-before result is required")
        before = load_json(args.before)
        check_record(before, fingerprint, len(targets), "before")
        if stored and before["session"] != run:
            raise ValueError("The control before belongs to another run")
        if args.mode == "host":
            if not args.out or any(value != "open" for value in before["targets"]):
                raise ValueError("Every target needs a reachable control before the host check")
            results = [connect(address, number, args.timeout) for _, address, number, _ in targets]
            public_result = connect(*public, args.timeout)
            save(args.out, {"phase": "host", "session": before["session"], "inventory": fingerprint, "targets": results, "public": public_result})
            print("Host observations captured; a control-after check is required")
            return 2 if public_result == "open" and all(x in {"refused", "timeout"} for x in results) else 1

        if args.mode == "guest":
            if not args.out or not args.observed or any(value != "open" for value in before["targets"]):
                raise ValueError("Every target needs a reachable control before the guest check")
            observed = load_json(args.observed)
            if not isinstance(observed, dict) or (observed.get("run"), observed.get("inventory")) != (run, fingerprint):
                raise ValueError("The guest observations belong to another run or list")
            states, public_result, github_ok = guest_record(observed, targets, args.local_subnet, storage)
            save(args.out, {"phase": "host", "guest": True, "session": before["session"], "inventory": fingerprint, "targets": states, "public": public_result, "github": github_ok})
            print("Guest observations captured; a control-after check is required")
            blocked = all(state in {"refused", "timeout"} for state in states)
            return 2 if github_ok and public_result == "open" and blocked else 1

        if not args.host_result:
            raise ValueError("A host result is required")
        host_bytes = Path(args.host_result).read_bytes()
        host = json.loads(host_bytes)
        check_record(host, fingerprint, len(targets), "host")
        if host["session"] != before["session"]:
            raise ValueError("The observation sessions do not match")
        host_digest = hashlib.sha256(host_bytes).hexdigest()
        if args.mode == "control-after":
            if not args.out:
                raise ValueError("A result file is required")
            results, reached = control("after", host_digest)
            save(args.out, {"phase": prefix + "after", "session": before["session"], "inventory": fingerprint, "host_result": host_digest, "targets": results, "observed_at": time.time()})
            print("Control after: " + ("all targets reachable" if reached else "unproven"))
            return 0 if reached else 1

        guest = host.get("guest") is True
        if not args.after or (not guest and not args.pod_result):
            raise ValueError("A control-after result and pod result are required")
        if not guest:
            pod = load_json(args.pod_result)
            check_record(pod, fingerprint, len(targets), "pod")
        after = load_json(args.after)
        check_record(after, fingerprint, len(targets), "after")
        if after["session"] != before["session"] or after.get("host_result") != host_digest:
            raise ValueError("The observations do not belong to the same run")
        first_time = before.get("observed_at")
        last_time = after.get("observed_at")
        if not isinstance(first_time, (int, float)) or not isinstance(last_time, (int, float)) or not 0 <= last_time - first_time <= CONTROL_WINDOW_SECONDS:
            raise ValueError("The controls must bracket one run within fifteen minutes")
        if stored:
            apart_before = storage_record(args.storage_before, fingerprint, storage, "before", run)
            apart_after = storage_record(args.storage_after, fingerprint, storage, "after", run, host_digest)
            # Both times are the other computer's, so no two clocks are compared.
            apart_seconds = apart_after["observed_at"] - apart_before["observed_at"]
            if not 0 <= apart_seconds <= CONTROL_WINDOW_SECONDS:
                raise StorageUnproven("The storage controls are out of time")
        if guest:
            github_ok = host.get("github") is True
            print("GitHub: reachable" if github_ok else "GitHub: unproven")
            inside, ok = "the Windows guest", host.get("public") == "open" and github_ok
        else:
            pod_ok = pod.get("github") is True and all(result == "refused" for result in pod["targets"])
            print("Runner pod: passed" if pod_ok else "Runner pod: unproven")
            inside, ok = "the CI host", host.get("public") == "open" and pod_ok
        for index, (first, observed, last) in enumerate(zip(before["targets"], host["targets"], after["targets"]), 1):
            passed = first == last == "open" and observed in {"refused", "timeout"}
            verdict = "blocked from " + inside if passed else "unproven"
            if guest and observed == "open":
                verdict = "reached from " + inside
            print(f"Target {index}: {verdict}")
            if storage[index - 1]:
                # One line with no address, short enough and plain enough for a job's receipt.
                word = "blocked" if passed else "reached" if observed == "open" else "unproven"
                print(f"Storage target {index}: {word} ({observed}), k8s-main reached it before and after, {round(apart_seconds)} s apart")
            ok = ok and passed
        # For the caller: the one target can be listed twice, and every row has to agree.
        if stored and all(state in {"refused", "timeout"} for state, apart in zip(host["targets"], storage) if apart):
            print("Storage target blocked")
        print("Public address: reachable" if host.get("public") == "open" else "Public address: unproven")
        return 0 if ok else 1
    except StorageUnproven:
        print("The storage control is missing, invalid or out of time", file=sys.stderr)
        return 3
    except ValueError as error:
        if str(error) == "UDP forwards require independent evidence":
            print("UDP forwards: unproven; the probe uses TCP only", file=sys.stderr)
        elif str(error) == "The storage target is missing":
            print("The target list lacks the storage network's iSCSI target", file=sys.stderr)
        elif str(error) == "A required target is missing":
            print("The target list lacks a required SSH target of the CI machine or of its Proxmox node", file=sys.stderr)
        else:
            print("Probe input or evidence is missing, invalid or unproven", file=sys.stderr)
        return 1
    except (OSError, TypeError):
        print("Probe input or evidence is missing, invalid or unproven", file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
