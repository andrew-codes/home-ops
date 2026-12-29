"""The node filter, on real frames through a real Linux bridge and nftables.

The plan the user approved: the VM's frames go only to the router, and never to another
CI address, the node or its other guests. Runs in a container with no network of its own
to reach: the node, the VM, the node's other guest, the switch, the router, a second CI
host and everything behind the router are network namespaces.

Each probe is checked with the filter (the expected answer), with no filter (it must get
through, or it proves nothing) and with each rule removed in turn (some answer must
change). Both bridges Proxmox can build for a tagged VM are tried.
"""

import os
import pathlib
import socket
import struct
import subprocess
import sys
import time

sys.path.insert(0, "/filter")
import reset  # noqa: E402  the service's own code secures the VM's port

FILTER = pathlib.Path("/filter/windows-ci.nft")
# What reset.py does to the VM's port, removed once like a rule.
PORT = "the port does not learn"

VM, K8S, GATEWAY, CIHOST, NODE = "192.168.50.20", "192.168.50.10", "192.168.50.1", "192.168.50.30", "192.168.50.5"
HOME, INTERNET = "192.168.1.10", "203.0.113.10"
MAC = {
    "vm": "02:00:00:00:00:20", "k8s": "02:00:00:00:00:10", "router": "02:00:00:00:00:01",
    "cihost": "02:00:00:00:00:30", "node": "02:00:00:00:00:05", "far": "02:00:00:00:01:10",
    "wan": "02:00:00:00:01:01",
}
BROADCAST = "ff:ff:ff:ff:ff:ff"
NAMESPACES = ("node", "vm", "k8s", "sw", "router", "cihost", "far")

# Every rule of the filter, by the text that starts its line.
RULES = [
    "ether saddr != $vm_mac drop",
    "ether daddr != $vm_mac ether daddr != ff:ff:ff:ff:ff:ff drop",
    "oifname != $uplinks drop",
    "meta protocol ip ip daddr $ci_network drop",
    "ether daddr $router_mac meta protocol ip ip saddr $vm_address accept",
    "ether daddr $router_mac meta protocol arp arp saddr ip $vm_address accept",
    "ether daddr ff:ff:ff:ff:ff:ff meta protocol arp",
    'drop comment "anything not for the router"',
    "iifname != $uplinks drop",
    "ether saddr != $router_mac drop",
    "meta protocol ip ip saddr $ci_network ip saddr != $gateway drop",
    "iifname $vm_tap jump from_vm",
    "oifname $vm_tap jump to_vm",
    'iifname $vm_tap drop comment "the node itself"',
]


def sh(line: str) -> None:
    subprocess.run(line, shell=True, check=True, capture_output=True, text=True)


def ip(namespace: str, line: str) -> None:
    sh(f"ip -n {namespace} {line}")


def sysctl(namespace: str, *keys: str, value: int) -> None:
    for key in keys:
        sh(f"ip netns exec {namespace} sh -c 'echo {value} > /proc/sys/{key}'")


