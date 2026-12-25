"""The three programs the join runs on a node, each as the play runs it: `python3 -c <text>` with its settings.

files/pve-cluster-qdevice.py runs against real sshd processes, one on a port of its own for the PBS VM and for
each of the two nodes, each reached by its own address, so a machine under another key is refused by OpenSSH
itself. pvecm is a stand-in that writes down what it was asked and what it met. Needs sshd, ssh and ssh-keygen (that part is skipped without them).
"""

import getpass
import json
import os
import pathlib
import shutil
import signal
import socket
import sqlite3
import subprocess
import sys
import tempfile
import time
import unittest

import leftovers

leftovers.begin()

FILES = pathlib.Path(__file__).resolve().parent.parent / "src" / "deploy" / "files"
SSHD = "/usr/sbin/sshd"
SSH = shutil.which("ssh")
KEYGEN = shutil.which("ssh-keygen")
PASSWORD = "root pa$$word 'q\""


class HelperTests(unittest.TestCase):
    def setUp(self):
        self.root = pathlib.Path(tempfile.mkdtemp(prefix="ch-"))
        self.addCleanup(shutil.rmtree, self.root, True)
        (self.root / "bin").mkdir()
        self.env = dict(os.environ, PATH="%s:%s" % (self.root / "bin", os.environ["PATH"]))

    def program(self, name, text):
        path = self.root / "bin" / name
        path.write_text(text)
        path.chmod(0o755)
        return path

    def start(self, helper, *args):
        return subprocess.Popen(
            [sys.executable, "-c", (FILES / helper).read_text(), *args],
            env=self.env, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True,
        )

    def run_helper(self, helper, *args, settings=None):
        process = self.start(helper, *args)
        out, err = process.communicate(json.dumps(settings) if settings else "")
        return process.returncode, json.loads(out) if out else None, err


class BaselineTests(HelperTests):
    def setUp(self):
        super().setUp()
        self.live = sqlite3.connect(self.root / "config.db")
        self.addCleanup(self.live.close)
        self.live.execute("pragma journal_mode = wal")
        self.live.execute("create table tree (name text)")
        self.enter("before")
        (self.root / "etc-pve" / "priv").mkdir(parents=True)
        (self.root / "etc-pve" / "priv" / "authkey.key").write_text("a private key")
        (self.root / "etc-pve" / ".members").write_text("live state")
        self.program("pvesh", '#!/bin/sh\necho \'[{"storage": "local"}]\'\n')

    def enter(self, name):
        self.live.execute("insert into tree values (?)", (name,))
        self.live.commit()

    def save(self):
        return self.run_helper(
            "pve-cluster-baseline.py", "--dir", str(self.root / "saved"), "--database", str(self.root / "config.db"),
            "--tree", str(self.root / "etc-pve"), "--corosync", str(self.root / "corosync.conf"),
        )

    def saved_names(self):
        copy = sqlite3.connect(self.root / "saved" / "config.db")
        self.addCleanup(copy.close)
        return [name for name, in copy.execute("select name from tree")]

    def test_a_standalone_node_is_saved_whole_for_root_only_while_its_database_is_open(self):
        self.assertEqual(self.save()[:2], (0, {"baseline": "saved"}))
        self.assertEqual(self.saved_names(), ["before"])
        self.assertEqual((self.root / "saved" / "etc-pve" / "priv" / "authkey.key").read_text(), "a private key")
        self.assertEqual(json.loads((self.root / "saved" / "storage.json").read_text()), [{"storage": "local"}])
        self.assertFalse((self.root / "saved" / "etc-pve" / ".members").exists())
        self.assertEqual({path.stat().st_mode & 0o077 for path in [self.root / "saved", self.root / "saved" / "config.db", self.root / "saved" / "storage.json"]}, {0})

    def test_a_standalone_node_is_saved_again_and_a_cluster_member_keeps_its_first_copy(self):
        self.save()
        self.enter("later")
        self.save()
        self.assertEqual(self.saved_names(), ["before", "later"])
        (self.root / "corosync.conf").write_text("totem {}")
        self.enter("in the cluster")
        self.assertEqual(self.save()[1], {"baseline": "kept"})
        self.assertEqual(self.saved_names(), ["before", "later"])

    def test_a_cluster_member_without_a_copy_is_reported_and_not_saved_as_it_is_now(self):
        (self.root / "corosync.conf").write_text("totem {}")
        self.assertEqual(self.save()[1], {"baseline": "missing"})
        self.assertFalse((self.root / "saved").exists())

    def test_a_copy_that_could_not_be_completed_fails_and_leaves_the_earlier_one(self):
        self.save()
        self.enter("later")
        self.program("pvesh", "#!/bin/sh\nexit 2\n")
        self.assertNotEqual(self.save()[0], 0)
        self.assertEqual(self.saved_names(), ["before"])


