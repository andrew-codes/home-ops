"""Runs cluster.yml with ansible-playbook against stand-in Proxmox commands.

Intent (the captain's words, HOO-529 part form-cluster): `pve:cluster-check` is read-only and refuses unless
the nodes can form the cluster; `pve:cluster-join` runs `pvecm create <name> --link0 <pve-next address>` on
pve-next only when it has no corosync.conf, then `pvesh create /cluster/config/join` on the new node with
pve-next's API fingerprint and its own link0 address, the password no_log, and waits for quorate; after it
the operator keys go once into /etc/pve/priv/authorized_keys, nas-iso and pbs-nas must be active on the new
node and the backup key readable there; the third vote is a Qdevice on the PBS VM (corosync-qdevice on both
nodes, pvecm qdevice setup, done at 3 expected votes with the Qdevice flag) or two votes for pve-next.

Both nodes are local directories with their own stand-in pvecm, pvesh, qm, pct and the rest, chosen by
each host's `cluster_environment`; the API of pve-next is a local HTTP server. Needs
`ansible-playbook` and `openssl` (skipped without them).
"""

import http.server
import json
import os
import pathlib
import shutil
import socket
import subprocess
import sys
import tempfile
import threading
import unittest
import urllib.parse

APP = pathlib.Path(__file__).resolve().parent.parent
DEPLOY = APP / "src" / "deploy"
ANSIBLE = shutil.which("ansible-playbook")
OPENSSL = shutil.which("openssl")

PASSWORD = "root pa$$word 'q\"{{ 7*7 }}"
KEY = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIGMMsM+WlZcz8sWFxxyioi0EhuFQUwUPHTC6y3qPyJto laptop"

STUB = f"""#!{sys.executable}
import json, os, sys
argv = sys.argv[1:]
name = os.path.basename(sys.argv[0])
with open(os.environ["STUB_CALLS"], "a") as log:
    log.write(json.dumps([name] + argv) + "\\n")
answers = json.load(open(os.environ["STUB_ANSWERS"]))
answer = None
for length in range(len(argv), -1, -1):
    answer = answers.get(" ".join([name] + argv[:length]))
    if answer is not None:
        break
answer = answer or {{}}
for other, changed in answer.get("after", {{}}).items():
    answers[other] = changed
json.dump(answers, open(os.environ["STUB_ANSWERS"], "w"))
sys.stdout.write(answer.get("stdout", ""))
sys.stderr.write(answer.get("stderr", ""))
sys.exit(answer.get("rc", 0))
"""

COMMANDS = ("pveversion", "hostname", "qm", "pct", "lvs", "ip", "pvecm", "pvesh", "pvesm", "dpkg-query", "apt-get")

STATUS_ONE = """Cluster information
-------------------
Name:             home
Config Version:   1
Transport:        knet

Quorum information
------------------
Nodes:            1
Quorate:          Yes

Votequorum information
----------------------
Expected votes:   1
Highest expected: 1
Total votes:      1
Quorum:           1
Flags:            Quorate
"""
STATUS_TWO = STATUS_ONE.replace("Nodes:            1", "Nodes:            2").replace("Expected votes:   1", "Expected votes:   2").replace("Highest expected: 1", "Highest expected: 2").replace("Total votes:      1", "Total votes:      2").replace("Quorum:           1", "Quorum:           2").replace("Config Version:   1", "Config Version:   2")
STATUS_QDEVICE = STATUS_TWO.replace("Expected votes:   2", "Expected votes:   3").replace("Highest expected: 2", "Highest expected: 3").replace("Total votes:      2", "Total votes:      3").replace("Flags:            Quorate", "Flags:            Quorate Qdevice")
STATUS_TWO_VOTES = STATUS_TWO.replace("Expected votes:   2", "Expected votes:   3").replace("Highest expected: 2", "Highest expected: 3").replace("Total votes:      2", "Total votes:      3")