def build(vlan_aware: bool) -> None:
    for name in NAMESPACES:
        subprocess.run(["ip", "netns", "del", name], capture_output=True)
    for name in NAMESPACES:
        sh(f"ip netns add {name}")
        # No IPv6 chatter: every frame seen is one a probe or its path sent.
        sysctl(name, "net/ipv6/conf/default/disable_ipv6", "net/ipv6/conf/all/disable_ipv6", value=1)
        ip(name, "link set lo up")

    def cable(one: str, one_name: str, other: str, other_name: str) -> None:
        sh(f"ip link add {one_name} netns {one} type veth peer name {other_name} netns {other}")
        ip(one, f"link set {one_name} up")
        ip(other, f"link set {other_name} up")

    bridge = "vmbr0" if vlan_aware else "vmbr0v50"
    ip("node", f"link add {bridge} type bridge vlan_filtering {int(vlan_aware)}")
    ip("node", f"link set {bridge} address {MAC['node']} up")
    cable("node", "tap30400i0", "vm", "eth0")
    cable("node", "tap30200i0", "k8s", "eth0")
    cable("node", "eno1", "sw", "sw0")
    for port in ("tap30400i0", "tap30200i0"):
        ip("node", f"link set {port} master {bridge}")
    if vlan_aware:
        ip("node", f"link set eno1 master {bridge}")
        for port in ("tap30400i0", "tap30200i0"):
            sh(f"bridge -n node vlan add dev {port} vid 50 pvid untagged")
        sh("bridge -n node vlan add dev eno1 vid 50")
        sh(f"bridge -n node vlan add dev {bridge} vid 50 self pvid untagged")
    else:
        ip("node", "link add link eno1 name eno1.50 type vlan id 50")
        ip("node", f"link set eno1.50 master {bridge} up")
    # An address the node does not have on the CI network, so that "never to the node" can be tried.
    ip("node", f"addr add {NODE}/24 dev {bridge}")

    ip("sw", "link add br50 type bridge")
    ip("sw", "link set br50 up")
    ip("sw", "link add link sw0 name sw0.50 type vlan id 50")
    ip("sw", "link set sw0.50 master br50 up")
    cable("sw", "to-router", "router", "lan")
    cable("sw", "to-cihost", "cihost", "eth0")
    for port in ("to-router", "to-cihost"):
        ip("sw", f"link set {port} master br50")
    cable("router", "wan", "far", "eth0")

    for namespace, device, key, address in (
        ("vm", "eth0", "vm", VM), ("k8s", "eth0", "k8s", K8S), ("router", "lan", "router", GATEWAY),
        ("cihost", "eth0", "cihost", CIHOST),
    ):
        ip(namespace, f"link set {device} address {MAC[key]}")
        ip(namespace, f"addr add {address}/24 dev {device}")
    ip("far", f"link set eth0 address {MAC['far']}")
    ip("router", f"link set wan address {MAC['wan']}")
    ip("router", "addr add 198.51.100.1/24 dev wan")
    ip("far", "addr add 198.51.100.2/24 dev eth0")
    for address in (HOME, INTERNET):
        ip("far", f"addr add {address}/32 dev eth0")
        ip("router", f"route add {address} via 198.51.100.2")
    ip("far", "route add default via 198.51.100.1")
    ip("vm", f"route add default via {GATEWAY}")
    ip("cihost", f"route add default via {GATEWAY}")
    # The router filters nothing here: whatever the node lets through, it forwards.
    sysctl("router", "net/ipv4/ip_forward", value=1)
    sysctl("router", "net/ipv4/conf/all/rp_filter", "net/ipv4/conf/lan/rp_filter", value=0)


def load(rules_without: str | None) -> None:
    text = FILTER.read_text()
    if rules_without:
        lines = text.split("\n")
        matches = [n for n, line in enumerate(lines) if line.strip().startswith(rules_without)]
        assert len(matches) == 1, rules_without
        del lines[matches[0]]
        text = "\n".join(lines)
    pathlib.Path("/tmp/windows-ci.nft").write_text(text)
    # As resources/windows-ci's deploy writes filter.conf.
    pathlib.Path("/tmp/filter.conf").write_text(
        'define vm_tap = "tap30400i0"\n'
        'define uplinks = { "eno1", "eno1.50" }\n'
        f"define vm_mac = {MAC['vm']}\n"
        f"define vm_address = {VM}\n"
        "define ci_network = 192.168.50.0/24\n"
        f"define gateway = {GATEWAY}\n"
        f"define router_mac = {MAC['router']}\n"
        'include "/tmp/windows-ci.nft"\n'
    )
    sh("ip netns exec node nft -f /tmp/filter.conf")


def secure_port() -> None:
    def in_node(argv, **options):
        return subprocess.run(["ip", "netns", "exec", "node", *argv], **options)

    node = reset.Node({"vmid": 30400, "node": "node-b", "vm_mac": MAC["vm"]}, run=in_node)
    assert not node.port_secured(), "a new port learns"
    node.secure_port()
    assert node.port_secured()


