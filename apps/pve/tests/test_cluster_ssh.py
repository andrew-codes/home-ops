"""Real ssh for the cluster play's connections: two destinations, direct and delegated, and a reconnect.

Two unprivileged sshd processes stand in for the two nodes, each on its own port with its own host
key. The play's own "Give each node its own ssh connection" task (read from cluster.yml) sets
each node's login, and every probe asks the server it reached for its own port (SSH_CONNECTION), so
a connection that reached the other node cannot pass. Needs sshd, ssh-keygen and ansible-playbook
(skipped without them). Run with `python3 -m unittest discover -s tests` from apps/pve.
"""

import getpass
import json
import os
import pathlib
import shutil
import socket
import subprocess
import tempfile
import unittest

import leftovers
from needs_ansible import needs_ansible

leftovers.begin()

APP = pathlib.Path(__file__).resolve().parent.parent
CLUSTER_YML = APP / "src" / "deploy" / "cluster.yml"
SSHD = "/usr/sbin/sshd"
ANSIBLE = shutil.which("ansible")
ANSIBLE_PLAYBOOK = shutil.which("ansible-playbook")
KEYGEN = shutil.which("ssh-keygen")


def free_port():
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        return sock.getsockname()[1]


def add_host_task():
    """The task of cluster.yml that gives each node its own connection, as ansible parses it."""
    text = subprocess.run(
        [
            ANSIBLE, "localhost", "--inventory", "localhost,", "--connection", "local",
            "--module-name", "debug", "--args", 'msg={{ lookup("file", playbook) | from_yaml | to_json }}',
            "--extra-vars", json.dumps({"playbook": str(CLUSTER_YML)}),
        ],
        capture_output=True, text=True, check=True, stdin=subprocess.DEVNULL,
    ).stdout
    start = text.index("=> ") + 3
    plays = json.loads(json.loads(text[start:])["msg"])
    return next(task for task in plays[0]["tasks"] if task.get("name") == "Give each node its own ssh connection")


