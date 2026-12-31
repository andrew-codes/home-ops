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

LAN_PURPOSES = {'corporate', 'guest'}

def collection_limits(raw):
    if not raw['networks']:
        raise Unproven('The router lists no networks')
    if len(raw['networks']) > 64 or len(raw['forwards']) > 64 or len(raw['clients']) > 1024 or (len(raw['health']) > 8):
        raise Unproven('A router collection exceeds its safety limit')

def storage_facts(raw):
    try:
        storage = ipaddress.ip_network(raw['storage_subnet'], strict=True)
        nas = ipv4(raw['storage_nas_address'])
        node = ipv4(raw['storage_node_address'])
        if nas not in storage or node not in storage or raw['storage_subnet'] != raw['router_storage_range']:
            raise ValueError
    except (KeyError, TypeError, ValueError):
        raise Unproven('Storage configuration is missing or inconsistent') from None
    return storage, nas

def network_record(item):
    if not isinstance(item, dict) or not isinstance(item.get('name'), str) or (not isinstance(item.get('purpose'), str)):
        raise Unproven('A network record is malformed')

# A row's other fields must not give it a WAN or VPN role its purpose denies.
def no_vpn_type(item):
    if item.get('vpn_type') not in (None, '', 'none'):
        raise Unproven('A network reports a VPN type')

def no_wan_settings_off_wan(item):
    wan_types = (item.get('wan_type'), item.get('wan_type_v6'))
    if item['purpose'] != 'wan' and (item.get('wan_networkgroup') not in (None, '') or any(kind not in (None, '', 'disabled') for kind in wan_types)):
        raise Unproven('A network that is not a WAN reports WAN settings')

# A WAN record keeps its group and IPv6 type under `wan_` names. The names a LAN uses
# may be absent, but must not say otherwise.
def wan_enabled(item):
    if item.get('enabled') is not True:
        raise Unproven('The WAN record is not marked enabled')

def wan_first_group(item):
    if item.get('wan_networkgroup') != 'WAN' or item.get('networkgroup', 'WAN') != 'WAN':
        raise Unproven('The WAN record is not in the first WAN group')

def wan_ipv6_off(item):
    if item.get('wan_type_v6') != 'disabled' or item.get('ipv6_interface_type', 'none') not in {'none', 'disabled'}:
        raise Unproven('IPv6 is not ruled out on the WAN record')

def wan_plain_ipv4(item):
    # The other types carry IPv4 over IPv6, or no IPv4; the check isolates IPv4 alone.
    if item.get('wan_type') not in {'dhcp', 'static', 'pppoe'}:
        raise Unproven('The WAN record is not a plain IPv4 connection')

def unrouted_is_storage(item):
    if item['name'].lower() != 'storage':
        raise Unproven('An unrouted network has no known address range')

def storage_ipv6_off(item):
    if item.get('ipv6_interface_type', 'none') not in {'none', 'disabled'}:
        raise Unproven('IPv6 cannot be ruled out on the storage network')

def supported_purpose(item):
    if item['purpose'] not in LAN_PURPOSES | {'wan', 'vlan-only'}:
        raise Unproven('A network purpose is unsupported')

def lan_ipv6_off(item):
    if item.get('ipv6_interface_type') not in {'none', 'disabled'}:
        raise Unproven('IPv6 cannot be ruled out for a routed network')

def lan_range(item):
    try:
        interface = ipaddress.ip_interface(item['ip_subnet'])
    except (KeyError, TypeError, ValueError):
        raise Unproven('A routed network lacks a valid gateway and range') from None
    if interface.version != 4:
        raise Unproven('A routed network is not IPv4')
    return interface

def ci_gateway(item):
    interface = lan_range(item)
    if interface.network == CI_NETWORK and (item['name'] != 'CI' or str(interface) != '192.168.50.1/24'):
        raise Unproven('The CI gateway is ambiguous')

def skipped(item):
    # A WAN, VPN or unknown network is judged even when the router marks it disabled.
    return item.get('enabled') is False and item['purpose'] in LAN_PURPOSES | {'vlan-only'}

def network_rules(item):
    """The rules one network record has to pass, in the order the run meets them."""
    rules = [no_vpn_type, no_wan_settings_off_wan]
    if skipped(item):
        return rules
    if item['purpose'] == 'wan':
        return rules + [wan_enabled, wan_first_group, wan_ipv6_off, wan_plain_ipv4]
    if item['purpose'] == 'vlan-only':
        return rules + [unrouted_is_storage, storage_ipv6_off]
    if item['purpose'] not in LAN_PURPOSES:
        return rules + [supported_purpose]
    return rules + [lan_ipv6_off, lan_range, ci_gateway]