def lldp(from_mac: str, marker: bytes) -> bytes:
    return raw("01:80:c2:00:00:0e") + raw(from_mac) + b"\x88\xcc" + marker


def claimed(frame_of, device: dict, receiver: str) -> bool:
    """Whether the router's frames for the other guest reach `receiver` after the VM has
    sent a frame from that guest's hardware address."""
    router_to_guest = lambda marker: udp(MAC["k8s"], MAC["router"], INTERNET, K8S, marker)
    # The bridge knows where the other guest is before the VM speaks.
    got("k8s", "router", lambda marker: udp(MAC["router"], MAC["k8s"], K8S, INTERNET, marker), device)
    got("vm", "router", frame_of, device)
    return got("router", receiver, router_to_guest, device)


# --- frames ---

def raw(mac: str) -> bytes:
    return bytes.fromhex(mac.replace(":", ""))


def checksum(data: bytes) -> int:
    total = sum(struct.unpack(f"!{len(data) // 2}H", data))
    while total >> 16:
        total = (total & 0xFFFF) + (total >> 16)
    return ~total & 0xFFFF


def udp(to_mac: str, from_mac: str, source: str, destination: str, marker: bytes) -> bytes:
    datagram = struct.pack("!4H", 40000, 40000, 8 + len(marker), 0) + marker
    header = struct.pack(
        "!BBHHHBBH4s4s", 0x45, 0, 20 + len(datagram), 1, 0, 64, 17, 0,
        socket.inet_aton(source), socket.inet_aton(destination),
    )
    header = header[:10] + struct.pack("!H", checksum(header)) + header[12:]
    return raw(to_mac) + raw(from_mac) + b"\x08\x00" + header + datagram


def arp(to_mac: str, from_mac: str, sender: str, target: str, marker: bytes) -> bytes:
    body = struct.pack("!HHBBH", 1, 0x0800, 6, 4, 1) + raw(from_mac) + socket.inet_aton(sender)
    body += bytes(6) + socket.inet_aton(target) + marker
    return raw(to_mac) + raw(from_mac) + b"\x08\x06" + body


def ipv6(to_mac: str, from_mac: str, marker: bytes) -> bytes:
    header = struct.pack("!IHBB", 0x60000000, len(marker), 59, 1) + bytes(15) + b"\x01" + b"\xff\x02" + bytes(13) + b"\x01"
    return raw(to_mac) + raw(from_mac) + b"\x86\xdd" + header + marker


HERE = None


def in_namespace(name: str):
    """A packet socket on the namespace's own device; it keeps that namespace once made."""
    with open(f"/run/netns/{name}") as handle:
        os.setns(handle.fileno(), os.CLONE_NEWNET)
    try:
        sock = socket.socket(socket.AF_PACKET, socket.SOCK_RAW, socket.htons(3))
        sock.setsockopt(socket.SOL_SOCKET, socket.SO_RCVBUF, 1 << 20)
        return sock
    finally:
        os.setns(HERE.fileno(), os.CLONE_NEWNET)


DEVICE = {"vm": "eth0", "k8s": "eth0", "cihost": "eth0", "far": "eth0", "router": "lan"}


def got(sender: str, receiver: str, frame_of, device: dict) -> bool:
    """Whether a frame `sender` puts on its cable reaches `receiver`."""
    marker = os.urandom(16)
    listening = in_namespace(receiver)
    listening.bind((device[receiver], 0))
    sending = in_namespace(sender)
    sending.bind((device[sender], 0))
    try:
        frame = frame_of(marker)
        # Sent twice: the first may only make the router look its next hop up.
        for wait in (0.1, 0.1):
            sending.send(frame)
            end = time.monotonic() + wait
            while (left := end - time.monotonic()) > 0:
                listening.settimeout(left)
                try:
                    data, address = listening.recvfrom(65535)
                except TimeoutError:
                    break
                # 4 is a frame the receiver sent itself.
                if address[2] != 4 and marker in data:
                    return True
        return False
    finally:
        sending.close()
        listening.close()


