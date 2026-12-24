"""Jinja filters for cluster.yml: the refusals of the cluster check and the reading of `pvecm status`.

They are plain functions of the facts files/pve-cluster-facts.py prints, so
`python3 -m unittest discover -s tests` checks every refusal without a Proxmox host.
"""

import json
import re

CLOCK_TOLERANCE_SECONDS = 5


def _major(version):
    match = re.match(r"(\d+)\.", version or "")
    return int(match.group(1)) if match else None


def _identity(name, address):
    return ((name or "").lower(), address)


def _members(facts):
    return {_identity(entry["name"], entry["address"]) for entry in facts["corosync"]["nodes"]}


def pve_cluster_problems(first, new, settings):
    """Every reason the join must not start, as a list of sentences; empty when it may.

    `first` and `new` are the facts of pve-next and of the new node. `settings` holds the cluster
    `name`, the two 1Password addresses `first_host` and `new_host`, the UniFi `reservations`
    (a dict from address to {"mac": ...} for every address the router reserves), the `reach`
    results, whether pve-next's root password `api_login` worked, and the two switches
    `restrict_local_lvm`. A new node that already has a corosync.conf is a join that ran before: it
    is accepted only as a member of exactly this two-node cluster, and then only what follows the
    join is repeated.
    """
    problems = []
    name = settings["name"]
    for label, facts in (("pve-next", first), ("The new node", new)):
        if _major(facts.get("pve_manager")) != 9:
            problems.append(
                "%s runs pve-manager %s, not a 9.x release. Both nodes must run Proxmox VE 9."
                % (label, facts.get("pve_manager") or "of an unknown version")
            )

    first_identity = _identity(first["hostname"], settings["first_host"])
    new_identity = _identity(new["hostname"], settings["new_host"])
    resume = bool(new["corosync"]["present"])
    if new["guests"]:
        problems.append(
            "The new node holds %d guest(s) (%s). Joining replaces its /etc/pve with the cluster's, so a node with guests would lose their configuration. Move or delete them first."
            % (len(new["guests"]), ", ".join("%s %s" % (guest["type"], guest["id"]) for guest in new["guests"]))
        )
    if first["hostname"].lower() == new["hostname"].lower():
        problems.append('Both nodes report the name "%s". Each node of a cluster needs its own name.' % first["hostname"])

    if first["corosync"]["present"]:
        if first["corosync"]["cluster_name"] != name:
            problems.append(
                'pve-next is already in the cluster "%s", not "%s".' % (first["corosync"]["cluster_name"], name)
            )
        # Names and addresses both: a cluster that lists the same short name at another address,
        # or members this play did not name, is a different cluster.
        wanted = {first_identity, new_identity} if resume else {first_identity}
        if _members(first) != wanted:
            problems.append(
                "pve-next's cluster lists %s, not exactly %s."
                % (_listing(_members(first)), _listing(wanted))
            )
    if resume:
        if not first["corosync"]["present"]:
            problems.append("The new node already has a corosync.conf but pve-next is in no cluster, so it is in a cluster or was in one. Remove that cluster configuration first (see the README's rollback).")
        if new["corosync"]["cluster_name"] != name or _members(new) != {first_identity, new_identity}:
            problems.append("The new node's cluster is not the two-node cluster \"%s\" of pve-next and this node." % name)

    if abs(first["epoch"] - new["epoch"]) > CLOCK_TOLERANCE_SECONDS:
        problems.append(
            "The clocks of the two nodes differ by %.0f seconds (the limit is %d). Fix time synchronization first."
            % (abs(first["epoch"] - new["epoch"]), CLOCK_TOLERANCE_SECONDS)
        )

    problems.extend(
        pve_reach_problems(
            settings.get("reach", {}),
            settings.get("corosync_hosts", []),
            settings.get("directions", []),
            settings.get("tcp_ports", []),
            settings.get("single_member", []),
        )
    )

    for label, facts, host in (("pve-next", first, settings["first_host"]), ("The new node", new, settings["new_host"])):
        problems.extend(_address_problems(label, facts["bridge"], host, settings.get("reservations", {})))

    storages = settings.get("storages")
    if storages is not None and settings.get("restrict_local_lvm") and not new["thin_pool"] and not resume:
        if not pve_storage_list_ok(storages.get("new")) or not pve_storage_list_ok(storages.get("first")):
            problems.append("The storages of a node could not be read, so the new node's own storages cannot be kept for the join.")
        else:
            own = json.loads(storages["new"])
            problems.extend(pve_storages_unrepresentable(own))
            problems.extend(pve_storage_conflicts(own, json.loads(storages["first"]), new["hostname"]))

    if not new["thin_pool"] and not settings.get("restrict_local_lvm"):
        problems.append(
            "The new node has no LVM-thin pool pve/data, so the cluster's local-lvm storage would be broken on it. Restrict local-lvm to pve-next first (PVE_CLUSTER_RESTRICT_LOCAL_LVM=confirmed does it before the join), and add the node's own storage after the join."
        )

    witness = settings.get("witness")
    if witness is not None:
        if not witness["tcp"]:
            problems.append("The PBS VM's qnetd port does not answer from both nodes. Run pbs:deploy with PBS_QDEVICE=1 first.")
        for state in witness.get("endpoints", []):
            if state["state"] == "other":
                problems.append("A node's Qdevice talks to another witness than the PBS VM. Remove it with pvecm qdevice remove first.")
                break
        if witness.get("endpoints") and any(state["state"] == "ours" for state in witness["endpoints"]) and not witness.get("configured"):
            problems.append("The Qdevice is set up for the PBS VM on one node only. Remove it with pvecm qdevice remove and set it up again.")
        if witness.get("configured") and not all(state["connected"] for state in witness["endpoints"]):
            problems.append("The Qdevice is set up for the PBS VM but not connected on both nodes.")
        if not witness["login"] and not witness.get("configured"):
            problems.append("pve-next cannot log in to the PBS VM as root with its own key, which the Qdevice setup needs. Run pbs:deploy with PBS_QDEVICE=1 first.")
        if not witness.get("keys_agree", True):
            problems.append("A node sees another SSH host key at the PBS VM's address than the one verified for it (pbs/ssh-host-key), so that node is not talking to the PBS VM.")

    expected = settings.get("expected_names")
    if expected is not None:
        for label, host, facts in (("pve-next", settings["first_host"], first), ("The new node", settings["new_host"], new)):
            if facts["hostname"] != expected.get(host):
                problems.append(
                    "The machine at %s's address reports the name %s, not %s, so the address does not reach that node."
                    % (label, facts["hostname"], expected.get(host))
                )

    for label, host, facts in (("pve-next", settings["first_host"], first), ("The new node", settings["new_host"], new)):
        peer_certs = settings.get("peer_certs")
        if peer_certs is not None and not peer_certs.get(host):
            problems.append(
                "%s's API certificate, seen from the other node, is not the one read over SSH, so the SSH connection or the API is not the node it names." % label
            )

    if settings.get("controller_certs") is not None and not settings["controller_certs"].get(settings["new_host"]):
        problems.append("The new node's API did not present the certificate read from it over SSH, as seen from the controller.")
    if not first.get("fingerprint"):
        problems.append("pve-next has no API certificate to compare the API's peer with.")
    elif not settings.get("api_peer"):
        problems.append("The API at pve-next's address did not present pve-next's certificate, so the password was not sent to it.")
    elif not settings.get("api_login"):
        problems.append("pve-next's root password from 1Password did not log in to its API.")
    return problems


