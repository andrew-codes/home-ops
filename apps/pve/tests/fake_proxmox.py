"""Two Proxmox VE nodes and a PBS VM that exist only as files, for tests that run the cluster playbooks.

World builds the machines and plays cluster.yml and cluster-revoke.yml against them. Run as a program,
this file is every Proxmox command those plays start: each node has a bin folder whose commands call it
with the node's role. The commands keep one state between them, so a join in the state really changes
what later reads answer, and they refuse what the real ones were seen to refuse on Proxmox VE 9.3.1:

  pvecm add       ends with status 0 when it aborts, and aborts until pve-next's cluster file system takes writes
  pvecm qdevice setup  refuses over the certificates an earlier one left, and writes the configuration after them
  .members        turns quorate a moment after pvecm create returned; `pvecm status` says so at once

A fault loses one write: the first of a run whose name is the fault's `did`. `how` says how it is lost:
  killed before   the playbook run is killed with kill -9 and the command does nothing
  killed after    the command does its work and the run is killed before it hears of it
  answer lost     the command does its work and reports a failure without a word
  node lost       the command stops halfway and is killed with what started it on the node, and so is the run
Every write is kept in `trace` with the state it met, for tests/join_order_spec.py.

`answers` replaces what a command says: {role: {"qm list": [{"stdout": ...}, ...]}}, used in turn, the last one for good.
"""

import contextlib
import datetime
import fcntl
import http.server
import json
import os
import pathlib
import re
import shlex
import shutil
import signal
import socket
import ssl
import subprocess
import sys
import tempfile
import threading
import time
import urllib.parse

import base64
import hashlib

APP = pathlib.Path(__file__).resolve().parent.parent
DEPLOY = APP / "src" / "deploy"
ANSIBLE = shutil.which("ansible-playbook")
OPENSSL = shutil.which("openssl")

PASSWORD = "root pa$$word 'q\"{{ 7*7 }}"
PBS_PASSWORD = "pbs pa$$word {{ 7*7 }}"
MARKER = "home-ops-cluster-setup"
FIRST, NEW, PBS = "192.0.2.5", "192.0.2.6", "192.0.2.50"
NAMES = {"first": "pve-next", "new": "pve-second"}
ADDRESSES = {"first": FIRST, "new": NEW}


def host_key(number):
    blob = b"\x00\x00\x00\x0bssh-ed25519\x00\x00\x00\x20" + bytes([number]) * 32
    return "ssh-ed25519 " + base64.b64encode(blob).decode()


KEYS = {"first": host_key(1), "new": host_key(2), "pbs": host_key(3)}
ROOT_KEY = host_key(4)
OPERATOR_KEY = host_key(5) + " operator"


# The commands -------------------------------------------------------------------------------


@contextlib.contextmanager
def locked_state(root):
    with open(root / "lock", "w") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        state = json.loads((root / "state.json").read_text())
        yield state
        fresh = root / "state.json.new"
        fresh.write_text(json.dumps(state))
        fresh.rename(root / "state.json")


