"""Jinja filters for cluster.yml: the refusals of the cluster check and what the join reads back.

They are plain functions of the facts files/pve-cluster-facts.py prints and of what Proxmox VE
prints, so `python3 -m unittest discover -s tests` checks every one without a Proxmox host.
"""

import base64
import hashlib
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
    """Every reason the two nodes cannot form the cluster, as a list of sentences; empty when they can.

    `first` and `new` are the facts of pve-next and of the new node. `settings` holds the cluster
    `name`, the two 1Password addresses `first_host` and `new_host`, the UniFi `reservations`
    (a dict from address to {"macs": [...]} for every address the router reserves), the `reach`
    results, whether pve-next's root password `api_login` worked, `restrict_local_lvm` and the
    `witness` result. A new node that already has a corosync.conf is accepted only as a member of
    exactly this two-node cluster.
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
    # Only a join replaces the new node's /etc/pve, so the guests of a node that is a member are safe.
    if new["guests"] and not resume:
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
        if not resume and _members(first) == {first_identity, new_identity}:
            # Said alone: pve-next has no quorum in this state, and whatever else fails follows from that.
            return [
                "pve-next's cluster already lists the new node, which holds no part of the cluster: an earlier join stopped between the two. Take %s off pve-next again (README, \"Going back\", \"The new node was added but never joined\"), then join again."
                % new["hostname"]
            ]
        if not resume and not first["baseline"]:
            problems.append(
                "pve-next is already in the cluster, but what it had before is not saved on it, so there would be nothing to go back to. Take pve-next out of the cluster (README, \"Going back\"), then join again."
            )
        if _members(first) != wanted:
            problems.append(
                "pve-next's cluster lists %s, not exactly %s."
                % (_listing(_members(first)), _listing(wanted))
            )
    if resume:
        if not first["corosync"]["present"]:
            problems.append(
                "The new node already has a corosync.conf that lists %s, but pve-next is in no cluster, so the node is in a cluster of its own or was in one. The check stops here and changes nothing."
                % _listing(_members(new))
            )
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
            settings.get("directions", []),
            settings.get("tcp_ports", []),
            settings.get("single_member", []),
        )
    )

    probed = set(settings.get("udp_expected", []))
    for label, facts in (("pve-next", first), ("The new node", new)):
        if facts["corosync"]["present"]:
            ports = facts["corosync"].get("link_ports")
            running = facts["corosync"].get("runtime_link_ports")
            if not ports:
                problems.append("The corosync.conf of %s names no link, so the UDP ports its cluster traffic uses cannot be told." % label)
            elif running is None:
                problems.append(
                    "The corosync of %s did not report the UDP ports it runs on, so its corosync.conf does not show them: the daemon is stopped or does not answer."
                    % label
                )
            elif {str(link): int(port) for link, port in ports.items()} != {str(link): int(port) for link, port in running.items()}:
                problems.append(
                    "The corosync.conf of %s places its links on %s, but the running corosync uses %s. The check cannot tell which ports get the cluster traffic until the daemon runs what the file says."
                    % (label, _listing_ports(ports), _listing_ports(running))
                )
            elif not {int(port) for port in running.values()} <= probed:
                problems.append(
                    "%s's corosync uses UDP %s, which the check does not probe (it probes %s). It cannot show that those ports get through."
                    % (label, _ranges({int(port) for port in running.values()} - probed), _ranges(probed))
                )

    for label, facts, host in (("pve-next", first, settings["first_host"]), ("The new node", new, settings["new_host"])):
        problems.extend(_address_problems(label, facts["bridge"], host, settings.get("reservations", {})))

    if not new["thin_pool"] and not settings.get("restrict_local_lvm"):
        problems.append(
            "The new node has no LVM-thin pool pve/data, so the cluster's local-lvm storage would be broken on it. Set PVE_CLUSTER_RESTRICT_LOCAL_LVM=confirmed to accept that local-lvm will be restricted to pve-next when the cluster is formed."
        )

    if not resume:
        problems.extend(_storage_problems(first, new))

    witness = settings.get("witness")
    if witness is not None:
        plan = pve_qdevice_plan(first, new, witness["endpoint"])
        if plan["action"] == "refuse":
            problems.append(plan["reason"])
        problems.extend(_witness_problems(witness))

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


def pve_qdevice_plan(first, new, endpoint):
    """What to do about the third vote: {"action": "setup"|"keep"|"refuse", "reason": sentence or None}.

    It rests on the cluster's configuration and on each node's own daemon together. "setup" needs a
    configuration without a device and no daemon running; "keep" needs both nodes connected to
    exactly `endpoint` (address:port) and the configuration naming its address. Everything between
    those is refused, a read that failed included, so no second setup is started on a guess.
    """
    nodes = (("pve-next", first), ("The new node", new))
    unread = [label for label, facts in nodes if facts["qdevice"]["status"] == "unknown"]
    if unread:
        return {"action": "refuse", "reason": "%s did not say whether it has a witness (corosync-qdevice-tool -s), so the third vote cannot be judged." % " and ".join(unread)}
    device = first["corosync"].get("device")
    if device is None and new["corosync"].get("device") is None and all(facts["qdevice"]["status"] != "running" for _, facts in nodes):
        return {"action": "setup", "reason": None}
    host = endpoint.rsplit(":", 1)[0]
    if all(facts["corosync"].get("device") == {"model": "net", "host": host} and facts["qdevice"]["status"] == "running" and facts["qdevice"]["endpoint"] == endpoint and facts["qdevice"]["state"] == "Connected" for _, facts in nodes):
        return {"action": "keep", "reason": None}
    shown = ", ".join("%s: %s" % (label, " ".join(part for part in (facts["qdevice"]["status"], facts["qdevice"]["endpoint"], facts["qdevice"]["state"]) if part)) for label, facts in nodes)
    return {
        "action": "refuse",
        "reason": "The cluster has a third vote that is not both nodes connected to the PBS VM: corosync.conf names %s, and the nodes report %s. If the vote was set up only a moment ago, run it again in a minute. If the PBS VM or its corosync-qnetd is down, bring it back; otherwise run pvecm qdevice remove on pve-next and join again."
        % ((device or {}).get("host") or "no readable witness", shown),
    }


def _witness_problems(witness):
    """What of the PBS VM is not ready to hold the third vote, from the reads of tasks/cluster-witness.yml."""
    if not witness["keys_agree"]:
        return ["A node could not complete an SSH key exchange with the PBS VM under the host key verified for it (pbs/ssh-host-key): it is unreachable or answers with another key, so it is not talking to the PBS VM."]
    problems = []
    prepare = "Prepare it with yarn nx run pbs:deploy-qdevice."
    for host in witness["closed_from"]:
        problems.append("The PBS VM's vote port (TCP %s) does not answer %s. %s" % (witness["endpoint"].rsplit(":", 1)[1], host, prepare))
    if not witness["login"]:
        problems.append("The PBS VM could not be logged in to with the account and password from 1Password (pbs/username, pbs/password), or that account cannot use sudo there, so the setup key could be neither granted nor taken away. %s" % witness["login_error"])
        return problems
    if not witness["service"]:
        problems.append("corosync-qnetd is not running on the PBS VM. " + prepare)
    if not witness["root_keys"]:
        problems.append("The PBS VM's sshd does not let root log in with a key, which pvecm qdevice setup needs for the few minutes of the setup.")
    return problems


def pve_root_key_login(settings):
    """True when the lines `sshd -T` printed for root let root log in with a key."""
    lines = set(settings)
    # sshd prints prohibit-password under its older name.
    allowed = {"permitrootlogin yes", "permitrootlogin prohibit-password", "permitrootlogin without-password"}
    return bool(lines & allowed) and "pubkeyauthentication yes" in lines


# What Proxmox VE means when a directory storage does not name a setting, so a setting that is
# only spelled out compares equal to one left out, and one that was added does not.
_STORAGE_DEFAULTS = {
    "shared": "0", "disable": "0", "is_mountpoint": "0", "mkdir": "1", "create-base-path": "1", "create-subdirs": "1",
    "preallocation": "metadata", "prune-backups": "keep-all=1", "snapshot-as-volume-chain": "0",
}
# Not settings of the storage: its id, what this comparison treats on its own, and the file's own bookkeeping.
_STORAGE_IDENTITY = {"storage", "nodes", "digest", "priority"}
# Every option of a directory storage that `pvesm add dir` takes back (PVE::Storage::DirPlugin::options).
_STORAGE_OPTIONS = (
    "path", "content", "content-dirs", "shared", "disable", "prune-backups", "max-protected-backups", "format", "mkdir",
    "create-base-path", "create-subdirs", "is_mountpoint", "bwlimit", "preallocation", "snapshot-as-volume-chain",
)
# The storages every installation has. Proxmox VE itself keeps `local` the same type and path on every node.
_INSTALLED_STORAGES = ("local", "local-lvm")


def _setting(key, value):
    text = {True: "1", False: "0", "yes": "1", "no": "0"}.get(value, str(value))
    return ",".join(sorted(filter(None, text.split(",")))) if key in ("content", "prune-backups") else text


def _effective(entry):
    settings = {key: _setting(key, value) for key, value in entry.items() if key not in _STORAGE_IDENTITY}
    return dict(_STORAGE_DEFAULTS, **settings) if entry["type"] == "dir" else settings


def pve_storage_differences(one, other):
    """The settings in which two storages differ in effect, compared both ways: one that only `other` has counts."""
    a, b = _effective(one), _effective(other)
    return sorted(key for key in set(a) | set(b) if a.get(key) != b.get(key))


def pve_storages_replaced(first, new):
    """The storages every installation has whose settings on the new node give way to the cluster's: {"storage", "settings"}.

    Only for a node with the thin pool: its guests' disks go to local-lvm, so what `local` may hold is
    the cluster's choice. On a node without the pool `local` may be the only place for them, so there
    a difference is refused instead.
    """
    if not new["thin_pool"]:
        return []
    cluster = {entry["storage"]: entry for entry in first["storages"]}
    replaced = []
    for entry in new["storages"]:
        if entry["storage"] in _INSTALLED_STORAGES and entry["storage"] in cluster:
            differing = pve_storage_differences(entry, cluster[entry["storage"]])
            if differing and not {"type", "path", "vgname", "thinpool"} & set(differing):
                replaced.append({"storage": entry["storage"], "settings": differing})
    return replaced


def _storage_problems(first, new):
    """The new node's own storages that would not survive a join, which replaces its storage.cfg with the cluster's."""
    problems = []
    cluster = {entry["storage"]: entry for entry in first["storages"]}
    replaced = {entry["storage"] for entry in pve_storages_replaced(first, new)}
    for entry in new["storages"]:
        name = entry["storage"]
        if name in cluster:
            nodes = cluster[name].get("nodes")
            differing = [] if name in replaced else pve_storage_differences(entry, cluster[name])
            if differing:
                problems.append("The new node's storage %s is not the cluster's storage of that name: they differ in %s. Make them the same, or rename or remove one of them." % (name, ", ".join(differing)))
            elif nodes and new["hostname"] not in str(nodes).split(","):
                problems.append("The cluster restricts its storage %s to %s, so the new node would lose its own. Rename or remove one of them." % (name, nodes))
        elif entry["type"] != "dir":
            problems.append("The new node has the storage %s of type %s, which the join cannot put back. Remove it first." % (name, entry["type"]))
        else:
            unknown = sorted(set(entry) - _STORAGE_IDENTITY - {"type"} - set(_STORAGE_OPTIONS))
            if unknown:
                problems.append("The new node's storage %s has the setting %s, which the join cannot put back. Remove the setting or the storage first." % (name, ", ".join(unknown)))
    return problems


def pve_storages_to_restore(own, now):
    """The directory storages the new node had before the join and the cluster does not have."""
    present = {entry["storage"] for entry in now}
    return [entry for entry in own if entry["type"] == "dir" and entry["storage"] not in present]


def pve_storage_add_args(entry, hostname):
    """The `pvesm add` that puts a directory storage back with every setting it had, on the new node only."""
    args = ["pvesm", "add", "dir", entry["storage"]]
    for key in _STORAGE_OPTIONS:
        if key in entry:
            args += ["--" + key, {True: "1", False: "0"}.get(entry[key], str(entry[key]))]
    return args + ["--nodes", hostname]


def pve_storages_back_problems(own, now, hostname, replaced=()):
    """Which of the new node's own storages it does not have back, with the settings they had, for this node."""
    cluster = {entry["storage"]: entry for entry in now}
    excused = {entry["storage"] for entry in replaced}
    problems = []
    for entry in own:
        name = entry["storage"]
        if name not in cluster:
            problems.append("%s is missing" % name)
            continue
        nodes = cluster[name].get("nodes")
        if nodes and hostname not in str(nodes).split(","):
            problems.append("%s is restricted to %s" % (name, nodes))
        differing = [] if name in excused else pve_storage_differences(entry, cluster[name])
        if differing:
            problems.append("%s differs in %s" % (name, ", ".join(differing)))
    return problems