def _listing(identities):
    return ", ".join("%s at %s" % (name, address) for name, address in sorted(identities, key=str)) or "no node"


def _address_problems(label, bridge, host, reservations):
    problems = []
    if bridge["method"] == "static":
        if bridge["address"] != host:
            problems.append(
                "%s has the static address %s, which is not the address in its 1Password item." % (label, bridge["address"])
            )
    elif bridge["method"] == "dhcp":
        if bridge["address"] != host:
            problems.append("%s has the address %s from DHCP, not the address in its 1Password item." % (label, bridge["address"]))
        macs = (reservations.get(host) or {}).get("macs") or []
        if not macs:
            problems.append("The router has no DHCP reservation of the address in %s's 1Password item. Run unifi:node-address-apply." % label)
        elif len(macs) != 1:
            problems.append("The router holds the address in %s's 1Password item for %d machines, so the reservation is ambiguous." % (label, len(macs)))
        elif not bridge["mac"]:
            problems.append("The MAC of %s's bridge could not be read, so its reservation cannot be matched to it." % label)
        elif macs[0].lower() != bridge["mac"].lower():
            problems.append("The router reserves the address in %s's 1Password item for another machine than this node." % label)
    else:
        problems.append("%s has no vmbr0 stanza that is dhcp or static, so its address cannot be judged." % label)
    return problems


