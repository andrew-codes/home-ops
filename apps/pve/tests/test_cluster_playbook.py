"""Runs cluster.yml with ansible-playbook against stand-in Proxmox commands.

Intent (the captain's words, HOO-529 part form-cluster, first stage): `pve:cluster-check` is read-only and
refuses unless the nodes can form the cluster; it changes nothing on either node. The join and the third vote
are a later stage.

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

PBS_KEY = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIPbsHostKeyStandIn"
PASSWORD = "root pa$$word 'q\"{{ 7*7 }}"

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

COMMANDS = ("pveversion", "hostname", "qm", "pct", "lvs", "ip", "pvecm", "pvesh", "ssh-keyscan", "ss", "corosync-cfgtool")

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
        FakeApi.logins.clear()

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
            "ssh-keyscan": {"stdout": "192.0.2.50 ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIPbsHostKeyStandIn\n"},
        }
        return {"dir": node_dir, "name": name, "address": address, "mac": mac, "answers": answers, "corosync": node_dir / "corosync.conf"}

    def run_play(self, playbook="cluster.yml", limit=None, **extra):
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
            "cluster_qdevice_endpoint_port": 5403,
            "cluster_tcp_ports": self.tcp_ports,
            "cluster_udp_ports": str(self.udp_port),
            "cluster_probe_token": "test-token",
            # The custom certificate is not installed, so the node's own is the one that is served.
            "cluster_cert_files": [str(self.root / "pveproxy-ssl.pem"), str(self.root / "pve-ssl.pem")],
            # As scripts/cluster.ts hands it over: data that Ansible never reads as a template.
            "cluster_first_root_password": {"__ansible_unsafe": PASSWORD},
            "cluster_reservations": {"192.0.2.5": {"macs": ["aa:bb:cc:00:00:01"]}, "192.0.2.6": {"macs": ["aa:bb:cc:00:00:02"]}},
            "cluster_qdevice_host": "192.0.2.50",
            "cluster_pbs_host_key": PBS_KEY,
            # The production path: each node's connection comes from add_host, as scripts/cluster.ts hands it over.
            "cluster_ssh": {"first": {"cluster_ssh_marker": "first"}, "new": {"cluster_ssh_marker": "new"}},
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
        result = self.run_play()
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertIn("pve-next: pve-manager 9.3.1", result.stdout)
        self.assertIn("new node (pve-second): pve-manager 9.3.1", result.stdout)
        self.assertIn("pve-next is standalone", result.stdout)
        self.assertEqual([self.writes("first"), self.writes("new")], [[], []])

    def test_the_check_refuses_a_new_node_with_a_guest(self):
        self.nodes["new"]["answers"]["qm list"]["stdout"] += "       120 k8s-main             running    16384             128.00 4242\n"
        result = self.run_play()
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("holds 1 guest(s) (qemu 120)", result.stdout)

    def test_the_check_refuses_a_closed_port_between_the_nodes(self):
        result = self.run_play(cluster_tcp_ports=[self.tcp_ports[0], self.closed_port])
        self.assertNotEqual(result.returncode, 0)
        self.assertIn(f"TCP {self.closed_port} does not reach from first to new.", result.stdout)
        self.assertIn(f"TCP {self.closed_port} does not reach from new to first.", result.stdout)

    def test_the_check_refuses_a_root_password_that_does_not_log_in_and_never_prints_it(self):
        result = self.run_play(cluster_first_root_password="not the password")
        self.assertIn("did not log in to its API", result.stdout)
        self.assertNotIn("not the password", result.stdout + result.stderr)

    def test_the_check_refuses_a_dhcp_address_the_router_does_not_reserve(self):
        result = self.run_play(cluster_reservations={"192.0.2.5": {"macs": ["aa:bb:cc:00:00:01"]}})
        self.assertIn("no DHCP reservation", result.stdout)

    # join ----------------------------------------------------------------------------------











    # Review findings, each with its own scenario ----------------------------------------------

    def test_a_peer_that_does_not_present_pve_nexts_certificate_never_receives_the_password(self):
        other = self.root / "other.pem"
        subprocess.run(
            [OPENSSL, "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-subj", "/CN=elsewhere", "-days", "2",
             "-keyout", str(self.root / "key.pem"), "-out", str(other)],
            check=True, capture_output=True,
        )
        self.serve_api(other)
        result = self.run_play()
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("did not present pve-next's certificate", result.stdout)
        self.assertEqual(FakeApi.logins, [])

    def test_a_connection_that_reaches_the_other_node_stops_the_check_before_anything_is_trusted(self):
        # Review finding: a delegated task kept the source host's ssh master, so a command could answer from the wrong node.
        name = self.nodes["new"]["answers"]["hostname -s"]["stdout"]
        self.nodes["new"]["answers"]["hostname -s"] = {"stdout": name, "after": {"hostname -s": {"stdout": "pve-first\n"}}}
        result = self.run_play()
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("so its ssh connection is not its own", result.stdout)

    def test_a_check_leaves_no_async_job_file_on_a_node(self):
        result = self.run_play()
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertEqual(list((self.root / "async").glob("*")), [])

    # Review finding async cleanup: a sender that fails early leaves the listener running, which writes its result file when it ends.
    def test_a_sender_that_fails_early_leaves_no_async_job_file_after_the_listener_ends(self):
        result = self.run_play(cluster_new_reach="host.invalid")
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(list((self.root / "async").glob("*")), [])

    # HOO-612 finding async-cleanup-before-exit: Ansible skips an `always` for a host it marked unreachable, so a
    # sender lost after the listener started must still leave no job file and be named.
    def run_reach_with_a_lost_node(self, lost):
        """cluster-reach.yml for a direction between pve-next (local) and a node that no connection reaches; returns the run."""
        (self.root / "files").symlink_to(DEPLOY / "files")
        node = self.nodes["first"]
        inventory = self.root / "reach-inventory.json"
        inventory.write_text(json.dumps({"all": {"hosts": {
            "first": {"ansible_connection": "local", "ansible_python_interpreter": sys.executable,
                      "cluster_environment": {"PATH": f"{node['dir'] / 'bin'}:{os.environ['PATH']}", "STUB_CALLS": str(node["dir"] / "calls.jsonl"), "STUB_ANSWERS": str(node["dir"] / "answers.json")}},
            "sender": {"ansible_connection": "ssh", "ansible_host": "127.0.0.1", "ansible_port": self.closed_port,
                       "ansible_ssh_common_args": "-o BatchMode=yes -o ConnectTimeout=3 -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null"},
        }}}))
        (self.root / "reach.yml").write_text(
            "- hosts: first\n  gather_facts: false\n  vars:\n    direction: {from: %s, to: %s}" % (("sender", "first") if lost == "sender" else ("first", "sender")) + "\n"
            f"  tasks:\n    - ansible.builtin.include_tasks: {DEPLOY / 'tasks' / 'cluster-reach.yml'}\n"
        )
        (self.root / "reach-vars.json").write_text(json.dumps({
            "cluster_helper_python": sys.executable, "cluster_udp_ports": str(self.udp_port), "cluster_probe_token": "t",
            "cluster_tcp_ports": self.tcp_ports, "cluster_first_host": "first", "cluster_new_host": "sender",
            "cluster_first_reach": "127.0.0.1", "cluster_new_reach": "127.0.0.1", "cluster_first_address": "192.0.2.5", "cluster_new_address": "192.0.2.6",
        }))
        env = dict(os.environ, ANSIBLE_HOME=str(self.root / "home"), ANSIBLE_LOCAL_TEMP=str(self.root / "tmp"), ANSIBLE_NOCOLOR="1",
                   ANSIBLE_LOCALHOST_WARNING="False", ANSIBLE_INVENTORY_UNPARSED_WARNING="False", ANSIBLE_HOST_KEY_CHECKING="False",
                   ANSIBLE_ASYNC_DIR=str(self.root / "async"))
        result = subprocess.run([ANSIBLE, "-i", str(inventory), "-e", f"@{self.root / 'reach-vars.json'}", str(self.root / "reach.yml")],
                                env=env, capture_output=True, text=True, cwd=str(self.root), stdin=subprocess.DEVNULL)
        return result

    def test_a_sender_that_cannot_be_reached_after_the_listener_started_leaves_no_job_file_and_is_named(self):
        result = self.run_reach_with_a_lost_node("sender")
        self.assertNotEqual(result.returncode, 0, result.stdout)
        self.assertIn("sender could not be reached", result.stdout)
        self.assertEqual(list((self.root / "async").glob("*")), [])

    # Review finding async-cleanup: a receiver lost while its listener is started leaves a job whose name may be
    # unknown, so the failure names the token and the directory to look in instead of leaving it unnamed.
    def test_a_receiver_lost_as_its_listener_starts_is_named_with_the_token_and_where_to_look(self):
        result = self.run_reach_with_a_lost_node("receiver")
        self.assertNotEqual(result.returncode, 0, result.stdout)
        self.assertIn("sender was lost while the UDP listener was started, so the job's name is unknown", result.stdout)
        self.assertIn("the token t", result.stdout)
        self.assertIn(".ansible_async", result.stdout)



    # HOO-612 choice "Pin three verified keys": the PBS VM is trusted under the one key saved for it, from both nodes.
    def test_a_node_that_sees_another_host_key_than_the_verified_one_at_the_pbs_address_refuses_the_cluster(self):
        self.nodes["new"]["answers"]["ssh-keyscan"] = {"stdout": "192.0.2.50 ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIAnotherHostKey\n"}
        result = self.run_play()
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("another SSH host key at its address", result.stdout)




    def test_a_node_that_cannot_reach_the_pbs_vm_refuses_the_cluster(self):
        self.nodes["first"]["answers"]["ssh-keyscan"] = {"stdout": "", "rc": 1}
        result = self.run_play()
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("does not reach the PBS VM", result.stdout)

    def test_a_blank_pbs_address_stops_the_check_before_anything_is_read_from_the_witness(self):
        result = self.run_play(cluster_qdevice_host=" ")
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("its address (pbs/ip) or its verified host key (pbs/ssh-host-key) is empty", result.stdout)

    def test_a_pve_next_that_reports_another_name_than_its_item_never_gets_the_password(self):
        result = self.run_play(cluster_first_name="pve-elsewhere")
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("reports the name", result.stdout)
        self.assertEqual(FakeApi.logins, [])



    GRANT = 'from="192.0.2.5,192.0.2.6",no-port-forwarding ssh-rsa AAAAB3NzaC1yc2EAAAADAQABAAABgQDStandInRootKeyBlob home-ops-cluster-setup\n'
    OTHER = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOperatorKeyStandIn andrew-mbp\n"








    OWN = [
        {"storage": "local", "type": "dir", "path": "/var/lib/vz", "content": "iso"},
        {"storage": "scratch", "type": "dir", "path": "/scratch", "content": "images,rootdir", "is_mountpoint": "1", "content-dirs": "images=photos"},
        {"storage": "cold", "type": "dir", "path": "/cold", "content": "backup", "disable": 1},
    ]


if __name__ == "__main__":
    unittest.main()