def pve_inactive_storages(text, wanted):
    """Which of the storage ids in `wanted` are not active in `pvesh get /nodes/<node>/storage --output-format json`."""
    try:
        active = {entry["storage"] for entry in json.loads(text or "") if entry.get("active") == 1}
    except (ValueError, TypeError, AttributeError, KeyError):
        active = set()
    return sorted(set(wanted) - active)


def pve_members_ready(text, cluster, hostnames):
    """True when /etc/pve/.members shows exactly `hostnames`, all online, in the quorate cluster `cluster`.

    This is the cluster file system's own view, which the next write under /etc/pve needs. `pvecm status`
    asks corosync and says Quorate a moment earlier, when a join against this node still aborts.
    """
    try:
        shown = json.loads(text or "")
        nodes = shown["nodelist"]
        return (
            shown["cluster"]["name"] == cluster
            and shown["cluster"]["quorate"] == 1
            and set(nodes) == set(hostnames)
            and all(node["online"] == 1 for node in nodes.values())
        )
    except (ValueError, TypeError, KeyError):
        return False


def pve_votes(text):
    """The votes and flags `pvecm status` prints; a number it does not print is None."""
    def number(label):
        match = re.search(r"^%s:\s*(\d+)" % label, text or "", re.M)
        return int(match.group(1)) if match else None

    flags = re.search(r"^Flags:\s*(.*)$", text or "", re.M)
    name = re.search(r"^Name:\s*(\S+)", text or "", re.M)
    return {
        "name": name.group(1) if name else None,
        "nodes": number("Nodes"),
        "expected": number("Expected votes"),
        "total": number("Total votes"),
        "flags": sorted(flags.group(1).split()) if flags else [],
    }