def pve_reach_problems(reach, corosync_hosts=(), directions=(), tcp_ports=(), single_member=()):
    """The ports that did not get through, or were not probed. `reach` maps "a to b" to {"tcp": {port: bool}, "udp": {...}}.

    Every named direction and TCP port must have been probed. A UDP port the receiver had already
    bound counts only when corosync itself holds that socket and corosync shows a connected link to
    this sender on that very port (`linked_ports`). A receiver that is a one-node cluster
    (`single_member`) has no link yet, so a port corosync holds there is excused without one and
    reported as unproven (`pve_reach_unproven`).
    """
    problems = []
    for direction in directions:
        if direction not in reach:
            problems.append("The ports from %s were not probed." % direction)
    for direction, result in sorted(reach.items()):
        for port in tcp_ports:
            if str(port) not in {str(known) for known in result.get("tcp", {})}:
                problems.append("TCP %s from %s was not probed." % (port, direction))
        for port, ok in sorted(result.get("tcp", {}).items()):
            if not ok:
                problems.append("TCP %s does not reach from %s." % (port, direction))
        udp = result.get("udp")
        if udp is None:
            problems.append("UDP from %s was not probed." % direction)
            continue
        if udp.get("errors"):
            problems.append("UDP %s could not be listened on at %s for a reason other than being in use." % (_ranges(udp["errors"]), direction.split(" to ")[-1]))
        receiver = direction.split(" to ")[-1]
        held = [port for port in udp["busy"] if port in udp.get("held_by_corosync", [])]
        exempt = held if receiver in single_member else [port for port in held if port in udp.get("linked_ports", [])]
        missing = [port for port in udp["expected"] if port not in udp["received"] and port not in exempt and port not in udp.get("errors", [])]
        if missing:
            problems.append("UDP %s does not reach from %s." % (_ranges(missing), direction))
    return problems


def pve_reach_unproven(reach, corosync_hosts=(), single_member=()):
    """The busy UDP ports that were excused without a probe packet, each with what excused it."""
    lines = []
    for direction, result in sorted(reach.items()):
        udp = result.get("udp")
        if udp is None:
            continue
        receiver = direction.split(" to ")[-1]
        held = [port for port in udp["busy"] if port not in udp["received"] and port in udp.get("held_by_corosync", [])]
        if receiver in single_member and held:
            lines.append("UDP %s into %s is held by corosync of a cluster of one node, so no link to prove it exists yet; the join proves it." % (_ranges(held), receiver))
            continue
        linked = [port for port in held if port in udp.get("linked_ports", [])]
        if linked:
            lines.append("UDP %s into %s is held by corosync and was not probed; corosync shows the link on that port connected." % (_ranges(linked), receiver))
    return lines