class JoinHelperTests(HelperTests):
    def join(self, pvecm, timeout=20):
        self.program("pvecm", "#!/bin/sh\nprintf '%%s\\n' \"$*\" > %s/args\ncat > %s/stdin\n%s\n" % (self.root, self.root, pvecm))
        settings = {"hostname": "192.0.2.5", "fingerprint": "AA:BB", "password": PASSWORD, "link0": "192.0.2.6", "timeout": timeout}
        return self.run_helper("pve-cluster-join.py", settings=settings)[1]

    def test_the_password_reaches_pvecm_on_its_standard_input_only(self):
        self.assertEqual(self.join("echo \"successfully added node 'b' to cluster.\""), {"ok": True, "message": ""})
        self.assertEqual((self.root / "args").read_text(), "add 192.0.2.5 --fingerprint AA:BB --link0 192.0.2.6\n")
        self.assertEqual((self.root / "stdin").read_text(), PASSWORD + "\n")

    # pvecm add was seen to end with status 0 after an abort on Proxmox VE 9.3.1.
    def test_an_abort_that_ends_with_status_0_is_a_failure_and_its_message_has_no_password(self):
        said = self.join("echo 'cluster not ready - no quorum?'; echo \"got $(cat %s/stdin)\"" % self.root)
        self.assertEqual(said, {"ok": False, "message": "cluster not ready - no quorum?\ngot ***"})

    def test_a_pvecm_that_does_not_return_is_a_failure_that_says_so(self):
        self.assertEqual(self.join("exec sleep 20", timeout=1), {"ok": False, "message": "pvecm add did not return in 1 seconds."})