COROSYNC_ONE = """nodelist {
  node {
    name: pve-first
    nodeid: 1
    quorum_votes: 1
    ring0_addr: 192.0.2.5
  }
}

quorum {
  provider: corosync_votequorum
}

totem {
  cluster_name: home
  config_version: 1
  version: 2
}
"""
COROSYNC_TWO = COROSYNC_ONE.replace("}\n\nquorum", "}\n  node {\n    name: pve-second\n    nodeid: 2\n    quorum_votes: 1\n    ring0_addr: 192.0.2.6\n  }\n}\n\nquorum", 1).replace("config_version: 1", "config_version: 2")
STORAGES = json.dumps([{"storage": "local", "active": 1}, {"storage": "nas-iso", "active": 1}, {"storage": "pbs-nas", "active": 1}])


class FakeApi(http.server.BaseHTTPRequestHandler):
    def do_POST(self):
        body = urllib.parse.parse_qs(self.rfile.read(int(self.headers["Content-Length"])).decode())
        ok = self.path == "/api2/json/access/ticket" and body.get("username") == ["root@pam"] and body.get("password") == [PASSWORD]
        self.send_response(200 if ok else 401)
        self.send_header("Content-Type", "application/json")
        self.end_headers()
        self.wfile.write(json.dumps({"data": {"ticket": "PVE:root@pam:ABC"} if ok else None}).encode())

    def log_message(self, *args):
        pass


