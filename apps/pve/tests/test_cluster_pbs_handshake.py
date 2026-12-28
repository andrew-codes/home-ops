"""The PBS identity step of cluster.yml against a real sshd.

Intent (HOO-612 finding pbs-preflight-authentication, settled by the captain's choice to pin verified
host keys): the check counts the PBS VM as verified only when OpenSSH completes the key exchange with
it under the saved key, offering no credential. Copying the key text an endpoint advertises is not
enough. The task is run as it is in tasks/cluster-witness.yml, from two local "nodes", against one
unprivileged sshd. Needs ansible-playbook, sshd and ssh-keygen (skipped without the last two).
"""

import json
import os
import pathlib
import shutil
import socket
import subprocess
import tempfile
import threading
import time
import unittest

import leftovers
from needs_ansible import needs_ansible

leftovers.begin()

APP = pathlib.Path(__file__).resolve().parent.parent
TASKS = APP / "src" / "deploy" / "tasks" / "cluster-witness.yml"
FILTERS = APP / "src" / "deploy" / "filter_plugins"
SSHD = "/usr/sbin/sshd"
ANSIBLE_PLAYBOOK = shutil.which("ansible-playbook")
KEYGEN = shutil.which("ssh-keygen")


def free_port():
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        return sock.getsockname()[1]


@needs_ansible
@unittest.skipUnless(os.path.exists(SSHD) and KEYGEN, "needs sshd and ssh-keygen")
class PbsHandshakeTests(unittest.TestCase):
    def setUp(self):
        self.root = pathlib.Path(tempfile.mkdtemp(prefix="pbs-"))
        self.addCleanup(shutil.rmtree, self.root, True)
        self.keys = {}
        for name in ("pbs", "other"):
            subprocess.run([KEYGEN, "-q", "-t", "ed25519", "-N", "", "-f", str(self.root / name)], check=True)
            self.keys[name] = " ".join((self.root / f"{name}.pub").read_text().split()[:2])
        self.port = free_port()
        (self.root / "sshd").write_text(
            f"Port {self.port}\nListenAddress 127.0.0.1\nHostKey {self.root / 'pbs'}\n"
            f"PasswordAuthentication no\nUsePAM no\nStrictModes no\nPidFile {self.root / 'pid'}\n"
        )
        process = subprocess.Popen([SSHD, "-D", "-e", "-f", str(self.root / "sshd"), "-E", str(self.root / "log")])
        self.addCleanup(process.wait)
        self.addCleanup(process.terminate)
        for _ in range(100):
            try:
                socket.create_connection(("127.0.0.1", self.port), timeout=0.2).close()
                break
            except OSError:
                time.sleep(0.1)

    def run_step(self, pinned, port=None):
        """Runs the real task from two nodes; returns what the play kept and each node's ssh stderr."""
        out = self.root / "out.json"
        (self.root / "play.yml").write_text(
            json.dumps(
                [
                    {
                        "hosts": "localhost",
                        "gather_facts": False,
                        "tasks": [
                            {"ansible.builtin.include_tasks": str(TASKS)},
                            {
                                "ansible.builtin.copy": {
                                    "dest": str(out),
                                    "content": "{{ {'agree': cluster_witness.keys_agree, 'stderr': cluster_witness_keys.results | map(attribute='stderr') | list} | to_json }}",
                                },
                            },
                        ],
                    }
                ]
            )
        )
        variables = {
            "cluster_first_host": "node-a",
            "cluster_new_host": "node-b",
            "cluster_qdevice_host": "127.0.0.1",
            "cluster_pbs_host_key": pinned,
            "cluster_pbs_ssh_port": port or self.port,
            # What the step reads of the PBS VM once the endpoint is verified: another test's subject
            # (tests/test_cluster_join.py), answered here by programs that say nothing.
            "cluster_qdevice_reach": "127.0.0.1",
            "cluster_qdevice_port": self.port,
            "cluster_pbs_login": {"ansible_connection": "local", "ansible_become": False},
            "cluster_pbs_password": "unused",
            "cluster_sshd": "true",
            "cluster_first_address": "192.0.2.5",
        }
        (self.root / "inventory.ini").write_text("localhost ansible_connection=local\nnode-a ansible_connection=local\nnode-b ansible_connection=local\n")
        (self.root / "vars.json").write_text(json.dumps(variables))
        subprocess.run(
            [ANSIBLE_PLAYBOOK, "--inventory", str(self.root / "inventory.ini"), "--extra-vars", f"@{self.root / 'vars.json'}", str(self.root / "play.yml")],
            env=dict(os.environ, ANSIBLE_HOME=str(self.root / "home"), ANSIBLE_LOCAL_TEMP=str(self.root / "tmp"),
                     ANSIBLE_FILTER_PLUGINS=str(FILTERS), ANSIBLE_NOCOLOR="1", ANSIBLE_HOST_PATTERN_MISMATCH="ignore"),
            capture_output=True, text=True, check=True, stdin=subprocess.DEVNULL,
        )
        return json.loads(out.read_text())

    def test_the_endpoint_that_owns_the_saved_key_is_verified_without_a_login(self):
        result = self.run_step(self.keys["pbs"])
        self.assertTrue(result["agree"], result)
        self.assertTrue(all("Permission denied" in text for text in result["stderr"]), result)

    def test_an_endpoint_under_another_key_is_refused_by_name(self):
        result = self.run_step(self.keys["other"])
        self.assertFalse(result["agree"])
        self.assertTrue(all("Host key verification failed" in text for text in result["stderr"]), result)

    def test_a_port_that_refuses_the_connection_is_not_a_verified_endpoint(self):
        result = self.run_step(self.keys["pbs"], port=free_port())
        self.assertFalse(result["agree"])
        self.assertTrue(all("Connection refused" in text for text in result["stderr"]), result)

    def test_a_listener_that_only_accepts_connections_proves_nothing(self):
        listener = socket.create_server(("127.0.0.1", 0))
        self.addCleanup(listener.close)
        threading.Thread(target=lambda: [listener.accept()[0].close() for _ in range(2)], daemon=True).start()
        result = self.run_step(self.keys["pbs"], port=listener.getsockname()[1])
        self.assertFalse(result["agree"])


if __name__ == "__main__":
    unittest.main()
