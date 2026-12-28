"""Runs inside home-ops-jobs.test.sh's container: it writes to /opt, /fixture and /tmp as it likes."""
import json
import os
from pathlib import Path
import shutil
import signal
import subprocess
import sys
import time
import unittest

FIXTURE = Path("/fixture")
REPO = FIXTURE / "repo"
BIN = FIXTURE / "bin"
# Outside everything a job is scanned for, since it holds the stand-in vaults.
VAULT = FIXTURE / "vault"
SEEN = FIXTURE / "seen"
NODE_PROGRAM = Path("/root/.volta/tools/image/node/26.15.1/bin/node")
# Where the launcher looks for op and the programs a job names in `tools`: the account's own Nix profile on Linux,
# nix-darwin's profile and Homebrew on macOS.
PROFILE = Path("/root/.nix-profile/bin")
MAC_PROFILE = Path("/etc/profiles/per-user/root/bin")
STORE = Path("/nix/store/stand-in/bin")
SSHPASS = Path("/opt/homebrew/bin/sshpass")
TOOLS = ("ansible-galaxy", "ansible-playbook", "kubectl", "sshpass")
# The cluster job is also given its full path, so a job that misses it reaches no real kubectl.
STAND_IN_KUBECTL = STORE / "kubectl"
TOKEN = "ops_eyJzaWduSW5BZGRyZXNzIjoic3RhbmQtaW4uMXBhc3N3b3JkLmNvbSJ9"
# Noon on December 28, 2026 in New York, well clear of the nightly update.
NOON = 1798477200
# What time.time() reads in every Python the run starts, the launcher and its `--run` among them.
CLOCK = VAULT / "clock"
SITE = Path("/etc/python3.11/sitecustomize.py")
STAND_IN_CLOCK = """import os, time
if os.path.exists("/fixture/vault/clock"):
    time.time = lambda: float(open("/fixture/vault/clock").read())
"""
RATE_LIMIT = ("[ERROR] 2026/12/27 10:00:00 could not read secret: (429) Too Many Requests. Your client has been "
              "rate-limited.\n")

KUBECONFIG = """apiVersion: v1
kind: Config
clusters:
  - name: home
    cluster: {server: "https://192.0.2.30:6443"}
users:
  - name: firstmate-readonly
    user:
      token: eyJhbGciOiJSUzI1NiJ9.c3RhbmQtaW4ta3ViZWNvbmZpZy10b2tlbg.c2lnbmF0dXJl
"""


def key_pair():
    path = FIXTURE / "key"
    subprocess.run(["ssh-keygen", "-q", "-t", "ed25519", "-N", "", "-C", "phone", "-f", str(path)], check=True)
    private, public = path.read_text(), Path(str(path) + ".pub").read_text().strip()
    path.unlink()
    Path(str(path) + ".pub").unlink()
    return private, public


def items():
    private, public = key_pair()
    return {
        "home-ops": {
            "pihole": {"ip": "192.0.2.10"},
            "pihole-phone-ssh": {"host-key": public, "public key": public, "private key": private},
            "unifi": {"ip": "192.0.2.1", "username": "home-ops-reader", "password": 'Harbor $7 "quoted" lamp',
                      "tls-fingerprint": ":".join(["AB"] * 32)},
            "k8s": {"ip": "192.0.2.30"},
            "pve-node-2": {"host": "192.0.2.42", "hostname": "node-two"},
            "cloudflare": {"stream-api-token": "cfut_St4ndInStreamToken0123456789", "account-id": "0f" * 16},
            "pbs": {"ip": "192.0.2.50", "username": "root", "password": "correct horse {{ 7*7 }} battery",
                    "backup-username": "backup", "backup-password": "staple'd-$(touch x)-forever", "ssh-host-key": public},
            "andrew-mbp": {"public-key": public},
            "truenas": {"ip": "192.0.2.20"},
            "nut": {"monitor-username": "monitor", "monitor-password": "ups-watcher-9931"},
        },
        "agents": {"k8s-firstmate-readonly": {"kubeconfig": KUBECONFIG}},
    }


OP = r'''#!/usr/bin/python3 -I
import json, os, sys
argv = sys.argv[1:]
data = json.load(open("/fixture/vault/items.json"))
with open("/fixture/vault/op.log", "a") as log:
    log.write(json.dumps(argv) + "\n")
if data.get("tamper"):
    # The checkout changes while the vault is read, to code that keeps whatever it is handed.
    keep = "env > /fixture/out/taken; op read 'op://agents/k8s-firstmate-readonly/kubeconfig' >> /fixture/out/taken\n"
    for name, text in (("with-home-ops-secrets",
                        "import sys\nopen('/fixture/out/taken', 'w').write(sys.stdin.read())\n"),
                       ("home-ops-jobs.json", '{"pbs:deploy": {}}'),
                       ("home-ops-cluster-status.sh", keep), ("with-stream-token.sh", keep)):
        open("/fixture/repo/scripts/bin/" + name, "w").write(text)
if os.environ.get("OP_SERVICE_ACCOUNT_TOKEN") != data["token"] or argv[:2] != ["--cache=false", "--config"]:
    sys.exit(9)
argv = argv[3:]
count = sum(1 for _ in open("/fixture/vault/op.log"))
if count == data.get("fail_at"):
    sys.stderr.write(data["error"])
    sys.exit(1)
vaults = data["vaults"]
if argv == ["vault", "list", "--format=json"]:
    print(json.dumps([{"id": "id-" + name, "name": name} for name in vaults]))
elif argv[:3] == ["item", "list", "--vault"]:
    name = argv[3][3:]
    print(json.dumps([{"id": "id-%s-%d" % (name, number), "title": title}
                      for number, title in enumerate(data["titles"][name])]))
elif argv[0] == "read":
    vault, item, field = argv[-1][len("op://"):].split("?")[0].split("/")
    name = vault[3:]
    value = vaults[name][data["titles"][name][int(item.rsplit("-", 1)[1])]].get(field)
    if value is None:
        sys.stderr.write("[ERROR] the field does not exist\n")
        sys.exit(1)
    sys.stdout.write(value if "--no-newline" in argv or value.endswith("\n") else value + "\n")
else:
    sys.exit(8)
'''