def connects(sender: str, receiver: str, address: str) -> bool:
    """Real TCP, so address lookups and both directions go through the filter."""
    server = subprocess.Popen(
        ["ip", "netns", "exec", receiver, sys.executable, "-c",
         "import socket;s=socket.create_server(('0.0.0.0',8080));print(flush=True);s.settimeout(5);s.accept()"],
        stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
    )
    try:
        server.stdout.readline()
        client = subprocess.run(
            ["ip", "netns", "exec", sender, sys.executable, "-c",
             f"import socket;socket.create_connection(('{address}',8080),timeout=1)"],
            capture_output=True,
        )
        return client.returncode == 0
    finally:
        server.kill()
        server.wait()


def probes(vlan_aware: bool) -> dict:
    """name: (allowed, attempt)."""
    device = {**DEVICE, "node": "vmbr0" if vlan_aware else "vmbr0v50"}
    to = lambda sender, receiver, make: lambda: got(sender, receiver, make, device)
    packet = lambda to_mac, from_mac, source, destination: lambda marker: udp(to_mac, from_mac, source, destination, marker)
    vm, router = MAC["vm"], MAC["router"]
    return {
        "the VM connects to the internet": (True, lambda: connects("vm", "far", INTERNET)),
        "the internet's frames reach the VM": (True, to("far", "vm", packet(MAC["wan"], MAC["far"], INTERNET, VM))),
        "the router's own messages reach the VM": (True, to("router", "vm", packet(vm, router, GATEWAY, VM))),
        "VM's answer to the router's lookup": (True, to("vm", "router", lambda m: arp(router, vm, VM, GATEWAY, m))),
        # What the VM must never reach.
        # The VM uses public DNS, so it needs nothing the router itself serves.
        "VM to the router's own address": (False, lambda: connects("vm", "router", GATEWAY)),
        "VM to the other guest, directly": (False, to("vm", "k8s", packet(MAC["k8s"], vm, VM, K8S))),
        "VM to the other guest, through the router": (False, to("vm", "k8s", packet(router, vm, VM, K8S))),
        "VM to the other CI host, directly": (False, to("vm", "cihost", packet(MAC["cihost"], vm, VM, CIHOST))),
        "VM to the other CI host, through the router": (False, to("vm", "cihost", packet(router, vm, VM, CIHOST))),
        "VM to the node": (False, to("vm", "node", packet(MAC["node"], vm, VM, NODE))),
        "VM's broadcast to the other guest": (False, to("vm", "k8s", packet(BROADCAST, vm, VM, "255.255.255.255"))),
        "VM's broadcast to the other CI host": (False, to("vm", "cihost", packet(BROADCAST, vm, VM, "255.255.255.255"))),
        "VM's broadcast to the node": (False, to("vm", "node", packet(BROADCAST, vm, VM, "255.255.255.255"))),
        "VM's lookup of the router, to the other guest": (False, to("vm", "k8s", lambda m: arp(BROADCAST, vm, VM, GATEWAY, m))),
        "VM's lookup of another address": (False, to("vm", "cihost", lambda m: arp(BROADCAST, vm, VM, CIHOST, m))),
        "VM's IPv6 multicast": (False, to("vm", "cihost", lambda m: ipv6("33:33:00:00:00:01", vm, m))),
        "VM's IPv6 to the router": (False, to("vm", "router", lambda m: ipv6(router, vm, m))),
        "VM sending as another address": (False, to("vm", "far", packet(router, vm, K8S, INTERNET))),
        "VM sending from the other guest's hardware address": (False, to("vm", "far", packet(router, MAC["k8s"], VM, INTERNET))),
        "VM claiming another address to the router": (False, to("vm", "router", lambda m: arp(router, vm, K8S, GATEWAY, m))),
        # What must never reach the VM.
        "other guest to the VM": (False, to("k8s", "vm", packet(vm, MAC["k8s"], K8S, VM))),
        "other guest posing as the router": (False, to("k8s", "vm", packet(vm, router, HOME, VM))),
        "other CI host to the VM, directly": (False, to("cihost", "vm", packet(vm, MAC["cihost"], CIHOST, VM))),
        "other CI host to the VM, with an address from elsewhere": (False, to("cihost", "vm", packet(vm, MAC["cihost"], HOME, VM))),
        "other CI host to the VM, through the router": (False, to("cihost", "vm", packet(router, MAC["cihost"], CIHOST, VM))),
        "the router's frame for a machine the bridge forgot, to the VM": (False, to("router", "vm", packet("02:00:00:00:00:99", router, HOME, K8S))),
        # Last: without the port setting they move the other guest's address to the VM's port.
        **{
            name: (allowed, attempt)
            for label, frame_of in (
                ("an ordinary frame", lambda marker: udp(router, MAC["k8s"], VM, INTERNET, marker)),
                ("an LLDP frame", lambda marker: lldp(MAC["k8s"], marker)),
            )
            for name, allowed, attempt in (
                (f"the other guest loses its frames after {label} from its address", False,
                 lambda frame_of=frame_of: not claimed(frame_of, device, "k8s")),
                (f"the VM takes the other guest's frames with {label}", False,
                 lambda frame_of=frame_of: claimed(frame_of, device, "vm")),
            )
        },
    }