def pve_join_result(text, rc=None):
    """What the join helper reported: {"ok": bool, "message": str}. Output that is not the helper's JSON object is a fixed, safe reason."""
    try:
        result = json.loads(text or "")
    except ValueError:
        result = None
    if isinstance(result, dict) and isinstance(result.get("ok"), bool) and isinstance(result.get("message"), str):
        return {"ok": result["ok"], "message": result["message"]}
    return {"ok": False, "message": "The join helper returned nothing usable (status %s), so the state of the join is unknown." % rc}


def pve_host_keys_match(scans, pinned):
    """True when every scan of a host's keys holds exactly the pinned key (type and blob)."""
    wanted = str(pinned).split()[:2]
    if len(wanted) != 2 or not scans:
        return False
    for scan in scans:
        keys = [line.split()[1:3] for line in str(scan).splitlines() if line.strip() and not line.startswith("#")]
        if keys != [wanted]:
            return False
    return True


def pve_udp_held_by_corosync(text, ports):
    """The ports among `ports` that `ss -H -lunp` shows bound by the corosync process."""
    held = set()
    for line in (text or "").splitlines():
        match = re.match(r"^\S+\s+\d+\s+\d+\s+\S*:(\d+)\s.*users:\(\(\"corosync\"", line.strip())
        if match and int(match.group(1)) in {int(port) for port in ports}:
            held.add(int(match.group(1)))
    return sorted(held)


def pve_all_reached(results, expected):
    """True when `results` hold exactly `expected` probes and none of them failed or was unreachable."""
    results = list(results or [])
    return len(results) == expected and not any(r.get("failed") or r.get("unreachable") for r in results)


def pve_qdevice_endpoints(outputs, endpoint):
    """For each node's `corosync-qdevice-tool -s` output: {"state": "none"|"ours"|"other", "connected": bool}.

    "ours" is a QNetd host line of exactly `endpoint` (address and port); "other" is any other one.
    """
    results = []
    for text in outputs:
        match = re.search(r"(?m)^\s*QNetd host:\s*(\S+)\s*$", text or "")
        if not match:
            results.append({"state": "none", "connected": False})
            continue
        connected = re.search(r"(?mi)^\s*State:\s*Connected\s*$", text) is not None
        results.append({"state": "ours" if match.group(1) == endpoint else "other", "connected": connected})
    return results


def pve_qdevice_plan(config, outputs, host, port):
    """What to do about the third vote, from the cluster's configuration and each node's own health.

    `config` is /etc/pve/corosync.conf, `outputs` each node's `corosync-qdevice-tool -s`, `host` and
    `port` the PBS VM's qnetd endpoint. Returns {"action": "setup"|"keep"|"refuse", "reason": ...}:
    setup when neither the configuration nor any node has a Qdevice, keep when the configuration
    names the PBS VM and every node is connected to it, and refuse every state between those, so a
    flag on one node or a half-written configuration never decides.
    """
    match = re.search(r"(?ms)^\s*device\s*\{.*?^\s*host:\s*(\S+)\s*$", config or "")
    configured = match.group(1) if match else None
    states = pve_qdevice_endpoints(outputs, "%s:%s" % (host, port))
    if configured is None and all(state["state"] == "none" for state in states):
        return {"action": "setup", "reason": "no Qdevice in the cluster configuration or on a node"}
    if configured == host and all(state["state"] == "ours" and state["connected"] for state in states):
        return {"action": "keep", "reason": "the configuration names the PBS VM and every node is connected to it"}
    return {
        "action": "refuse",
        "reason": "the cluster configuration names %s as its Qdevice host and the nodes show %s; remove it with pvecm qdevice remove and set it up again"
        % (configured or "none", ", ".join("%s%s" % (state["state"], " connected" if state["connected"] else "") for state in states)),
    }


def pve_link_ports(text, peer):
    """The ports of the connected knet links to `peer` in `corosync-cfgtool -n` output.

    A link line reads `LINK: 0 udp (local->peer:5405) enabled connected mtu: 1397`; one without
    a port, or not connected, names no port.
    """
    ports = []
    for line in (text or "").splitlines():
        match = re.search(r"\bLINK:.*\(\S+->%s:(\d+)\)" % re.escape(peer), line)
        if match and re.search(r"\bconnected\b", line) and "disconnected" not in line:
            ports.append(int(match.group(1)))
    return sorted(set(ports))


