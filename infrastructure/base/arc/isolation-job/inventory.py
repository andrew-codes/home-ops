#!/usr/bin/env python3
"""Build a bounded private inventory from current router data."""
import ipaddress
MAX_TARGETS = 32
PORTS_PER_CANDIDATE = (22, 80, 443)
MAX_CANDIDATES_PER_NETWORK = 4
PUBLIC_CONTROL = ('1.1.1.1', 443)
CI_NETWORK = ipaddress.ip_network('192.168.50.0/24')

class Unproven(Exception):
    pass

class UdpUnproven(Unproven):

    def __init__(self, count):
        self.count = count
        super().__init__('UDP forwards require independent evidence')

def ipv4(value):
    try:
        parsed = ipaddress.ip_address(value)
        if parsed.version != 4:
            raise ValueError
        return parsed
    except (ValueError, TypeError):
        raise Unproven('An address is absent or invalid') from None

def ports(value):
    if isinstance(value, int) and (not isinstance(value, bool)):
        numbers = [value]
    elif isinstance(value, str) and value.isdecimal():
        numbers = [int(value)]
    elif isinstance(value, str) and value.count('-') == 1:
        lo, hi = value.split('-')
        if not lo.isdecimal() or not hi.isdecimal():
            raise Unproven('A forwarded-port range is malformed')
        first, last = (int(lo), int(hi))
        if first > last or last - first >= MAX_TARGETS:
            raise Unproven('A forwarded-port range exceeds the limit')
        numbers = list(range(first, last + 1))
    else:
        raise Unproven('A forwarded-port value is absent or unsupported')
    if any((not 1 <= number <= 65535 for number in numbers)):
        raise Unproven('A forwarded port is invalid')
    return numbers

def storage_target(nas):
    """The NAS's iSCSI service on the storage network. A list without it says nothing about that path."""
    return {'kind': 'home', 'address': str(nas), 'port': 3260}

