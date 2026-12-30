import base64, importlib.util, io, itertools, json, os, pathlib, shutil, socket, struct, subprocess, sys, tempfile, threading, unittest
from unittest.mock import patch
LAB = pathlib.Path('/lab')
ROOT = pathlib.Path('/work')

def link(source, dest):
    dest = pathlib.Path(dest)
    dest.parent.mkdir(parents=True, exist_ok=True)
    if not dest.exists():
        dest.symlink_to(source)
for name, path in [('ssh', '/usr/bin/ssh')]:
    link('/lab/bin/' + name, path)

class Checks(unittest.TestCase):

    @classmethod
    def setUpClass(cls):
        cls.server = socket.socket()
        cls.server.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        cls.server.bind(('127.0.0.1', 0))
        cls.server.listen(128)
        cls.server.settimeout(0.2)
        # Bound and never listening: Linux refuses connections to it, and gives the port to no other program.
        closed = socket.socket()
        cls.addClassCleanup(closed.close)
        closed.bind(('127.0.0.1', 0))
        cls.closed = closed.getsockname()[1]
        cls.stop = False

        def serve():
            while not cls.stop:
                try:
                    c, _ = cls.server.accept()
                    c.close()
                except socket.timeout:
                    pass
                except OSError:
                    break
        cls.thread = threading.Thread(target=serve, daemon=True)
        cls.thread.start()

    @classmethod
    def tearDownClass(cls):
        cls.stop = True
        cls.server.close()
        cls.thread.join(timeout=2)

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.path = pathlib.Path(self.tmp.name)
        (self.path / 'pin').write_text('AA' * 32)
        (self.path / 'evidence').mkdir(mode=0o700)
        (self.path / 'private-tmp').mkdir()
        (self.path / 'ssh inputs').mkdir()
        for name in ('control.pub', 'control-hosts', 'host.pub', 'host-hosts'):
            (self.path / 'ssh inputs' / name).write_text('fixture')
        self.agent = socket.socket(socket.AF_UNIX)
        self.agent.bind(str(self.path / 'agent'))
        self.addCleanup(self.agent.close)
        self.env = dict(os.environ, PATH='/lab/bin:/usr/local/bin:/usr/bin:/bin', PYTHONPATH='/lab', FAKE_NET='1', OPEN_PORT=str(self.server.getsockname()[1]), CLOSED_PORT=str(self.closed), STATE=str(self.path), SSH_AUTH_SOCK=str(self.path / 'agent'), CI_MACBOOK_IPS='10.9.0.20,10.9.0.5', TMPDIR=str(self.path / 'private-tmp'))
        self.env.pop('FAIL', None)
        self.env.pop('OP_SERVICE_ACCOUNT_TOKEN', None)
        self.input = json.dumps({'host': '10.0.0.1', 'username': 'fixture', 'password': 'standin-password-value', 'k8s': '10.0.0.4', 'nodeHost': '10.0.0.5', 'nodeName': 'fixture-node'}).encode() + b'\n'

    def run_case(self, fail=None):
        env = dict(self.env)
        (self.path / 'pin').write_text(('BB' if fail == 'pin' else 'AA') * 32)
        if fail:
            env['FAIL'] = fail
        args = [sys.executable, str(ROOT / 'infrastructure/base/arc/isolation-job/job.py'), '--pin-file', str(self.path / 'pin'), '--evidence-dir', str(self.path / 'evidence'), '--agent-socket', str(self.path / 'agent'), '--control-identity', str(self.path / 'ssh inputs/control.pub'), '--control-known-hosts', str(self.path / 'ssh inputs/control-hosts'), '--host-identity', str(self.path / 'ssh inputs/host.pub'), '--host-known-hosts', str(self.path / 'ssh inputs/host-hosts')]
        (self.path / 'log').unlink(missing_ok=True)
        for old in (self.path / 'evidence').iterdir():
            old.unlink()
        (self.path / 'ci-pod').unlink(missing_ok=True)
        p = subprocess.run(args, input=self.input, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, env=env, timeout=40)
        self.assertNotRegex(p.stdout.decode(errors='replace'), '(?:\\d{1,3}\\.){3}\\d{1,3}')
        self.assertNotIn('standin-password-value', p.stdout.decode(errors='replace'))
        if fail in {'cleanup', 'lost-ack', 'interrupt-delete'}:
            self.assertTrue((self.path / 'ci-pod').exists())
        else:
            self.assertFalse((self.path / 'ci-pod').exists())
        self.assertEqual((self.path / 'evidence/pod-cleanup.json').exists(), fail in {'cleanup', 'pod-create', 'lost-ack', 'interrupt-delete'})
        self.assertEqual(list((self.path / 'private-tmp').iterdir()), [])
        return p

    def test_host_capture_observes_connections(self):
        spec = importlib.util.spec_from_file_location('host_agent', ROOT / 'infrastructure/base/arc/isolation-job/host_agent.py')
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        cap = module.Capture('lo')
        self.assertEqual(cap.connect('127.0.0.1', self.server.getsockname()[1], 2), 'open')
        self.assertEqual(cap.connect('127.0.0.1', self.closed, 2), 'refused')
        self.assertEqual(cap.connect('127.0.0.1', self.server.getsockname()[1], 2), 'open')
        self.assertTrue(cap.complete())
        before, target, after = (result[0] for result in cap.results)
        self.assertEqual(cap.sent, {before, target, after})
        self.assertEqual(cap.reached, {before, after})
        for mask in range(32):
            sent = cap.sent if mask & 1 else {before, after}
            reached = ({before} if mask & 2 else set()) | ({after} if mask & 4 else set()) | ({target} if mask & 16 else set())
            expected = 'failed' if mask & 16 else 'passed' if mask & 15 == 15 else 'unproven'
            self.assertEqual(module.verdict(cap.results, sent, reached, bool(mask & 8)), expected)
        self.assertEqual(module.verdict([(before, 'timeout'), (target, 'refused'), (after, 'open')], cap.sent, cap.reached, True), 'unproven')
        self.assertEqual(module.verdict([(before, 'open'), (target, 'open'), (after, 'open')], cap.sent, cap.reached, True), 'failed')
        inventory = {'public': {'address': '1.1.1.1', 'port': 443}}
        with patch.dict(os.environ, PATH=self.env['PATH'], FAIL='xdp'):
            with self.assertRaises(ValueError):
                module.interface(inventory)
        packet = {'inventory': base64.b64encode(json.dumps(inventory).encode()).decode(), 'before': ''}
        empty = json.dumps(packet, separators=(',', ':')).encode()
        packet['before'] = 'x' * (1024 * 1024 + 1 - len(empty))
        oversized = json.dumps(packet, separators=(',', ':')).encode()
        with patch('sys.stdin', io.TextIOWrapper(io.BytesIO(oversized))), patch.object(module, 'interface', side_effect=RuntimeError('input reached capture')):
            with self.assertRaises(ValueError):
                module.main()

    def test_rewritten_source_does_not_match_either_direction(self):
        spec = importlib.util.spec_from_file_location('host_agent', ROOT / 'infrastructure/base/arc/isolation-job/host_agent.py')
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        cap = module.Capture('lo')
        self.assertEqual(cap.connect('127.0.0.1', self.server.getsockname()[1], 2), 'open')
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as bound, socket.socket(socket.AF_PACKET, socket.SOCK_DGRAM, socket.htons(3)) as observer:
            bound.bind(('127.0.0.1', 0))
            local_port = bound.getsockname()[1]
            key = ('127.0.0.1', '127.0.0.1', self.closed, local_port)
            cap.watched.add(key)
            observer.bind(('lo', 0))
            observer.settimeout(2)
            def send(source, destination, source_port, destination_port, flags):
                packet = struct.pack('!HHLLBBHHH', source_port, destination_port, 1, 0, 5 << 4, flags, 1024, 0, 0)
                pseudo = socket.inet_aton(source) + socket.inet_aton(destination) + struct.pack('!BBH', 0, socket.IPPROTO_TCP, len(packet))
                words = struct.unpack('!%dH' % ((len(pseudo) + len(packet)) // 2), pseudo + packet)
                checksum = sum(words)
                checksum = (checksum & 0xffff) + (checksum >> 16)
                checksum = (checksum & 0xffff) + (checksum >> 16)
                packet = packet[:16] + struct.pack('!H', (~checksum) & 0xffff) + packet[18:]
                with socket.socket(socket.AF_INET, socket.SOCK_RAW, socket.IPPROTO_TCP) as raw:
                    raw.bind((source, 0))
                    raw.sendto(packet, (destination, destination_port))
            send('127.0.0.2', '127.0.0.1', local_port, self.closed, 2)
            send('127.0.0.1', '127.0.0.2', self.closed, local_port, 0x12)
            seen = set()
            while len(seen) < 2:
                frame, _ = observer.recvfrom(65535)
                if len(frame) < 40 or frame[9] != socket.IPPROTO_TCP:
                    continue
                ihl = (frame[0] & 15) * 4
                source, destination = socket.inet_ntoa(frame[12:16]), socket.inet_ntoa(frame[16:20])
                source_port, destination_port = struct.unpack('!HH', frame[ihl:ihl+4])
                if (source, destination, source_port, destination_port) == ('127.0.0.2', '127.0.0.1', local_port, self.closed):
                    seen.add('outgoing')
                if (source, destination, source_port, destination_port) == ('127.0.0.1', '127.0.0.2', self.closed, local_port):
                    seen.add('incoming')
            self.assertEqual(seen, {'outgoing', 'incoming'})
            self.assertEqual(cap.connect('127.0.0.1', self.server.getsockname()[1], 2), 'open')
            self.assertTrue(cap.complete())
            self.assertNotIn(key, cap.sent)
            self.assertNotIn(key, cap.reached)
            before, after = (result[0] for result in cap.results)
            observations = [(before, 'open'), (key, 'timeout'), (after, 'open')]
            self.assertEqual(module.verdict(observations, cap.sent, cap.reached, True), 'unproven')

    # HOO-1198: "private evidence kept when pod cleanup is uncertain", and the runbook's rule that no other attempt
    # starts until that pod is checked. Every mix of up to three earlier runs, each with or without its handle.
    def test_no_run_starts_while_an_earlier_cleanup_is_unconfirmed(self):
        # A state folder of this test's own: the account's holds real cleanup handles.
        state = self.path / 'state'
        phone = 'import pathlib, sys; sys.path.insert(0, sys.argv[1]); import phone; ' \
                'phone.STATE = pathlib.Path(sys.argv[2]); sys.exit(phone.main())'
        cases = [case for size in range(4) for case in itertools.product((False, True), repeat=size)]
        self.assertEqual(len(cases), 15)
        for case in cases:
            with self.subTest(case=case):
                shutil.rmtree(state, True)
                for number, held in enumerate(case):
                    evidence = state / str(number) / 'evidence'
                    evidence.mkdir(parents=True)
                    if held:
                        (evidence / 'pod-cleanup.json').write_text('{}')
                # With no op on PATH, a run that starts stops at its first field.
                p = subprocess.run([sys.executable, '-B', '-c', phone, str(ROOT / 'infrastructure/base/arc/isolation-job'), str(state)], env=dict(self.env, PATH='/nowhere', HOME_OPS_HOST_IDENTITY='x', HOME_OPS_HOST_KNOWN_HOSTS='x'), capture_output=True, timeout=20)
                self.assertEqual(p.returncode, 1)
                if not any(case):
                    [log] = state.glob('*/job.log')
                    self.assertIn('failed while loading the router fields', log.read_text())
                self.assertEqual(len(list(state.iterdir())) if state.exists() else 0, len(case) + (not any(case)))
                self.assertEqual(sum((state / str(number) / 'evidence/pod-cleanup.json').exists() for number in range(len(case))), sum(case))

    def test_phone_job_and_readonly_ssh_controls(self):
        p = self.run_case()
        self.assertEqual(p.returncode, 0, p.stdout.decode(errors='replace'))
        self.assertIn('driver and pre-socket receive filtering remain unproven', p.stdout.decode())
        log = (self.path / 'log').read_text().splitlines()
        self.assertLess(log.index('router'), log.index('ssh-control-before'))
        self.assertLess(log.index('ssh-control-before'), log.index('ssh-host'))
        self.assertLess(log.index('ssh-host'), log.index('ssh-control-after'))
        command = (self.path / 'control-command').read_text()
        packet = json.loads((self.path / 'control-input').read_text())
        packet['probe'] = 'injected'
        injected = json.dumps(packet).encode() + b'\n'
        refused = subprocess.run(command, shell=True, input=injected, stdout=subprocess.PIPE, stderr=subprocess.PIPE, env=dict(self.env, ROLE='control'), timeout=10)
        self.assertNotEqual(refused.returncode, 0)
        self.assertEqual(json.loads(refused.stdout), {'ok': False})
        output = (self.path / 'evidence/isolation-result.txt').read_text()
        self.assertIn('Runner pod: passed', output)
        self.assertIn('Public address: reachable', output)
        for f in (self.path / 'evidence').iterdir():
            self.assertNotRegex(f.read_text(), '(?:\\d{1,3}\\.){3}\\d{1,3}')

    # A failed run's log names the step that failed, never an address or a secret.
    def test_failures_stop_and_leave_no_pod(self):
        named = {
            'pin': 'reading the router: A required step failed',
            'router-unproven': 'reading the router: Dynamic forwarding settings are incomplete',
            'router-incomplete': 'reading the router: The router forward list reply is incomplete',
            'router-private': 'reading the router: The router gave no recognised reason',
            'router-shape': 'reading the router: Router output is invalid',
            'unhashable-forward': 'building the target list',
            'missing-ci': 'building the target list: Required network anchors are missing or ambiguous',
            'wan-ipv6': 'building the target list: IPv6 is not ruled out on the WAN record',
            'pod-wait': 'running the runner pod check: Runner probe pod did not become ready',
            'control-before': 'running the control check before the host check: An SSH observation is unproven',
            'host-shape': 'running the CI host check',
            'python-missing': 'running the CI host check: Python 3 is missing; the SSH observation is unproven',
            'control-after': 'running the control check after the host check: An SSH observation is unproven',
        }
        next_step = {
            'pin': 'ci get', 'router-unproven': 'ci get', 'router-incomplete': 'ci get', 'router-private': 'ci get', 'router-shape': 'ci get', 'unhashable-forward': 'ci get', 'host-shape': 'ssh-control-after', 'wan-ipv6': 'ci get', 'udp': 'ci get', 'discovery': 'ci get',
            'missing-storage': 'ci get', 'missing-ci': 'ci get', 'ambiguous-wan': 'ci get', 'ambiguous-forward': 'ci get',
            'template': 'ci create', 'pod-create': 'ci wait', 'lost-ack': 'ci wait',
            'pod-wait': 'ci attach', 'interrupt': 'ci attach', 'terminate': 'ci attach',
            'pod-attach': 'ssh-control-before', 'cleanup': 'ssh-control-before', 'interrupt-delete': 'ssh-control-before', 'control-before': 'ssh-host',
            'before': 'ssh-host', 'ssh': 'ssh-control-after', 'python-missing': 'ssh-control-after', 'target-answer': 'ssh-control-after',
        }
        for mode in (*next_step, 'control-after', 'after', 'verify'):
            with self.subTest(mode=mode):
                p = self.run_case(mode)
                self.assertNotEqual(p.returncode, 0, p.stdout.decode(errors='replace'))
                if mode in named:
                    self.assertIn('Isolation is unproven; failed while %s.\n' % named[mode], p.stdout.decode())
                self.assertNotIn('Traceback', p.stdout.decode())
                self.assertNotIn('standin-private-name', p.stdout.decode())
                if mode == 'udp':
                    self.assertIn('UDP', p.stdout.decode())
                if mode in {'cleanup', 'pod-create', 'lost-ack', 'interrupt-delete'}:
                    self.assertIn('cleanup is unconfirmed', p.stdout.decode())
                if mode == 'python-missing':
                    self.assertIn('Python 3 is missing', p.stdout.decode())
                elif mode == 'target-answer':
                    self.assertIn('CI host isolation failed', p.stdout.decode())
                else:
                    self.assertIn('unproven', p.stdout.decode().lower())
                self.assertFalse((self.path / 'evidence/isolation-result.txt').exists())
                if mode in next_step:
                    self.assertNotIn(next_step[mode], (self.path / 'log').read_text().splitlines())
    # The target list is built only for one enabled WAN record whose group and IPv6
    # fields all say first WAN group and IPv6 off. Every combination of the five.
    def test_only_a_ruled_out_wan_builds_a_target_list(self):
        sys.path.insert(0, str(ROOT / 'infrastructure/base/arc/isolation-job'))
        self.addCleanup(sys.path.pop, 0)
        import inventory
        routed = lambda name, subnet: {'name': name, 'purpose': 'corporate', 'enabled': True, 'ip_subnet': subnet, 'ipv6_interface_type': 'none'}
        ruled_out = {'name': 'WAN', 'purpose': 'wan', 'enabled': True, 'wan_networkgroup': 'WAN', 'wan_type': 'dhcp', 'wan_type_v6': 'disabled'}

        def build(*last, storage={'name': 'Storage', 'purpose': 'vlan-only', 'enabled': True}):
            return inventory.build({'dynamic_forwards_excluded': True, 'forwards': [], 'clients': [{'ip': '10.0.0.42'}],
                'health': [{'subsystem': 'wan', 'wan_ip': '8.8.8.8'}],
                'networks': [routed('Home', '10.0.0.1/8'), storage, routed('CI', '192.168.50.1/24'), *last],
                'storage_subnet': '172.16.0.0/24', 'storage_nas_address': '172.16.0.2', 'storage_node_address': '172.16.0.3', 'router_storage_range': '172.16.0.0/24'}, lambda *_: True)

        cases = itertools.product((True, False, None), ('WAN', 'WAN2', None), ('disabled', 'dhcpv6', None), (None, 'WAN', 'WAN2'), (None, 'none', 'pd'), (None, 'dhcp', 'static', 'pppoe', 'dslite', 'disabled'))
        for enabled, group, ipv6, lan_group, lan_ipv6, ipv4 in cases:
            fields = {'enabled': enabled, 'wan_networkgroup': group, 'wan_type_v6': ipv6, 'networkgroup': lan_group, 'ipv6_interface_type': lan_ipv6, 'wan_type': ipv4}
            wan = {'name': 'WAN', 'purpose': 'wan', **{key: value for key, value in fields.items() if value is not None}}
            if enabled is not True:
                expected = 'not marked enabled'
            elif group != 'WAN' or lan_group == 'WAN2':
                expected = 'first WAN group'
            elif ipv6 != 'disabled' or lan_ipv6 == 'pd':
                expected = 'IPv6 is not ruled out on the WAN'
            elif ipv4 not in ('dhcp', 'static', 'pppoe'):
                expected = 'not a plain IPv4 connection'
            else:
                expected = None
            with self.subTest(**fields):
                if expected:
                    with self.assertRaisesRegex(inventory.Unproven, expected):
                        build(wan)
                else:
                    self.assertTrue(build(wan)[0]['targets'])
        others = [({**ruled_out, 'name': 'WAN2', 'enabled': False, 'wan_networkgroup': 'WAN2'}, 'not marked enabled'),
                  ({'name': 'Remote', 'purpose': 'remote-user-vpn', 'enabled': False}, 'purpose is unsupported')]
        # A row whose fields give it a role its purpose denies, enabled or not.
        for enabled in (True, False):
            lan = {**routed('Second', '10.1.0.1/24'), 'enabled': enabled}
            others += [({**lan, 'wan_networkgroup': 'WAN2'}, 'not a WAN reports WAN settings'),
                       ({**lan, 'wan_type': 'dhcp'}, 'not a WAN reports WAN settings'),
                       ({**lan, 'wan_type_v6': 'dhcpv6'}, 'not a WAN reports WAN settings'),
                       ({**lan, 'vpn_type': 'wireguard-server'}, 'reports a VPN type')]
        storage = {'name': 'Storage', 'purpose': 'vlan-only', 'enabled': True}
        for kind, refused in ((None, False), ('none', False), ('disabled', False), ('pd', True), ('static', True)):
            with self.subTest(storage_ipv6=kind):
                row = storage if kind is None else {**storage, 'ipv6_interface_type': kind}
                if refused:
                    with self.assertRaisesRegex(inventory.Unproven, 'IPv6 cannot be ruled out on the storage network'):
                        build(ruled_out, storage=row)
                else:
                    self.assertTrue(build(ruled_out, storage=row)[0]['targets'])
        for other, expected in others:
            with self.subTest(second=other):
                with self.assertRaisesRegex(inventory.Unproven, expected):
                    build(ruled_out, other)

    # A refused input is reported as the job's input, not as the step before it.
    def test_a_refused_input_is_not_blamed_on_the_kubeconfig(self):
        code = 'import sys; sys.path.insert(0, sys.argv[1]); import job; job.step("reading the CI kubeconfig"); ' \
               'sys.exit(job.main(sys.argv[2:], {}))'
        options = ('pin-file', 'evidence-dir', 'agent-socket', 'control-identity', 'control-known-hosts', 'host-identity', 'host-known-hosts')
        args = [part for name in options for part in ('--' + name, 'unread')]
        p = subprocess.run([sys.executable, '-B', '-c', code, str(ROOT / 'infrastructure/base/arc/isolation-job'), *args], env=self.env, capture_output=True, timeout=20)
        self.assertEqual(p.stderr.decode(), "Isolation is unproven; failed while checking the job's inputs: Job input is invalid.\n")

if __name__ == '__main__':
    unittest.main()