class Machine:
    def __init__(self, root, role, state):
        self.root, self.role, self.state = root, role, state
        self.node = state["nodes"].get(role)

    # What the write meets, kept in the trace -------------------------------------------------

    def grants(self):
        found = []
        path = self.root / "pbs" / "authorized_keys"
        for line in path.read_text().splitlines() if path.exists() else []:
            if not line.endswith(MARKER):
                continue
            option = lambda name: (re.search(name + r'="([^"]*)"', line) or [None, None])[1]
            until = option("expiry-time")
            end = datetime.datetime.strptime(until, "%Y%m%d%H%M%SZ").replace(tzinfo=datetime.timezone.utc).timestamp() if until else None
            found.append({"from": option("from"), "seconds": None if end is None else end - time.time(), "key": ROOT_KEY in line, "restricted": line.startswith("restrict,")})
        return found

    def pinned(self):
        """The host keys the ssh_config drop-in holds connections to, by address."""
        found = {}
        for path in (self.root / "ssh_config.d").glob("*.conf"):
            for block in re.split(r"(?m)^Host ", path.read_text())[1:]:
                key = re.search(r"KnownHostsCommand /bin/echo %H (.*)", block)
                found[block.split()[0]] = key[1] if key else None
        return found

    def met(self):
        nodes, cluster = self.state["nodes"], self.state["cluster"]
        local = [entry for entry in nodes["first"]["storages"] if entry["storage"] == "local-lvm"]
        return {
            "baseline": [role for role in nodes if (self.root / role / "baseline" / "storage.json").exists()],
            "client": [role for role in nodes if nodes[role]["client"]],
            "members": cluster["members"] if cluster else [],
            "writable": bool(cluster) and self.state["settling"] == 0,
            "certificates": [role for role in nodes if (self.root / role / "certificates").exists()],
            "thin": nodes["new"]["thin"],
            "restricted": bool(local) and local[0].get("nodes") == NAMES["first"],
            "grants": self.grants(),
            "pinned": self.pinned(),
        }

    def write(self, did, change, halfway=lambda: None, **about):
        """Does `change`, or loses it as the fault says, and keeps in the trace what it met."""
        fault = self.state["fault"]
        how = fault["how"] if fault and fault["did"] == did else None
        if how:
            self.state["fault"] = None
        self.state["trace"].append(dict(about, run=self.state["run"], on=self.role, did=did, met=self.met(), lost=how))
        if how == "killed before":
            raise Lost()
        if how == "node lost":
            halfway()
            raise Lost(node=True)
        change()
        if how == "killed after":
            raise Lost()
        return 1 if how == "answer lost" else 0

    # corosync.conf, as the facts script reads it ----------------------------------------------

    def write_corosync(self, *roles):
        cluster = self.state["cluster"]
        nodes = "".join("  node {\n    name: %s\n    quorum_votes: 1\n    ring0_addr: %s\n  }\n" % (NAMES[role], ADDRESSES[role]) for role in cluster["members"])
        device = "  device {\n    model: net\n    net {\n      algorithm: ffsplit\n      host: %s\n      tls: on\n    }\n    votes: 1\n  }\n" % cluster["device"] if cluster["device"] else ""
        for role in roles:
            (self.root / role / "corosync.conf").write_text(
                "nodelist {\n%s}\nquorum {\n%s  provider: corosync_votequorum\n}\ntotem {\n  cluster_name: %s\n  config_version: %d\n  interface {\n    linknumber: 0\n    mcastport: %d\n  }\n}\n"
                % (nodes, device, cluster["name"], cluster["version"], self.state["udp_port"])
            )

    def member(self):
        return (self.root / self.role / "corosync.conf").exists()

    # pvecm ------------------------------------------------------------------------------------

    def pvecm(self, argv):
        if argv[:1] == ["status"]:
            return self.pvecm_status()
        if argv[:1] == ["create"]:
            about = {"name": argv[1], "link0": argv[argv.index("--link0") + 1]}
            if self.member():
                self.write("create", lambda: None, **about)
                return "", 255, "cluster config '/etc/pve/corosync.conf' already exists\n"

            def create():
                self.state["cluster"] = {"name": argv[1], "version": 1, "members": ["first"], "device": None}
                self.state["settling"] = 2
                shutil.copy(self.root / "second.pem", self.root / "served.pem")
                self.write_corosync("first")

            return "", self.write("create", create, **about), ""
        if argv[:1] == ["add"]:
            return self.pvecm_add(argv)
        if argv[:2] == ["qdevice", "setup"]:
            return self.qdevice_setup(argv)
        return "", 255, "unknown command 'pvecm %s'\n" % " ".join(argv)

    def pvecm_status(self):
        cluster = self.state["cluster"]
        if not self.member() or not cluster:
            return "", 2, "Error: Corosync config '/etc/pve/corosync.conf' does not exist - is this node part of a cluster?\n"
        joined = [role for role in cluster["members"] if (self.root / role / "corosync.conf").exists()]
        voting = cluster["device"] is not None
        connected = voting and all(self.state["nodes"][role]["daemon"] for role in joined)
        expected, total = len(cluster["members"]) + voting, len(joined) + connected
        flags = (["Quorate"] if total > expected / 2 else []) + (["Qdevice"] if voting else [])
        return "Name: %s\nNodes: %d\nExpected votes: %d\nTotal votes: %d\nQuorate: %s\nFlags: %s \n" % (cluster["name"], len(joined), expected, total, "Yes" if "Quorate" in flags else "No", " ".join(flags)), 0, ""

    def pvecm_add(self, argv):
        password = sys.stdin.read()
        option = lambda name: argv[argv.index(name) + 1]
        served = subprocess.run([OPENSSL, "x509", "-in", str(self.root / "served.pem"), "-noout", "-fingerprint", "-sha256"], capture_output=True, text=True, check=True).stdout.strip().split("=")[1]
        cluster, abort = self.state["cluster"], None
        if self.member():
            abort = "* corosync config '/etc/pve/corosync.conf' already exists"
        elif option("--fingerprint") != served:
            abort = "fingerprint '%s' not verified, abort!" % served
        elif password != PASSWORD + "\n":
            abort = "401 authentication failure"
        elif not cluster or self.state["settling"]:
            abort = "cluster not ready - no quorum?"
        elif len(cluster["members"]) != 1:
            abort = "can't add existing node '%s'" % NAMES["new"]
        about = {"trusts_served_certificate": option("--fingerprint") == served, "password_shown": PASSWORD in " ".join(argv), "aborted": abort}
        if abort:
            self.write("add", lambda: None, **about)
            return "Establishing API connection with host '%s'\n%s\n" % (argv[1], abort), 0, ""

        def halfway():
            cluster["members"] = ["first", "new"]
            cluster["version"] += 1
            self.write_corosync("first")

        def add():
            halfway()
            self.write_corosync("new")
            self.state["settling"] = 1
            for role in ("first", "new"):
                folder = self.root / "nodes" / NAMES[role]
                folder.mkdir(parents=True, exist_ok=True)
                (folder / "ssh_known_hosts").write_text("%s %s\n" % (NAMES[role], KEYS[role]))

        code = self.write("add", add, halfway, **about)
        return ("" if code else "successfully added node '%s' to cluster.\n" % NAMES["new"]), code, ""

    def qdevice_setup(self, argv):
        cluster, nodes = self.state["cluster"], self.state["nodes"]
        met = self.met()
        grant = [found for found in met["grants"] if found["key"] and found["from"] == FIRST and (found["seconds"] is None or found["seconds"] > 0)]
        abort = None
        if not cluster or [role for role in nodes if (self.root / role / "corosync.conf").exists()] != ["first", "new"]:
            abort = "All nodes must be online! Node pve-second is offline, aborting."
        elif len(met["client"]) != 2:
            abort = "corosync-qdevice is not installed on every node"
        elif cluster["device"]:
            abort = "QDevice already configured!"
        elif met["certificates"]:
            abort = "Certificate database already exists. Delete it to initialize new db"
        elif not grant:
            abort = "root@%s: Permission denied (publickey)." % argv[2]
        about = {"aborted": abort, "first_address": FIRST, "saved_keys": {FIRST: KEYS["first"], NEW: KEYS["new"], PBS: KEYS["pbs"]}}
        if abort:
            self.write("vote", lambda: None, **about)
            return "", 255, abort + "\n"

        def halfway():
            for role in nodes:
                (self.root / role / "certificates").mkdir()

        def setup():
            halfway()
            cluster["device"] = argv[2]
            cluster["version"] += 1
            self.write_corosync("first", "new")
            for node in nodes.values():
                node["daemon"] = True
            self.state["connected_at"] = time.time() + 1.5

        code = self.write("vote", setup, halfway, **about)
        return "", code, ""

    # The rest ---------------------------------------------------------------------------------

    def corosync_qdevice_tool(self, argv):
        if not self.node["daemon"]:
            return "", 3, "Can't connect to QDevice socket (is QDevice running?): No such file or directory\n"
        shown = "Connected" if time.time() >= self.state["connected_at"] else "Connecting"
        return "Qdevice-net information\n----------------------\nCluster name:\t\thome\nQNetd host:\t\t%s:%d\nState:\t\t\t%s\n" % (self.state["cluster"]["device"], self.state["vote_port"], shown), 0, ""

    def storages(self):
        return self.state["nodes"]["first" if self.member() else self.role]["storages"]

    def pvesh(self, argv):
        if argv[1] == "/storage":
            return json.dumps(self.storages()), 0, ""
        found = re.match(r"^/storage/(.+)$", argv[1])
        if found:
            return json.dumps(next(entry for entry in self.storages() if entry["storage"] == found[1])), 0, ""
        name = re.match(r"^/nodes/(.+)/storage$", argv[1])[1]
        usable = [entry for entry in self.storages() if name in str(entry.get("nodes") or name).split(",") and not entry.get("disable")]
        return json.dumps([{"storage": entry["storage"], "type": entry["type"], "active": 1} for entry in usable]), 0, ""

    def pvesm(self, argv):
        options = {name[2:]: value for name, value in zip(argv[2 if argv[0] == "set" else 3::2], argv[3 if argv[0] == "set" else 4::2])}
        if argv[0] == "set":
            entry = next(entry for entry in self.storages() if entry["storage"] == argv[1])
            return "", self.write("set storage", lambda: entry.update(options), storage=argv[1], options=options), ""
        if any(entry["storage"] == argv[2] for entry in self.storages()):
            return "", 255, "create storage failed: storage ID '%s' already defined\n" % argv[2]
        entry = dict(options, storage=argv[2], type=argv[1])
        return "", self.write("add storage", lambda: self.storages().append(entry), storage=argv[2], options=options), ""

    def apt_get(self, argv):
        if argv[0] == "update":
            return "", 0, ""

        def install():
            self.node["client"] = True
            shutil.copy(self.root / self.role / "bin" / "pvecm", self.root / self.role / "bin" / "corosync-qdevice-tool")

        return "", self.write("install", install, package=argv[-1]), ""

    def cat(self, argv):
        path = argv[-1]
        if path == "/etc/pve/.members":
            cluster = self.state["cluster"]
            if not cluster:
                return json.dumps({"nodename": NAMES[self.role], "version": 0}), 0, ""
            quorate = self.state["settling"] == 0 and len(cluster["members"]) <= sum((self.root / role / "corosync.conf").exists() for role in ("first", "new"))
            self.state["settling"] = max(0, self.state["settling"] - 1)
            online = lambda role: int((self.root / role / "corosync.conf").exists())
            return json.dumps({"cluster": {"name": cluster["name"], "quorate": int(quorate)}, "nodelist": {NAMES[role]: {"online": online(role), "ip": ADDRESSES[role]} for role in cluster["members"]}}), 0, ""
        if path == "/root/.ssh/id_rsa.pub":
            return ROOT_KEY + " root@pve-next\n", 0, ""
        if path == "/root/home-ops-cluster-baseline/storage.json":
            saved = self.root / self.role / "baseline" / "storage.json"
            return (saved.read_text(), 0, "") if saved.exists() else ("", 1, "cat: %s: No such file or directory\n" % path)
        return "", 1, "cat: %s: No such file or directory\n" % path

    def rm(self, argv):
        if argv != ["-rf", "/etc/corosync/qdevice"]:
            return "", 1, "rm: the fake removes nothing but the witness certificates\n"
        return "", self.write("remove certificates", (self.root / self.role / "certificates").rmdir), ""

    def ssh(self, argv):
        if "PreferredAuthentications=none" in argv:
            digest = base64.b64encode(hashlib.sha256(base64.b64decode(KEYS["pbs"].split()[1])).digest()).decode().rstrip("=")
            return "", 255, (
                "debug1: Server host key: ssh-ed25519 SHA256:%s\ndebug1: Host '%s' is known and matches the ED25519 host key.\n"
                "debug1: SSH2_MSG_NEWKEYS received\ndebug1: SSH2_MSG_SERVICE_ACCEPT received\nroot@%s: Permission denied (publickey,password).\n" % (digest, PBS, PBS)
            )
        address = next(word.split("@")[-1] for word in reversed(argv) if re.match(r"^(root@)?192\.0\.2\.\d+$", word))
        if "-G" in argv:
            key = self.pinned().get(address)
            files = [word.split("=", 1)[1] for word in argv if word.startswith("UserKnownHostsFile=")] or ["/dev/null"]
            return (
                "stricthostkeychecking true\nhostkeyalgorithms %s\nknownhostscommand /bin/echo %%H %s\nglobalknownhostsfile /dev/null\nuserknownhostsfile %s\nverifyhostkeydns false\n" % (key.split()[0], key, files[0])
                if key else "stricthostkeychecking ask\n"
            ), 0, ""
        if address == PBS and not self.grants():
            return "", 255, "root@%s: Permission denied (publickey).\n" % PBS
        return "", 0, ""

    def simple(self, command, argv):
        node = self.node
        if command == "pveversion":
            return "pve-manager/9.3.1/2a7f6e0d1c (running kernel: 6.17.2-1-pve)\n", 0, ""
        if command == "hostname":
            return NAMES[self.role] + "\n", 0, ""
        if command in ("qm", "pct"):
            return "VMID NAME STATUS\n", 0, ""
        if command == "lvs":
            return ("  pve,data,twi-a-tz--\n" if node["thin"] else "  pve,root,-wi-ao----\n"), 0, ""
        if command == "ip":
            return json.dumps([{"ifname": "vmbr0", "addr_info": [{"family": "inet", "local": node["address"], "prefixlen": 24}]}]), 0, ""
        if command == "corosync-cmapctl":
            return "runtime.config.totem.interface.0.mcastport (u16) = %d\n" % self.state["udp_port"], 0, ""
        if command == "test":
            return "", (0 if argv == ["-s", "/etc/pve/priv/storage/pbs-nas.enc"] and self.member() and self.state["backup_key"] else 1), ""
        if command == "systemctl":
            return self.state["qnetd"] + "\n", 0 if self.state["qnetd"] == "active" else 3, ""
        if command == "sshd":
            return "permitrootlogin %s\npubkeyauthentication yes\n" % self.state["pbs_root_login"], 0, ""
        if command == "date":
            minutes = int(re.search(r"\+(\d+) minutes", " ".join(argv))[1])
            return (datetime.datetime.now(datetime.timezone.utc) + datetime.timedelta(minutes=minutes)).strftime("%Y%m%d%H%M%SZ") + "\n", 0, ""
        return "", 0, ""


