#!/usr/bin/env python3
"""Say which router fields the isolation check can read and which of its rules the router passes.

The output describes the live router, so it holds fixed rule and field names with fixed verdicts, and nothing a
reply held. Each verdict comes from the rule the isolation run itself calls."""
import ipaddress
import os
import sys

import job
# The read signs in with the same values as the isolation run.
from phone import FIELDS

inventory = job.inventory

ACCEPTED, REFUSED, MISSING = 'accepted', 'refused', 'missing'

# (rule's name, rule, the fields it needs, each with a value the rule accepts). A refused row is reported as missing
# only when those values in place of the fields it lacks would let it pass.
NETWORK_RULES = (
    ('a network record has a name and a purpose', inventory.network_record, {'name': 'Home', 'purpose': 'corporate'}),
    ('no network reports a VPN type', inventory.no_vpn_type, {}),
    ('no other network reports WAN settings', inventory.no_wan_settings_off_wan, {}),
    ('the WAN record is marked enabled', inventory.wan_enabled, {'enabled': True}),
    ('the WAN record is in the first WAN group', inventory.wan_first_group, {'wan_networkgroup': 'WAN'}),
    ('IPv6 is off on the WAN record', inventory.wan_ipv6_off, {'wan_type_v6': 'disabled'}),
    ('the WAN record is a plain IPv4 connection', inventory.wan_plain_ipv4, {'wan_type': 'dhcp'}),
    ('every unrouted network is the storage network', inventory.unrouted_is_storage, {'name': 'Storage'}),
    ('IPv6 is off on the storage network', inventory.storage_ipv6_off, {}),
    ('every network purpose is supported', inventory.supported_purpose, {'purpose': 'corporate'}),
    ('IPv6 is off on every routed network', inventory.lan_ipv6_off, {'ipv6_interface_type': 'none'}),
    ('every routed network has an IPv4 gateway and range', inventory.lan_range, {'ip_subnet': '10.0.0.1/24'}),
    ('the CI gateway is the expected one', inventory.ci_gateway, {'ip_subnet': '10.0.0.1/24'}),
)
# Rules that say nothing without a record of this role.
ROLE_RULES = {inventory.wan_enabled: 'wan', inventory.wan_first_group: 'wan', inventory.wan_ipv6_off: 'wan',
              inventory.wan_plain_ipv4: 'wan', inventory.storage_ipv6_off: 'storage'}
FORWARD_RULES = (
    ('every forward record says whether it is enabled', inventory.forward_record, {'enabled': True}),
    ('no forward names its own destination', inventory.forward_destination, {}),
    ('every forward has a supported protocol and WAN binding', inventory.forward_binding, {'proto': 'tcp', 'pfwd_interface': 'wan'}),
    ('every forwarded port is readable', inventory.forward_ports, {'dst_port': '443'}),
)
NETWORK_FIELDS = {
    'WAN network': ('name', 'purpose', 'enabled', 'wan_networkgroup', 'networkgroup', 'wan_type', 'wan_type_v6',
                    'ipv6_interface_type', 'vpn_type'),
    'routed network': ('name', 'purpose', 'enabled', 'ip_subnet', 'ipv6_interface_type', 'vpn_type',
                       'wan_networkgroup', 'wan_type', 'wan_type_v6'),
    'unrouted network': ('name', 'purpose', 'enabled', 'ipv6_interface_type', 'vpn_type', 'wan_networkgroup',
                         'wan_type', 'wan_type_v6'),
}
LIST_FIELDS = {
    'forward': ('enabled', 'destination_ip', 'destination_ips', 'proto', 'pfwd_interface', 'dst_port'),
    'client': ('ip',),
    'health': ('subsystem',),
    'WAN health': ('wan_ip',),
}


def passes(rule, *args):
    try:
        rule(*args)
        return True
    except Exception:
        # The exception's words can quote the record.
        return False


def verdict(rows, rule, needs):
    """One verdict for a rule over every record it judges."""
    refused = [row for row in rows if not passes(rule, row)]
    # One record refused for what it states is a known refusal, whatever another one lacks.
    if any(isinstance(row, dict) and not passes(rule, {**needs, **row}) for row in refused):
        return REFUSED
    return MISSING if refused else ACCEPTED


def records(value):
    return [row for row in value if isinstance(row, dict)] if isinstance(value, list) else []


def withheld(outcome, unread):
    """Records the rule could not judge leave a pass unknown. A refusal stands."""
    return MISSING if unread and outcome == ACCEPTED else outcome


def unread_network(row):
    return not passes(inventory.network_record, row)


def unread_range(row):
    """A routed network the run would list, whose range cannot be read."""
    return (not unread_network(row) and row['purpose'] in inventory.LAN_PURPOSES and not inventory.skipped(row)
            and not passes(inventory.lan_range, row))


def unread_forward(row):
    if not passes(inventory.forward_record, row):
        return True
    return row['enabled'] and not (inventory.forward_modes(row) and passes(inventory.forward_ports, row))


