"""Runs cluster.yml with ansible-playbook against stand-in Proxmox commands.

Intent (the captain's words, HOO-529 part form-cluster): `pve:cluster-check` is read-only and refuses unless
the nodes can form the cluster; `pve:cluster-join` runs `pvecm create <name> --link0 <pve-next address>` on
pve-next only when it has no corosync.conf, then `pvecm add` on the new node with
pve-next's API fingerprint and its own link0 address, the password on its standard input in a no_log task, and waits for quorate; after it
the operator keys go once into /etc/pve/priv/authorized_keys, nas-iso and pbs-nas must be active on the new
node and the backup key readable there; the third vote is a Qdevice on the PBS VM (corosync-qdevice on both
nodes, pvecm qdevice setup, done at 3 expected votes with the Qdevice flag) or two votes for pve-next.

Both nodes are local directories with their own stand-in pvecm, pvesh, qm, pct and the rest, chosen by
each host's `cluster_environment`; the API of pve-next is a local HTTPS server. Needs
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

def qnetd(host):
    """What corosync-qdevice-tool -s prints for a Qdevice that talks to the host."""
    return "QNetd host:\t%s:5403\nState:\t\tConnected\n" % host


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
for conditional in answer.get("when_file", []):
    if conditional["contains"] in open(conditional["file"]).read():
        answer = conditional["answer"]
        break
if name == "pvecm" and argv[:1] == ["add"]:
    open(os.environ["STUB_CALLS"] + ".stdin", "a").write(sys.stdin.read())
for other, changed in answer.get("after", {{}}).items():
    answers[other] = changed
json.dump(answers, open(os.environ["STUB_ANSWERS"], "w"))
for path, changed in answer.get("also", {{}}).items():
    other = json.load(open(path))
    other.update(changed)
    json.dump(other, open(path, "w"))
sys.stdout.write(answer.get("stdout", ""))
sys.stderr.write(answer.get("stderr", ""))
sys.exit(answer.get("rc", 0))
"""