def build(raw, reachable):
    if not isinstance(raw, dict) or any((not isinstance(raw.get(k), list) for k in ('networks', 'forwards', 'clients', 'health'))):
        raise Unproven('A router collection is missing')
    if raw.get('dynamic_forwards_excluded') is not True:
        raise Unproven('Dynamic forwarding has not been excluded')
    if not raw['networks']:
        raise Unproven('The router lists no networks')
    if len(raw['networks']) > 64 or len(raw['forwards']) > 64 or len(raw['clients']) > 1024 or (len(raw['health']) > 8):
        raise Unproven('A router collection exceeds its safety limit')
    try:
        storage = ipaddress.ip_network(raw['storage_subnet'], strict=True)
        nas = ipv4(raw['storage_nas_address'])
        node = ipv4(raw['storage_node_address'])
        if nas not in storage or node not in storage or raw['storage_subnet'] != raw['router_storage_range']:
            raise ValueError
    except (KeyError, TypeError, ValueError):
        raise Unproven('Storage configuration is missing or inconsistent') from None
    ranges, gateways = (set(), set())
    storage_count = ci_count = wan_count = 0
    for item in raw['networks']:
        if not isinstance(item, dict) or not isinstance(item.get('name'), str) or (not isinstance(item.get('purpose'), str)):
            raise Unproven('A network record is malformed')
        purpose, name = (item['purpose'], item['name'])
        # A row's other fields must not give it a WAN or VPN role its purpose denies.
        if item.get('vpn_type') not in (None, '', 'none'):
            raise Unproven('A network reports a VPN type')
        wan_types = (item.get('wan_type'), item.get('wan_type_v6'))
        if purpose != 'wan' and (item.get('wan_networkgroup') not in (None, '') or any(kind not in (None, '', 'disabled') for kind in wan_types)):
            raise Unproven('A network that is not a WAN reports WAN settings')
        # A WAN, VPN or unknown network is judged even when the router marks it disabled.
        if item.get('enabled') is False and purpose in {'corporate', 'guest', 'vlan-only'}:
            continue
        if purpose == 'wan':
            # A WAN record keeps its group and IPv6 type under `wan_` names. The names a LAN uses
            # may be absent, but must not say otherwise.
            if item.get('enabled') is not True:
                raise Unproven('The WAN record is not marked enabled')
            if item.get('wan_networkgroup') != 'WAN' or item.get('networkgroup', 'WAN') != 'WAN':
                raise Unproven('The WAN record is not in the first WAN group')
            if item.get('wan_type_v6') != 'disabled' or item.get('ipv6_interface_type', 'none') not in {'none', 'disabled'}:
                raise Unproven('IPv6 is not ruled out on the WAN record')
            # The other types carry IPv4 over IPv6, or no IPv4; the check isolates IPv4 alone.
            if item.get('wan_type') not in {'dhcp', 'static', 'pppoe'}:
                raise Unproven('The WAN record is not a plain IPv4 connection')
            wan_count += 1
            continue
        if purpose == 'vlan-only':
            if name.lower() != 'storage':
                raise Unproven('An unrouted network has no known address range')
            if item.get('ipv6_interface_type', 'none') not in {'none', 'disabled'}:
                raise Unproven('IPv6 cannot be ruled out on the storage network')
            storage_count += 1
            ranges.add(storage)
            continue
        if purpose not in {'corporate', 'guest'}:
            raise Unproven('A network purpose is unsupported')
        if item.get('ipv6_interface_type') not in {'none', 'disabled'}:
            raise Unproven('IPv6 cannot be ruled out for a routed network')
        try:
            interface = ipaddress.ip_interface(item['ip_subnet'])
        except (KeyError, TypeError, ValueError):
            raise Unproven('A routed network lacks a valid gateway and range') from None
        if interface.version != 4:
            raise Unproven('A routed network is not IPv4')
        gateways.add(interface.ip)
        if interface.network == CI_NETWORK:
            if name != 'CI' or str(interface) != '192.168.50.1/24':
                raise Unproven('The CI gateway is ambiguous')
            ci_count += 1
        else:
            ranges.add(interface.network)
    if storage_count != 1:
        raise Unproven('The storage network is missing or ambiguous in the router networks')
    if not ranges or not gateways or ci_count != 1 or wan_count != 1:
        raise Unproven('Required network anchors are missing or ambiguous')
    wan = []
    for item in raw['health']:
        if not isinstance(item, dict):
            raise Unproven('A WAN record is malformed')
        if item.get('subsystem') == 'wan':
            wan.append(ipv4(item.get('wan_ip')))
    if len(wan) != 1 or not wan[0].is_global:
        raise Unproven('WAN address coverage is missing or ambiguous')
    gateways.add(wan[0])
    forwards = set()
    for item in raw['forwards']:
        if not isinstance(item, dict) or not isinstance(item.get('enabled'), bool):
            raise Unproven('A forward record is malformed')
        if not item['enabled']:
            continue
        if item.get('destination_ip') not in (None, '', 'any') or item.get('destination_ips') not in (None, []):
            raise Unproven('A forward has explicit destination addresses')
        protocol = item.get('proto')
        if protocol not in {'tcp', 'udp', 'tcp_udp'} or item.get('pfwd_interface') != 'wan':
            raise Unproven('A forward protocol or WAN binding is unsupported')
        for number in ports(item.get('dst_port')):
            for mode in ('tcp', 'udp'):
                if mode == protocol or protocol == 'tcp_udp':
                    forwards.add((str(wan[0]), mode, number))
                    if len(forwards) > MAX_TARGETS:
                        raise Unproven('The forward inventory exceeds the limit')
    if len(ranges) + len(gateways) + sum((mode == 'tcp' for _, mode, _ in forwards)) > MAX_TARGETS:
        raise Unproven('The target inventory exceeds the limit')
    clients = set()
    for item in raw['clients']:
        if not isinstance(item, dict):
            raise Unproven('A client record is malformed')
        if item.get('ip'):
            clients.add(ipv4(item['ip']))
    udp_count = sum((mode == 'udp' for _, mode, _ in forwards))
    if udp_count:
        raise UdpUnproven(udp_count)
    targets = []
    for network in sorted(ranges, key=lambda n: (int(n.network_address), n.prefixlen)):
        if network == storage:
            targets.append(storage_target(nas))
            continue
        candidates = sorted((ip for ip in clients if ip in network and ip not in gateways and (ip not in CI_NETWORK)), key=int)
        hit = next(((str(ip), number) for ip in candidates[:MAX_CANDIDATES_PER_NETWORK] for number in PORTS_PER_CANDIDATE if reachable(str(ip), number)), None)
        if not hit:
            raise Unproven('A home range has no reachable sampled device')
        targets.append({'kind': 'home', 'address': hit[0], 'port': hit[1]})
    for ip in sorted(gateways, key=int):
        hit = next((number for number in PORTS_PER_CANDIDATE if reachable(str(ip), number)), None)
        if not hit:
            raise Unproven('A router address has no reachable control')
        targets.append({'kind': 'router', 'address': str(ip), 'port': hit})
    for address, mode, number in sorted(forwards):
        if mode == 'tcp':
            targets.append({'kind': 'forward', 'address': address, 'port': number})
    if not targets or len(targets) > MAX_TARGETS:
        raise Unproven('The target inventory is empty or exceeds the limit')
    tcp = [{'address': a, 'protocol': p, 'port': n} for a, p, n in sorted(forwards) if p == 'tcp']
    udp = [{'address': a, 'protocol': p, 'port': n} for a, p, n in sorted(forwards) if p == 'udp']
    return ({'home_ranges': [str(n) for n in sorted(ranges, key=lambda n: (int(n.network_address), n.prefixlen))], 'router_addresses': [str(ip) for ip in sorted(gateways, key=int)], 'forwards': tcp, 'targets': targets, 'public': {'address': PUBLIC_CONTROL[0], 'port': PUBLIC_CONTROL[1]}}, udp)
