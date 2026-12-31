#!/usr/bin/env python3
"""The router field read against routers generated from a fixed seed.

Asked for: print "no value, network name, address or raw error text", and take "each verdict by calling the same
shared rule code the isolation run uses". Record and field names are the ones the public go-unifi client lists.
"""
import copy
import pathlib
import random
import re
import sys
import unittest

ROOT = pathlib.Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / 'infrastructure/base/arc/isolation-job'))
import fields

SEED = 1492
CASES = 3000
STORAGE = fields.job.storage.read(ROOT)
ABSENT = object()


def router():
    """A router every rule accepts."""
    def lan(name, subnet):
        return {'name': name, 'purpose': 'corporate', 'enabled': True, 'ip_subnet': subnet,
                'ipv6_interface_type': 'none'}
    return {
        'rules': [['UPnP and NAT-PMP are off', 'accepted']],
        'present': [['settings usg.upnp_enabled', 'present']],
        'networks': [
            lan('Home', '10.0.0.1/24'), lan('CI', '192.168.50.1/24'),
            {'name': 'Storage', 'purpose': 'vlan-only', 'enabled': True},
            {'name': 'WAN', 'purpose': 'wan', 'enabled': True, 'wan_networkgroup': 'WAN', 'wan_type': 'dhcp',
             'wan_type_v6': 'disabled'},
        ],
        'forwards': [{'enabled': True, 'proto': 'tcp', 'pfwd_interface': 'wan', 'dst_port': '443'}],
        'clients': [{'ip': '10.0.0.42'}],
        'health': [{'subsystem': 'wan', 'wan_ip': '8.8.8.8'}],
    }


# Every field a rule reads, with values it takes and refuses, private words among them.
VALUES = {
    'name': ['standin-private-name', 'Storage', 'CI', 'Home'],
    'purpose': ['corporate', 'guest', 'vlan-only', 'wan', 'remote-user-vpn', 'standin-private-name'],
    'enabled': [True, False, 'standin-private-name'],
    'ip_subnet': ['10.0.0.1/24', '192.168.50.1/24', '192.168.50.2/24', '2001:db8::1/64', 'standin-private-name'],
    'ipv6_interface_type': ['none', 'disabled', 'static', 'standin-private-name'],
    'vpn_type': ['', 'none', 'standin-private-name'],
    'wan_networkgroup': ['WAN', 'WAN2', 'standin-private-name'],
    'networkgroup': ['WAN', 'LAN'],
    'wan_type': ['dhcp', 'pppoe', 'dslite', 'disabled', 'standin-private-name'],
    'wan_type_v6': ['disabled', 'dhcpv6', 'standin-private-name'],
    'destination_ip': ['any', '192.0.2.7'],
    'destination_ips': [[], ['192.0.2.7']],
    'proto': ['tcp', 'udp', 'tcp_udp', 'standin-private-name', {'standin-private-name': 1}],
    'pfwd_interface': ['wan', 'wan2', 'standin-private-name'],
    'dst_port': ['443', '1-500', 'standin-private-name', 0],
    'ip': ['10.0.0.43', 'standin-private-name'],
    'wan_ip': ['8.8.8.8', '192.0.2.9', 'standin-private-name'],
    'subsystem': ['wan', 'lan'],
}
SHAPES = {
    'networks': ['name', 'purpose', 'enabled', 'ip_subnet', 'ipv6_interface_type', 'vpn_type', 'wan_networkgroup',
                 'networkgroup', 'wan_type', 'wan_type_v6'],
    'forwards': ['enabled', 'destination_ip', 'destination_ips', 'proto', 'pfwd_interface', 'dst_port'],
    'clients': ['ip'],
    'health': ['subsystem', 'wan_ip'],
}


def changed(choose):
    """The passing router with up to four changes: a field replaced or removed, or a row added or removed."""
    made = copy.deepcopy(router())
    for _ in range(choose.randint(0, 4)):
        collection = choose.choice(list(SHAPES))
        rows = made[collection]
        operation = choose.choice(['field', 'field', 'field', 'add', 'drop'])
        if operation == 'add' and rows:
            rows.append(copy.deepcopy(choose.choice(rows)))
        elif operation == 'drop' and rows:
            rows.remove(choose.choice(rows))
        elif rows:
            row = choose.choice(rows)
            field = choose.choice(SHAPES[collection])
            value = choose.choice(VALUES[field] + [ABSENT])
            if value is ABSENT:
                row.pop(field, None)
            else:
                row[field] = value
    return made