class Lost(Exception):
    def __init__(self, node=False):
        self.node = node


def main():
    root, role, command, argv = pathlib.Path(sys.argv[1]), sys.argv[2], sys.argv[3], sys.argv[4:]
    if command == "flock":
        with locked_state(root) as state:
            held = state["lock_held"]
        if held:
            sys.exit(75)
        os.execvp(argv[4], argv[4:])
    lost, out, code, err = None, "", 1, ""
    with locked_state(root) as state:
        machine = Machine(root, role, state)
        state["calls"].append([role, command] + argv)
        answers = state["answers"].get(role, {}).get(" ".join([command] + argv)) or state["answers"].get(role, {}).get(command)
        handler = getattr(machine, command.replace("-", "_"), None)
        try:
            if answers:
                answer = answers.pop(0) if len(answers) > 1 else answers[0]
                out, code, err = answer.get("stdout", ""), answer.get("rc", 0), answer.get("stderr", "")
            else:
                out, code, err = handler(argv) if handler else machine.simple(command, argv)
        except Lost as failure:
            lost = failure
    if lost:
        os.killpg(int((root / "controller").read_text()), signal.SIGKILL)
        if lost.node:
            os.kill(os.getppid(), signal.SIGKILL)
    sys.stdout.write(out)
    sys.stderr.write(err)
    sys.exit(code)