# What flock exits with when another run holds the lock (tasks/cluster-form.yml, tasks/cluster-vote.yml).
LOCK_HELD = 75


def pve_helper_result(result):
    """What a helper of this play printed, {"ok": bool, "message": str}; anything else is a fixed reason that says the outcome is unknown."""
    if result.get("rc") == LOCK_HELD:
        return {"ok": False, "message": "An earlier run of the join is still working on the node. Wait until it has ended there, which takes a few minutes at most."}
    try:
        said = json.loads(result.get("stdout") or "")
        if isinstance(said["ok"], bool) and isinstance(said["message"], str):
            return {"ok": said["ok"], "message": said["message"]}
    except (ValueError, TypeError, KeyError):
        pass
    return {"ok": False, "message": "The helper returned nothing usable (status %s), so whether it finished is unknown." % result.get("rc")}


def _listing(identities):
    return ", ".join("%s at %s" % (name, address) for name, address in sorted(identities, key=str)) or "no node"


def _address_problems(label, bridge, host, reservations):
    problems = []
    if bridge["method"] == "static":
        problems.append(
            "%s has the static address %s. The cluster needs the node on DHCP with a router reservation of the address in its 1Password item: deploy the node first." % (label, bridge["address"])
        )
    elif bridge["method"] == "dhcp":
        if bridge["address"] != host:
            problems.append("%s has the address %s from DHCP, not the address in its 1Password item." % (label, bridge["address"]))
        macs = (reservations.get(host) or {}).get("macs") or []
        if not macs:
            problems.append("The router has no DHCP reservation of the address in %s's 1Password item. Run yarn nx run unifi:node-address-apply." % label)
        elif len(macs) != 1:
            problems.append("The router holds the address in %s's 1Password item for %d machines, so the reservation is ambiguous." % (label, len(macs)))
        elif not bridge["mac"]:
            problems.append("The MAC of %s's bridge could not be read, so its reservation cannot be matched to it." % label)
        elif macs[0].lower() != bridge["mac"].lower():
            problems.append("The router reserves the address in %s's 1Password item for another machine than this node." % label)
    else:
        problems.append("%s has no vmbr0 stanza that is dhcp or static, so its address cannot be judged." % label)
    return problems