class RouterFields(unittest.TestCase):
    def test_lines_hold_only_fixed_names_and_verdicts(self):
        good = fields.report(router(), STORAGE)
        names = {line.rsplit(': ', 1)[0] for line in good}
        self.assertEqual({line.rsplit(': ', 1)[1] for line in good if line.startswith('rule: ')}, {'accepted'})
        choose = random.Random(SEED)
        for case in range(CASES):
            made = changed(choose)
            lines = fields.report(made, STORAGE)
            self.assertEqual({line.rsplit(': ', 1)[0] for line in lines}, names, (case, made))
            for line in lines:
                self.assertRegex(line, r': (accepted|refused|missing|present|some|no records|yes|no)\Z', (case, made))
                self.assertIsNone(re.search(r'standin|\d+\.\d+\.\d+', line), (case, line))

    def test_a_pass_that_unread_data_could_change_is_missing(self):
        """Review of the field read: "only accept when the available inputs establish the result and report missing
        otherwise", "share the builder's non-storage range selection" and do "not invent a network from malformed
        data"."""
        def said(change):
            made = router()
            change(made)
            return fields.report(made, STORAGE)

        limits = ['rule: the forwarded ports are within their limit: missing',
                  'rule: the target list is within its limit: missing']
        self.assertLessEqual(set(limits), set(said(lambda made: made.update(forwards=None))))
        unknown = said(lambda made: made['forwards'].append(
            {'enabled': True, 'proto': 'gre', 'pfwd_interface': 'wan', 'dst_port': '22'}))
        self.assertLessEqual(set(limits + ['rule: no UDP port is forwarded: missing']), set(unknown))
        unread = said(lambda made: made['networks'].append({'name': 'x', 'purpose': ['remote-user-vpn']}))
        self.assertLessEqual({'rule: no network reports a VPN type: missing',
                              'rule: every network purpose is supported: missing', 'exists: VPN network: missing',
                              'exists: second WAN network: missing'}, set(unread))
        no_range = said(lambda made: made['networks'].append(
            {'name': 'IoT', 'purpose': 'corporate', 'enabled': True, 'ipv6_interface_type': 'none'}))
        self.assertLessEqual({'rule: one CI network: missing', 'rule: the target list is within its limit: missing',
                              'rule: every home network has a listed device: missing'}, set(no_range))
        self.assertIn('rule: every home network has a listed device: missing',
                      said(lambda made: made.update(health=[])))
        typed = said(lambda made: made['networks'][0].update(vpn_type=['standin-private-name']))
        self.assertLessEqual({'rule: no network reports a VPN type: refused', 'exists: VPN network: missing'},
                             set(typed))
        # A refusal the records state stands beside what other records lack.
        wan = router()['networks'][3]
        unmarked = {key: value for key, value in wan.items() if key != 'enabled'}
        self.assertIn('rule: the WAN record is marked enabled: refused',
                      said(lambda made: made['networks'].extend([{**wan, 'enabled': False}, unmarked])))
        # The same for one record that states a contradiction and leaves its partner field out.
        for change, rule in (({'wan_networkgroup': None, 'networkgroup': 'LAN'},
                              'the WAN record is in the first WAN group'),
                             ({'wan_type_v6': None, 'ipv6_interface_type': 'static'}, 'IPv6 is off on the WAN record')):
            stated = {key: value for key, value in {**wan, **change}.items() if value is not None}
            self.assertIn(f'rule: {rule}: refused', said(lambda made: made['networks'].__setitem__(3, stated)))
        for stated in ({'proto': 'gre'}, {'pfwd_interface': 'wan2'}):
            self.assertIn('rule: every forward has a supported protocol and WAN binding: refused',
                          said(lambda made: made.update(forwards=[{'enabled': True, 'dst_port': '443', **stated}])))
        self.assertIn('rule: one public WAN address: refused',
                      said(lambda made: made['health'].append({'subsystem': 'wan'})))
        self.assertIn('rule: the router lists are within their limits: refused',
                      said(lambda made: made.update(clients=None, health=[{}] * 9)))
        in_storage = said(lambda made: made['networks'].append(
            {'name': 'NAS', 'purpose': 'corporate', 'enabled': True, 'ipv6_interface_type': 'none',
             'ip_subnet': STORAGE['storage_subnet']}))
        self.assertIn('rule: every home network has a listed device: accepted', in_storage)

    def test_the_rules_accept_exactly_what_the_run_accepts(self):
        """A router the run refuses has a refused or missing rule to show for it, and an accepted one has none."""
        choose = random.Random(SEED)
        seen = set()
        for case in range(CASES):
            made = changed(choose)
            raw = {**made, **STORAGE, 'dynamic_forwards_excluded': True}
            try:
                fields.inventory.build(raw, lambda _address, _port: True)
                reason = None
            except Exception as error:
                reason = str(error)
            rules = [line for line in fields.report(made, STORAGE)
                     if line.startswith('rule: ') and not line.startswith('rule: whole router check')]
            accepted = all(line.endswith(': accepted') for line in rules)
            self.assertEqual(accepted, reason is None, (case, reason, made, rules))
            seen.add(accepted)
        self.assertEqual(seen, {True, False})


if __name__ == '__main__':
    unittest.main()