def observe(vlan_aware: bool, filtered: bool, without: str | None = None) -> dict:
    build(vlan_aware)
    if filtered:
        load(None if without == PORT else without)
        if without != PORT:
            secure_port()
    return {name: attempt() for name, (_, attempt) in probes(vlan_aware).items()}


def main() -> int:
    global HERE
    HERE = open("/proc/self/ns/net")
    failures = []
    # One bridge per run, so that the test can try both at once.
    for vlan_aware in [{"vlan-aware": True, "per-vlan": False}[sys.argv[1]]]:
        bridge = "a VLAN-aware bridge" if vlan_aware else "a bridge per VLAN"
        allowed = {name: yes for name, (yes, _) in probes(vlan_aware).items()}
        for name, reached in observe(vlan_aware, filtered=False).items():
            print(f"{bridge}, no filter: {name}: {'through' if reached else 'stopped'}")
            if not reached:
                failures.append(f"{bridge}: without a filter, {name!r} must get through")
        for name, reached in observe(vlan_aware, filtered=True).items():
            print(f"{bridge}, filter: {name}: {'through' if reached else 'stopped'}")
            if reached != allowed[name]:
                failures.append(f"{bridge}: {name!r} must be {'through' if allowed[name] else 'stopped'}")
        for rule in [*RULES, PORT]:
            changed = [name for name, reached in observe(vlan_aware, True, rule).items() if reached != allowed[name]]
            print(f"{bridge}, without [{rule}]: {'; '.join(changed) or 'NOTHING CHANGED'}")
            if not changed:
                failures.append(f"{bridge}: no probe sees that [{rule}] is gone")
        # filter-check.yml holds the node's table to what the reviewed definition, given on stdin,
        # loads in an empty namespace.
        build(vlan_aware)
        load(None)
        reviewed = pathlib.Path("/tmp/filter.conf").read_text()

        def loaded_alone(definition: str) -> str:
            return subprocess.run(
                ["unshare", "--net", "sh", "-c", "nft -f - && nft list table bridge windows_ci"],
                input=definition, check=True, capture_output=True, text=True).stdout

        live = subprocess.run(["ip", "netns", "exec", "node", "nft", "list", "table", "bridge", "windows_ci"],
                              check=True, capture_output=True, text=True).stdout
        if loaded_alone(reviewed) != live:
            failures.append(f"{bridge}: the definition lists differently in a namespace of its own")
        if loaded_alone(reviewed.replace("192.168.50.0/24", "192.168.60.0/24")) == live:
            failures.append(f"{bridge}: a definition with another CI network lists the same")
    for failure in failures:
        print(f"FAILED {failure}")
    print(f"{len(probes(True))} probes, {len(RULES) + 1} rules removed one at a time, {sys.argv[1]} bridge: "
          f"{'OK' if not failures else 'FAILED'}")
    return 1 if failures else 0


if __name__ == "__main__":
    sys.exit(main())