# The world the tests build --------------------------------------------------------------------


class FakeApi(http.server.BaseHTTPRequestHandler):
    def do_POST(self):
        self.server.logins.append(self.path)
        body = urllib.parse.parse_qs(self.rfile.read(int(self.headers["Content-Length"])).decode())
        ok = self.path == "/api2/json/access/ticket" and body.get("username") == ["root@pam"] and body.get("password") == [PASSWORD]
        self.send_response(200 if ok else 401)
        self.send_header("Content-Type", "application/json")
        self.end_headers()
        self.wfile.write(json.dumps({"data": {"ticket": "PVE:root@pam:ABC"} if ok else None}).encode())

    def log_message(self, *args):
        pass


class ApiServer(http.server.ThreadingHTTPServer):
    """pve-next's API. It reads its certificate for every connection, since pvecm create replaces it."""

    def __init__(self, root):
        super().__init__(("127.0.0.1", 0), FakeApi)
        self.certificate, self.key, self.logins = root / "served.pem", root / "key.pem", []

    def get_request(self):
        plain, address = super().get_request()
        context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        context.load_cert_chain(str(self.certificate), str(self.key))
        return context.wrap_socket(plain, server_side=True), address

    def handle_error(self, request, client_address):
        pass


COMMANDS = {
    "node": ("pveversion", "hostname", "qm", "pct", "lvs", "ip", "pvecm", "pvesh", "pvesm", "ssh", "ss", "corosync-cfgtool", "corosync-cmapctl", "apt-get", "cat", "rm", "test", "flock", "ha-manager"),
    "pbs": ("systemctl", "sshd", "date"),
}