def _ranges(ports):
    ports = sorted(ports)
    spans = []
    for port in ports:
        if spans and spans[-1][1] == port - 1:
            spans[-1][1] = port
        else:
            spans.append([port, port])
    return ", ".join(str(a) if a == b else "%d-%d" % (a, b) for a, b in spans)


def pve_udp_expected(ports):
    first, _, last = str(ports).partition("-")
    return list(range(int(first), int(last or first) + 1))


def pvecm_status(text):
    """The votes and flags of `pvecm status`: expected and total votes, the flags and whether it is quorate."""
    def number(label):
        match = re.search(r"^%s:\s*(\d+)" % label, text or "", re.M)
        return int(match.group(1)) if match else None

    flags = re.search(r"^Flags:\s*(.*)$", text or "", re.M)
    flags = flags.group(1).split() if flags else []
    name = re.search(r"^Name:\s*(\S+)", text or "", re.M)
    return {
        "expected": number("Expected votes"),
        "total": number("Total votes"),
        "nodes": number("Nodes"),
        "flags": flags,
        "quorate": "Quorate" in flags,
        "cluster_name": name.group(1) if name else None,
    }


def pve_active_storages(text):
    """The ids of the active storages in `pvesh get .../storage --output-format json`; none for output that is not that list."""
    try:
        entries = json.loads(text or "")
    except ValueError:
        return []
    if not isinstance(entries, list):
        return []
    return [entry["storage"] for entry in entries if isinstance(entry, dict) and entry.get("active") == 1 and "storage" in entry]


def pve_version_lines(first, new):
    return [
        "pve-next: pve-manager %s" % first["pve_manager"],
        "new node (%s): pve-manager %s" % (new["hostname"], new["pve_manager"]),
    ]


def pve_storage_list_ok(text):
    """Whether `text` is a JSON list of storages, each with an id and a type."""
    try:
        entries = json.loads(text or "")
    except ValueError:
        return False
    return isinstance(entries, list) and all(isinstance(e, dict) and e.get("storage") and e.get("type") for e in entries)


def _by_name(storages):
    return {entry["storage"]: entry for entry in storages}


def _content(entry):
    return set(filter(None, str(entry.get("content") or "").split(",")))


# What a directory storage can carry that pvesm add takes back, in the option names pvesm uses.
# A key of the entry that is in neither list is not known to be restorable, so it is refused.
_STORAGE_OPTIONS = {
    "path": "--path",
    "content": "--content",
    "content-dirs": "--content-dirs",
    "is_mountpoint": "--is_mountpoint",
    "disable": "--disable",
    "shared": "--shared",
    "mkdir": "--mkdir",
    "preallocation": "--preallocation",
    "prune-backups": "--prune-backups",
    "max-protected-backups": "--max-protected-backups",
    "snapshot-as-volume-chain": "--snapshot-as-volume-chain",
}
_STORAGE_IDENTITY = {"storage", "type", "nodes", "digest"}


def _same(key, a, b):
    if key == "content":
        return _content({"content": a}) == _content({"content": b})
    return _setting(a) == _setting(b)


def _setting(value):
    if value is True:
        return "1"
    if value is False:
        return "0"
    return str(value)


def pve_storages_unrepresentable(own):
    """What of the new node's own storages cannot be put back with every setting after the join."""
    problems = []
    for entry in own:
        if entry["type"] != "dir":
            problems.append(
                "The new node has the storage %s of type %s, which cannot be put back after the join. Remove it first." % (entry["storage"], entry["type"])
            )
            continue
        unknown = sorted(key for key in entry if key not in _STORAGE_OPTIONS and key not in _STORAGE_IDENTITY)
        if unknown:
            problems.append(
                "The new node's storage %s has the setting %s, which the join cannot put back. Remove the setting or the storage first."
                % (entry["storage"], ", ".join(unknown))
            )
    return problems


