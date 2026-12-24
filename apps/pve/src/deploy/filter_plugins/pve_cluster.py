"""Jinja filters for cluster.yml: the refusals of the cluster check and the reading of `pvecm status`.

They are plain functions of the facts files/pve-cluster-facts.py prints, so
`python3 -m unittest discover -s tests` checks every refusal without a Proxmox host.
"""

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
            problems.append("The new node already has a corosync.conf but pve-next is in no cluster, so it is in a cluster or was in one. This check changes nothing: separate the node from that cluster at its console, then run the check again.")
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


def pve_pinned_handshake(results):
    """True when every node completed the key exchange under the pinned key.

    With authentication switched off, ssh ends in "Permission denied" after it verified the server's
    signature against the pinned key, and in "Host key verification failed" when the key differs. Any
    other ending (timeout, refusal, no ssh) proves nothing about the endpoint.
    """
    if not results:
        return False
    for result in results:
        text = str(result.get("stderr", ""))
        if "Host key verification failed" in text:
            return False
        if not (result.get("rc") == 0 or (result.get("rc") == 255 and "Permission denied" in text)):
            return False
    return True


WILDCARDS = {"*", "0.0.0.0", "[::]", "::"}


def pve_udp_held_by_corosync(text, ports, address):
    """The ports among `ports` that `ss -H -lunp` shows bound by corosync on `address` (or on every address)."""
    held = set()
    for line in (text or "").splitlines():
        match = re.match(r"^\S+\s+\d+\s+\d+\s+(\S+):(\d+)\s.*users:\(\(\"corosync\"", line.strip())
        if match and int(match.group(2)) in {int(port) for port in ports} and (match.group(1) == address or match.group(1) in WILDCARDS):
            held.add(int(match.group(2)))
    return sorted(held)


KNET_BASE_PORT = 5405


def pve_link_ports(text, peer, local):
    """The UDP ports of the connected knet links from `local` to `peer` in `corosync-cfgtool -n` output.

    A link line reads `LINK: 0 udp (local->peer) enabled connected mtu: 1397` and names no port.
    The port is corosync's default placement, 5405 + the link number. A cluster that sets its own
    mcastport has its sockets elsewhere, so none of them matches here and the busy port is refused
    instead of being excused on a guess. A link that is not connected names no port.
    """
    ports = []
    for line in (text or "").splitlines():
        match = re.search(r"\bLINK:\s*(\d+)\s+udp\s+\(%s->%s\)" % (re.escape(local), re.escape(peer)), line)
        if match and re.search(r"\bconnected\b", line) and "disconnected" not in line:
            ports.append(KNET_BASE_PORT + int(match.group(1)))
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