INSTALLED = (
    {"storage": "local", "type": "dir", "path": "/var/lib/vz", "content": "iso,vztmpl,backup"},
    {"storage": "local-lvm", "type": "lvmthin", "vgname": "pve", "thinpool": "data", "content": "rootdir,images"},
)


class World:
    """One pve-next, one new node and one PBS VM. `close` ends what it started."""

    def __init__(self, thin=True, own_storages=(), deploy=DEPLOY):
        self.runs = []
        self.folder = tempfile.TemporaryDirectory(prefix="world-")
        self.root = pathlib.Path(self.folder.name)
        self.deploy = deploy
        (self.root / "ssh_config.d").mkdir()
        listeners = [socket.create_server(("127.0.0.1", 0)) for _ in range(3)]
        with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as udp:
            udp.bind(("127.0.0.1", 0))
            udp_port = udp.getsockname()[1]
        self.listeners = listeners
        self.tcp_ports = [listener.getsockname()[1] for listener in listeners[:2]]
        self.vote_port = listeners[2].getsockname()[1]
        for name in ("served", "second"):
            subprocess.run(
                [OPENSSL, "req", "-x509", "-nodes", "-subj", "/CN=" + name, "-days", "2", "-out", str(self.root / (name + ".pem"))]
                + (["-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-keyout", str(self.root / "key.pem")] if name == "served" else ["-key", str(self.root / "key.pem")]),
                check=True, capture_output=True,
            )
        self.api = ApiServer(self.root)
        threading.Thread(target=self.api.serve_forever, daemon=True).start()
        self.shared = [dict(entry) for entry in INSTALLED] + [
            {"storage": "nas-iso", "type": "nfs", "server": "192.0.2.60", "export": "/iso", "path": "/mnt/pve/nas-iso", "content": "iso"},
            {"storage": "pbs-nas", "type": "pbs", "server": PBS, "datastore": "nas", "content": "backup"},
        ]
        self.own = [dict(entry) for entry in (INSTALLED if thin else INSTALLED[:1])] + [dict(entry) for entry in own_storages]
        node = lambda role, storages, has_thin: {"address": ADDRESSES[role], "thin": has_thin, "storages": storages, "client": False, "daemon": False}
        self.save({
            "nodes": {"first": node("first", self.shared, True), "new": node("new", self.own, thin)},
            "cluster": None, "settling": 0, "connected_at": 0, "udp_port": udp_port, "vote_port": self.vote_port, "run": 0, "fault": None,
            "trace": [], "calls": [], "answers": {}, "lock_held": False, "qnetd": "active", "pbs_root_login": "without-password", "backup_key": True,
        })
        for number, role in enumerate(("first", "new", "pbs"), 1):
            self.make_machine(role, number)

    def make_machine(self, role, number):
        folder = self.root / role
        (folder / "bin").mkdir(parents=True)
        for command in COMMANDS.get(role, COMMANDS["node"]):
            stub = folder / "bin" / command
            words = (sys.executable, "-S", "-E", pathlib.Path(__file__).resolve(), self.root, role)
            stub.write_text('#!/bin/sh\nexec %s "${0##*/}" "$@"\n' % " ".join(shlex.quote(str(word)) for word in words))
            stub.chmod(0o755)
        if role == "pbs":
            return
        (folder / "net" / "vmbr0").mkdir(parents=True)
        (folder / "net" / "vmbr0" / "address").write_text("aa:bb:cc:00:00:0%d\n" % number)
        (folder / "interfaces").write_text("auto vmbr0\niface vmbr0 inet dhcp\n\tbridge-ports nic0\n")
        (folder / "etc-pve").mkdir()
        (folder / "etc-pve" / "storage.cfg").write_text("the node's own configuration\n")
        (folder / "etc-pve" / ".members").write_text("the file system's own state\n")
        subprocess.run([sys.executable, "-c", "import sqlite3, sys; d = sqlite3.connect(sys.argv[1]); d.execute('create table tree (name)'); d.commit()", str(folder / "config.db")], check=True)

    def close(self):
        self.api.shutdown()
        self.api.server_close()
        for listener in self.listeners:
            listener.close()
        self.folder.cleanup()

    @property
    def state(self):
        return json.loads((self.root / "state.json").read_text())

    def save(self, state):
        (self.root / "state.json").write_text(json.dumps(state))

    def calls(self, role):
        return [call[1:] for call in self.state["calls"] if call[0] == role]

    def change(self, **settings):
        self.save(dict(self.state, **settings))

    def answer(self, role, command, *answers):
        """What a command says from now on, in place of what the state makes it say."""
        state = self.state
        state["answers"].setdefault(role, {})[command] = list(answers)
        self.save(state)

    @property
    def trace(self):
        return self.state["trace"]

    @property
    def grant_lines(self):
        path = self.root / "pbs" / "authorized_keys"
        return [line for line in path.read_text().splitlines() if MARKER in line] if path.exists() else []

    def machine(self, role):
        folder = self.root / role
        variables = {"ansible_connection": "local", "ansible_python_interpreter": sys.executable, "cluster_environment": {"PATH": "%s:%s" % (folder / "bin", os.environ["PATH"])}}
        if role == "pbs":
            # The tasks on the PBS VM use sudo; the machine the tests run on is not that VM.
            return dict(variables, ansible_become=False)
        variables["cluster_facts_args"] = [
            "--corosync", str(folder / "corosync.conf"), "--interfaces", str(folder / "interfaces"), "--net-root", str(folder / "net"),
            "--baseline", str(folder / "baseline"), "--qdevice-store", str(folder / "certificates"),
        ]
        variables["cluster_baseline_args"] = ["--dir", str(folder / "baseline"), "--database", str(folder / "config.db"), "--tree", str(folder / "etc-pve"), "--corosync", str(folder / "corosync.conf")]
        return variables

    def play(self, playbook, hosts, variables, name):
        """Runs a playbook in a process group of its own, which a fault can kill whole."""
        inventory = self.root / (name + "-inventory.json")
        inventory.write_text(json.dumps({"all": {"hosts": hosts}}))
        (self.root / (name + "-vars.json")).write_text(json.dumps(variables))
        env = dict(
            os.environ, ANSIBLE_HOME=str(self.root / "home"), ANSIBLE_LOCAL_TEMP=str(self.root / "tmp"), ANSIBLE_NOCOLOR="1",
            ANSIBLE_LOCALHOST_WARNING="False", ANSIBLE_INVENTORY_UNPARSED_WARNING="False", ANSIBLE_ASYNC_DIR=str(self.root / "async"),
        )
        with open(self.root / (name + ".out"), "w") as out:
            process = subprocess.Popen(
                [ANSIBLE, "-i", str(inventory), "-e", "@" + str(self.root / (name + "-vars.json")), str(self.deploy / playbook)],
                env=env, stdout=out, stderr=subprocess.STDOUT, cwd=str(self.root), stdin=subprocess.DEVNULL, start_new_session=True,
            )
            (self.root / "controller").write_text(str(process.pid))
            code = process.wait()
        return subprocess.CompletedProcess(playbook, code, (self.root / (name + ".out")).read_text(), "")

    def run(self, mode="join", did=None, how=None, revoke=True, **extra):
        """One `pve:cluster-check` or `pve:cluster-join`: the play and, for a join, the play that takes the setup key away.

        `did` and `how` are the write to lose and how (see the top of this file).
        """
        state = self.state
        state.update(run=state["run"] + 1, fault={"did": did, "how": how} if did else None)
        self.save(state)
        variables = {
            "ansible_python_interpreter": sys.executable, "cluster_helper_python": sys.executable, "cluster_mode": mode,
            "cluster_first_name": NAMES["first"], "cluster_new_name": NAMES["new"], "cluster_first_host": "first", "cluster_new_host": "new",
            "cluster_first_address": FIRST, "cluster_new_address": NEW, "cluster_first_reach": "127.0.0.1", "cluster_new_reach": "127.0.0.1", "cluster_qdevice_reach": "127.0.0.1",
            "cluster_api_host": "127.0.0.1", "cluster_api_port": self.api.server_port, "cluster_tcp_ports": self.tcp_ports, "cluster_udp_ports": str(state["udp_port"]),
            # Each node's connection comes from add_host, as scripts/cluster.ts hands it over.
            "cluster_ssh": {role: {"cluster_ssh_marker": role} for role in NAMES},
            "cluster_probe_token": "test-token",
            # The custom certificate is not installed, so the node's own is the one that is served.
            "cluster_cert_files": [str(self.root / "pveproxy-ssl.pem"), str(self.root / "served.pem")],
            # As scripts/cluster.ts hands them over: data that Ansible never reads as a template.
            "cluster_first_root_password": {"__ansible_unsafe": PASSWORD}, "cluster_pbs_password": {"__ansible_unsafe": PBS_PASSWORD},
            "ssh_public_keys": [{"__ansible_unsafe": OPERATOR_KEY}],
            "cluster_reservations": {FIRST: {"macs": ["aa:bb:cc:00:00:01"]}, NEW: {"macs": ["aa:bb:cc:00:00:02"]}},
            "cluster_qdevice_host": PBS, "cluster_qdevice_port": self.vote_port, "cluster_pbs_login": self.machine("pbs"),
            "cluster_pbs_host_key": KEYS["pbs"], "cluster_first_host_key": KEYS["first"], "cluster_new_host_key": KEYS["new"],
            "cluster_sshd": "sshd", "cluster_pbs_authorized_keys": str(self.root / "pbs" / "authorized_keys"),
            "cluster_authorized_keys_file": str(self.root / "authorized_keys"), "cluster_nodes_dir": str(self.root / "nodes"),
            "cluster_ssh_config_dir": str(self.root / "ssh_config.d"), "cluster_member_ssh": str(self.root / "first" / "bin" / "ssh"),
            "cluster_wait_retries": 8, "cluster_wait_delay": 0, "cluster_command_timeout": 20,
        }
        variables.update(extra)
        (self.root / "authorized_keys").touch()
        result = self.play("cluster.yml", {role: self.machine(role) for role in ("first", "new")}, variables, "run-%d" % (state["run"]))
        if mode == "join" and revoke:
            taken = self.play("cluster-revoke.yml", {"pbs": self.machine("pbs")}, {"cluster_pbs_authorized_keys": variables["cluster_pbs_authorized_keys"]}, "revoke-%d" % state["run"])
            # A key that is not shown to be gone fails the join too, as scripts/cluster.ts has it.
            result = subprocess.CompletedProcess(result.args, result.returncode or taken.returncode, result.stdout + taken.stdout, "")
        # A fault still waiting names a write the run never reached, so nothing was lost.
        lost = how if did and self.state["fault"] is None else None
        self.runs.append({"run": state["run"], "lost": lost, "success": result.returncode == 0, "output": result.stdout, "after": self.after()})
        return result

    def after(self):
        """What is left when a run and its revoke have ended, for tests/join_order_spec.py."""
        state = self.state
        cluster = state["cluster"]
        wanted = [entry for entry in self.own if entry["storage"] not in [shared["storage"] for shared in self.shared]]
        shown = {entry["storage"]: entry for entry in state["nodes"]["first"]["storages"]} if cluster and "new" in cluster["members"] else {}
        return {
            "joined": [role for role in NAMES if (self.root / role / "corosync.conf").exists()],
            "votes": len(cluster["members"]) + bool(cluster["device"] and all(node["daemon"] for node in state["nodes"].values())) if cluster else 0,
            "storages_missing": [entry["storage"] for entry in wanted if dict(entry, nodes=NAMES["new"]) != shown.get(entry["storage"])],
            "setup_keys": len(self.grant_lines),
            "ssh_drop_ins": sorted(path.name for path in (self.root / "ssh_config.d").iterdir()),
            "ha_calls": [call for call in state["calls"] if call[1] == "ha-manager"],
        }

    # What README.md, "Going back", has the operator do -----------------------------------------

    def take_the_new_node_off_pve_next(self):
        """pvecm expected 1 and pvecm delnode, for a node that was added and never joined."""
        with locked_state(self.root) as state:
            state["cluster"].update(members=["first"], version=state["cluster"]["version"] + 1)
            Machine(self.root, "first", state).write_corosync("first")

    def remove_the_third_vote(self):
        """pvecm qdevice remove."""
        with locked_state(self.root) as state:
            state["cluster"].update(device=None, version=state["cluster"]["version"] + 1)
            for node in state["nodes"].values():
                node.update(daemon=False)
            for role in NAMES:
                (self.root / role / "certificates").rmdir()
            Machine(self.root, "first", state).write_corosync("first", "new")


if __name__ == "__main__":
    main()