@unittest.skipUnless(ANSIBLE and OPENSSL, "ansible-playbook and openssl are required")
class ClusterPlaybookTests(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.TemporaryDirectory()
        self.addCleanup(self.dir.cleanup)
        self.root = pathlib.Path(self.dir.name)
        self.server = http.server.HTTPServer(("127.0.0.1", 0), FakeApi)
        threading.Thread(target=self.server.serve_forever, daemon=True).start()
        self.addCleanup(self.server.server_close)
        self.addCleanup(self.server.shutdown)
        # Two listening TCP ports stand for 22 and 8006, one closed port for a refusal.
        self.listeners = [socket.create_server(("127.0.0.1", 0)) for _ in range(2)]
        for listener in self.listeners:
            self.addCleanup(listener.close)
        closed = socket.create_server(("127.0.0.1", 0))
        self.closed_port = closed.getsockname()[1]
        closed.close()
        self.tcp_ports = [listener.getsockname()[1] for listener in self.listeners]
        udp = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        udp.bind(("127.0.0.1", 0))
        self.udp_port = udp.getsockname()[1]
        udp.close()
        subprocess.run(
            [OPENSSL, "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-subj", "/CN=pve-first", "-days", "2",
             "-keyout", str(self.root / "key.pem"), "-out", str(self.root / "pve-ssl.pem")],
            check=True, capture_output=True,
        )
        self.fingerprint = subprocess.run(
            [OPENSSL, "x509", "-in", str(self.root / "pve-ssl.pem"), "-noout", "-fingerprint", "-sha256"],
            check=True, capture_output=True, text=True,
        ).stdout.strip().split("=")[1].upper()
        self.nodes = {}
        for role, name, address, mac in (("first", "pve-first", "192.0.2.5", "aa:bb:cc:00:00:01"), ("new", "pve-second", "192.0.2.6", "aa:bb:cc:00:00:02")):
            self.nodes[role] = self.make_node(role, name, address, mac)
        self.nodes["new"]["answers"]["pvecm status"] = {"stdout": "", "rc": 2}
        self.nodes["first"]["answers"]["pvecm create"] = {"after": {"pvecm status": {"stdout": STATUS_ONE}}}
        self.nodes["new"]["answers"]["pvesh create /cluster/config/join"] = {"after": {"pvecm status": {"stdout": STATUS_TWO}}}
        self.nodes["new"]["answers"][f"pvesh get /nodes/pve-second/storage"] = {"stdout": STORAGES}
        self.nodes["first"]["answers"]["pvecm qdevice setup"] = {"after": {"pvecm status": {"stdout": STATUS_QDEVICE}}}
        self.nodes["first"]["answers"]["dpkg-query"] = {"stdout": "", "rc": 1}
        self.nodes["new"]["answers"]["dpkg-query"] = {"stdout": "", "rc": 1}
        (self.root / "new-backup.enc").write_text("key")
        self.keys_file = self.root / "authorized_keys"
        self.keys_file.write_text("")
        self.corosync_file = self.root / "corosync-live.conf"
        self.corosync_file.write_text(COROSYNC_TWO)

    def make_node(self, role, name, address, mac):
        node_dir = self.root / role
        (node_dir / "bin").mkdir(parents=True)
        for command in COMMANDS:
            stub = node_dir / "bin" / command
            stub.write_text(STUB)
            stub.chmod(0o755)
        (node_dir / "net" / "vmbr0").mkdir(parents=True)
        (node_dir / "net" / "vmbr0" / "address").write_text(mac + "\n")
        (node_dir / "interfaces").write_text("auto vmbr0\niface vmbr0 inet dhcp\n\tbridge-ports nic0\n")
        answers = {
            "pveversion": {"stdout": "pve-manager/9.3.1/2a7f6e0d1c (running kernel: 6.17.2-1-pve)\n"},
            "hostname -s": {"stdout": name + "\n"},
            "qm list": {"stdout": "      VMID NAME                 STATUS     MEM(MB)    BOOTDISK(GB) PID\n"},
            "pct list": {"stdout": "VMID       Status     Lock         Name\n"},
            "lvs": {"stdout": "  pve,data,twi-a-tz--\n"},
            "ip": {"stdout": json.dumps([{"ifname": "vmbr0", "addr_info": [{"family": "inet", "local": address, "prefixlen": 24}]}])},
            "pvecm status": {"stdout": STATUS_ONE},
        }
        return {"dir": node_dir, "name": name, "address": address, "mac": mac, "answers": answers, "corosync": node_dir / "corosync.conf"}

    def run_play(self, mode="check", **extra):
        hosts = {}
        for role, node in self.nodes.items():
            (node["dir"] / "answers.json").write_text(json.dumps(node["answers"]))
            hosts[role] = {
                "ansible_connection": "local",
                "ansible_python_interpreter": sys.executable,
                "cluster_environment": {
                    "PATH": f"{node['dir'] / 'bin'}:{os.environ['PATH']}",
                    "STUB_CALLS": str(node["dir"] / "calls.jsonl"),
                    "STUB_ANSWERS": str(node["dir"] / "answers.json"),
                },
                "cluster_facts_args": [
                    "--corosync", str(node["corosync"]), "--interfaces", str(node["dir"] / "interfaces"),
                    "--net-root", str(node["dir"] / "net"),
                ],
            }
        inventory = self.root / "inventory.json"
        inventory.write_text(json.dumps({"all": {"hosts": hosts}}))
        variables = {
            "ansible_python_interpreter": sys.executable,
            "cluster_helper_python": sys.executable,
            "cluster_mode": mode,
            "cluster_first_host": "first",
            "cluster_new_host": "new",
            "cluster_first_address": "192.0.2.5",
            "cluster_new_address": "192.0.2.6",
            "cluster_first_reach": "127.0.0.1",
            "cluster_new_reach": "127.0.0.1",
            "cluster_api_base": f"http://127.0.0.1:{self.server.server_port}",
            "cluster_tcp_ports": self.tcp_ports,
            "cluster_udp_ports": str(self.udp_port),
            "cluster_probe_token": "test-token",
            "cluster_cert_file": str(self.root / "pve-ssl.pem"),
            # As scripts/cluster.ts hands it over: data that Ansible never reads as a template.
            "cluster_first_root_password": {"__ansible_unsafe": PASSWORD},
            "cluster_reservations": {"192.0.2.5": {"mac": "aa:bb:cc:00:00:01"}, "192.0.2.6": {"mac": "aa:bb:cc:00:00:02"}},
            "cluster_qdevice_host": "192.0.2.50",
            "cluster_authorized_keys_file": str(self.keys_file),
            "cluster_backup_key_file": str(self.root / "new-backup.enc"),
            "cluster_corosync_file": str(self.corosync_file),
            "ssh_public_keys": [KEY],
        }
        variables.update(extra)
        (self.root / "vars.json").write_text(json.dumps(variables))
        env = dict(
            os.environ,
            ANSIBLE_HOME=str(self.root / "home"),
            ANSIBLE_LOCAL_TEMP=str(self.root / "tmp"),
            ANSIBLE_NOCOLOR="1",
            ANSIBLE_LOCALHOST_WARNING="False",
            ANSIBLE_INVENTORY_UNPARSED_WARNING="False",
            ANSIBLE_HOST_KEY_CHECKING="False",
        )
        return subprocess.run(
            [ANSIBLE, "-i", str(inventory), "-e", f"@{self.root / 'vars.json'}", str(DEPLOY / "cluster.yml")],
            env=env, capture_output=True, text=True, cwd=str(self.root), stdin=subprocess.DEVNULL,
        )

    def calls(self, role):
        path = self.nodes[role]["dir"] / "calls.jsonl"
        return [json.loads(line) for line in path.read_text().splitlines()] if path.exists() else []

    def writes(self, role):
        return [call for call in self.calls(role) if call[:2] in (["pvecm", "create"], ["pvesh", "create"], ["pvesm", "set"], ["pvecm", "qdevice"], ["apt-get", "install"])]

    # check ---------------------------------------------------------------------------------

    def test_the_check_passes_for_two_empty_nodes_prints_both_versions_and_changes_nothing(self):
        result = self.run_play("check")
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertIn("pve-next: pve-manager 9.3.1", result.stdout)
        self.assertIn("new node (pve-second): pve-manager 9.3.1", result.stdout)
        self.assertIn("pve-next is standalone", result.stdout)
        self.assertEqual([self.writes("first"), self.writes("new")], [[], []])

    def test_the_check_refuses_a_new_node_with_a_guest(self):
        self.nodes["new"]["answers"]["qm list"]["stdout"] += "       120 k8s-main             running    16384             128.00 4242\n"
        result = self.run_play("check")
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("holds 1 guest(s) (qemu 120)", result.stdout)

    def test_the_check_refuses_a_closed_port_between_the_nodes(self):
        result = self.run_play("check", cluster_tcp_ports=[self.tcp_ports[0], self.closed_port])
        self.assertNotEqual(result.returncode, 0)
        self.assertIn(f"TCP {self.closed_port} does not reach from first to new.", result.stdout)
        self.assertIn(f"TCP {self.closed_port} does not reach from new to first.", result.stdout)

    def test_the_check_refuses_a_root_password_that_does_not_log_in_and_never_prints_it(self):
        result = self.run_play("check", cluster_first_root_password="not the password")
        self.assertIn("did not log in to its API", result.stdout)
        self.assertNotIn("not the password", result.stdout + result.stderr)

    def test_the_check_refuses_a_dhcp_address_the_router_does_not_reserve(self):
        result = self.run_play("check", cluster_reservations={"192.0.2.5": {"mac": "aa:bb:cc:00:00:01"}})
        self.assertIn("no DHCP reservation", result.stdout)

    # join ----------------------------------------------------------------------------------

    def test_a_refused_join_creates_nothing_and_joins_nothing(self):
        self.nodes["new"]["answers"]["pct list"]["stdout"] += "20130      running                 pihole-1\n"
        result = self.run_play("join")
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual([self.writes("first"), self.writes("new")], [[], []])

    def test_the_join_creates_the_cluster_once_joins_with_the_fingerprint_and_adds_the_qdevice(self):
        result = self.run_play("join")
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertEqual(
            [call for call in self.writes("first") if call[0] == "pvecm"],
            [["pvecm", "create", "home", "--link0", "192.0.2.5"], ["pvecm", "qdevice", "setup", "192.0.2.50"]],
        )
        join = [call for call in self.calls("new") if call[:3] == ["pvesh", "create", "/cluster/config/join"]]
        self.assertEqual(
            join,
            [["pvesh", "create", "/cluster/config/join", "--hostname", "192.0.2.5", "--fingerprint", self.fingerprint,
              "--password", PASSWORD, "--link0", "192.0.2.6"]],
        )
        self.assertEqual(
            [[call for call in self.calls(role) if call[0] == "apt-get"] for role in ("first", "new")],
            [[["apt-get", "install", "-y", "corosync-qdevice"]]] * 2,
        )
        self.assertIn(KEY, self.keys_file.read_text().splitlines())
        self.assertEqual(self.keys_file.read_text().count(KEY), 1)

    def test_the_password_is_in_no_output_of_the_play(self):
        result = self.run_play("join")
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertNotIn(PASSWORD, result.stdout + result.stderr)
        self.assertNotIn("--password", result.stdout + result.stderr)

    def test_a_second_run_changes_nothing_and_adds_no_key_twice(self):
        self.run_play("join")
        for role in ("first", "new"):
            self.nodes[role]["corosync"].write_text(COROSYNC_TWO)
        self.nodes["first"]["answers"]["pvecm status"] = {"stdout": STATUS_QDEVICE}
        self.nodes["new"]["answers"]["pvecm status"] = {"stdout": STATUS_QDEVICE}
        for role in ("first", "new"):
            self.nodes[role]["answers"]["dpkg-query"] = {"stdout": "install ok installed"}
            (self.nodes[role]["dir"] / "calls.jsonl").unlink()
        result = self.run_play("join", cluster_resume=True)
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertEqual([self.writes("first"), self.writes("new")], [[], []])
        self.assertEqual(self.keys_file.read_text().count(KEY), 1)

    def test_a_pve_next_that_is_already_in_the_cluster_is_not_created_again(self):
        self.nodes["first"]["corosync"].write_text(COROSYNC_ONE.replace("pve-first", "pve-first"))
        self.nodes["first"]["answers"]["pvecm status"] = {"stdout": STATUS_ONE}
        result = self.run_play("join")
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertNotIn(["pvecm", "create", "home", "--link0", "192.0.2.5"], self.calls("first"))
        self.assertEqual(len([call for call in self.calls("new") if call[:3] == ["pvesh", "create", "/cluster/config/join"]]), 1)

    def test_a_join_that_does_not_become_quorate_fails_loudly(self):
        self.nodes["new"]["answers"]["pvesh create /cluster/config/join"] = {}
        result = self.run_play("join")
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("not quorate", result.stdout)

    def test_two_votes_edits_the_live_corosync_conf_and_sets_up_no_qdevice(self):
        self.nodes["first"]["answers"]["pvecm status"] = {"stdout": STATUS_TWO_VOTES}
        self.nodes["first"]["answers"]["pvecm create"] = {}
        self.nodes["new"]["answers"]["pvesh create /cluster/config/join"] = {"after": {"pvecm status": {"stdout": STATUS_TWO_VOTES}}}
        result = self.run_play("join", cluster_third_vote="two-votes")
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        live = self.corosync_file.read_text()
        self.assertIn("name: pve-first\n    nodeid: 1\n    quorum_votes: 2", live)
        self.assertIn("config_version: 3", live)
        self.assertEqual([call for call in self.calls("first") if call[:2] == ["pvecm", "qdevice"]], [])

    def test_a_storage_that_is_not_active_on_the_new_node_fails_the_join(self):
        self.nodes["new"]["answers"]["pvesh get /nodes/pve-second/storage"] = {"stdout": json.dumps([{"storage": "nas-iso", "active": 1}, {"storage": "pbs-nas", "active": 0}])}
        result = self.run_play("join")
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("does not show nas-iso and pbs-nas as active", result.stdout)

    def test_an_unreadable_backup_key_fails_the_join(self):
        (self.root / "new-backup.enc").unlink()
        result = self.run_play("join")
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("cannot read the PBS backup key", result.stdout)

    def test_a_node_without_a_thin_pool_gets_local_lvm_restricted_before_the_join_when_asked(self):
        self.nodes["new"]["answers"]["lvs"]["stdout"] = "  pve,root,-wi-ao----\n"
        self.nodes["first"]["answers"]["pvesh get /storage/local-lvm"] = {"stdout": json.dumps({"storage": "local-lvm", "type": "lvmthin"})}
        refused = self.run_play("join")
        self.assertNotEqual(refused.returncode, 0)
        self.assertEqual(self.writes("first"), [])
        result = self.run_play("join", cluster_restrict_local_lvm=True)
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertEqual(self.writes("first")[0], ["pvesm", "set", "local-lvm", "--nodes", "pve-first"])
        self.assertEqual(self.writes("first")[1], ["pvecm", "create", "home", "--link0", "192.0.2.5"])


if __name__ == "__main__":
    unittest.main()