def network_role(item):
    """Which of the networks the check needs this record is, if any."""
    if skipped(item):
        return None
    if item['purpose'] == 'wan':
        return 'wan'
    if item['purpose'] == 'vlan-only':
        return 'storage' if item['name'].lower() == 'storage' else None
    if item['purpose'] not in LAN_PURPOSES:
        return None
    try:
        return 'ci' if lan_range(item).network == CI_NETWORK else 'home'
    except Unproven:
        return None

def add_network(item, storage, ranges, gateways):
    """Adds what a record that passed its rules puts on the list, and answers its role."""
    role = network_role(item)
    if role == 'storage':
        ranges.add(storage)
    elif role in ('ci', 'home'):
        interface = lan_range(item)
        gateways.add(interface.ip)
        if role == 'home':
            ranges.add(interface.network)
    return role

def one_network(roles, role):
    if roles.count(role) != 1:
        if role == 'storage':
            raise Unproven('The storage network is missing or ambiguous in the router networks')
        raise Unproven('Required network anchors are missing or ambiguous')

def wan_address(health):
    wan = []
    for item in health:
        if not isinstance(item, dict):
            raise Unproven('A WAN record is malformed')
        if item.get('subsystem') == 'wan':
            wan.append(ipv4(item.get('wan_ip')))
    if len(wan) != 1 or not wan[0].is_global:
        raise Unproven('WAN address coverage is missing or ambiguous')
    return wan[0]

def forward_record(item):
    if not isinstance(item, dict) or not isinstance(item.get('enabled'), bool):
        raise Unproven('A forward record is malformed')

def forward_destination(item):
    if item.get('destination_ip') not in (None, '', 'any') or item.get('destination_ips') not in (None, []):
        raise Unproven('A forward has explicit destination addresses')

def forward_binding(item):
    if item.get('proto') not in {'tcp', 'udp', 'tcp_udp'} or item.get('pfwd_interface') != 'wan':
        raise Unproven('A forward protocol or WAN binding is unsupported')

def forward_ports(item):
    return ports(item.get('dst_port'))

def forward_modes(item):
    """The protocols one forward opens."""
    return [mode for mode in ('tcp', 'udp') if item.get('proto') in (mode, 'tcp_udp')]

def forward_limit(opened):
    if len(opened) > MAX_TARGETS:
        raise Unproven('The forward inventory exceeds the limit')

def target_limit(ranges, gateways, opened):
    if len(ranges) + len(gateways) + sum((mode == 'tcp' for mode, _ in opened)) > MAX_TARGETS:
        raise Unproven('The target inventory exceeds the limit')

def sample_candidates(network, clients, gateways):
    """The listed devices the run may sample in one home range."""
    found = sorted((ip for ip in clients if ip in network and ip not in gateways and (ip not in CI_NETWORK)), key=int)
    if not found:
        raise Unproven('A home range has no reachable sampled device')
    return found[:MAX_CANDIDATES_PER_NETWORK]

def forwarded(items):
    """The (protocol, port) pairs the enabled forwards open."""
    opened = set()
    for item in items:
        forward_record(item)
        if not item['enabled']:
            continue
        forward_destination(item)
        forward_binding(item)
        for number in forward_ports(item):
            for mode in forward_modes(item):
                opened.add((mode, number))
                forward_limit(opened)
    return opened

def no_udp(opened):
    udp = sum((mode == 'udp' for mode, _ in opened))
    if udp:
        raise UdpUnproven(udp)

def client_record(item):
    if not isinstance(item, dict):
        raise Unproven('A client record is malformed')
    return ipv4(item['ip']) if item.get('ip') else None

def build(raw, reachable):
    if not isinstance(raw, dict) or any((not isinstance(raw.get(k), list) for k in ('networks', 'forwards', 'clients', 'health'))):
        raise Unproven('A router collection is missing')
    if raw.get('dynamic_forwards_excluded') is not True:
        raise Unproven('Dynamic forwarding has not been excluded')
    collection_limits(raw)
    storage, nas = storage_facts(raw)
    ranges, gateways = (set(), set())
    roles = []
    for item in raw['networks']:
        network_record(item)
        for rule in network_rules(item):
            rule(item)
        roles.append(add_network(item, storage, ranges, gateways))
    for role in ('storage', 'ci', 'wan'):
        one_network(roles, role)
    wan = wan_address(raw['health'])
    gateways.add(wan)
    forwards = {(str(wan), mode, number) for mode, number in forwarded(raw['forwards'])}
    target_limit(ranges, gateways, [(mode, number) for _, mode, number in forwards])
    clients = {address for address in map(client_record, raw['clients']) if address}
    no_udp({(mode, number) for _, mode, number in forwards})
    targets = []
    for network in sorted(ranges, key=lambda n: (int(n.network_address), n.prefixlen)):
        if network == storage:
            targets.append(storage_target(nas))
            continue
        hit = next(((str(ip), number) for ip in sample_candidates(network, clients, gateways) for number in PORTS_PER_CANDIDATE if reachable(str(ip), number)), None)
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