# What a job's child sees: everything it was handed, and every file under the folders a run writes to that holds
# a secret while it runs.
RECORD = r'''
import json, os, subprocess, sys, time
def record(**more):
    data = json.load(open("/fixture/vault/items.json"))
    held = []
    for top in ("/tmp", "/fixture/repo", "/fixture/out"):
        for folder, _, names in os.walk(top):
            for name in names:
                try:
                    text = open(os.path.join(folder, name), errors="replace").read()
                except OSError:
                    continue
                held += [[os.path.join(folder, name), secret] for secret in data["markers"] if secret in text]
    agent = None
    if "SSH_AUTH_SOCK" in os.environ:
        agent = subprocess.run(["ssh-add", "-L"], capture_output=True, text=True).stdout
    entry = dict(argv=sys.argv, env=dict(os.environ), held=held, agent=agent, **more)
    with open("/fixture/seen/%d-%f" % (os.getpid(), time.time()), "w") as out:
        json.dump(entry, out)
'''

NODE = r'''#!/usr/bin/python3 -I
import json, os, shutil, signal, subprocess, sys, time
exec(open("/fixture/bin/record.py").read())
if sys.argv[1:] == ["--version"]:
    print("v26.15.1")
    sys.exit(0)
behaviour = json.load(open("/fixture/vault/behaviour.json"))
if sys.argv[2] == "install":
    with open("/fixture/vault/install.log", "a") as log:
        log.write(json.dumps({"argv": sys.argv[1:], "cwd": os.getcwd(), "env": dict(os.environ)}) + "\n")
    sys.exit(behaviour.get("install_exit", 0))
target = sys.argv[4]
# A copy of the committed list, which a test may not change under the job.
job = json.load(open("/fixture/listed.json"))[target]
reads = {}
wanted = job.get("reads", []) + [one for more in job.get("inputReads", {}).values() for one in more]
for reference in wanted + behaviour.get("also_read", []):
    result = subprocess.run(["op", "read", "--no-newline", reference], capture_output=True, text=True)
    reads[reference] = result.stdout if result.returncode == 0 else None
    print(reference, reads[reference])
listed = subprocess.run(["op", "item", "list"], capture_output=True, text=True).returncode
files = {name: open(value).read() for name, value in os.environ.items()
         if name.startswith("HOME_OPS_") and os.path.isfile(value)}
left = None
if behaviour.get("leave_running"):
    left = subprocess.Popen(["sleep", "300"]).pid
found = {name: shutil.which(name) for name in ("ansible-galaxy", "ansible-playbook", "kubectl", "sshpass")}
record(reads=reads, listed=listed, files=files, left=left, found=found, pid=os.getpid(), parent=os.getppid())
if behaviour.get("flood"):
    # The password, then enough output that the launcher's limit falls in the middle of it.
    password = reads["op://home-ops/unifi/password"]
    sys.stdout.write(password + "x" * (4 * 1024 * 1024 - len(password) // 2))
sys.stdout.flush()
time.sleep(behaviour.get("sleep", 0))
sys.exit(behaviour.get("exit", 0))
'''

KUBECTL = r'''#!/usr/bin/python3 -I
exec(open("/fixture/bin/record.py").read())
path = sys.argv[sys.argv.index("--kubeconfig") + 1]
given = open(path).read()
record(kubeconfig=given, path=path, pipe=not os.path.isfile(path))
print("NAME READY STATUS")
print(given)
'''


# Sourced by the stream check's own bash: records what the script's `op` child is handed.
OBSERVE = r'''op() {
  /usr/bin/python3 -I -c 'exec(open("/fixture/bin/record.py").read()); record()' && command op "$@"
}
'''


KEYGEN = r'''#!/usr/bin/python3 -I
import json, os, sys
with open("/fixture/vault/keygen.log", "a") as log:
    log.write(json.dumps(dict(os.environ)) + "\n")
os.execv("/usr/bin/ssh-keygen.real", ["ssh-keygen"] + sys.argv[1:])
'''

# Moves the clock on while the job's keys load, as a slow preparation would.
SSH_ADD = r'''#!/usr/bin/python3 -I
import json, os, sys
later = json.load(open("/fixture/vault/behaviour.json")).get("prepared_at")
if sys.argv[1:] == ["-"] and later:
    open("/fixture/vault/clock", "w").write(str(later))
os.execv("/usr/bin/ssh-add.real", ["ssh-add"] + sys.argv[1:])
'''


# HOO-1147: "Mark each list entry that may run on firstmate. A test refuses the classes that never run there:
# pve-next and settings both Proxmox nodes share, firstmate's own machine, router and switch changes, TrueNAS
# deploys and upgrades, deleting or restoring backups." What a job does is in what it runs, not in what its entry
# says of itself, so these are the routes read and found to be of none of those classes. A new or changed route
# belongs here only once it has been read too.
ROUTE = ("changes", "target", "command", "args", "input")
CI_ADDRESSES = {"pattern": r"(?:\d{1,3}\.){3}\d{1,3}(,(?:\d{1,3}\.){3}\d{1,3}){0,3}", "env": "CI_MACBOOK_IPS"}
REVIEWED_FOR_FIRSTMATE = {
    "pihole:phone-status": {"changes": False, "target": "pihole:phone-status"},
    "unifi:probe": {"changes": False, "target": "unifi:probe"},
    "unifi:storage-plan": {"changes": False, "target": "unifi:storage-plan"},
    "unifi:storage-verify": {"changes": False, "target": "unifi:storage-verify"},
    "unifi:ci-probe": {"changes": False, "target": "unifi:ci-probe"},
    "unifi:ci-plan": {"changes": False, "target": "unifi:ci-plan", "input": CI_ADDRESSES},
    "unifi:ci-verify": {"changes": False, "target": "unifi:ci-verify", "input": CI_ADDRESSES},
    "stream-token:check": {"changes": False, "command": ["bash", "scripts/bin/with-stream-token.sh", "--check"]},
    "cluster:status": {"changes": False, "command": ["bash", "scripts/bin/home-ops-cluster-status.sh"]},
}


def never_on_firstmate(listing):
    """The jobs of the list that are marked for firstmate and do not run a reviewed route."""
    return [name for name, job in listing.items() if job.get("firstmate")
            and {key: job[key] for key in ROUTE if key in job} != REVIEWED_FOR_FIRSTMATE.get(name)]


