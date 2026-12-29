"""Runs cluster.yml with ansible-playbook against stand-in Proxmox commands.

Intent (the captain's words, HOO-529 part form-cluster, first stage): `pve:cluster-check` is read-only and
refuses unless the nodes can form the cluster; it changes nothing on either node. The join and the third vote
are a later stage.

Both nodes are local directories with their own stand-in pvecm, pvesh, qm, pct and the rest, chosen by
each host's `cluster_environment`; the API of pve-next is a local HTTPS server. Needs
`ansible-playbook` and `openssl` (skipped without `openssl`).
"""

import concurrent.futures
import json
import os
import pathlib
import socket
import subprocess
import sys
import unittest

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))

from fake_proxmox import ANSIBLE, DEPLOY, FIRST, KEYS, NEW, OPENSSL, World, locked_state, Machine  # noqa: E402
import leftovers  # noqa: E402
from needs_ansible import needs_ansible  # noqa: E402
from reach_order_spec import order_violations  # noqa: E402

leftovers.begin()


@needs_ansible
@unittest.skipUnless(OPENSSL, "openssl is not installed")
class ClusterPlaybookTests(unittest.TestCase):
    def setUp(self):
        self.world = World()
        self.addCleanup(self.world.close)
        self.root = self.world.root
        self.tcp_ports = self.world.tcp_ports
        self.udp_port = self.world.state["udp_port"]
        closed = socket.create_server(("127.0.0.1", 0))
        self.closed_port = closed.getsockname()[1]
        closed.close()

    def run_play(self, **extra):
        return self.world.run("check", **extra)

    def calls(self, role):
        return self.world.calls(role)

    # Every command the check may run on a node. Anything else, a write included, is a call the check must not make.
    READ_ONLY_CALLS = {
        ("pveversion",), ("hostname", "-s"), ("qm", "list"), ("pct", "list"), ("lvs",), ("ip",),
        ("ss", "-H", "-lunp"), ("corosync-cfgtool", "-n"), ("corosync-cmapctl", "runtime.config.totem.interface."),
    }

    def node_files(self, role):
        """Every file a node holds, except the stand-in commands."""
        node_dir = self.root / role
        return {
            str(path.relative_to(node_dir)): path.read_bytes()
            for path in sorted(node_dir.rglob("*"))
            if path.is_file() and "bin" not in path.relative_to(node_dir).parts
        }

    # The one ssh invocation the check may make on a node: the key exchange with the PBS VM, typed out from the
    # contract (README, "Checking the cluster"), not built by the play's own template.
    PBS_SSH = [
        "ssh", "-F", "/dev/null", "-p", "22", "-o", "BatchMode=yes", "-o", "ConnectTimeout=5", "-o", "StrictHostKeyChecking=yes",
        "-o", "UserKnownHostsFile=/dev/null", "-o", "GlobalKnownHostsFile=/dev/null", "-o", "VerifyHostKeyDNS=no",
        "-o", "HostKeyAlgorithms=ssh-ed25519", "-o", "KnownHostsCommand=/bin/echo %H ssh-ed25519 " + KEYS["pbs"].split()[1],
        "-o", "PreferredAuthentications=none", "-o", "PubkeyAuthentication=no", "-o", "IdentityAgent=none", "-o", "LogLevel=DEBUG1",
        "root@192.0.2.50", "true",
    ]

    def assert_changed_nothing(self, role, files_before):
        """What the stubs and the node's files show: only read-only commands ran, ssh only as PBS_SSH, and no file differs.

        A change the stubs do not see, such as a write by a command the play runs outside them, is not covered.
        """
        for call in self.calls(role):
            command = tuple(call[:3] if call[0] in ("ss", "corosync-cfgtool", "corosync-cmapctl") else call[:2] if call[0] in ("qm", "pct", "hostname") else call[:1])
            allowed = command in self.READ_ONLY_CALLS or call[0] in ("pvesh", "pvecm") and call[1:2] in (["get"], ["status"]) or call == self.PBS_SSH
            self.assertTrue(allowed, f"{role} ran {call}")
        self.assertEqual(self.node_files(role), files_before[role])

    # check ---------------------------------------------------------------------------------

    def test_the_check_passes_for_two_empty_nodes_prints_both_versions_and_changes_nothing(self):
        before = {role: self.node_files(role) for role in ("first", "new")}
        result = self.run_play()
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertIn("pve-next: pve-manager 9.3.1", result.stdout)
        self.assertIn("new node (pve-second): pve-manager 9.3.1", result.stdout)
        self.assertIn("pve-next is standalone", result.stdout)
        for role in ("first", "new"):
            self.assert_changed_nothing(role, before)
        # The stand-ins keep every write they are asked for, on the PBS VM's root key file too.
        self.assertEqual((self.world.trace, self.world.grant_lines), ([], []))
        self.assertEqual(self.calls("pbs"), [["systemctl", "is-active", "corosync-qnetd"], ["sshd", "-T", "-C", "user=root,host=192.0.2.5,addr=192.0.2.5"]])

    def test_the_check_refuses_a_new_node_with_a_guest(self):
        self.world.answer("new", "qm list", {"stdout": "VMID NAME STATUS\n       120 k8s-main             running    16384             128.00 4242\n"})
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


    # HOO-612 findings udp-cluster-host-exemption and scenario-coverage: the nodes are already one cluster whose
    # corosync holds the probed UDP port, so the port is excused only by the evidence of the play's real reads.
    def two_node_cluster(self, mcastport, held_on=NEW, link_up=True, holder="corosync", running=None, answers=True):
        """`mcastport` is what corosync.conf says; `running` (default the same) is what the daemon runs; `answers` False is a daemon that does not answer."""
        running = mcastport if running is None else running
        self.world.change(cluster={"name": "home", "version": 2, "members": ["first", "new"], "device": None}, udp_port=mcastport)
        with locked_state(self.root) as state:
            Machine(self.root, "first", state).write_corosync("first", "new")
        for role, local, peer in (("first", FIRST, NEW), ("new", NEW, FIRST)):
            self.world.answer(role, "ss", {"stdout": f'UNCONN 0 0 {held_on if role == "new" else local}:{self.udp_port} 0.0.0.0:* users:(("{holder}",pid=811,fd=21))\n'})
            self.world.answer(role, "corosync-cmapctl", {"stdout": f"runtime.config.totem.interface.0.mcastport (u16) = {running}\n"} if answers else {"rc": 1})
            self.world.answer(role, "corosync-cfgtool", {"stdout": f"nodeid: 1 reachable\n   LINK: 0 udp ({local}->{peer}) enabled {'connected' if link_up else 'disconnected'} mtu: 1397\n"})
        self.taken = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        self.taken.bind(("127.0.0.1", self.udp_port))
        self.addCleanup(self.taken.close)

    def test_a_port_corosync_holds_on_the_receiver_is_excused_when_its_link_on_that_port_is_connected(self):
        self.two_node_cluster(self.udp_port)
        result = self.run_play(cluster_udp_ports=str(self.udp_port))
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertIn("is held by corosync and was not probed", result.stdout)

    def test_a_busy_port_is_refused_when_what_holds_it_is_not_corosync_or_its_link_is_down(self):
        for label, arguments in (("another process", {"holder": "nc"}), ("a disconnected link", {"link_up": False}), ("a socket on another address", {"held_on": "198.51.100.9"})):
            with self.subTest(label):
                self.two_node_cluster(self.udp_port, **arguments)
                result = self.run_play(cluster_udp_ports=str(self.udp_port))
                self.assertNotEqual(result.returncode, 0, label)
                self.assertIn("does not reach from first to new", result.stdout, label)
                self.taken.close()

    def test_a_corosync_that_places_its_link_on_another_port_than_the_busy_one_does_not_excuse_it(self):
        self.two_node_cluster(self.udp_port + 1)
        result = self.run_play(cluster_udp_ports=str(self.udp_port))
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("does not reach from first to new", result.stdout)
        self.assertIn(f"UDP {self.udp_port + 1}, which the check does not probe", result.stdout)

    # HOO-612 finding udp-cluster-host-exemption: the file is only what the next start reads.
    def test_a_busy_port_is_not_excused_by_a_file_the_running_corosync_does_not_follow(self):
        for label, arguments, shown in (
            ("a file naming the busy port while the daemon runs another", {"running": self.udp_port + 1}, f"the running corosync uses link 0 on UDP {self.udp_port + 1}"),
            ("a daemon that does not answer", {"answers": False}, "did not report the UDP ports"),
        ):
            with self.subTest(label):
                self.two_node_cluster(self.udp_port, **arguments)
                result = self.run_play(cluster_udp_ports=str(self.udp_port))
                self.assertNotEqual(result.returncode, 0, label)
                self.assertNotIn("is held by corosync and was not probed", result.stdout, label)
                self.assertIn(shown, result.stdout, label)
                self.taken.close()

    # Review findings, each with its own scenario ----------------------------------------------

    def test_a_peer_that_does_not_present_pve_nexts_certificate_never_receives_the_password(self):
        other = self.root / "other.pem"
        subprocess.run(
            [OPENSSL, "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-subj", "/CN=elsewhere", "-days", "2",
             "-keyout", str(self.root / "other-key.pem"), "-out", str(other)],
            check=True, capture_output=True,
        )
        self.world.api.certificate, self.world.api.key = other, self.root / "other-key.pem"
        result = self.run_play()
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("did not present pve-next's certificate", result.stdout)
        self.assertEqual(self.world.api.logins, [])

    def test_a_connection_that_reaches_the_other_node_stops_the_check_before_anything_is_trusted(self):
        # Review finding: a delegated task kept the source host's ssh master, so a command could answer from the wrong node.
        self.world.answer("new", "hostname -s", {"stdout": "pve-second\n"}, {"stdout": "pve-next\n"})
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
        inventory = self.root / "reach-inventory.json"
        inventory.write_text(json.dumps({"all": {"hosts": {
            "first": {"ansible_connection": "local", "ansible_python_interpreter": sys.executable,
                      "cluster_environment": self.world.machine("first")["cluster_environment"]},
            "sender": {"ansible_connection": "ssh", "ansible_host": "127.0.0.1", "ansible_port": self.closed_port,
                       "ansible_ssh_common_args": "-o BatchMode=yes -o ConnectTimeout=3 -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null"},
        }}}))
        (self.root / "reach.yml").write_text(
            "- hosts: first\n  gather_facts: false\n  vars:\n    direction: {from: %s, to: %s}" % (("sender", "first") if lost == "sender" else ("first", "sender")) + "\n"
            f"  tasks:\n    - ansible.builtin.include_tasks: {DEPLOY / 'tasks' / 'cluster-reach.yml'}\n"
        )
        (self.root / "reach-vars.json").write_text(json.dumps({
            "cluster_helper_python": sys.executable, "cluster_udp_ports": str(self.udp_port), "cluster_udp_listen_seconds": 15, "cluster_probe_token": "t",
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

    # HOO-612 findings async-cleanup-before-exit, preflight-order-spec and async-unknown-completion. The receiver is a
    # connection plugin that stands for a machine that can be lost. LOSE_MODE says how, LOSE_AT at which of the commands
    # the play sends it (counting from 1 the commands that run a module, not the ones that prepare or remove its folder):
    #   lost_from        the request never arrives, from LOSE_AT on;
    #   reply_lost_from  the command runs and its reply is lost, from LOSE_AT on;
    #   request_lost_once / reply_lost_once  the same for LOSE_AT alone, the receiver answering again after it;
    #   request_lost_twice / reply_lost_twice  the same for LOSE_AT and the command after it, so the poll that waits for the
    #                    listener's end is lost too while the receiver comes back for the cleanup;
    #   vanish           the receiver loses its job files before LOSE_AT (a reboot), and answers.
    # It logs each command that runs a module on the receiver, with the job files around it, as the events of
    # tests/reach_order_spec.py; a job counts as finished when its file no longer says started. The `.tmp` file the async wrapper renames over a job file is not a job: counting it made a rename look like a removal.
    LOSSY_PLUGIN = (
        "import json, os, pathlib\n"
        "from ansible.errors import AnsibleConnectionFailure\n"
        "from ansible.plugins.connection.local import Connection as Local, DOCUMENTATION\n"
        "def jobs():\n"
        "    found = {}\n"
        "    for path in pathlib.Path(os.environ['LOSE_ASYNC']).glob('*'):\n"
        "        if path.name.endswith('.tmp'):\n"
        "            continue\n"
        "        try:\n"
        "            found[path.name] = 'started' not in json.loads(path.read_text())\n"
        "        except (ValueError, OSError):\n"
        "            found[path.name] = False\n"
        "    return found\n"
        "class Connection(Local):\n"
        "    transport = 'lossy'\n"
        "    def exec_command(self, cmd, in_data=None, sudoable=True):\n"
        "        if 'LOSE_RECEIVER=1' in cmd:\n"
        "            raise AnsibleConnectionFailure('receiver lost')\n"
        "        if 'AnsiballZ' not in cmd:\n"
        "            return super().exec_command(cmd, in_data, sudoable)\n"
        "        counter = pathlib.Path(os.environ['LOSE_COUNTER'])\n"
        "        seen = int(counter.read_text() or 0) + 1 if counter.exists() else 1\n"
        "        counter.write_text(str(seen))\n"
        "        mode, at = os.environ['LOSE_MODE'], int(os.environ['LOSE_AT'])\n"
        "        if mode == 'vanish' and seen == at:\n"
        "            for path in pathlib.Path(os.environ['LOSE_ASYNC']).glob('*'):\n"
        "                path.unlink()\n"
        "        module = (__import__('re').search(r'AnsiballZ_(\\w+)\\.py', cmd) or [None, 'other'])[1]\n"
        "        def note(lost_request, lost_reply, before, after):\n"
        "            with open(os.environ['LOSE_LOG'], 'a') as log:\n"
        "                log.write(json.dumps({'module': module, 'request_lost': lost_request, 'reply_lost': lost_reply, 'before': before, 'after': after}) + '\\n')\n"
        "        before = jobs()\n"
        "        if (mode == 'lost_from' and seen >= at) or (mode == 'request_lost_once' and seen == at) or (mode == 'request_lost_twice' and seen in (at, at + 1)):\n"
        "            note(True, False, before, before)\n"
        "            raise AnsibleConnectionFailure('receiver lost')\n"
        "        answer = super().exec_command(cmd, in_data, sudoable)\n"
        "        reply_lost = (mode == 'reply_lost_from' and seen >= at) or (mode == 'reply_lost_once' and seen == at) or (mode == 'reply_lost_twice' and seen in (at, at + 1))\n"
        "        note(False, reply_lost, before, jobs())\n"
        "        if reply_lost:\n"
        "            raise AnsibleConnectionFailure('receiver lost')\n"
        "        return answer\n"
    )

    def free_port_pair(self):
        """Two neighbouring UDP ports on 127.0.0.1 that nothing holds: the first is then taken by the test, the second stays free."""
        while True:
            probe = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
            probe.bind(("127.0.0.1", 0))
            first = probe.getsockname()[1]
            probe.close()
            if first >= 65535:
                continue
            neighbour = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
            try:
                neighbour.bind(("127.0.0.1", first + 1))
            except OSError:
                continue
            finally:
                neighbour.close()
            return first

    @property
    def busy_port(self):
        if not hasattr(self, "taken"):
            self.taken = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
            self.taken.bind(("127.0.0.1", self.free_port_pair()))
            self.addCleanup(self.taken.close)
        return self.taken.getsockname()[1]

    def run_reach_with_a_lossy_receiver(self, mode="lost_from", at=10**9, marked=False, case="lossy"):
        """cluster-reach.yml from pve-next to a receiver that is lost as `mode` says, in its own folder `case`.

        Returns (run, commands the receiver saw, job files left on it, the events of reach_order_spec).
        """
        work = self.root / case
        work.mkdir(exist_ok=True)
        plugins = work / "connection_plugins"
        plugins.mkdir(exist_ok=True)
        (plugins / "lossy.py").write_text(self.LOSSY_PLUGIN)
        (work / "async").mkdir(exist_ok=True)
        if not (work / "files").exists():
            (work / "files").symlink_to(DEPLOY / "files")
        environment = self.world.machine("first")["cluster_environment"]
        inventory = work / "inventory.json"
        inventory.write_text(json.dumps({"all": {"hosts": {
            "first": {"ansible_connection": "local", "ansible_python_interpreter": sys.executable, "cluster_environment": environment},
            "receiver": {"ansible_connection": "lossy", "ansible_python_interpreter": sys.executable,
                         "cluster_environment": dict(environment, LOSE_RECEIVER="1") if marked else environment},
        }}}))
        (work / "reach.yml").write_text(
            "- hosts: first\n  gather_facts: false\n  vars:\n    direction: {from: first, to: receiver}\n"
            f"  tasks:\n    - ansible.builtin.include_tasks: {DEPLOY / 'tasks' / 'cluster-reach.yml'}\n"
        )
        # One port is held by another process, so the play asks which one; the other is free, and the helper
        # of the sender sends nothing, so the listener runs for its whole window while the receiver is lost.
        helper = work / "silent-sender"
        helper.write_text(f'#!/bin/sh\n[ "$3" = send ] && exit 0\nexec {sys.executable} "$@"\n')
        helper.chmod(0o755)
        (work / "reach-vars.json").write_text(json.dumps({
            "cluster_helper_python": str(helper), "cluster_udp_ports": f"{self.busy_port}-{self.busy_port + 1}", "cluster_udp_listen_seconds": 4, "cluster_probe_token": "t",
            "cluster_tcp_ports": self.tcp_ports, "cluster_first_host": "first", "cluster_new_host": "receiver",
            "cluster_first_reach": "127.0.0.1", "cluster_new_reach": "127.0.0.1", "cluster_first_address": "192.0.2.5", "cluster_new_address": "192.0.2.6",
        }))
        counter, log = work / "receiver-commands", work / "removals.jsonl"
        env = dict(os.environ, ANSIBLE_HOME=str(work / "home"), ANSIBLE_LOCAL_TEMP=str(work / "tmp"), ANSIBLE_NOCOLOR="1",
                   ANSIBLE_LOCALHOST_WARNING="False", ANSIBLE_INVENTORY_UNPARSED_WARNING="False",
                   ANSIBLE_CONNECTION_PLUGINS=str(plugins), ANSIBLE_FILTER_PLUGINS=str(DEPLOY / "filter_plugins"), ANSIBLE_ASYNC_DIR=str(work / "async"),
                   LOSE_MODE=mode, LOSE_AT=str(at), LOSE_COUNTER=str(counter), LOSE_ASYNC=str(work / "async"), LOSE_LOG=str(log))
        # The receiver's UDP port is taken by another socket, so the play asks which process holds it.
        result = subprocess.run([ANSIBLE, "-i", str(inventory), "-e", f"@{work / 'reach-vars.json'}", str(work / "reach.yml")],
                                env=env, capture_output=True, text=True, cwd=str(work), stdin=subprocess.DEVNULL)
        events = [json.loads(line) for line in log.read_text().splitlines()] if log.exists() else []
        return result, int(counter.read_text()) if counter.exists() else 0, sorted(path.name for path in (work / "async").glob("*")), events

    def test_a_receiver_lost_after_its_listener_returned_a_job_id_is_named_and_leaves_no_job_file(self):
        result, _, left, _ = self.run_reach_with_a_lossy_receiver(marked=True)
        self.assertNotEqual(result.returncode, 0, result.stdout)
        self.assertIn("receiver could not be reached while the ports from first to receiver were probed", result.stdout)
        self.assertEqual(left, [])

    # HOO-612 findings preflight-order-spec, async-unknown-completion, async-operator-cleanup-order. The order of the
    # listener's launch, completion, removal, a lost reply and a reconnect is written in tests/reach_order_spec.py
    # (rules 1-6) and exercised by tests/test_reach_order_spec.py on hand-made traces. Here the method is a bounded
    # replay of the real play: each of the commands a complete probe sends the receiver is lost in each of the
    # SPEC_MODES (a request, a reply, once, twice in a row, from then on, or the receiver's job files vanish), and
    # the spec judges every replay's trace and outcome. Rule 7: the play fails with a reason it names and never
    # with a templating or decoding error. Not reached: a receiver that answers wrongly instead of being lost;
    # two faults apart from each other; faults on the sender.
    SPEC_MODES = ("lost_from", "reply_lost_from", "request_lost_once", "reply_lost_once", "request_lost_twice", "reply_lost_twice", "vanish")
    UNNAMED_FAILURES = ("The task includes an option with an undefined variable", "Expecting value", "has no attribute", "templating error", "Unable to look up")

    def check_reach_order_spec(self, mode, at, case):
        result, _, left, events = self.run_reach_with_a_lossy_receiver(mode=mode, at=at, case=case)
        out = result.stdout
        where = f"[bounded replay of the real play, {mode} at command {at}] {out}"
        outcome = {"success": result.returncode == 0, "left": left, "output": out}
        self.assertEqual(order_violations(events, outcome), [], "[written order spec] " + where)
        if result.returncode != 0:
            for phrase in self.UNNAMED_FAILURES:
                self.assertNotIn(phrase, out, "rule 7: " + where)
            if left:
                self.assertTrue(f"job file {left[0]} may still be on" in out or "the job's name is unknown" in out, "rule 7: " + where)

    def test_whatever_command_the_receiver_is_lost_at_the_listener_is_never_left_unreported(self):
        complete, commands, left, events = self.run_reach_with_a_lossy_receiver(case="complete")
        self.assertEqual(complete.returncode, 0, complete.stdout)
        self.assertEqual(order_violations(events, {"success": True, "left": left, "output": complete.stdout}), [], "[written order spec] a complete probe")
        self.assertEqual("async_status" in {event["module"] for event in events}, True, events)
        self.assertGreaterEqual(commands, 8, "the probe sent the receiver too few commands for the bound to mean anything")
        cases = [(mode, at) for mode in self.SPEC_MODES for at in range(1, commands + 1)]
        with concurrent.futures.ThreadPoolExecutor(max_workers=8) as pool:
            runs = [(mode, at, pool.submit(self.check_reach_order_spec, mode, at, f"{mode}-{at}")) for mode, at in cases]
        for mode, at, run in runs:
            with self.subTest(mode=mode, lost_at_command=at):
                run.result()

    # Review finding async-cleanup: a receiver lost while its listener is started leaves a job whose name may be
    # unknown, so the failure names the token and the directory to look in instead of leaving it unnamed.
    def test_a_receiver_lost_as_its_listener_starts_is_named_with_the_token_and_where_to_look(self):
        result = self.run_reach_with_a_lost_node("receiver")
        self.assertNotEqual(result.returncode, 0, result.stdout)
        self.assertIn("sender was lost while the UDP listener was started, so the job's name is unknown", result.stdout)
        self.assertIn("the token t", result.stdout)
        self.assertIn(".ansible_async", result.stdout)

    # HOO-612 choice "Pin three verified keys": the PBS VM is trusted under the one key saved for it, from both nodes.
    def test_a_node_whose_key_exchange_with_the_pbs_vm_fails_the_pinned_key_refuses_the_cluster(self):
        self.world.answer("new", "ssh", {"stderr": "Host key verification failed.\n", "rc": 255})
        result = self.run_play()
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("could not complete an SSH key exchange with the PBS VM", result.stdout)

    def test_a_node_that_cannot_reach_the_pbs_vm_refuses_the_cluster(self):
        self.world.answer("first", "ssh", {"stderr": "ssh: connect to host 192.0.2.50 port 22: Connection timed out\n", "rc": 255})
        result = self.run_play()
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("could not complete an SSH key exchange with the PBS VM", result.stdout)

    # HOO-612 finding pbs-preflight-authentication: a refusal without the key exchange is not an exchange.
    def test_a_permission_denied_that_came_before_any_key_exchange_does_not_verify_the_pbs_vm(self):
        self.world.answer("first", "ssh", {"stderr": "root@192.0.2.50: Permission denied (publickey,password).\n", "rc": 255})
        result = self.run_play()
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("could not complete an SSH key exchange with the PBS VM", result.stdout)

    def test_a_blank_pbs_address_stops_the_check_before_anything_is_read_from_the_witness(self):
        result = self.run_play(cluster_qdevice_host=" ")
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("its address (pbs/ip) or its verified host key (pbs/ssh-host-key) is empty", result.stdout)

    def test_a_pve_next_that_reports_another_name_than_its_item_never_gets_the_password(self):
        result = self.run_play(cluster_first_name="pve-elsewhere")
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("reports the name", result.stdout)
        self.assertEqual(self.world.api.logins, [])


if __name__ == "__main__":
    unittest.main()