COMMANDS = ("pveversion", "hostname", "qm", "pct", "lvs", "ip", "pvecm", "pvesh", "pvesm", "dpkg-query", "apt-get", "ssh", "ssh-keygen", "ssh-keyscan", "corosync-qdevice-tool", "awk")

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
    logins = []

    def do_POST(self):
        FakeApi.logins.append(self.path)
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
        self.serve_api(self.root / "pve-ssl.pem")
        self.nodes = {}
        for role, name, address, mac in (("first", "pve-first", "192.0.2.5", "aa:bb:cc:00:00:01"), ("new", "pve-second", "192.0.2.6", "aa:bb:cc:00:00:02")):
            self.nodes[role] = self.make_node(role, name, address, mac)
        self.nodes["new"]["answers"]["pvecm status"] = {"stdout": "", "rc": 2}
        self.nodes["first"]["answers"]["pvecm create"] = {"after": {"pvecm status": {"stdout": STATUS_ONE}}}
        self.nodes["new"]["answers"]["pvecm add"] = {
            "after": {"pvecm status": {"stdout": STATUS_TWO}},
            "also": {str(self.nodes["first"]["dir"] / "answers.json"): {"pvecm status": {"stdout": STATUS_TWO}}},
        }
        FakeApi.logins.clear()
        pbs = "ssh -o BatchMode=yes -o ConnectTimeout=10 -o StrictHostKeyChecking=accept-new root@192.0.2.50"
        self.nodes["first"]["answers"]["awk"] = {"stdout": "AAAAC3NzaC1yc2EAAAADAQABAAABgQDStandInRootKeyBlob\n"}
        # Once the key is revoked on the PBS VM, its login is refused.
        self.nodes["first"]["answers"][pbs + " sed -i '\\#AAAAC3NzaC1yc2EAAAADAQABAAABgQDStandInRootKeyBlob#d' /root/.ssh/authorized_keys"] = {
            "after": {pbs + " true": {"rc": 255, "stderr": "root@192.0.2.50: Permission denied (publickey)."}}
        }
        self.nodes["first"]["answers"]["corosync-qdevice-tool"] = {"stdout": "", "rc": 1}
        self.nodes["new"]["answers"]["corosync-qdevice-tool"] = {"stdout": qnetd("192.0.2.50")}
        self.nodes["new"]["answers"][f"pvesh get /nodes/pve-second/storage"] = {"stdout": STORAGES}
        self.nodes["first"]["answers"]["pvecm qdevice setup"] = {
            "after": {"pvecm status": {"stdout": STATUS_QDEVICE}, "corosync-qdevice-tool": {"stdout": qnetd("192.0.2.50")}}
        }
        self.nodes["first"]["answers"]["dpkg-query"] = {"stdout": "", "rc": 1}
        self.nodes["new"]["answers"]["dpkg-query"] = {"stdout": "", "rc": 1}
        (self.root / "new-backup.enc").write_text("key")
        self.keys_file = self.root / "authorized_keys"
        self.keys_file.write_text("")
        self.corosync_file = self.root / "corosync-live.conf"
        self.corosync_file.write_text(COROSYNC_TWO)

    def serve_api(self, cert):
        """The fake API over TLS with `cert`, as pveproxy serves it."""
        import ssl

        context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        context.load_cert_chain(str(cert), str(self.root / "key.pem"))
        self.server = http.server.HTTPServer(("127.0.0.1", 0), FakeApi)
        self.server.socket = context.wrap_socket(self.server.socket, server_side=True)
        threading.Thread(target=self.server.serve_forever, daemon=True).start()
        self.addCleanup(self.server.server_close)
        self.addCleanup(self.server.shutdown)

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
            "ssh-keygen -F": {"rc": 1},
            "ssh-keyscan": {"stdout": "192.0.2.50 ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIPbsHostKeyStandIn\n"},
        }
        return {"dir": node_dir, "name": name, "address": address, "mac": mac, "answers": answers, "corosync": node_dir / "corosync.conf"}

    def run_play(self, mode="check", playbook="cluster.yml", limit=None, **extra):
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
            "cluster_first_name": self.nodes["first"]["name"],
            "cluster_new_name": self.nodes["new"]["name"],
            "cluster_first_host": "first",
            "cluster_new_host": "new",
            "cluster_first_address": "192.0.2.5",
            "cluster_new_address": "192.0.2.6",
            "cluster_first_reach": "127.0.0.1",
            "cluster_new_reach": "127.0.0.1",
            "cluster_api_host": "127.0.0.1",
            "cluster_api_port": self.server.server_port,
            "cluster_qdevice_reach": "127.0.0.1",
            "cluster_qdevice_port": self.tcp_ports[0],
            "cluster_tcp_ports": self.tcp_ports,
            "cluster_udp_ports": str(self.udp_port),
            "cluster_probe_token": "test-token",
            # The custom certificate is not installed, so the node's own is the one that is served.
            "cluster_cert_files": [str(self.root / "pveproxy-ssl.pem"), str(self.root / "pve-ssl.pem")],
            # As scripts/cluster.ts hands it over: data that Ansible never reads as a template.
            "cluster_first_root_password": {"__ansible_unsafe": PASSWORD},
            "cluster_reservations": {"192.0.2.5": {"macs": ["aa:bb:cc:00:00:01"]}, "192.0.2.6": {"macs": ["aa:bb:cc:00:00:02"]}},
            "cluster_qdevice_host": "192.0.2.50",
            "cluster_own_storages_file": str(self.root / "own-storages.json"),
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
            ANSIBLE_ASYNC_DIR=str(self.root / "async"),
        )
        return subprocess.run(
            [ANSIBLE, "-i", str(inventory)] + (["-l", limit] if limit else []) + ["-e", f"@{self.root / 'vars.json'}", str(DEPLOY / playbook)],
            env=env, capture_output=True, text=True, cwd=str(self.root), stdin=subprocess.DEVNULL,
        )

    def calls(self, role):
        path = self.nodes[role]["dir"] / "calls.jsonl"
        return [json.loads(line) for line in path.read_text().splitlines()] if path.exists() else []

    def writes(self, role):
        return [call for call in self.calls(role) if call[:2] in (["pvecm", "create"], ["pvecm", "add"], ["pvesm", "set"], ["pvesm", "add"], ["pvecm", "qdevice"], ["apt-get", "install"])]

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
        result = self.run_play("check", cluster_reservations={"192.0.2.5": {"macs": ["aa:bb:cc:00:00:01"]}})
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
        join = [call for call in self.calls("new") if call[:2] == ["pvecm", "add"]]
        self.assertEqual(
            join,
            [["pvecm", "add", "192.0.2.5", "--fingerprint", self.fingerprint, "--link0", "192.0.2.6"]],
        )
        # The password reaches pvecm add on its standard input and is in no argument anywhere.
        self.assertEqual((self.nodes["new"]["dir"] / "calls.jsonl.stdin").read_text(), PASSWORD + "\n")
        for role in ("first", "new"):
            self.assertFalse(any(PASSWORD in " ".join(call) for call in self.calls(role)))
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
        first_run = self.run_play("join")
        self.assertEqual(first_run.returncode, 0, first_run.stdout + first_run.stderr)
        for role in ("first", "new"):
            self.nodes[role]["corosync"].write_text(COROSYNC_TWO)
        self.nodes["first"]["answers"]["pvecm status"] = {"stdout": STATUS_QDEVICE}
        self.nodes["new"]["answers"]["pvecm status"] = {"stdout": STATUS_QDEVICE}
        self.nodes["first"]["answers"]["corosync-qdevice-tool"] = {"stdout": qnetd("192.0.2.50")}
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
        self.assertEqual(len([call for call in self.calls("new") if call[:2] == ["pvecm", "add"]]), 1)

    def test_a_join_that_does_not_become_quorate_fails_loudly(self):
        self.nodes["new"]["answers"]["pvecm add"] = {}
        result = self.run_play("join")
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("not quorate", result.stdout)
        self.assertEqual(self.keys_file.read_text(), "")
        self.assertEqual([call for call in self.writes("first") if call[0] != "pvecm" or call[1] != "create"], [])

    def test_two_votes_edits_the_live_corosync_conf_and_sets_up_no_qdevice(self):
        # The votes show only once the play has edited the live corosync.conf.
        votes = {"stdout": STATUS_TWO, "when_file": [{"file": str(self.corosync_file), "contains": "quorum_votes: 2", "answer": {"stdout": STATUS_TWO_VOTES}}]}
        self.nodes["first"]["answers"]["pvecm status"] = votes
        self.nodes["first"]["answers"]["pvecm create"] = {}
        self.nodes["new"]["answers"]["pvecm add"] = {"after": {"pvecm status": {"stdout": STATUS_TWO_VOTES}}, "also": {str(self.nodes["first"]["dir"] / "answers.json"): {"pvecm status": votes}}}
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
        self.nodes["new"]["answers"]["pvesh get /storage"] = {"stdout": json.dumps([{"storage": "local", "type": "dir", "path": "/var/lib/vz", "content": "iso"}])}
        self.nodes["first"]["answers"]["pvesh get /storage"] = {"stdout": json.dumps([{"storage": "local", "type": "dir", "path": "/var/lib/vz", "content": "iso"}, {"storage": "nas-iso", "type": "nfs"}])}
        self.nodes["first"]["answers"]["pvesm set"] = {"after": {"pvesh get /storage/local-lvm": {"stdout": json.dumps({"storage": "local-lvm", "type": "lvmthin", "nodes": "pve-first"})}}}
        refused = self.run_play("join")
        self.assertNotEqual(refused.returncode, 0)
        self.assertEqual(self.writes("first"), [])
        result = self.run_play("join", cluster_restrict_local_lvm=True)
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertEqual(self.writes("first")[0], ["pvesm", "set", "local-lvm", "--nodes", "pve-first"])
        self.assertEqual(self.writes("first")[1], ["pvecm", "create", "home", "--link0", "192.0.2.5"])

    # Review findings, each with its own scenario ----------------------------------------------

    def test_a_peer_that_does_not_present_pve_nexts_certificate_never_receives_the_password(self):
        other = self.root / "other.pem"
        subprocess.run(
            [OPENSSL, "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-subj", "/CN=elsewhere", "-days", "2",
             "-keyout", str(self.root / "key.pem"), "-out", str(other)],
            check=True, capture_output=True,
        )
        self.serve_api(other)
        result = self.run_play("check")
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("did not present pve-next's certificate", result.stdout)
        self.assertEqual(FakeApi.logins, [])

    def test_a_connection_that_reaches_the_other_node_stops_the_check_before_anything_is_trusted(self):
        # Review finding: a delegated task kept the source host's ssh master, so a command could answer from the wrong node.
        name = self.nodes["new"]["answers"]["hostname -s"]["stdout"]
        self.nodes["new"]["answers"]["hostname -s"] = {"stdout": name, "after": {"hostname -s": {"stdout": "pve-first\n"}}}
        result = self.run_play("check")
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("so its ssh connection is not its own", result.stdout)

    def test_a_check_leaves_no_async_job_file_on_a_node(self):
        result = self.run_play("check")
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertEqual(list((self.root / "async").glob("*")), [])

    # Review finding async cleanup: a sender that fails early leaves the listener running, which writes its result file when it ends.
    def test_a_sender_that_fails_early_leaves_no_async_job_file_after_the_listener_ends(self):
        result = self.run_play("check", cluster_new_reach="host.invalid")
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(list((self.root / "async").glob("*")), [])

    def test_the_pbs_vm_must_take_the_key_and_answer_on_its_qnetd_port_before_anything_changes(self):
        trial = "ssh -o BatchMode=yes -o ConnectTimeout=10 -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null root@192.0.2.50 true"
        self.nodes["first"]["answers"][trial] = {"rc": 255, "stderr": "Permission denied (publickey)."}
        result = self.run_play("join")
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("cannot log in to the PBS VM as root", result.stdout)
        self.assertEqual([self.writes("first"), self.writes("new")], [[], []])
        refused = self.run_play("check", cluster_qdevice_port=self.closed_port)
        self.assertIn("qnetd port does not answer from both nodes", refused.stdout)

    # Review finding witness trust: the same PBS VM must be what both nodes reach, and a host key already trusted is enforced.
    def test_two_nodes_that_see_different_host_keys_at_the_pbs_address_refuse_the_cluster(self):
        self.nodes["new"]["answers"]["ssh-keyscan"] = {"stdout": "192.0.2.50 ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIAnotherHostKey\n"}
        result = self.run_play("check")
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("different SSH host keys at the PBS VM", result.stdout)

    def test_a_host_key_pve_next_already_trusts_is_enforced_when_logging_in_to_the_pbs_vm(self):
        self.nodes["first"]["answers"]["ssh-keygen -F"] = {"rc": 0, "stdout": "192.0.2.50 ssh-ed25519 AAAA\n"}
        strict = "ssh -o BatchMode=yes -o ConnectTimeout=10 -o StrictHostKeyChecking=yes -o UserKnownHostsFile=~/.ssh/known_hosts root@192.0.2.50 true"
        self.nodes["first"]["answers"][strict] = {"rc": 255, "stderr": "Host key verification failed."}
        result = self.run_play("check")
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("cannot log in to the PBS VM as root", result.stdout)

    def test_a_blank_pbs_address_stops_the_check_before_anything_is_read_from_the_witness(self):
        result = self.run_play("check", cluster_qdevice_host=" ")
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("its address (pbs/ip) is empty", result.stdout)

    def test_a_pve_next_that_reports_another_name_than_its_item_never_gets_the_password(self):
        result = self.run_play("check", cluster_first_name="pve-elsewhere")
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("reports the name", result.stdout)
        self.assertEqual(FakeApi.logins, [])

    def test_a_qdevice_that_is_not_connected_to_the_pbs_vm_fails_the_join(self):
        # The line names the PBS VM, but the Qdevice's state is not Connected.
        self.nodes["first"]["answers"]["corosync-qdevice-tool"] = {"stdout": "QNetd host:\t192.0.2.50:5403\nState:\t\tDisconnected\n"}
        self.nodes["new"]["answers"]["corosync-qdevice-tool"] = {"stdout": "QNetd host:\t192.0.2.50:5403\nState:\t\tDisconnected\n"}
        result = self.run_play("join")
        self.assertNotEqual(result.returncode, 0)

    # Review finding key cleanup: the key is taken away by its own play, which scripts/cluster.ts runs after every join run.
    def test_the_revoke_play_removes_the_cluster_root_key_from_the_pbs_vm_and_checks_the_login_is_refused(self):
        result = self.run_play("join", playbook="cluster-revoke.yml", limit="first")
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        removed = [call for call in self.calls("first") if call[0] == "ssh" and "sed -i" in call[-1]]
        self.assertEqual([call[-1] for call in removed], ["sed -i '\\#AAAAC3NzaC1yc2EAAAADAQABAAABgQDStandInRootKeyBlob#d' /root/.ssh/authorized_keys"])
        self.assertEqual(self.calls("new"), [])

    def test_the_revoke_play_fails_when_the_pbs_vm_still_takes_the_key(self):
        pbs = "ssh -o BatchMode=yes -o ConnectTimeout=10 -o StrictHostKeyChecking=accept-new root@192.0.2.50"
        self.nodes["first"]["answers"][pbs + " sed -i '\\#AAAAC3NzaC1yc2EAAAADAQABAAABgQDStandInRootKeyBlob#d' /root/.ssh/authorized_keys"] = {"rc": 1, "stderr": "connection timed out"}
        self.nodes["first"]["answers"][pbs + " true"] = {"rc": 0}
        result = self.run_play("join", playbook="cluster-revoke.yml", limit="first")
        self.assertNotEqual(result.returncode, 0)

    # Review finding key cleanup: a refused login must not stand for a removal that never ran.
    def test_the_revoke_play_fails_when_the_removal_could_not_run_even_though_the_login_is_refused(self):
        pbs = "ssh -o BatchMode=yes -o ConnectTimeout=10 -o StrictHostKeyChecking=accept-new root@192.0.2.50"
        self.nodes["first"]["answers"]["awk"] = {"stdout": "AAAAC3NzaC1yc2EAAAADAQABAAABgQDStandInRootKeyBlob\n"}
        self.nodes["first"]["answers"][pbs + " sed -i '\\#AAAAC3NzaC1yc2EAAAADAQABAAABgQDStandInRootKeyBlob#d' /root/.ssh/authorized_keys"] = {"rc": 255, "stderr": "ssh: connect to host 192.0.2.50 port 22: Operation timed out"}
        self.nodes["first"]["answers"][pbs + " true"] = {"rc": 255, "stderr": "Permission denied (publickey)."}
        result = self.run_play("join", playbook="cluster-revoke.yml", limit="first")
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("Operation timed out", result.stdout)

    def test_the_revoke_play_never_runs_a_removal_for_a_key_it_could_not_read(self):
        self.nodes["first"]["answers"]["awk"] = {"stdout": "\n"}
        result = self.run_play("join", playbook="cluster-revoke.yml", limit="first")
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual([call for call in self.calls("first") if call[0] == "ssh"], [])

    def test_pvecm_add_that_fails_stops_every_later_stage_and_never_prints_the_password(self):
        self.nodes["new"]["answers"]["pvecm add"] = {"rc": 1, "stderr": f"authentication failure for {PASSWORD}"}
        result = self.run_play("join")
        self.assertNotEqual(result.returncode, 0)
        self.assertNotIn(PASSWORD, result.stdout + result.stderr)
        self.assertIn("authentication failure for ***", result.stdout)
        self.assertIn("may be partly in the cluster", result.stdout)
        self.assertEqual(self.keys_file.read_text(), "")
        self.assertEqual([call for call in self.writes("first") if call[0] != "pvecm" or call[1] != "create"], [])

    def test_a_failed_local_lvm_read_stops_before_anything_changes(self):
        self.nodes["new"]["answers"]["lvs"]["stdout"] = "  pve,root,-wi-ao----\n"
        self.nodes["new"]["answers"]["pvesh get /storage"] = {"stdout": json.dumps([{"storage": "local", "type": "dir", "path": "/var/lib/vz", "content": "iso"}])}
        self.nodes["first"]["answers"]["pvesh get /storage"] = {"stdout": json.dumps([{"storage": "local", "type": "dir", "path": "/var/lib/vz", "content": "iso"}])}
        self.nodes["first"]["answers"]["pvesh get /storage/local-lvm"] = {"rc": 1, "stderr": "no such storage"}
        result = self.run_play("join", cluster_restrict_local_lvm=True)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("pvesh get /storage/local-lvm failed with status 1", result.stdout)
        self.assertEqual(self.writes("first"), [])

    def test_the_new_nodes_own_directory_storage_is_put_back_after_the_join(self):
        self.nodes["new"]["answers"]["lvs"]["stdout"] = "  pve,root,-wi-ao----\n"
        self.nodes["first"]["answers"]["pvesh get /storage/local-lvm"] = {"stdout": json.dumps({"storage": "local-lvm", "type": "lvmthin", "nodes": "pve-first"})}
        own = [{"storage": "local", "type": "dir", "path": "/var/lib/vz", "content": "iso"}, {"storage": "scratch", "type": "dir", "path": "/scratch", "content": "images,rootdir"}]
        self.nodes["new"]["answers"]["pvesh get /storage"] = {"stdout": json.dumps(own)}
        self.nodes["first"]["answers"]["pvesh get /storage"] = {"stdout": json.dumps([{"storage": "local", "type": "dir", "path": "/var/lib/vz", "content": "iso"}, {"storage": "nas-iso", "type": "nfs"}])}
        after_add = [
            {"storage": "local", "type": "dir", "path": "/var/lib/vz", "content": "iso"},
            {"storage": "nas-iso", "type": "nfs"},
            {"storage": "scratch", "type": "dir", "path": "/scratch", "content": "images,rootdir", "nodes": "pve-second"},
        ]
        self.nodes["first"]["answers"]["pvesm add"] = {"after": {"pvesh get /storage": {"stdout": json.dumps(after_add)}}}
        result = self.run_play("join", cluster_restrict_local_lvm=True)
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertIn(["pvesm", "add", "dir", "scratch", "--path", "/scratch", "--content", "images,rootdir", "--nodes", "pve-second"], self.calls("first"))
        self.assertNotIn("local", [call[3] for call in self.calls("first") if call[:3] == ["pvesm", "add", "dir"]])

    def test_a_cluster_storage_with_the_id_of_a_different_own_storage_of_the_new_node_stops_the_join_before_anything_is_written(self):
        # Review finding non-thin storage: the conflict is judged before pve-next or the new node changes.
        self.nodes["new"]["answers"]["lvs"]["stdout"] = "  pve,root,-wi-ao----\n"
        self.nodes["first"]["answers"]["pvesh get /storage/local-lvm"] = {"stdout": json.dumps({"storage": "local-lvm", "type": "lvmthin", "nodes": "pve-first"})}
        self.nodes["new"]["answers"]["pvesh get /storage"] = {"stdout": json.dumps([{"storage": "scratch", "type": "dir", "path": "/scratch", "content": "images"}])}
        self.nodes["first"]["answers"]["pvesh get /storage"] = {"stdout": json.dumps([{"storage": "scratch", "type": "nfs"}])}
        result = self.run_play("join", cluster_restrict_local_lvm=True)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("storage scratch that is not the new node's own", result.stdout)
        self.assertEqual([self.writes("first"), self.writes("new")], [[], []])

    def test_a_storage_probe_that_fails_is_named_as_that_failure(self):
        self.nodes["new"]["answers"]["pvesh get /nodes/pve-second/storage"] = {"rc": 2, "stderr": "connection refused"}
        result = self.run_play("join")
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("Reading the storages of the new node failed with status 2: connection refused", result.stdout)

    def test_a_join_stopped_after_the_cluster_formed_resumes_without_creating_or_joining_again(self):
        self.nodes["new"]["answers"]["pvesh get /nodes/pve-second/storage"] = {"stdout": json.dumps([{"storage": "nas-iso", "active": 1}])}
        first = self.run_play("join")
        self.assertNotEqual(first.returncode, 0)
        for role in ("first", "new"):
            self.nodes[role]["corosync"].write_text(COROSYNC_TWO)
            (self.nodes[role]["dir"] / "calls.jsonl").unlink()
        self.nodes["new"]["answers"]["pvesh get /nodes/pve-second/storage"] = {"stdout": STORAGES}
        self.nodes["first"]["answers"]["pvecm status"] = {"stdout": STATUS_TWO}
        self.nodes["new"]["answers"]["pvecm status"] = {"stdout": STATUS_TWO}
        resumed = self.run_play("join", cluster_resume=True)
        self.assertEqual(resumed.returncode, 0, resumed.stdout + resumed.stderr)
        self.assertEqual([call[:2] for call in self.writes("first") + self.writes("new") if call[0] == "pvecm"], [["pvecm", "qdevice"]])
        self.assertEqual(self.keys_file.read_text().count(KEY), 1)

    def test_a_resume_against_another_cluster_with_the_same_name_changes_nothing(self):
        for role in ("first", "new"):
            self.nodes[role]["corosync"].write_text(COROSYNC_TWO.replace("192.0.2.6", "192.0.2.99"))
        result = self.run_play("join", cluster_resume=True)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("cluster lists", result.stdout)
        self.assertEqual([self.writes("first"), self.writes("new")], [[], []])

    def test_a_pve_next_that_still_sees_one_node_after_the_join_gets_no_key_and_no_vote(self):
        join = self.nodes["new"]["answers"]["pvecm add"]
        join["also"] = {}
        result = self.run_play("join")
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("is not quorate in the two-node cluster home", result.stdout)
        self.assertEqual(self.keys_file.read_text(), "")
        self.assertEqual([call for call in self.calls("first") if call[:2] == ["pvecm", "qdevice"]], [])