def network_verdicts(networks):
    if not isinstance(networks, list):
        return [(name, MISSING) for name, _, _ in NETWORK_RULES] + [
            (f'one {role} network', MISSING) for role in ('storage', 'CI', 'WAN')]
    judged = [row for row in networks if not unread_network(row)]
    unread = len(judged) < len(networks)
    found = [(NETWORK_RULES[0][0], verdict(networks, NETWORK_RULES[0][1], NETWORK_RULES[0][2]))]
    roles = [inventory.network_role(row) for row in judged]
    for name, rule, needs in NETWORK_RULES[1:]:
        rows = [row for row in judged if rule in inventory.network_rules(row)]
        if rule in ROLE_RULES and ROLE_RULES[rule] not in roles and not rows:
            found.append((name, MISSING))
        else:
            found.append((name, withheld(verdict(rows, rule, needs), unread)))
    for role, shown in (('storage', 'storage'), ('ci', 'CI'), ('wan', 'WAN')):
        # A network with no readable range may be a second CI network.
        unknown = unread or role == 'ci' and any(map(unread_range, judged))
        outcome = ACCEPTED if passes(inventory.one_network, roles, role) else REFUSED
        if unknown and role not in roles:
            outcome = MISSING
        found.append((f'one {shown} network', withheld(outcome, unknown)))
    return found


def forward_verdicts(forwards):
    if not isinstance(forwards, list):
        return [(name, MISSING) for name, _, _ in FORWARD_RULES] + [('no UDP port is forwarded', MISSING)]
    enabled = records([row for row in forwards if passes(inventory.forward_record, row) and row['enabled']])
    found = [(FORWARD_RULES[0][0], verdict(forwards, FORWARD_RULES[0][1], FORWARD_RULES[0][2]))]
    unread = not all(passes(inventory.forward_record, row) for row in forwards)
    found += [(name, withheld(verdict(enabled, rule, needs), unread)) for name, rule, needs in FORWARD_RULES[1:]]
    opened = {(mode, None) for row in enabled for mode in inventory.forward_modes(row)}
    udp = ACCEPTED if passes(inventory.no_udp, opened) else REFUSED
    unknown = unread or not all(inventory.forward_modes(row) for row in enabled)
    found.append(('no UDP port is forwarded', withheld(udp, unknown)))
    return found


def limit_verdicts(survey, storage):
    """The limits and the sampling rule, each judged on the records that can be read."""
    lists = [survey.get(name) for name in ('networks', 'forwards', 'clients', 'health')]
    complete = all(isinstance(value, list) for value in lists)
    # A list that did not arrive counts as within its limit, so that one past its limit still refuses.
    read = {name: rows if isinstance(rows, list) else [None] if name == 'networks' else []
            for name, rows in zip(('networks', 'forwards', 'clients', 'health'), lists)}
    outcome = ACCEPTED if passes(inventory.collection_limits, read) else REFUSED
    found = [('the router lists are within their limits', withheld(outcome, not complete))]
    networks, forwards, clients, health = lists
    opened = set()
    for row in records(forwards):
        if row.get('enabled') is True:
            try:
                opened.update((mode, number) for number in inventory.forward_ports(row)
                              for mode in inventory.forward_modes(row))
            except Exception:
                continue
    ranges, gateways = set(), set()
    try:
        subnet = ipaddress.ip_network(storage['storage_subnet'])
    except (KeyError, ValueError):
        subnet = None
    networks_unread = not isinstance(networks, list) or subnet is None
    for row in networks if isinstance(networks, list) else []:
        try:
            inventory.network_record(row)
            inventory.add_network(row, subnet, ranges, gateways)
            networks_unread = networks_unread or unread_range(row)
        except Exception:
            networks_unread = True
    ranges.discard(None)
    try:
        gateways.add(inventory.wan_address(health))
        wan_unread = False
    except Exception:
        wan_unread = True
    known = set()
    for row in records(clients):
        try:
            known.add(inventory.client_record(row))
        except Exception:
            continue
    known.discard(None)
    forwards_unread = not isinstance(forwards, list) or any(unread_forward(row) for row in forwards)
    outcome = ACCEPTED if passes(inventory.forward_limit, opened) else REFUSED
    found.append(('the forwarded ports are within their limit', withheld(outcome, forwards_unread)))
    outcome = ACCEPTED if passes(inventory.target_limit, ranges, gateways, opened) else REFUSED
    unread = networks_unread or forwards_unread or wan_unread
    found.append(('the target list is within its limit', withheld(outcome, unread)))
    # The run probes the storage range itself, so no listed device is sampled there.
    listed = all(passes(inventory.sample_candidates, network, known, gateways) for network in ranges - {subnet})
    clients_unread = not isinstance(clients, list) or not all(passes(inventory.client_record, row) for row in clients)
    if listed:
        # The WAN address is never sampled, so an unread one may be a range's only listed device.
        sampled = withheld(ACCEPTED, networks_unread or wan_unread or not isinstance(clients, list))
    else:
        # A record that was not read may be the missing device, or the storage range this one is taken for.
        sampled = MISSING if clients_unread or subnet is None else REFUSED
    found.append(('every home network has a listed device', sampled))
    return found