@needs_ansible
@unittest.skipIf(ANSIBLE_PLAYBOOK and not ANSIBLE, "ansible is not installed")
@unittest.skipUnless(os.path.exists(SSHD) and KEYGEN, "needs sshd and ssh-keygen")
class ClusterSshTests(unittest.TestCase):
    def setUp(self):
        self.root = pathlib.Path(tempfile.mkdtemp(prefix="cs-"))
        self.addCleanup(shutil.rmtree, self.root, True)
        self.client_key = self.root / "client"
        subprocess.run([KEYGEN, "-q", "-t", "ed25519", "-N", "", "-f", str(self.client_key)], check=True)
        self.nodes = {}
        for name in ("first", "new"):
            self.nodes[name] = self.start_sshd(name)
        self.user = getpass.getuser()

    def start_sshd(self, name):
        directory = self.root / name
        directory.mkdir()
        host_key = directory / "host"
        subprocess.run([KEYGEN, "-q", "-t", "ed25519", "-N", "", "-f", str(host_key)], check=True)
        (directory / "auth").write_text((self.client_key.with_suffix(".pub")).read_text())
        port = free_port()
        config = directory / "sshd"
        config.write_text(
            f"Port {port}\nListenAddress 127.0.0.1\nHostKey \"{host_key}\"\nAuthorizedKeysFile \"{directory / 'auth'}\"\n"
            f"PasswordAuthentication no\nUsePAM no\nStrictModes no\nPidFile \"{directory / 'pid'}\"\n"
        )
        process = subprocess.Popen([SSHD, "-D", "-e", "-f", str(config), "-E", str(directory / "log")])
        self.addCleanup(process.wait)
        self.addCleanup(process.terminate)
        for _ in range(100):
            try:
                socket.create_connection(("127.0.0.1", port), timeout=0.2).close()
                break
            except OSError:
                import time

                time.sleep(0.1)
        return {"port": port, "host_key": host_key.with_suffix(".pub").read_text().split()[:2]}

    def login(self, name, pinned_to=None):
        """What scripts/cluster.ts hands the play for a node: its connection, pinned to a host key."""
        pinned = self.nodes[pinned_to or name]["host_key"]
        known = self.root / f"known-{name}"
        known.write_text(f"[127.0.0.1]:{self.nodes[name]['port']} {pinned[0]} {pinned[1]}\n")
        return {
            "ansible_host": "127.0.0.1",
            "ansible_port": str(self.nodes[name]["port"]),
            "ansible_user": self.user,
            "ansible_ssh_private_key_file": str(self.client_key),
            "ansible_ssh_common_args": f"-o IdentitiesOnly=yes -o StrictHostKeyChecking=yes -o 'UserKnownHostsFile=\"{known}\"' -o GlobalKnownHostsFile=/dev/null -o IdentityAgent=none",
        }

    def run_play(self, pin_new_to=None):
        probe = lambda name, **extra: {
            "name": name,
            "ansible.builtin.shell": "echo $SSH_CONNECTION | awk '{print $4}'",
            "register": "reached",
            "changed_when": False,
            **extra,
        }

        def expect(name, who, delegate=False):
            task = probe(f"{name} {who}")
            task.update(delegate_to=who) if delegate else None
            return [
                task,
                {
                    "name": f"{name} {who} reached its own sshd",
                    "ansible.builtin.assert": {"that": ["reached.stdout | trim == ports[" + repr(who) + "] | string"], "fail_msg": "reached another destination"},
                },
            ]

        def round_of(label):
            tasks = []
            # Direct: each host answers for itself. Delegated: one task per destination, both run from
            # the first host's context, so a delegate that inherited the host's login reaches the wrong one.
            tasks.append({"name": f"{label} direct", "block": expect(label + " direct", "{{ inventory_hostname }}"), "when": "true"})
            for who in ("first", "new"):
                tasks.append({"name": f"{label} delegated to {who}", "block": expect(label + " delegated", who, delegate=True), "run_once": True})
            return tasks

        play = {
            "hosts": "all",
            "gather_facts": False,
            "connection": "ssh",
            "vars": {"cluster_first_host": "first", "cluster_new_host": "new", "cluster_ssh": {"first": self.login("first"), "new": self.login("new", pin_new_to)}, "ports": {name: str(node["port"]) for name, node in self.nodes.items()}},
            "tasks": [add_host_task(), *round_of("before"), {"meta": "reset_connection"}, *round_of("after reconnect")],
        }
        playbook = self.root / "play.yml"
        playbook.write_text(json.dumps([play]))
        inventory = self.root / "inventory.ini"
        inventory.write_text("first\nnew\n")
        env = {**os.environ, "ANSIBLE_HOST_KEY_CHECKING": "True", "ANSIBLE_SSH_RETRIES": "0", "ANSIBLE_TIMEOUT": "10",
               # A multiplexing master outlives the play and holds the output pipe open until it expires.
               "ANSIBLE_SSH_ARGS": "-o ControlMaster=auto -o ControlPersist=2s",
               # macOS refuses a unix socket path of 104 characters or more. Under the run's temporary folder
               # (leftovers.begin) this test's folder alone takes up to 85, and ssh adds 17 to the socket's name
               # while it binds. Ansible makes every control folder absolute, so the path is relative to the
               # play's working folder instead: the sockets stay in "cp" here at any temporary folder's length.
               # Ansible still creates the control folder, so it is named too, or it would make ~/.ansible/cp.
               "ANSIBLE_SSH_CONTROL_PATH_DIR": str(self.root / "cp"), "ANSIBLE_SSH_CONTROL_PATH": "cp/%%C"}
        return subprocess.run([ANSIBLE_PLAYBOOK, "-i", str(inventory), str(playbook)], capture_output=True, text=True, env=env, timeout=240,
                              stdin=subprocess.DEVNULL, cwd=self.root)

    # Review finding ssh-two-destinations: the delegate answers on its own connection, and so does each
    # host after the connection is reset.
    def test_direct_and_delegated_tasks_reach_their_own_destination_before_and_after_a_reconnect(self):
        result = self.run_play()
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        # Per round: one direct check (both hosts) and one delegated check for each destination.
        self.assertEqual(result.stdout.count("reached its own sshd] ***"), 2 * 3, result.stdout)
        self.assertIn("unreachable=0    failed=0", result.stdout)

    def test_a_destination_whose_key_is_not_the_pinned_one_is_refused(self):
        result = self.run_play(pin_new_to="first")
        self.assertNotEqual(result.returncode, 0, result.stdout)
        self.assertIn("Host key verification failed", result.stdout + result.stderr)


if __name__ == "__main__":
    unittest.main()