def pve_reach_problems(reach, directions=(), tcp_ports=(), single_member=()):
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


def pve_reach_unproven(reach, single_member=()):
    """The busy UDP ports that were excused without a probe packet, each with what excused it."""
    lines = []
    for direction, result in sorted(reach.items()):
        udp = result.get("udp")
        if udp is None:
            continue
        receiver = direction.split(" to ")[-1]
        held = [port for port in udp["busy"] if port not in udp["received"] and port in udp.get("held_by_corosync", [])]
        if receiver in single_member and held:
            lines.append("UDP %s into %s is held by corosync of a cluster of one node, so no link to prove it exists yet and it was not probed." % (_ranges(held), receiver))
            continue
        linked = [port for port in held if port in udp.get("linked_ports", [])]
        if linked:
            lines.append("UDP %s into %s is held by corosync and was not probed; corosync shows the link on that port connected." % (_ranges(linked), receiver))
    return lines


def _listing_ports(table):
    return ", ".join("link %s on UDP %s" % (link, port) for link, port in sorted(table.items(), key=lambda item: int(item[0]))) or "no link"


def _fingerprint(key):
    """The SHA256 fingerprint ssh prints for a public key line, from its base64 blob."""
    blob = base64.b64decode(str(key).split()[1])
    return "SHA256:" + base64.b64encode(hashlib.sha256(blob).digest()).decode().rstrip("=")