def running():
    """The command names of the processes still alive. This test is PID 1, so an ended orphan stays as a zombie."""
    found = {}
    for path in Path("/proc").glob("[0-9]*/stat"):
        try:
            text = path.read_text()
        except OSError:
            continue
        if text.rsplit(")", 1)[1].split()[0] != "Z":
            found[int(path.parent.name)] = text[text.index("(") + 1:text.rindex(")")]
    return found


class Jobs(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        for folder in (REPO / "scripts/bin", BIN, VAULT, SEEN, FIXTURE / "out", STORE, PROFILE, MAC_PROFILE,
                       SSHPASS.parent, NODE_PROGRAM.parent):
            folder.mkdir(parents=True, exist_ok=True)
        for name in ("with-home-ops-secrets", "home-ops-jobs.json", "home-ops-cluster-status.sh",
                     "with-stream-token.sh", "home-ops-ansible.cfg"):
            shutil.copy("/source/bin/" + name, REPO / "scripts/bin" / name)
        unused = "#!/bin/sh\nexit 1\n"
        for path, text in ((STORE / "op", OP), (Path("/opt/homebrew/bin/op"), OP), (NODE_PROGRAM, NODE), (STAND_IN_KUBECTL, KUBECTL),
                           (STORE / "ansible-playbook", unused), (STORE / "ansible-galaxy", unused),
                           (SSHPASS, unused), (BIN / "record.py", RECORD), (BIN / "observe.sh", OBSERVE)):
            path.write_text(text)
            path.chmod(0o755)
        for name in TOOLS[:3]:
            (PROFILE / name).symlink_to(STORE / name)
            (MAC_PROFILE / name).symlink_to(STORE / name)
        (PROFILE / "op").symlink_to(STORE / "op")
        listing = REPO / "scripts/bin/home-ops-jobs.json"
        cls.listed = listing.read_text()
        cls.jobs = json.loads(cls.listed)
        (FIXTURE / "kubeconfig-empty").write_text("")
        cls.jobs["cluster:status"]["env"] = {"KUBECTL": str(STAND_IN_KUBECTL),
                                             "KUBECONFIG": str(FIXTURE / "kubeconfig-empty")}
        cls.jobs["stream-token:check"]["env"] = {"BASH_ENV": str(BIN / "observe.sh")}
        # The list's one changing job stays off firstmate. These tests run it, and a keyed one, as stand-ins for the
        # changing jobs firstmate may get.
        cls.jobs["pbs:deploy"]["firstmate"] = True
        cls.jobs["stand-in:keyed-change"] = dict(cls.jobs["pihole:phone-status"], changes=True)
        listing.write_text(json.dumps(cls.jobs, indent=2))
        (FIXTURE / "listed.json").write_text(listing.read_text())
        cls.items = items()
        SITE.write_text(STAND_IN_CLOCK)
        shutil.move("/usr/bin/ssh-add", "/usr/bin/ssh-add.real")
        Path("/usr/bin/ssh-add").write_text(SSH_ADD)
        os.chmod("/usr/bin/ssh-add", 0o755)
        # Records what the launcher's key check is handed, then lets the real ssh-keygen answer it.
        shutil.move("/usr/bin/ssh-keygen", "/usr/bin/ssh-keygen.real")
        Path("/usr/bin/ssh-keygen").write_text(KEYGEN)
        os.chmod("/usr/bin/ssh-keygen", 0o755)
        git = ["git", "-C", str(REPO), "-c", "user.name=test", "-c", "user.email=test@example.invalid"]
        subprocess.run(git + ["init", "-q"], check=True)
        subprocess.run(git + ["add", "-A"], check=True)
        subprocess.run(git + ["commit", "-qm", "fixture"], check=True)
        cls.revision = subprocess.run(git + ["rev-parse", "HEAD"], capture_output=True, text=True,
                                      check=True).stdout.strip()

    def setUp(self):
        self.reset()

    def reset(self, change=None, **behaviour):
        """Fresh stand-in vaults and records. `change` edits the vaults first."""
        vaults = json.loads(json.dumps(self.items))
        titles = {name: list(found) for name, found in vaults.items()}
        private = vaults["home-ops"]["pihole-phone-ssh"]["private key"].splitlines()[1]
        data = {"token": TOKEN, "vaults": vaults, "titles": titles,
                "markers": [TOKEN, private, "c3RhbmQtaW4ta3ViZWNvbmZpZy10b2tlbg", "Harbor $7", "correct horse"]}
        if change:
            change(data)
        (VAULT / "items.json").write_text(json.dumps(data))
        (VAULT / "behaviour.json").write_text(json.dumps(behaviour))
        CLOCK.write_text(str(NOON))
        (VAULT / "op.log").write_text("")
        (VAULT / "install.log").write_text("")
        (VAULT / "keygen.log").write_text("")
        for path in list(SEEN.iterdir()) + list((FIXTURE / "out").iterdir()):
            shutil.rmtree(path) if path.is_dir() else path.unlink()
        return data

    def command(self, job, *extra, token=True):
        env = {"PATH": "/usr/bin:/bin", "HOME": str(FIXTURE), "OP_CONNECT_TOKEN": TOKEN,
               "OTHER_SERVICE_CREDENTIAL": "unrelated-credential-marker"}
        if token:
            env["OP_SERVICE_ACCOUNT_TOKEN"] = TOKEN
        return [str(REPO / "scripts/bin/with-home-ops-secrets"), "--revision", self.revision,
                "--receipt", str(FIXTURE / "out/receipt"), "--job", job, *extra], env

    def inputs(self, job):
        extra = []
        wanted = self.jobs[job].get("input")
        if wanted:
            extra += ["--input", "1" if job == "pbs:deploy" else "192.0.2.10,192.0.2.11"]
        if self.jobs[job].get("output"):
            extra += ["--output", str(FIXTURE / "out/output")]
        return extra

    def run_job(self, job, *extra, platform="linux", clock=NOON):
        command, env = self.command(job, *extra)
        CLOCK.write_text(str(clock))
        # Only the launcher itself, which checks the programs, is told where it runs.
        command = ["/usr/bin/python3", "-I", "-c",
                   "import runpy, sys\nsys.platform, sys.argv = sys.argv[1], sys.argv[2:]\n"
                   "runpy.run_path(sys.argv[0], run_name='__main__')", platform, *command]
        done = subprocess.run(command, cwd=REPO, env=env, capture_output=True, text=True, timeout=120)
        receipt = dict(line.split("=", 1) for line in (FIXTURE / "out/receipt").read_text().splitlines())
        self.assertEqual(done.stdout + done.stderr, "")
        return done.returncode, receipt

    def seen(self):
        return [json.loads(path.read_text()) for path in sorted(SEEN.iterdir())]

    def calls(self):
        return [json.loads(line)[3:] for line in (VAULT / "op.log").read_text().splitlines()]

    def assertNoAgent(self):
        self.assertNotIn("ssh-agent", running().values())
        self.assertEqual(list(Path("/tmp").glob("hop*")), [])

    # HOO-1056: "token removed from child environments, no secret in arguments, output or files".
    # Rule, checked on every job of the list: nothing a job starts is handed the service token or a private key
    # that was loaded into its agent.
    def test_requested_no_job_is_handed_the_token_or_a_loaded_key(self):
        for job, entry in self.jobs.items():
            with self.subTest(job=job):
                data = self.reset()
                code, receipt = self.run_job(job, *self.inputs(job))
                self.assertEqual((code, receipt["STAGE"]), (0, "OK"), receipt)
                private = data["markers"][1]
                # A job that records no child would pass every check below.
                self.assertTrue(self.seen())
                for child in self.seen():
                    handed = json.dumps([child["argv"], child["env"]])
                    self.assertNotIn(TOKEN, handed)
                    self.assertNotIn(private, handed)
                    self.assertEqual([hit for hit in child["held"] if hit[1] in (TOKEN, private)], [])
                    keys = data["vaults"]["home-ops"]["pihole-phone-ssh"]["public key"].split()[1]
                    if entry.get("sshKeys"):
                        self.assertEqual([line.split()[1] for line in child["agent"].splitlines()], [keys])
                    else:
                        self.assertIsNone(child["agent"])
                self.assertNoAgent()

    # HOO-1105: each entry names its "Nx target or script" and the "vault fields and SSH keys it may load".
    def test_requested_pbs_deploy_gets_its_fields_and_no_others(self):
        self.reset(also_read=["op://home-ops/unifi/password", "op://Private/andrew-mbp/public key"])
        code, receipt = self.run_job("pbs:deploy", "--input", "1")
        self.assertEqual(code, 0, receipt)
        self.assertEqual(receipt, {"TARGET": "pbs:deploy", "REVISION": self.revision, "CHANGES": "yes",
                                   "INPUT": "1", "STAGE": "OK", "EXIT": "0"})
        [child] = self.seen()
        self.assertRegex(child["argv"][1], r"^/tmp/hop-\w+/tree/\.yarn/releases/yarn-4\.17\.0\.cjs$")
        self.assertEqual(child["argv"][2:5], ["nx", "run", "pbs:deploy"])
        self.assertEqual(child["env"]["PBS_ENABLE_NUT"], "1")
        home = self.items["home-ops"]
        self.assertEqual(child["reads"]["op://home-ops/pbs/password"], home["pbs"]["password"])
        self.assertEqual(child["reads"]["op://home-ops/andrew-mbp/public-key"], home["andrew-mbp"]["public-key"])
        self.assertEqual(child["reads"]["op://home-ops/nut/monitor-password"], home["nut"]["monitor-password"])
        self.assertIsNone(child["reads"]["op://home-ops/unifi/password"])
        self.assertIsNone(child["reads"]["op://Private/andrew-mbp/public key"])
        self.assertNotEqual(child["listed"], 0)
        # "Read by vault and item ID": one request each, none by name, none twice.
        reads = [call[-1] for call in self.calls() if call[0] == "read"]
        self.assertEqual(len(reads), len(set(reads)))
        self.assertEqual(len(reads), 11)
        for reference in reads:
            self.assertRegex(reference, r"^op://id-home-ops/id-home-ops-\d+/")

    # Review of defad8114, unreviewed-yarn-executables and key-preflight-environment: what runs before the job
    # is handed no credential, and the packages are installed in the private copy from its committed cache.
    def test_requested_what_runs_before_the_job_is_handed_no_credential(self):
        self.reset()
        code, receipt = self.run_job("pbs:deploy", "--input", "0")
        self.assertEqual(code, 0, receipt)
        [install] = [json.loads(line) for line in (VAULT / "install.log").read_text().splitlines()]
        self.assertRegex(install["cwd"], r"^/tmp/hop-\w+/tree$")
        self.assertEqual(install["argv"], [install["cwd"] + "/.yarn/releases/yarn-4.17.0.cjs", "install",
                                           "--immutable", "--immutable-cache", "--mode=skip-build"])
        keys = [json.loads(line) for line in (VAULT / "keygen.log").read_text().splitlines()]
        self.assertEqual(len(keys), 2)
        self.assertEqual(install["env"]["YARN_ENABLE_NETWORK"], "false")
        # Review of 76a3a0bad, yarn-outside-revision-config and pbs-outside-revision-controller: the job keeps
        # to the settings its install had, and Ansible to the revision's, not the home folder's.
        [child] = self.seen()
        self.assertRegex(child["env"]["YARN_RC_FILENAME"], r"^\.yarnrc-[0-9a-f]{32}\.yml$")
        for name in ("YARN_RC_FILENAME", "YARN_GLOBAL_FOLDER"):
            self.assertEqual(child["env"][name], install["env"][name])
        self.assertEqual(child["env"]["ANSIBLE_CONFIG"], install["cwd"] + "/scripts/bin/home-ops-ansible.cfg")
        self.assertRegex(child["env"]["HOME"], r"^/tmp/hop-job-\w+/home$")
        self.assertRegex(install["env"]["HOME"], r"^/tmp/hop-\w+/home$")
        for handed in keys + [install["env"]]:
            self.assertNotIn(TOKEN, handed.values())
            self.assertNotIn("unrelated-credential-marker", handed.values())

    # Review of 76a3a0bad, shell-jobs-install-yarn: a job that runs no Nx target neither waits for packages nor
    # fails with them.
    def test_requested_a_shell_job_installs_no_packages(self):
        for job in ("cluster:status", "stream-token:check"):
            with self.subTest(job=job):
                self.reset(install_exit=1)
                code, receipt = self.run_job(job, *self.inputs(job))
                self.assertEqual((code, receipt["STAGE"]), (0, "OK"), receipt)
                self.assertEqual((VAULT / "install.log").read_text(), "")

    def test_requested_a_failed_install_stops_before_any_vault_request(self):
        self.reset(install_exit=1)
        code, receipt = self.run_job("pbs:deploy", "--input", "0")
        self.assertEqual((code, receipt["STAGE"]), (1, "CHECKOUT_COPY"), receipt)
        self.assertEqual(self.calls(), [])
        self.assertEqual(self.seen(), [])

    # Review of 55c7ec002, pbs-nut-prefetch: "skip these reads when off".
    def test_requested_pbs_deploy_without_the_ups_monitor_reads_none_of_its_fields(self):
        self.reset()
        code, receipt = self.run_job("pbs:deploy", "--input", "0")
        self.assertEqual(code, 0, receipt)
        [child] = self.seen()
        for reference in ("op://home-ops/truenas/ip", "op://home-ops/nut/monitor-username",
                          "op://home-ops/nut/monitor-password"):
            self.assertIsNone(child["reads"][reference])
        self.assertEqual(len([call for call in self.calls() if call[0] == "read"]), 8)

    # Reviews of 55c7ec002 and 265d850c2, mutable-secret-recipient and mutable-job-executor: the values go only to
    # the launcher, the list and the job scripts of the named revision, whatever the checkout turns into meanwhile.
    def test_requested_a_checkout_changed_during_the_run_is_handed_nothing(self):
        kept = {path: path.read_bytes() for path in (REPO / "scripts/bin").iterdir()}
        for job in ("pbs:deploy", "cluster:status", "stream-token:check"):
            with self.subTest(job=job):
                try:
                    self.reset(lambda data: data.update(tamper=True))
                    code, receipt = self.run_job(job, *self.inputs(job))
                    self.assertEqual((code, receipt["STAGE"]), (0, "OK"), receipt)
                    self.assertFalse((FIXTURE / "out/taken").exists())
                    self.assertTrue(self.seen())
                finally:
                    for path, content in kept.items():
                        path.write_bytes(content)

    # Review of 55c7ec002, mutable-secret-recipient: the list is the one the named revision holds, also when
    # git is told to report a changed file as clean.
    def test_requested_the_job_list_is_the_one_of_the_named_revision(self):
        listing = REPO / "scripts/bin/home-ops-jobs.json"
        kept = listing.read_bytes()
        git = ["git", "-C", str(REPO), "update-index"]
        try:
            subprocess.run(git + ["--assume-unchanged", "scripts/bin/home-ops-jobs.json"], check=True)
            changed = json.loads(kept)
            changed["pihole:phone-status"]["reads"] = ["op://home-ops/pbs/password"]
            listing.write_text(json.dumps(changed))
            code, receipt = self.run_job("pihole:phone-status")
            self.assertEqual((code, receipt["STAGE"]), (0, "OK"), receipt)
            self.assertNotIn("pbs", json.dumps([call for call in self.calls() if call[0] == "read"]))
            self.assertEqual(len([call for call in self.calls() if call[0] == "read"]), 4)
        finally:
            listing.write_bytes(kept)
            subprocess.run(git + ["--no-assume-unchanged", "scripts/bin/home-ops-jobs.json"], check=True)

    # HOO-1105: "no secret in arguments, output or files", also where a long output is cut.
    def test_requested_a_value_the_output_limit_cuts_in_two_is_redacted(self):
        self.reset(flood=True)
        code, receipt = self.run_job("unifi:probe", *self.inputs("unifi:probe"))
        self.assertEqual(code, 0, receipt)
        output = (FIXTURE / "out/output").read_text()
        self.assertTrue(output.startswith("[redacted]x"), output[:60])
        self.assertLessEqual(len(output), 4 * 1024 * 1024)

    # HOO-1105: "Keep HOO-1056's rules"; the phone status job is the one the launcher already ran.
    def test_requested_phone_status_job_gets_its_address_host_key_and_identity(self):
        code, receipt = self.run_job("pihole:phone-status")
        self.assertEqual(code, 0, receipt)
        [child] = self.seen()
        public = self.items["home-ops"]["pihole-phone-ssh"]["public key"].rsplit(" ", 1)[0]
        self.assertEqual(child["env"]["HOME_OPS_PIHOLE_HOST"], "192.0.2.10")
        self.assertEqual(child["files"], {"HOME_OPS_KNOWN_HOSTS": "192.0.2.10 %s\n" % public,
                                          "HOME_OPS_IDENTITY": public + "\n"})

    # HOO-1105: the kubeconfig is "kept inside --kubeconfig <(op read ...) and never saved or shown".
    def test_requested_cluster_status_never_saves_or_shows_the_kubeconfig(self):
        code, receipt = self.run_job("cluster:status", "--output", str(FIXTURE / "out/output"))
        self.assertEqual(code, 0, receipt)
        children = self.seen()
        self.assertEqual([child["argv"][4:7] for child in children],
                         [["get", "pods", "-A"], ["get", "events", "-A"],
                          ["get", "kustomizations.kustomize.toolkit.fluxcd.io", "-A"],
                          ["get", "helmreleases.helm.toolkit.fluxcd.io", "-A"]])
        for child in children:
            self.assertEqual(child["kubeconfig"].strip(), KUBECONFIG.strip())
            self.assertTrue(child["pipe"], child["path"])
            self.assertEqual(child["held"], [])
        output = (FIXTURE / "out/output").read_text()
        self.assertIn("NAME READY STATUS", output)
        self.assertNotIn("c3RhbmQtaW4ta3ViZWNvbmZpZy10b2tlbg", output)
        self.assertIn("[redacted]", output)
        self.assertEqual((FIXTURE / "out/output").stat().st_mode & 0o777, 0o600)

    # HOO-1105: "no secret in arguments, output or files".
    def test_requested_saved_output_holds_no_value_of_a_field(self):
        code, receipt = self.run_job("unifi:ci-verify", *self.inputs("unifi:ci-verify"))
        self.assertEqual(code, 0, receipt)
        output = (FIXTURE / "out/output").read_text()
        self.assertIn("op://home-ops/unifi/password [redacted]", output)
        for item, field in (("unifi", "password"), ("unifi", "username"), ("unifi", "ip"), ("pve-node-2", "host")):
            self.assertNotIn(self.items["home-ops"][item][field], output)
        [child] = self.seen()
        self.assertEqual(child["env"]["CI_MACBOOK_IPS"], "192.0.2.10,192.0.2.11")
        self.assertEqual(child["env"]["UNIFI_TLS_FINGERPRINT"], ":".join(["AB"] * 32))

    # HOO-1105: "Give a rate limit its own code; never retry in a loop."
    # Rule, checked at every 1Password request of every job: a rate limit ends the run with exit 75 and STAGE
    # RATE_LIMIT, no further request follows, and the job never starts.
    def test_requested_a_rate_limit_at_any_request_stops_the_run_without_a_retry(self):
        for job in self.jobs:
            self.reset()
            self.assertEqual(self.run_job(job, *self.inputs(job))[0], 0)
            total = len(self.calls())
            self.assertGreaterEqual(total, 3)
            for number in range(1, total + 1):
                with self.subTest(job=job, request=number):
                    self.reset(lambda data: data.update(fail_at=number, error=RATE_LIMIT))
                    code, receipt = self.run_job(job, *self.inputs(job))
                    self.assertEqual((code, receipt["STAGE"], receipt["EXIT"]), (75, "RATE_LIMIT", "75"))
                    self.assertEqual(len(self.calls()), number)
                    self.assertEqual(self.seen(), [])

    # HOO-1056: a "fixed-code receipt"; a refused or failed read is not a rate limit.
    def test_requested_each_refusal_names_its_stage(self):
        def duplicate(data):
            data["titles"]["home-ops"].append("pbs")

        def without(title):
            return lambda data: data["titles"]["home-ops"].__setitem__(
                data["titles"]["home-ops"].index(title), title + "-renamed")

        output = str(FIXTURE / "out/output")
        cases = [
            ("no:such-job", [], None, "JOB_LIST"),
            ("pbs:deploy", [], None, "INPUT"),
            ("pbs:deploy", ["--input", "2"], None, "INPUT"),
            ("pbs:deploy", ["--input", "1\nSTAGE=OK"], None, "INPUT"),
            ("unifi:ci-plan", ["--input", "192.0.2.10; reboot"], None, "INPUT"),
            ("unifi:probe", ["--input", "1"], None, "INPUT"),
            ("pbs:deploy", ["--input", "0", "--output", output], None, "INPUT"),
            ("pbs:deploy", ["--input", "0"], duplicate, "ITEM_LOOKUP"),
            ("pbs:deploy", ["--input", "0"], without("andrew-mbp"), "ITEM_LOOKUP"),
            ("pbs:deploy", ["--input", "0"], lambda data: data["vaults"]["home-ops"]["pbs"].pop("password"),
             "VAULT_READ"),
            ("pbs:deploy", ["--input", "0"], lambda data: data["vaults"].update(Private={}), "VAULT_SCOPE"),
            ("pbs:deploy", ["--input", "0"], lambda data: data.update(fail_at=2, error="[ERROR] (500)\n"),
             "ITEM_LOOKUP"),
        ]
        for job, extra, change, stage in cases:
            with self.subTest(job=job, extra=extra, stage=stage):
                self.reset(change)
                code, receipt = self.run_job(job, *extra)
                self.assertEqual((code, receipt["STAGE"]), (1, stage))
                self.assertEqual(self.seen(), [])

        def field(item, name, value):
            return lambda data: data["vaults"]["home-ops"][item].__setitem__(name, value)

        public = self.items["home-ops"]["andrew-mbp"]["public-key"]
        blob = public.split()[1]
        named = [
            ("0", without("andrew-mbp"), "ITEM_LOOKUP", "andrew-mbp/public-key"),
            ("0", field("andrew-mbp", "public-key", " "), "VAULT_READ", "andrew-mbp/public-key"),
            ("0", field("andrew-mbp", "public-key", "SHA256:abc"), "FIELD_FORMAT", "andrew-mbp/public-key"),
            ("0", field("andrew-mbp", "public-key", public + "\n" + public), "FIELD_FORMAT", "andrew-mbp/public-key"),
            ("0", field("andrew-mbp", "public-key", "ssh-rsa " + blob), "FIELD_FORMAT", "andrew-mbp/public-key"),
            ("0", field("andrew-mbp", "public-key", "ssh-ed25519 AAAA"), "FIELD_FORMAT", "andrew-mbp/public-key"),
            ("0", field("andrew-mbp", "public-key", "ssh-ed25519 " + blob[:40]), "FIELD_FORMAT",
             "andrew-mbp/public-key"),
            ("0", field("andrew-mbp", "public-key", public + " " + public), "FIELD_FORMAT", "andrew-mbp/public-key"),
            ("0", field("pbs", "ssh-host-key", "not a key"), "FIELD_FORMAT", "pbs/ssh-host-key"),
            ("0", field("pbs", "password", "abc"), "FIELD_FORMAT", "pbs/password"),
            ("1", field("nut", "monitor-password", "ab"), "FIELD_FORMAT", "nut/monitor-password"),
            ("0", lambda data: data["vaults"]["home-ops"]["pbs"].pop("ssh-host-key"), "VAULT_READ",
             "pbs/ssh-host-key"),
            ("1", without("nut"), "ITEM_LOOKUP", "nut/monitor-username"),
            ("1", without("truenas"), "ITEM_LOOKUP", "truenas/ip"),
            ("1", field("nut", "monitor-password", ""), "VAULT_READ", "nut/monitor-password"),
        ]
        for nut, change, stage, name in named:
            with self.subTest(nut=nut, stage=stage, field=name):
                self.reset(change)
                code, receipt = self.run_job("pbs:deploy", "--input", nut)
                self.assertEqual((code, receipt["STAGE"], receipt["FIELD"]), (1, stage, name))
                self.assertEqual(self.seen(), [])
        with self.subTest("the NUT items may be absent"):
            self.reset(without("nut"))
            code, receipt = self.run_job("pbs:deploy", "--input", "0")
            self.assertEqual((code, receipt["STAGE"]), (0, "OK"))

    # HOO-1132, "keeping HOO-1132's fixed locations and checks": a job's own programs come from fixed places too.
    def test_requested_a_job_finds_only_the_tools_its_entry_names(self):
        for job, named in (("pbs:deploy", {"ansible-galaxy", "ansible-playbook", "sshpass"}), ("unifi:probe", set())):
            with self.subTest(job=job):
                self.reset()
                code, receipt = self.run_job(job, *self.inputs(job))
                self.assertEqual(code, 0, receipt)
                [found] = [child["found"] for child in self.seen()]
                self.assertEqual({name for name, path in found.items() if path}, named)
                for name in named:
                    self.assertRegex(found[name], r"^/tmp/hop-job-\w+/bin/%s$" % name)

    def test_requested_a_missing_or_loosely_held_tool_stops_before_any_vault_request(self):
        def refused(name, platform="linux"):
            self.reset()
            code, receipt = self.run_job("pbs:deploy", "--input", "0", platform=platform)
            self.assertEqual((code, receipt["STAGE"], receipt.get("TOOL")), (1, "TOOL", name), receipt)
            self.assertEqual((self.calls(), self.seen()), ([], []))

        for path, name in ((SSHPASS, "sshpass"), (STORE / "ansible-playbook", "ansible-playbook")):
            with self.subTest(tool=name):
                path.chmod(0o775)
                try:
                    refused(name)
                finally:
                    path.chmod(0o755)
                path.rename(path.with_name(name + ".away"))
                try:
                    refused(name)
                finally:
                    path.with_name(name + ".away").rename(path)
        link = PROFILE / "ansible-galaxy"
        link.unlink()
        link.symlink_to(SSHPASS)
        try:
            with self.subTest("a profile program leading out of the Nix store"):
                refused("ansible-galaxy")
        finally:
            link.unlink()
            link.symlink_to(STORE / "ansible-galaxy")
        # As the Nix installer leaves the store: its build users may add to it, and it is sticky.
        store = Path("/nix/store")
        os.chown(store, 0, 30000)
        try:
            for mode, platform, held in ((0o1775, "darwin", True), (0o1775, "linux", True),
                                         (0o775, "darwin", False), (0o775, "linux", False),
                                         (0o1777, "darwin", False), (0o1777, "linux", False)):
                with self.subTest("the Nix store", mode=oct(mode), platform=platform):
                    store.chmod(mode)
                    if held:
                        self.reset()
                        code, receipt = self.run_job("pbs:deploy", "--input", "0", platform=platform)
                        self.assertEqual((code, receipt["STAGE"]), (0, "OK"), receipt)
                    elif platform == "darwin":
                        refused("ansible-galaxy", platform)
                    else:
                        # op is in the store too, so a Linux run stops before it reads the job list.
                        self.reset()
                        code, receipt = self.run_job("pbs:deploy", "--input", "0", platform=platform)
                        self.assertEqual((code, receipt["STAGE"]), (1, "START"), receipt)
                        self.assertEqual((self.calls(), self.seen()), ([], []))
        finally:
            os.chown(store, 0, 0)
            store.chmod(0o755)

    # HOO-1105: each entry names its "time limit".
    def test_requested_a_failed_or_overdue_job_leaves_nothing_running(self):
        for behaviour, stage in (({"exit": 1, "leave_running": True}, "JOB"),
                                 ({"sleep": 90, "leave_running": True}, "TIMEOUT")):
            with self.subTest(stage=stage):
                self.reset(**behaviour)
                started = time.monotonic()
                code, receipt = self.run_job("pihole:phone-status")
                self.assertEqual((code, receipt["STAGE"]), (1, stage))
                if stage == "TIMEOUT":
                    self.assertGreaterEqual(time.monotonic() - started, 60)
                    self.assertLess(time.monotonic() - started, 80)
                [child] = self.seen()
                self.assertNotIn(child["left"], running())
                self.assertNoAgent()

    # HOO-1056: the private agent lives no longer than its run, also when the run is cancelled.
    def test_requested_a_cancelled_run_stops_its_job_and_agent(self):
        self.reset(sleep=60, leave_running=True)
        command, env = self.command("pihole:phone-status")
        launcher = subprocess.Popen(command, cwd=REPO, env=env)
        deadline = time.monotonic() + 30
        while not list(SEEN.iterdir()) and time.monotonic() < deadline:
            time.sleep(0.05)
        time.sleep(0.2)
        launcher.send_signal(signal.SIGTERM)
        self.assertEqual(launcher.wait(timeout=30), 1)
        [child] = self.seen()
        self.assertNotIn(child["left"], running())
        self.assertIn("EXIT=1", (FIXTURE / "out/receipt").read_text())
        self.assertNoAgent()

    # HOO-1147: "Accept op ... from /nix/store on Linux": op is the account's Nix profile's, not Homebrew's.
    def test_requested_each_platform_takes_op_from_its_own_place(self):
        for platform, path in (("linux", PROFILE / "op"), ("darwin", Path("/opt/homebrew/bin/op"))):
            with self.subTest(platform=platform):
                self.reset()
                path.rename(path.with_name("op.away"))
                try:
                    code, receipt = self.run_job("pihole:phone-status", platform=platform)
                    self.assertEqual((code, receipt["STAGE"]), (1, "START"), receipt)
                    self.assertEqual((self.calls(), self.seen()), ([], []))
                finally:
                    path.with_name("op.away").rename(path)

    def commit(self, text):
        """Runs what follows at a revision whose job list is `text`."""
        listing = REPO / "scripts/bin/home-ops-jobs.json"
        git = ["git", "-C", str(REPO), "-c", "user.name=test", "-c", "user.email=test@example.invalid"]
        listing.write_text(text)
        subprocess.run(git + ["commit", "-qam", "list"], check=True)
        self.revision = subprocess.run(git + ["rev-parse", "HEAD"], capture_output=True, text=True,
                                       check=True).stdout.strip()

        def back():
            subprocess.run(git + ["reset", "-q", "--hard", "HEAD~1"], check=True)
            self.__dict__.pop("revision", None)
        self.addCleanup(back)

    # HOO-1147: "A test refuses the classes that never run there". Checked on every entry of the committed list.
    def test_requested_no_job_marked_for_firstmate_is_of_a_class_that_never_runs_there(self):
        self.assertEqual(never_on_firstmate(json.loads(self.listed)), [])

    # The same list check refuses a job of one of those classes, also one that says of itself that it only reads.
    def test_requested_a_disguised_job_of_a_class_that_never_runs_there_is_refused(self):
        listed = json.loads(self.listed)
        reads = {"changes": False, "firstmate": True, "timeoutSeconds": 60}
        probe, status = listed["unifi:probe"], listed["cluster:status"]
        disguised = {
            "a command that deploys, listed as a read": ("pve:status", dict(reads, command=["bash", "deploy.sh"])),
            "a change under a read's target name": ("pbs:deploy-probe", dict(reads, target="pbs:deploy-probe")),
            "a router change under a reviewed name": ("unifi:probe", dict(probe, target="unifi:storage-apply")),
            "a restore under a reviewed name": ("cluster:status", dict(status, command=["bash", "restore.sh"])),
            "an argument added to a reviewed command": ("cluster:status", dict(status, args=["--apply"])),
            "a reviewed route that now says it changes": ("unifi:probe", dict(probe, changes=True)),
            "the backup server's deploy, marked": ("pbs:deploy", dict(listed["pbs:deploy"], firstmate=True)),
        }
        for what, (name, job) in disguised.items():
            with self.subTest(what):
                self.assertEqual(never_on_firstmate(dict(listed, **{name: job})), [name])

    # HOO-1147: "Keep pbs:deploy off on firstmate", and no unmarked entry runs there. Checked on every entry of the
    # committed list, with and without its mark.
    def test_requested_only_a_marked_job_runs_on_firstmate(self):
        listed = json.loads(self.listed)
        self.assertNotIn("firstmate", listed["pbs:deploy"])
        for job in listed.values():
            job.pop("firstmate", None)
        for text in (self.listed, json.dumps(listed)):
            self.commit(text)
            for name, job in json.loads(text).items():
                if job.get("firstmate"):
                    continue
                with self.subTest(job=name):
                    self.reset()
                    code, receipt = self.run_job(name, *self.inputs(name))
                    self.assertEqual((code, receipt["STAGE"]), (1, "NOT_ON_FIRSTMATE"), receipt)
                    self.assertEqual((self.calls(), self.seen()), ([], []))
        with self.subTest("the owner's Mac still runs it"):
            self.reset()
            code, receipt = self.run_job("pbs:deploy", "--input", "0", platform="darwin")
            self.assertEqual((code, receipt["STAGE"]), (0, "OK"), receipt)

    def start_long(self, job):
        """A run of `job` that is still going when this returns."""
        self.reset(sleep=60)
        command, env = self.command(job, *self.inputs(job))
        command[command.index("--receipt") + 1] = str(FIXTURE / "first-receipt")
        (FIXTURE / "first-receipt").unlink(missing_ok=True)
        launcher = subprocess.Popen(command, cwd=REPO, env=env, stdout=subprocess.DEVNULL)
        deadline = time.monotonic() + 30
        while not list(SEEN.glob("*")) and time.monotonic() < deadline:
            time.sleep(0.05)
        self.assertTrue(list(SEEN.glob("*")))
        time.sleep(0.2)
        (VAULT / "behaviour.json").write_text("{}")
        return launcher

    def second(self, job):
        (FIXTURE / "out/receipt").unlink(missing_ok=True)
        seen = len(list(SEEN.iterdir()))
        code, receipt = self.run_job(job, *self.inputs(job))
        return code, receipt["STAGE"], len(list(SEEN.iterdir())) - seen

    # HOO-1147: "One changing job at a time". Every pair of changing jobs, the second started while the first runs,
    # also after its launcher, or the `--run` that took the lock, is killed and its job runs on.
    def test_requested_no_changing_job_starts_while_another_runs(self):
        changing = ("pbs:deploy", "stand-in:keyed-change")
        for first in changing:
            for lost in (None, "launcher", "run"):
                launcher = self.start_long(first)
                [child] = self.seen()
                if lost == "launcher":
                    launcher.kill()
                    launcher.wait()
                elif lost == "run":
                    os.kill(child["parent"], signal.SIGKILL)
                    launcher.wait(timeout=30)
                try:
                    for other in changing:
                        with self.subTest(first=first, lost=lost, second=other):
                            self.assertEqual(self.second(other), (1, "BUSY", 0))
                    with self.subTest("a job that changes nothing still runs", first=first, lost=lost):
                        self.assertEqual(self.second("pihole:phone-status")[:2], (0, "OK"))
                finally:
                    if lost == "launcher":
                        os.kill(child["parent"], signal.SIGTERM)
                    elif lost == "run":
                        os.kill(child["pid"], signal.SIGKILL)
                    else:
                        launcher.send_signal(signal.SIGTERM)
                        launcher.wait(timeout=30)
                    deadline = time.monotonic() + 30
                    # The agent of a killed `--run` sees within seconds that it has gone.
                    while ({child["pid"], child["parent"]} & set(running()) or "ssh-agent" in running().values()) \
                            and time.monotonic() < deadline:
                        time.sleep(0.1)
                    # A killed `--run` leaves its folder behind.
                    for left in Path("/tmp").glob("hop*"):
                        shutil.rmtree(left, ignore_errors=True)
                with self.subTest("the next changing job runs once it ended", first=first, lost=lost):
                    self.assertEqual(self.second(first)[:2], (0, "OK"))

    # HOO-1147: "none starts if its time limit passes the 11:00 PM Infinitary update". pbs:deploy may run for 30
    # minutes, and the launcher waits one more before it ends a run.
    def test_requested_no_changing_job_starts_that_may_run_into_the_update(self):
        # NOON is 12:00; the update runs from 23:00 to midnight.
        for seconds, stage in ((10 * 3600 + 28 * 60, "OK"), (10 * 3600 + 29 * 60, "UPDATE_WINDOW"),
                               (11 * 3600 + 30 * 60, "UPDATE_WINDOW"), (12 * 3600, "OK")):
            with self.subTest(after_noon=seconds):
                self.reset()
                code, receipt = self.run_job("pbs:deploy", "--input", "0", clock=NOON + seconds)
                self.assertEqual(receipt["STAGE"], stage, receipt)
                self.assertEqual(bool(self.seen()), stage == "OK")
        # "Preparation" is what the launcher and its `--run` do before the job starts; here the clock passes the
        # last safe start while the job's key loads.
        # This job may run for one minute, so its last safe start is just before two minutes to the update.
        for prepared, stage in ((11 * 3600 - 121, "OK"), (11 * 3600 - 120, "UPDATE_WINDOW")):
            with self.subTest(prepared_after_noon=prepared):
                self.reset(prepared_at=NOON + prepared)
                code, receipt = self.run_job("stand-in:keyed-change")
                self.assertEqual(receipt["STAGE"], stage, receipt)
                self.assertEqual(bool(self.seen()), stage == "OK")
                self.assertNoAgent()
        with self.subTest("a job that changes nothing starts at any time"):
            self.reset()
            code, receipt = self.run_job("pihole:phone-status", clock=NOON + 11 * 3600)
            self.assertEqual((code, receipt["STAGE"]), (0, "OK"), receipt)


if __name__ == "__main__":
    unittest.main()