def pve_storage_add_args(entry, new_hostname):
    """The pvesm add arguments that recreate a directory storage with every setting it had, restricted to the new node."""
    args = ["pvesm", "add", "dir", entry["storage"]]
    for key, option in _STORAGE_OPTIONS.items():
        if key in entry:
            args += [option, _setting(entry[key])]
    return args + ["--nodes", new_hostname]


def pve_storage_conflicts(own, now, new_hostname=None):
    """A storage of the cluster that has the id of one the new node had but is another storage.

    Another type, or another value of any setting the entry had, makes it another storage, and so
    does a restriction to nodes that leave the new node out.
    """
    current = _by_name(now)
    problems = []
    for entry in own:
        other = current.get(entry["storage"])
        if other is None:
            continue
        differing = [key for key in _STORAGE_OPTIONS if key in entry and (key not in other or not _same(key, other[key], entry[key]))]
        if other.get("type") != entry["type"] or differing:
            problems.append(
                "The cluster has a storage %s that is not the new node's own (%s %s against %s %s%s). Rename one of them and run the join again."
                % (
                    entry["storage"],
                    other.get("type"),
                    other.get("path", ""),
                    entry["type"],
                    entry.get("path", ""),
                    ", differing in " + ", ".join(differing) if differing else "",
                )
            )
        elif new_hostname and other.get("nodes") and new_hostname not in str(other["nodes"]).split(","):
            problems.append(
                "The cluster has a storage %s restricted to %s, which leaves the new node out. Rename one of them and run the join again."
                % (entry["storage"], other["nodes"])
            )
    return problems


def pve_storages_back_problems(own, now, new_hostname):
    """What the new node still shows differently from its own directory storages after they were put back."""
    present = _by_name(now)
    problems = pve_storage_conflicts(own, now, new_hostname)
    problems += ["The storage %s is not in the cluster after it was put back." % e["storage"] for e in own if e["type"] == "dir" and e["storage"] not in present]
    return problems


def pve_storages_expected_active(own):
    """The ids of the restored storages that the new node must show as active: those not disabled."""
    return [entry["storage"] for entry in own if entry["type"] == "dir" and _setting(entry.get("disable", 0)) in ("0", "")]


def pve_storages_to_restore(own, now):
    """The directory storages the new node had and the cluster no longer has."""
    current = _by_name(now)
    return [entry for entry in own if entry["type"] == "dir" and entry["storage"] not in current]


def pve_storages_lost(own, now):
    """The storages of another kind than a directory that the new node had and the cluster no longer has."""
    current = _by_name(now)
    return [entry for entry in own if entry["type"] != "dir" and entry["storage"] not in current]


class FilterModule:
    def filters(self):
        return {
            "pve_cluster_problems": pve_cluster_problems,
            "pve_udp_expected": pve_udp_expected,
            "pve_reach_unproven": pve_reach_unproven,
            "pve_link_ports": pve_link_ports,
            "pve_all_reached": pve_all_reached,
            "pve_qdevice_endpoints": pve_qdevice_endpoints,
            "pve_qdevice_plan": pve_qdevice_plan,
            "pve_udp_held_by_corosync": pve_udp_held_by_corosync,
            "pve_host_keys_match": pve_host_keys_match,
            "pve_join_result": pve_join_result,
            "pvecm_status": pvecm_status,
            "pve_version_lines": pve_version_lines,
            "pve_active_storages": pve_active_storages,
            "pve_storage_list_ok": pve_storage_list_ok,
            "pve_storage_conflicts": pve_storage_conflicts,
            "pve_storages_unrepresentable": pve_storages_unrepresentable,
            "pve_storages_back_problems": pve_storages_back_problems,
            "pve_storage_add_args": pve_storage_add_args,
            "pve_storages_expected_active": pve_storages_expected_active,
            "pve_storages_to_restore": pve_storages_to_restore,
            "pve_storages_lost": pve_storages_lost,
        }