def pve_pinned_handshake(results, pinned, hosts):
    """True when every node in `hosts` completed the key exchange with the endpoint under the pinned key.

    `results` are the per-node results of `ssh -v` with authentication switched off. A node counts
    only when its own log shows, in this order, the server's host key with the pinned key's
    fingerprint, OpenSSH's statement that this key is known and matches, the client's receipt of
    the server's NEWKEYS and of its service acceptance, and then the server's refusal to
    authenticate. OpenSSH logs the match before it verifies the exchange signature, so the match
    alone proves nothing; the client sends its own NEWKEYS only after the signature verified, and the
    server's NEWKEYS and service acceptance show the exchange ran to its end. A refusal alone proves
    nothing either: a denied TCP connect or a closed connection ends the same way before any key
    exchange. Each node in `hosts` needs exactly one result.
    """
    try:
        wanted = _fingerprint(pinned)
    except (IndexError, ValueError):
        return False
    by_host = {}
    for result in results:
        by_host.setdefault(result.get("item"), []).append(result)
    if not hosts or len(set(hosts)) != len(hosts) or set(by_host) != set(hosts) or any(len(found) != 1 for found in by_host.values()):
        return False
    for (result,) in by_host.values():
        text = str(result.get("stderr", ""))
        shown = text.find("Server host key: ")
        known = text.find("is known and matches the ", shown) if shown != -1 else -1
        keys = text.find("SSH2_MSG_NEWKEYS received", known) if known != -1 else -1
        accepted = text.find("SSH2_MSG_SERVICE_ACCEPT received", keys) if keys != -1 else -1
        denied = text.find("Permission denied", accepted) if accepted != -1 else -1
        if "Host key verification failed" in text or denied == -1 or result.get("rc") not in (0, 255):
            return False
        if not text[shown:].startswith("Server host key: %s %s" % (str(pinned).split()[0], wanted)):
            return False
    return True


