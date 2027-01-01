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
        self.input = json.dumps({'host': '10.0.0.1', 'username': 'fixture', 'password': 'standin-password-value', 'k8s': '10.0.0.4', 'nodeHost': '10.0.0.5', 'nodeName': 'fixture-node', 'pveNext': '10.0.0.6', 'nas': '10.0.0.7'}).encode() + b'\n'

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
        if fail in {'cleanup', 'lingers', 'lost-ack', 'interrupt-delete'}:
            self.assertTrue((self.path / 'ci-pod').exists())
        else:
            self.assertFalse((self.path / 'ci-pod').exists())
        self.assertEqual((self.path / 'evidence/pod-cleanup.json').exists(), fail in {'cleanup', 'lingers', 'pod-create', 'lost-ack', 'interrupt-delete'})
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

    # HOO-1198: "private evidence kept when pod cleanup is uncertain". The rule: no run goes past a kept cleanup record,
    # so none deletes an earlier run's pod, and its log names the record and the pod. Every mix of up to three earlier
    # runs, each with or without its record.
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
                records = {}
                for number, held in enumerate(case):
                    evidence = state / str(number) / 'evidence'
                    evidence.mkdir(parents=True)
                    if held:
                        record = json.dumps({'name': 'ci-isolation-%016x' % number, 'namespace': 'arc-runners'})
                        records[evidence / 'pod-cleanup.json'] = record
                        (evidence / 'pod-cleanup.json').write_text(record)
                # With no op on PATH, a run that starts stops at its first field.
                p = subprocess.run([sys.executable, '-B', '-c', phone, str(ROOT / 'infrastructure/base/arc/isolation-job'), str(state)], env=dict(self.env, PATH='/nowhere', HOME_OPS_HOST_IDENTITY='x', HOME_OPS_HOST_KNOWN_HOSTS='x'), capture_output=True, timeout=20)
                self.assertEqual(p.returncode, 1)
                [log] = state.glob('*/job.log')
                said = log.read_text()
                if records:
                    self.assertEqual(said, ''.join(
                        'No check starts while this cleanup record is kept: %s, pod ci-isolation-%016x in namespace arc-runners.\n'
                        % (handle, int(handle.parts[-3])) for handle in records))
                else:
                    self.assertIn('failed while loading the router fields', said)
                self.assertEqual({handle: handle.read_text() for handle in state.glob('*/evidence/pod-cleanup.json')}, records)

    # The rule: a record the job did not write stops the run too, and the log repeats nothing from it.
    def test_a_record_the_job_did_not_write_is_refused_without_repeating_it(self):
        state = self.path / 'state'
        phone = 'import pathlib, sys; sys.path.insert(0, sys.argv[1]); import phone; ' \
                'phone.STATE = pathlib.Path(sys.argv[2]); sys.exit(phone.main())'
        name = 'ci-isolation-0123456789abcdef'
        def record(**changes):
            return json.dumps(dict({'name': name, 'namespace': 'arc-runners'}, **changes))
        wrong = [record(name='standin-sentinel'), record(namespace='standin-sentinel'), record(note='standin-sentinel'),
                 record(name=name + '\nstandin-sentinel'), record(name=['standin-sentinel']),
                 json.dumps(['standin-sentinel']), '{"name": "standin-sentinel"', json.dumps({'name': 'standin-sentinel'})]
        for text in wrong:
            with self.subTest(record=text):
                shutil.rmtree(state, True)
                handle = state / '0/evidence/pod-cleanup.json'
                handle.parent.mkdir(parents=True)
                handle.write_text(text)
                p = subprocess.run([sys.executable, '-B', '-c', phone, str(ROOT / 'infrastructure/base/arc/isolation-job'), str(state)], env=dict(self.env, PATH='/nowhere'), capture_output=True, timeout=20)
                self.assertEqual(p.returncode, 1)
                [log] = state.glob('*/job.log')
                self.assertEqual(log.read_text(), 'No check starts while this cleanup record is kept: %s, which is not one this job writes.\n' % handle)
                self.assertEqual(handle.read_text(), text)

    def test_phone_job_and_readonly_ssh_controls(self):
        p = self.run_case()
        self.assertEqual(p.returncode, 0, p.stdout.decode(errors='replace'))
        self.assertIn('driver and pre-socket receive filtering remain unproven', p.stdout.decode())
        # A pod whose job is gone is stopped by the cluster: after the 120 s wait for it, the 150 s attach and 30 more.
        self.assertEqual((self.path / 'ci-deadline').read_text(), '300')
        self.assertIn('Runner probe pod confirmed removed.', p.stdout.decode())
        self.assertEqual((self.path / 'ci-deleted').read_text(), (self.path / 'ci-created').read_text() + '\n')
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
            'router-unproven': 'reading the router: Router plan did not pass',
            'router-incomplete': 'reading the router: The router verification step did not complete',
            'router-private': 'reading the router: The router gave no recognised reason',
            'router-rules': 'reading the router: Router verification did not pass. Failed: CI zone, an unrecognised rule. Not checked: node switch port (2 times)',
            'router-shape': 'reading the router: Router output is invalid',
            'router-number': 'reading the router: Router output is invalid',
            'discovery': 'building the target list: router: it does not answer from this computer, so its silence would prove nothing',
            'pod-wait': 'running the runner pod check: Runner probe pod did not become ready',
            'pod-attach': 'running the runner pod check: No complete answer came from kubectl attach',
            'pod-silent': 'running the runner pod check: No complete answer came from kubectl attach',
            'pod-cut': 'running the runner pod check: No complete answer came from kubectl attach',
            'pod-error': 'running the runner pod check: The probe in the pod hit an error',
            'pod-answered': 'running the runner pod check: A listed target answered the runner pod',
            'pod-github': 'running the runner pod check: github.com was not reached from the runner pod',
            'control-before': 'running the control check before the host check: An SSH observation is unproven',
            'host-shape': 'running the CI host check',
            'python-missing': 'running the CI host check: Python 3 is missing; the SSH observation is unproven',
            'control-after': 'running the control check after the host check: An SSH observation is unproven',
        }
        next_step = {
            'pin': 'ci get', 'router-unproven': 'ci get', 'router-incomplete': 'ci get', 'router-private': 'ci get', 'router-rules': 'ci get', 'router-shape': 'ci get', 'router-number': 'ci get', 'host-shape': 'ssh-control-after', 'discovery': 'ci get',
            'template': 'ci create', 'pod-create': 'ci wait', 'lost-ack': 'ci wait',
            'pod-wait': 'ci attach', 'interrupt': 'ci attach', 'terminate': 'ci attach',
            'cleanup': 'ssh-control-before', 'lingers': 'ssh-control-before', 'interrupt-delete': 'ssh-control-before', 'control-before': 'ssh-host',
            'before': 'ssh-host', 'ssh': 'ssh-control-after', 'python-missing': 'ssh-control-after', 'target-answer': 'ssh-control-after',
        }
        # A pod answer that does not pass fails the run, and still lets the read-only checks report.
        checked_anyway = ('pod-attach', 'pod-silent', 'pod-cut', 'pod-error', 'pod-answered', 'pod-github')
        for mode in (*next_step, *checked_anyway, 'control-after', 'after', 'verify'):
            with self.subTest(mode=mode):
                p = self.run_case(mode)
                self.assertNotEqual(p.returncode, 0, p.stdout.decode(errors='replace'))
                if mode in named:
                    self.assertIn('Isolation is unproven; failed while %s.\n' % named[mode], p.stdout.decode())
                self.assertNotIn('Traceback', p.stdout.decode())
                self.assertNotIn('standin-private-name', p.stdout.decode())
                if mode in {'cleanup', 'lingers', 'pod-create', 'lost-ack', 'interrupt-delete'}:
                    self.assertIn('cleanup is unconfirmed', p.stdout.decode())
                    # A create nobody acknowledged may still arrive, so an empty read does not show the pod gone.
                    self.assertNotIn('confirmed removed', p.stdout.decode())
                if mode in checked_anyway:
                    self.assertIn('ssh-control-after', (self.path / 'log').read_text().splitlines())
                    self.assertIn('The CI host check and both controls returned observations; they were not verified as a set.', p.stdout.decode())
                    self.assertNotIn('controls passed', p.stdout.decode())
                    self.assertIn('Runner probe pod confirmed removed.', p.stdout.decode())
                if mode == 'pod-answered':
                    self.assertIn('Target 1: open from a runner pod', p.stdout.decode())
                if mode == 'pod-github':
                    self.assertIn('Target 1: refused from a runner pod', p.stdout.decode())
                    self.assertIn('GitHub: not reached from a runner pod', p.stdout.decode())
                if mode == 'python-missing':
                    self.assertIn('Python 3 is missing', p.stdout.decode())
                elif mode == 'target-answer':
                    self.assertIn('CI host isolation failed', p.stdout.decode())
                else:
                    self.assertIn('unproven', p.stdout.decode().lower())
                self.assertFalse((self.path / 'evidence/isolation-result.txt').exists())
                if mode in next_step:
                    self.assertNotIn(next_step[mode], (self.path / 'log').read_text().splitlines())
    # Intent (bug fix): a failed pod check stays failed and keeps its reason whatever the later checks do, and
    # nothing calls the host check passed without the verifier. A later failure is reported as its own, under its
    # own step. All seven reasons runner.judge and runner.run give, against no later failure or one in each SSH step.
    def test_a_later_failure_keeps_the_pod_reason(self):
        sys.path.insert(0, str(ROOT / 'infrastructure/base/arc/isolation-job'))
        import job
        reasons = ('No complete answer came from kubectl attach', 'The probe in the pod hit an error',
                   'The probe in the pod timed out', 'A listed target answered the runner pod',
                   'A listed target was not shown refused to the runner pod', 'github.com was not reached from the runner pod',
                   'The pod agent gave an answer this job does not know')
        later = {None: 'running the runner pod check', 'control-before': 'running the control check before the host check',
                 'host': 'running the CI host check', 'control-after': 'running the control check after the host check'}
        cfg = json.loads(self.input)
        files = [str(self.path / 'ssh inputs' / name) for name in ('control.pub', 'control-hosts', 'host.pub', 'host-hosts')]
        for reason, broken in itertools.product(reasons, later):
            with self.subTest(reason=reason, broken=broken):
                def ssh(agent, address, payload, *rest):
                    if payload.get('phase', 'host') == broken:
                        raise job.Stop('The %s stand-in failed' % broken)
                    return b'{}'
                out = io.StringIO()
                with patch.dict(os.environ, SSH_AUTH_SOCK=str(self.path / 'agent'), OP_SERVICE_ACCOUNT_TOKEN=''), \
                        patch.object(job, 'check_router'), patch.object(job, 'target_list', return_value={'targets': []}), \
                        patch.object(job, 'ci_address', return_value='192.0.2.1'), patch.object(job, 'ssh', ssh), \
                        patch.object(job.runner, 'run', side_effect=job.runner.NotPassed(reason)), patch('sys.stdout', out):
                    with self.assertRaises(job.runner.NotPassed if broken is None else job.Stop) as raised:
                        job.run(cfg, str(self.path / 'pin'), str(self.path / 'evidence'), str(self.path / 'agent'), *files)
                self.assertEqual(str(raised.exception), reason if broken is None else 'The %s stand-in failed' % broken)
                # main() names this step beside the reason it prints.
                self.assertEqual(job.STEP, later[broken])
                self.assertIn('The runner pod check did not pass: %s.' % reason, out.getvalue())
                self.assertNotIn('passed', out.getvalue())
                self.assertEqual('returned observations' in out.getvalue(), broken is None)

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
