"""Jinja filters for cluster.yml: the refusals of the cluster check and the reading of `pvecm status`.

They are plain functions of the facts files/pve-cluster-facts.py prints, so
`python3 -m unittest discover -s tests` checks every refusal without a Proxmox host.
"""

import base64
import hashlib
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

    witness = settings.get("witness")
    if witness is not None and not witness["keys_agree"]:
        problems.append("A node could not complete an SSH key exchange with the PBS VM under the host key verified for it (pbs/ssh-host-key): it is unreachable or answers with another key, so it is not talking to the PBS VM.")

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
        }
