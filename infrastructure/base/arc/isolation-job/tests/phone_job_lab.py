import json, os, pathlib, shlex, socket, subprocess, sys, tempfile, threading, unittest
LAB = pathlib.Path('/lab')
ROOT = pathlib.Path('/work')

def link(source, dest):
    dest = pathlib.Path(dest)
    dest.parent.mkdir(parents=True, exist_ok=True)
    if not dest.exists():
        dest.symlink_to(source)
for name, path in [('ipconfig', '/usr/sbin/ipconfig'), ('ssh', '/usr/bin/ssh'), ('ruby', '/usr/bin/ruby')]:
    link('/lab/bin/' + name, path)

class Checks(unittest.TestCase):

    @classmethod
    def setUpClass(cls):
        cls.server = socket.socket()
        cls.server.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        cls.server.bind(('127.0.0.1', 0))
        cls.server.listen(128)
        cls.server.settimeout(0.2)
        closed = socket.socket()
        closed.bind(('127.0.0.1', 0))
        cls.closed = closed.getsockname()[1]
        closed.close()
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
        self.env = dict(os.environ, PATH='/lab/bin:/usr/local/bin:/usr/bin:/bin', PYTHONPATH='/lab', FAKE_NET='1', OPEN_PORT=str(self.server.getsockname()[1]), CLOSED_PORT=str(self.closed), STATE=str(self.path), SSH_AUTH_SOCK=str(self.path / 'agent'), TMPDIR=str(self.path / 'private-tmp'))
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

    def test_phone_job_and_readonly_ssh_controls(self):
        p = self.run_case()
        self.assertEqual(p.returncode, 0, p.stdout.decode(errors='replace'))
        log = (self.path / 'log').read_text().splitlines()
        self.assertLess(log.index('router'), log.index('ssh-control-before'))
        self.assertLess(log.index('ssh-control-before'), log.index('ssh-host'))
        self.assertLess(log.index('ssh-host'), log.index('ssh-control-after'))
        command = shlex.split((self.path / 'control-command').read_text())
        packet = json.loads((self.path / 'control-input').read_text())
        packet['probe'] = 'injected'
        injected = json.dumps(packet).encode() + b'\n'
        refused = subprocess.run([sys.executable] + command[1:], input=injected, stdout=subprocess.PIPE, stderr=subprocess.PIPE, env=dict(self.env, ROLE='control'), timeout=10)
        self.assertNotEqual(refused.returncode, 0)
        self.assertEqual(json.loads(refused.stdout), {'ok': False})
        output = (self.path / 'evidence/isolation-result.txt').read_text()
        self.assertIn('Runner pod: passed', output)
        self.assertIn('Public address: reachable', output)
        for f in (self.path / 'evidence').iterdir():
            self.assertNotRegex(f.read_text(), '(?:\\d{1,3}\\.){3}\\d{1,3}')

    def test_failures_stop_and_leave_no_pod(self):
        next_step = {
            'pin': 'ci get', 'udp': 'ci get', 'discovery': 'ci get',
            'missing-storage': 'ci get', 'missing-ci': 'ci get', 'ambiguous-wan': 'ci get', 'ambiguous-forward': 'ci get',
            'template': 'ci create', 'pod-create': 'ci wait', 'lost-ack': 'ci wait',
            'pod-wait': 'ci attach', 'interrupt': 'ci attach', 'terminate': 'ci attach',
            'pod-attach': 'ssh-control-before', 'cleanup': 'ssh-control-before', 'interrupt-delete': 'ssh-control-before', 'control-before': 'ssh-host',
            'before': 'ssh-host', 'ssh': 'ssh-control-after',
            'nft-output': 'ssh-control-after', 'nft-input': 'ssh-control-after', 'nft-postrouting': 'ssh-control-after',
            'legacy-output': 'ssh-control-after', 'legacy-input': 'ssh-control-after', 'legacy-postrouting': 'ssh-control-after', 'legacy-ipv6-input': 'ssh-control-after',
            'xdp': 'ssh-control-after', 'tc-filter': 'ssh-control-after', 'bpf-net': 'ssh-control-after', 'bpf-cgroup': 'ssh-control-after', 'route': 'ssh-control-after',
        }
        for mode in (*next_step, 'control-after', 'after', 'verify'):
            with self.subTest(mode=mode):
                p = self.run_case(mode)
                self.assertNotEqual(p.returncode, 0, p.stdout.decode(errors='replace'))
                if mode == 'udp':
                    self.assertIn('UDP', p.stdout.decode())
                if mode in {'cleanup', 'pod-create', 'lost-ack', 'interrupt-delete'}:
                    self.assertIn('cleanup is unconfirmed', p.stdout.decode())
                self.assertIn('unproven', p.stdout.decode().lower())
                self.assertFalse((self.path / 'evidence/isolation-result.txt').exists())
                if mode in next_step:
                    self.assertNotIn(next_step[mode], (self.path / 'log').read_text().splitlines())
if __name__ == '__main__':
    unittest.main()