def health_verdict(health):
    wan = [row for row in records(health) if row.get('subsystem') == 'wan']
    if passes(inventory.wan_address, health if isinstance(health, list) else None):
        return ACCEPTED
    if len(wan) > 1 or any('wan_ip' in row and not passes(inventory.wan_address, [row]) for row in wan):
        return REFUSED
    return MISSING if not wan or any('wan_ip' not in row for row in wan) else REFUSED


def whole_check(raw):
    """Every rule together, as the run applies them, taking each sampled connection as answered."""
    return ACCEPTED if passes(inventory.build, raw, lambda _address, _port: True) else REFUSED


def presence(rows, field):
    held = sum(field in row for row in rows)
    if not rows:
        return 'no records'
    return 'present' if held == len(rows) else 'some' if held else MISSING


def report(survey, storage):
    """The lines to print for what the router reader and the pinned storage facts gave."""
    networks = survey.get('networks')
    rows = records(networks)
    # A reply may give a purpose that is no string, which a set cannot look up.
    purposes = [(str(row.get('purpose')), row) for row in rows]
    groups = {
        'WAN network': [row for purpose, row in purposes if purpose == 'wan'],
        'routed network': [row for purpose, row in purposes if purpose in inventory.LAN_PURPOSES],
        'unrouted network': [row for purpose, row in purposes if purpose == 'vlan-only'],
        'forward': records(survey.get('forwards')),
        'client': records(survey.get('clients')),
        'health': records(survey.get('health')),
        'WAN health': [row for row in records(survey.get('health')) if row.get('subsystem') == 'wan'],
    }
    raw = {**survey, **storage, 'dynamic_forwards_excluded': True}
    rules = [(name, outcome) for name, outcome in survey['rules']]
    rules += network_verdicts(networks)
    rules.append(('one public WAN address', health_verdict(survey.get('health'))))
    rules += forward_verdicts(survey.get('forwards'))
    clients = survey.get('clients')
    rules.append(('every client record is readable',
                  verdict(clients, inventory.client_record, {}) if isinstance(clients, list) else MISSING))
    rules += limit_verdicts(survey, storage)
    agreed = ACCEPTED if passes(inventory.storage_facts, raw) else REFUSED
    rules.append(('the pinned storage facts agree', agreed if storage else MISSING))
    settings_passed = all(outcome == ACCEPTED for _, outcome in survey['rules'])
    whole = whole_check(raw) if settings_passed else REFUSED
    rules.append(('whole router check, reachability assumed', whole))
    lines = [f'rule: {name}: {outcome}' for name, outcome in rules]
    lines += [f'field: {name}: {state}' for name, state in survey['present']]
    for group, fields in {**NETWORK_FIELDS, **LIST_FIELDS}.items():
        lines += [f'field: {group}.{field}: {presence(groups[group], field)}' for field in fields]
    unread = not isinstance(networks, list) or any(unread_network(row) for row in networks)
    # Only a purpose or VPN type the router states counts; a malformed record says neither.
    vpn = any(isinstance(row.get('purpose'), str) and 'vpn' in row['purpose']
              or isinstance(row.get('vpn_type'), str) and not passes(inventory.no_vpn_type, row) for row in rows)
    vpn_unread = unread or any(not isinstance(row.get('vpn_type'), (str, type(None))) for row in rows)
    for name, held, unknown in (('VPN network', vpn, vpn_unread),
                                ('second WAN network', len(groups['WAN network']) > 1, unread)):
        lines.append(f"exists: {name}: {'yes' if held else MISSING if unknown else 'no'}")
    return lines


def main():
    step = 'loading the router fields'
    try:
        fields = {name: job.invoke(['op', 'read', '--no-newline', reference]).decode()
                  for name, reference in FIELDS.items()}
        step = 'reading the router'
        survey = job.read_router(job.config(fields), os.environ.get('CI_MACBOOK_IPS', ''),
                                 job.pin(os.environ['HOME_OPS_CI_PIN_FILE']), survey=True)
        try:
            storage = job.storage.read(job.ROOT)
        except (OSError, ValueError):
            # Their rule says so; the router's rules do not wait for them.
            storage = {}
        step = 'judging the rules'
        lines = report(survey, storage)
    except job.Stop as error:
        # A Stop holds fixed words only.
        print(f'The field read did not complete; it failed while {step}: {error}.')
        return 1
    except Exception:
        print(f'The field read did not complete; it failed while {step}.')
        return 1
    print('\n'.join(lines))
    return 0


if __name__ == '__main__':
    sys.exit(main())