# Bounded order specification of `cluster-join`. The bound: eight stages in the order below, one run that
# fails at exactly one of them, then one rerun after the cause is fixed (resumed when the join already
# happened). Rules, written before the checks:
#   1. a stage whose predecessor failed writes nothing: no later stage's write appears in the failed run;
#   2. the rerun completes, and `pvecm create`, `pvecm add` and `pvecm qdevice setup` each ran once over both
#      runs, twice only for the stage that failed in them (the witness failure comes after the vote, which a rerun repeats); the failed run wrote nothing of any later stage,
#      storages included;
#   3. the operator key is in the shared file exactly once at the end.
STAGE_ORDER = ("create", "join", "quorum", "keys", "storages", "backup-key", "vote", "witness")


def _break(test, stage):
    """Makes one stage fail; returns what the test must undo to fix its cause."""
    first, new = test.nodes["first"]["answers"], test.nodes["new"]["answers"]
    if stage == "create":
        first["pvecm create"] = {"rc": 1}
    elif stage == "join":
        new["pvecm add"] = {"rc": 1, "stderr": "no route"}
    elif stage == "quorum":
        new["pvecm add"] = {}
    elif stage == "keys":
        return {"cluster_authorized_keys_file": str(test.root / "missing" / "authorized_keys")}
    elif stage == "storages":
        new["pvesh get /nodes/pve-second/storage"] = {"stdout": json.dumps([{"storage": "nas-iso", "active": 0}])}
    elif stage == "backup-key":
        (test.root / "new-backup.enc").unlink()
    elif stage == "vote":
        first["pvecm qdevice setup"] = {"rc": 1}
    elif stage == "witness":
        new["corosync-qdevice-tool"] = {"stdout": qnetd("192.0.2.99")}
    return {}