@unittest.skipUnless(os.path.exists(SSHD) and SSH and KEYGEN, "needs sshd, ssh and ssh-keygen")
class VoteHelperTests(HelperTests):
    # The helper knows each machine by its address alone. macOS gives loopback only 127.0.0.1, so each sshd
    # listens there on a port of its own, and the test's ssh_config sends each address to its machine's port.
    MACHINES = {"pbs": "127.0.0.4", "node-a": "127.0.0.2", "node-b": "127.0.0.3"}

    def setUp(self):
        super().setUp()
        for name in [*self.MACHINES, "other", "login"]:
            subprocess.run([KEYGEN, "-q", "-t", "ed25519", "-N", "", "-C", name, "-f", str(self.root / name)], check=True)
        self.keys = {name: " ".join((self.root / (name + ".pub")).read_text().split()[:2]) for name in [*self.MACHINES, "other"]}
        probes = [socket.create_server(("127.0.0.1", 0)) for _ in self.MACHINES]
        self.ports = {name: probe.getsockname()[1] for name, probe in zip(self.MACHINES, probes)}
        for probe in probes:
            probe.close()
        for name, port in self.ports.items():
            (self.root / (name + ".conf")).write_text(
                "Port %d\nListenAddress 127.0.0.1\nHostKey %s\nAuthorizedKeysFile %s\nPasswordAuthentication no\nUsePAM no\nStrictModes no\nPidFile none\n"
                % (port, self.root / name, self.root / "login.pub")
            )
            server = subprocess.Popen([SSHD, "-D", "-f", str(self.root / (name + ".conf")), "-E", str(self.root / (name + ".log"))])
            self.addCleanup(server.wait)
            self.addCleanup(server.terminate)
            for _ in range(100):
                try:
                    socket.create_connection(("127.0.0.1", port), timeout=0.2).close()
                    break
                except OSError:
                    time.sleep(0.05)
        (self.root / "ssh_config.d").mkdir()
        self.write_config("")
        # An sshd without root lets in only its own user, and only root may write /etc/ssh/ssh_config.d, so
        # this ssh reads a configuration of the test's own and logs in as the user who runs it.
        self.ssh = self.program(
            "ssh",
            "#!%s\nimport os, sys\nuser = %r\nargv = [word.replace('-lroot', '-l' + user).replace('root@', user + '@') for word in sys.argv[1:]]\nos.execv(%r, ['ssh', '-F', %r] + argv)\n"
            % (sys.executable, getpass.getuser(), SSH, str(self.root / "ssh_config")),
        )
        self.program("pvecm", "#!/bin/sh\necho \"$*\" >> %s/pvecm-ran\ncat %s/ssh_config.d/*.conf > %s/drop-in\n[ -x %s/pvecm-does ] && exec %s/pvecm-does\nexit 0\n" % ((self.root,) * 5))
        for name in ("node-a", "node-b"):
            self.record(name, self.keys[name])

    def write_config(self, first):
        routes = "".join("Host %s\n    HostName 127.0.0.1\n    Port %d\n" % (self.MACHINES[name], port) for name, port in self.ports.items())
        (self.root / "ssh_config").write_text("%sInclude %s/ssh_config.d/*.conf\n%sHost *\nIdentityFile %s\nIdentityAgent none\n" % (first, self.root, routes, self.root / "login"))

    def record(self, name, *keys):
        (self.root / "nodes" / name).mkdir(parents=True, exist_ok=True)
        (self.root / "nodes" / name / "ssh_known_hosts").write_text("".join("%s %s\n" % (name, key) for key in keys))

    def settings(self, timeout=20, **saved):
        keys = dict(self.keys, **{name.replace("_", "-"): key for name, key in saved.items()})
        return {
            "witness": {"address": self.MACHINES["pbs"], "key": keys["pbs"]},
            "members": [{"name": name, "address": self.MACHINES[name], "key": keys[name]} for name in ("node-a", "node-b")],
            "config_dir": str(self.root / "ssh_config.d"), "nodes_dir": str(self.root / "nodes"), "member_ssh": str(self.ssh), "timeout": timeout,
        }

    def setup_vote(self, **settings):
        return self.run_helper("pve-cluster-qdevice.py", settings=self.settings(**settings))[1]

    def assert_never_set_up(self):
        self.assertFalse((self.root / "pvecm-ran").exists(), "pvecm was started")
        self.assertEqual(list((self.root / "ssh_config.d").iterdir()), [])

    def test_the_setup_runs_once_with_all_three_machines_held_to_their_saved_keys_and_leaves_no_setting(self):
        self.assertEqual(self.setup_vote(), {"ok": True, "message": ""})
        self.assertEqual((self.root / "pvecm-ran").read_text(), "qdevice setup 127.0.0.4\n")
        met = (self.root / "drop-in").read_text()
        for name, address in self.MACHINES.items():
            self.assertIn("Host %s\n" % address, met)
            self.assertIn("KnownHostsCommand /bin/echo %%H %s\n" % self.keys[name], met)
        self.assertEqual(list((self.root / "ssh_config.d").iterdir()), [])

    # The wrong destination is refused by OpenSSH itself, before pvecm is started.
    def test_a_machine_that_answers_with_another_key_than_the_saved_one_stops_the_setup(self):
        for name in self.MACHINES:
            with self.subTest(name):
                if name != "pbs":
                    self.record(name)
                said = self.setup_vote(**{name.replace("-", "_"): self.keys["other"]})
                self.assertFalse(said["ok"])
                self.assertIn("root's login from this node to %s failed" % self.MACHINES[name], said["message"])
                self.assertIn("Host key verification failed", said["message"])
                self.assert_never_set_up()
                if name != "pbs":
                    self.record(name, self.keys[name])

    def test_a_recorded_key_of_a_member_that_is_not_the_saved_one_stops_the_setup(self):
        self.record("node-b", self.keys["node-b"], self.keys["other"])
        self.assertIn("records another ssh-ed25519 host key for node-b", self.setup_vote()["message"])
        self.assert_never_set_up()

    def test_a_setting_of_the_node_that_outranks_the_saved_keys_stops_the_setup(self):
        for setting in ("StrictHostKeyChecking no", "KnownHostsCommand /bin/true", "GlobalKnownHostsFile %s" % (self.root / "elsewhere"), "ControlPath %s" % (self.root / "shared")):
            with self.subTest(setting):
                self.write_config(setting + "\n")
                self.assertIn("does not follow the saved host key", self.setup_vote()["message"])
                self.assert_never_set_up()

    def test_a_setup_that_fails_or_does_not_return_is_reported_and_leaves_no_setting(self):
        for does, timeout, shown in (("echo 'QDevice already configured!' >&2; exit 255", 20, "failed with status 255: QDevice already configured!"), ("exec sleep 20", 1, "timed out after 1 seconds")):
            with self.subTest(does):
                self.program("../pvecm-does", "#!/bin/sh\n%s\n" % does)
                said = self.setup_vote(timeout=timeout)
                self.assertEqual((said["ok"], shown in said["message"]), (False, True), said)
                self.assertEqual(list((self.root / "ssh_config.d").iterdir()), [])

    def test_a_setup_whose_connection_ends_takes_its_setting_away(self):
        self.program("../pvecm-does", "#!/bin/sh\nexec sleep 20\n")
        process = self.start("pve-cluster-qdevice.py")
        process.stdin.write(json.dumps(self.settings()))
        process.stdin.close()
        for _ in range(200):
            if (self.root / "pvecm-ran").exists():
                break
            time.sleep(0.05)
        process.send_signal(signal.SIGHUP)
        process.wait(timeout=10)
        process.stdout.close()
        process.stderr.close()
        self.assertEqual(list((self.root / "ssh_config.d").iterdir()), [])


if __name__ == "__main__":
    unittest.main()