# ss prints `*` for a socket on every address of both families and 0.0.0.0 for every IPv4 address.
# `[::]` is left out: ss does not show whether such a socket also takes IPv4, so it is not shown to cover the address.
WILDCARDS = {"*", "0.0.0.0"}
IPV4 = re.compile(r"^(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$")


def pve_udp_held_by_corosync(text, ports, address):
    """The ports among `ports` that `ss -H -lunp` shows bound by corosync on the IPv4 `address` (or on every IPv4 address)."""
    held = set()
    if not IPV4.match(str(address)):
        return []
    for line in (text or "").splitlines():
        match = re.match(r"^\S+\s+\d+\s+\d+\s+(\S+):(\d+)\s.*users:\(\(\"corosync\"", line.strip())
        if match and int(match.group(2)) in {int(port) for port in ports} and (match.group(1) == address or match.group(1) in WILDCARDS):
            held.add(int(match.group(2)))
    return sorted(held)


def pve_link_ports(text, peer, local, mapping):
    """The UDP ports of the connected knet links from `local` to `peer` in `corosync-cfgtool -n` output.

    A link line reads `LINK: 0 udp (local->peer) enabled connected mtu: 1397` and names no port.
    `mapping` is the receiver's own link number to port table read from its corosync.conf; a link
    the table does not name, or no table, gives no port, so the busy port is refused instead of
    being excused on a guess. A link that is not connected names no port.
    """
    mapping = {str(link): int(port) for link, port in (mapping or {}).items()}
    ports = []
    for line in (text or "").splitlines():
        match = re.search(r"\bLINK:\s*(\d+)\s+udp\s+\(%s->%s\)" % (re.escape(local), re.escape(peer)), line)
        if match and re.search(r"\bconnected\b", line) and "disconnected" not in line:
            if match.group(1) in mapping:
                ports.append(mapping[match.group(1)])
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


def pve_version_lines(first, new):
    return [
        "pve-next: pve-manager %s" % first["pve_manager"],
        "new node (%s): pve-manager %s" % (new["hostname"], new["pve_manager"]),
    ]


class FilterModule:
    def filters(self):
        return {
            "pve_cluster_problems": pve_cluster_problems,
            "pve_udp_expected": pve_udp_expected,
            "pve_reach_unproven": pve_reach_unproven,
            "pve_link_ports": pve_link_ports,
            "pve_udp_held_by_corosync": pve_udp_held_by_corosync,
            "pve_pinned_handshake": pve_pinned_handshake,
            "pve_version_lines": pve_version_lines,
            "pve_qdevice_plan": pve_qdevice_plan,
            "pve_root_key_login": pve_root_key_login,
            "pve_storages_replaced": pve_storages_replaced,
            "pve_storages_to_restore": pve_storages_to_restore,
            "pve_storage_add_args": pve_storage_add_args,
            "pve_storages_back_problems": pve_storages_back_problems,
            "pve_inactive_storages": pve_inactive_storages,
            "pve_members_ready": pve_members_ready,
            "pve_votes": pve_votes,
            "pve_helper_result": pve_helper_result,
        }