def _fix(test, stage):
    first, new = test.nodes["first"]["answers"], test.nodes["new"]["answers"]
    if stage == "backup-key":
        (test.root / "new-backup.enc").write_text("key")
    elif stage == "storages":
        new["pvesh get /nodes/pve-second/storage"] = {"stdout": STORAGES}
    elif stage == "vote":
        first["pvecm qdevice setup"] = {"after": {"pvecm status": {"stdout": STATUS_QDEVICE}, "corosync-qdevice-tool": {"stdout": qnetd("192.0.2.50")}}}
    elif stage == "witness":
        new["corosync-qdevice-tool"] = {"stdout": qnetd("192.0.2.50")}


def _order_test(stage):
    def test(self):
        index = STAGE_ORDER.index(stage)
        broken_vars = _break(self, stage)
        failed = self.run_play("join", **broken_vars)
        self.assertNotEqual(failed.returncode, 0, stage)
        later = STAGE_ORDER[index + 1:]
        first_calls = [call[:2] for call in self.calls("first")]
        new_calls = [call[:2] for call in self.calls("new")]
        # Rule 1.
        if "join" in later:
            self.assertNotIn(["pvecm", "add"], new_calls, stage)
        if "keys" in later:
            self.assertEqual(self.keys_file.read_text(), "", stage)
        if "storages" in later:
            self.assertEqual([c for c in self.writes("first") + self.writes("new") if c[:1] == ["pvesm"]], [], stage)
        if "vote" in later:
            self.assertNotIn(["pvecm", "qdevice"], first_calls, stage)
            self.assertNotIn(["apt-get", "install"], first_calls + new_calls, stage)
        if "create" in later:
            self.assertEqual(first_calls.count(["pvecm", "create"]), 1, stage)
        self.assertEqual(new_calls.count(["pvecm", "add"]), 1 if index >= 1 else 0, stage)
        # What the stand-ins do not write themselves: the membership the failed run left behind.
        resumed = {}
        if index == 0:
            pass
        elif index == 1:
            self.nodes["first"]["corosync"].write_text(COROSYNC_ONE)
            self.nodes["first"]["answers"]["pvecm status"] = {"stdout": STATUS_ONE}
        else:
            for role in ("first", "new"):
                self.nodes[role]["corosync"].write_text(COROSYNC_TWO)
                self.nodes[role]["answers"]["pvecm status"] = {"stdout": STATUS_TWO}
            resumed = {"cluster_resume": True}
        if stage == "create":
            self.nodes["first"]["answers"]["pvecm create"] = {"after": {"pvecm status": {"stdout": STATUS_ONE}}}
        elif stage == "join":
            self.nodes["new"]["answers"]["pvecm add"] = {
                "after": {"pvecm status": {"stdout": STATUS_TWO}},
                "also": {str(self.nodes["first"]["dir"] / "answers.json"): {"pvecm status": {"stdout": STATUS_TWO}}},
            }
        _fix(self, stage)
        # Rule 2.
        again = self.run_play("join", **resumed)
        self.assertEqual(again.returncode, 0, stage + "\n" + again.stdout + again.stderr)
        everything = [call[:2] for call in self.calls("first") + self.calls("new")]
        # The command of the stage that failed ran twice: the failed attempt and its repetition.
        self.assertEqual(everything.count(["pvecm", "create"]), 2 if stage == "create" else 1, stage)
        self.assertEqual(everything.count(["pvecm", "add"]), 2 if stage == "join" else 1, stage)
        self.assertEqual(everything.count(["pvecm", "qdevice"]), 2 if stage in ("vote", "witness") else 1, stage)
        # Rule 3.
        self.assertEqual(self.keys_file.read_text().count(KEY), 1, stage)

    return test


for _stage in STAGE_ORDER:
    setattr(ClusterPlaybookTests, "test_order_a_failure_at_%s_stops_later_stages_and_a_rerun_completes" % _stage.replace("-", "_"), _order_test(_stage))


if __name__ == "__main__":
    unittest.main()
