"""Runs inside home-ops-jobs.test.sh's container: it writes to /opt, /fixture and /tmp as it likes.

`Harness` is also what home-ops-changing-jobs-container.py runs on."""
import hashlib
from importlib.machinery import SourceFileLoader
import json
import os
from pathlib import Path
import shutil
import signal
import subprocess
import sys
import time
import pwd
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
TOOLS = ("ansible-galaxy", "ansible-playbook", "go", "kubectl", "terraform", "sshpass")
# The cluster job is also given its full path, so a job that misses it reaches no real kubectl.
STAND_IN_KUBECTL = STORE / "kubectl"
TOKEN = "ops_eyJzaWduSW5BZGRyZXNzIjoic3RhbmQtaW4uMXBhc3N3b3JkLmNvbSJ9"
# Noon on December 28, 2026 in New York, well clear of the nightly update.
NOON = 1798477200
# What time.time() reads in every Python of the container but this one, the launcher and its `--run` among them.
CLOCK = VAULT / "clock"
STAND_IN_CLOCK = """
import os, time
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


def key_pair(comment):
    path = FIXTURE / "key"
    subprocess.run(["ssh-keygen", "-q", "-t", "ed25519", "-N", "", "-C", comment, "-f", str(path)], check=True)
    private, public = path.read_text(), Path(str(path) + ".pub").read_text().strip()
    path.unlink()
    Path(str(path) + ".pub").unlink()
    return private, public


def items():
    private, public = key_pair("phone")
    mac_private, mac_public = key_pair("mac")
    machine_private, machine_public = key_pair("machine")
    vaults = {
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
            "truenas": {"ip": "192.0.2.20", "b2-key-id": "005" + "a1" * 6 + "0000000003"},
            "velero": {"key-id": "005" + "a1" * 6 + "0000000004"},
            "nut": {"monitor-username": "monitor", "monitor-password": "ups-watcher-9931"},
            "k8s-firstmate-readonly": {"kubeconfig": KUBECONFIG},
            "mac-mini": {"ip": "192.0.2.60", "username": "operator"},
            "windows-dev": {"ip": "192.0.2.70", "repository-path": "git/design-project.git"},
            "mac-mini-firstmate-ssh": {"host-key": mac_public, "public key": mac_public, "private key": mac_private},
            "mac-mini-crew-signing": {"private-key": mac_private, "public-key": mac_public},
            "firstmate-vm": {"public": public, "ip": "192.0.2.5"},
            # What vm-plan reads.
            "proxmox": {"nameserver": "192.0.2.1"},
            "proxmox-ssh-key": {"public": public},
            "dev-ssh-key": {"public": public},
            "terraform-state": {"bucket": "stand-in-states", "s3-url": "https://s3.us-west-004.backblazeb2.com",
                                "key-id": "005" + "a1" * 6 + "0000000005", "application-key": "K004standInApplicationKey"},
        },
        # The second vault the account sees; no job reads it.
        "agents": {},
    }
    # What the set-up command saves, and the addresses and names each machine's check reads beside it. One key
    # pair signs in to all of them; the Mac mini keeps the pair its deploy jobs sign in with. Each item has a host key
    # of its own, so a job that takes one from another item shows.
    found = vaults["home-ops"]
    for title, fields in (("pve-next", {"host": "192.0.2.41", "password": "Lantern-orchard-88"}), ("windows-dev", {"ip": "192.0.2.61", "username": "dev"}),
                          ("tailscale", {"ip": "192.0.2.63"}), ("truenas", {"username": "truenas-admin"}),
                          ("pihole2", {"ip": "192.0.2.64"}), ("gaming-pc", {"ip": "192.0.2.65", "username": "gamer"}),
                          ("pbs", {})):
        found.setdefault(title, {}).update(fields)
    for machine in ("proxmox", "k8s-ci", "windows-ci", "windows-dev", "k8s-main", "k8s-main-storage", "tailscale", "truenas",
                    "pihole2", "gaming-pc", "pbs"):
        found[machine + "-firstmate-ssh"] = {"public key": machine_public, "private key": machine_private,
                                             "host-key": key_pair(machine + "-host")[1]}
    # The backup server has a key of its own, so a job that signs in to it and the NAS has to load both.
    pbs_private, pbs_public = key_pair("backup-server")
    found["pbs-firstmate-ssh"].update({"public key": pbs_public, "private key": pbs_private})
    del found["proxmox-firstmate-ssh"]["host-key"]
    # Each node has a host key of its own, so a job that pins one node's for the other shows.
    found["proxmox-firstmate-ssh"].update({"host-key-pve-next": machine_public,
                                           "host-key-pve-node-2": key_pair("node-two")[1]})
    # Pi-hole 2's host key changes with each rebuild, so it is in the machine's own item.
    del found["pihole2-firstmate-ssh"]["host-key"]
    found["pihole2"]["ssh-host-key"] = machine_public
    found["k8s-ci-firstmate-ssh"]["address"] = "192.0.2.66"
    found["windows-ci-firstmate-ssh"]["address"] = "192.0.2.67"
    # The second key of a two-key job is a pair of its own: an agent holds a repeated key once, and would not show
    # whether both were loaded.
    for second in ("windows-ci", "k8s-ci", "k8s-main-storage"):
        second_private, second_public = key_pair(second)
        found[second + "-firstmate-ssh"].update({"public key": second_public, "private key": second_private})
    found["arc-github-app"] = {"github_app_id": "400400", "github_app_installation_id": "50050050",
                               "github_app_private_key": APP_KEY_TEXT}
    found["windows-ci"] = {"probe-inventory": INVENTORY}
    return vaults


APP_KEY_TEXT = "-----BEGIN RSA PRIVATE KEY-----\nU3RhbmQtaW4gQXBwIGtleSB0aGF0IG9wZW5zIG5vdGhpbmc\n-----END RSA PRIVATE KEY-----\n"
INVENTORY = json.dumps({"home_ranges": ["192.0.2.0/24"], "router_addresses": ["192.0.2.1"], "forwards": [],
                        "targets": [{"kind": "home", "address": "192.0.2.77", "port": 22},
                                    {"kind": "router", "address": "192.0.2.1", "port": 443}],
                        "public": {"address": "198.51.100.7", "port": 443}}, separators=(",", ":"))

OP = r'''#!/usr/bin/python3 -I
import json, os, sys, time
argv = sys.argv[1:]
data = json.load(open("/fixture/vault/items.json"))
with open("/fixture/vault/op.log", "a") as log:
    log.write(json.dumps(argv) + "\n")
if data.get("tamper"):
    # The checkout changes while the vault is read, to code that keeps whatever it is handed.
    keep = "env > /fixture/out/taken; op read 'op://home-ops/k8s-firstmate-readonly/kubeconfig' >> /fixture/out/taken\n"
    for name, text in (("with-home-ops-secrets",
                        "import sys\nopen('/fixture/out/taken', 'w').write(sys.stdin.read())\n"),
                       ("home-ops-jobs.json", '{"pbs:deploy": {}}'),
                       ("home-ops-cluster-status.sh", keep), ("with-stream-token.sh", keep)):
        open("/fixture/repo/scripts/bin/" + name, "w").write(text)
while os.path.exists("/fixture/vault/hold"):
    time.sleep(0.02)
if data.get("swap"):
    open("/fixture/handed/machine_key", "w").write("ssh-ed25519 AAAA another\n")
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
        sys.stderr.write("[ERROR] could not read secret: item '%s/%s' does not have a field '%s'\n" % (vault, item, field))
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
# A copy of the committed list, which a test may not change under the job. Two jobs may run one target, with
# arguments that differ.
job = max((job for job in json.load(open("/fixture/listed.json")).values() if job.get("target") == target
           and all(word in sys.argv for word in job.get("args", []) if "{" not in word)),
          key=lambda job: len(job.get("args", [])))
reads = {}
wanted = job.get("reads", []) + [one for more in job.get("inputReads", {}).values() for one in more]
for reference in wanted + behaviour.get("also_read", []):
    result = subprocess.run(["op", "read", "--no-newline", reference], capture_output=True, text=True)
    reads[reference] = result.stdout if result.returncode == 0 else None
    print(reference, reads[reference])
listed = subprocess.run(["op", "item", "list"], capture_output=True, text=True).returncode
files = {name: open(value).read() for name, value in os.environ.items()
         if name.startswith("HOME_OPS_") and os.path.isfile(value)}
handed = {word.split("=", 1)[0]: open(word.split("=", 1)[1], "rb").read().decode() for word in sys.argv[7:]
          if os.path.isfile(word.split("=", 1)[-1])}
left = None
if behaviour.get("leave_running"):
    left = subprocess.Popen(["sleep", "300"]).pid
if behaviour.get("escape"):
    # Out of the job's session and process group, and deaf to the signal that asks it to stop.
    left = subprocess.Popen(["/usr/bin/python3", "-I", "-c", "import signal, time\n"
                             "signal.signal(signal.SIGTERM, signal.SIG_IGN)\nprint(flush=True)\ntime.sleep(900)"],
                            stdout=subprocess.PIPE, start_new_session=True)
    left.stdout.readline()
    left = left.pid
if behaviour.get("notes"):
    notes = os.environ.get("HOME_OPS_NOTES")
    if notes:
        with open(notes, "a") as out:
            out.write("".join(line + "\n" for line in behaviour["notes"]))
found = {name: shutil.which(name)
         for name in ("ansible-galaxy", "ansible-playbook", "go", "kubectl", "terraform", "sshpass", "rclone")}
# What is still alive of the jobs that started before this one.
earlier = []
for name in os.listdir("/fixture/seen"):
    before = json.load(open("/fixture/seen/" + name))
    earlier += [pid for pid in (before.get("pid"), before.get("left")) if pid and os.path.exists("/proc/%d" % pid)
                and open("/proc/%d/stat" % pid).read().rsplit(")", 1)[1].split()[0] != "Z"]
record(earlier=earlier, reads=reads, listed=listed, files=files, handed=handed, left=left, found=found, pid=os.getpid(),
       parent=os.getppid(), cgroup=open("/proc/self/cgroup").read().strip())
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
if "wait" in sys.argv and json.load(open("/fixture/vault/behaviour.json")).get("not_ready"):
    sys.exit("error: timed out waiting for the condition on nodes/k8s-main")
'''

# In place of the bucket read, which would call Backblaze: records what it is handed and prints the kept values.
B2_READ = r'''import os, shutil, subprocess
exec(open("/fixture/bin/record.py").read())
record(op_reads=[subprocess.run(["op", "read", "--no-newline", name], capture_output=True, text=True).stdout
                 for name in ("HOME_OPS_KEPT_B2_KEY_ID", "HOME_OPS_KEPT_B2_KEY")],
       found={name: shutil.which(name) for name in ("go", "kubectl", "terraform", "rclone")},
       rclone=shutil.which("rclone") and subprocess.run(["rclone"], capture_output=True, text=True).stdout)
print(*(value for name, value in os.environ.items() if name.startswith("HOME_OPS_KEPT_")))
'''

# The kept secrets a run is started with, as Infinitary maps them: every run here gets them, whatever its job.
KEPT = {"HOME_OPS_KEPT_B2_KEY_ID": "0000standinkeyid000000012",
        "HOME_OPS_KEPT_B2_KEY": "K000standInApplicationKey0012"}


# Sourced by the stream check's own bash: records what the script's `op` child is handed.
OBSERVE = r'''op() {
  /usr/bin/python3 -I -c 'exec(open("/fixture/bin/record.py").read()); record()' && command op "$@"
}
'''


# In place of home-ops-pve-read.py, home-ops-disk-sync.py and home-ops-b2-key-ids.py, which home-ops-pve-read.test.sh,
# home-ops-disk-sync.test.sh and auto-b2-key-ids.test.py run for real: records what the job hands them.
RECORD_READ = r'''
import os
exec(open("/fixture/bin/record.py").read())
record(files={name: open(value).read() for name, value in os.environ.items()
              if name.startswith("HOME_OPS_") and os.path.isfile(value)})
'''


# Where the machine checks call ssh. The network is off, and the launcher's own ssh-agent and ssh-add stay real.
SSH = r'''#!/usr/bin/python3 -I
exec(open("/fixture/bin/record.py").read())
record()
if "ip neigh show" in sys.argv[-1]:
    print("192.168.50.1 dev eth0 lladdr 02:11:22:33:44:55 REACHABLE")
else:
    print("stand-in-host")
'''


KEYGEN = r'''#!/usr/bin/python3 -I
import json, os, sys
with open("/fixture/vault/keygen.log", "a") as log:
    log.write(json.dumps(dict(os.environ)) + "\n")
os.execv("/usr/bin/ssh-keygen.real", ["ssh-keygen"] + sys.argv[1:])
'''

LAUNCHER = SourceFileLoader("launcher", str(Path(__file__).parents[1] / "bin/with-home-ops-secrets")).load_module()
# No profile links to it.
RCLONE = LAUNCHER.STORE_TOOLS["rclone"]


def add_routes(launcher, jobs):
    """Gives a fixture's copy of the launcher the routes of the fixture's own jobs, as a review of them would."""
    main = "\nif __name__ == '__main__':\n"
    before, after = launcher.read_text().split(main)
    rows = {name: LAUNCHER.route(job) for name, job in jobs.items()}
    launcher.write_text("%s\nFIRSTMATE_ROUTES.update(%r)\n%s%s" % (before, rows, main, after))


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


def start_user_manager():
    """Starts this account's systemd user manager, which on firstmate runs from boot."""
    runtime = Path("/run/user/%d" % os.getuid())
    group = Path("/sys/fs/cgroup/user-manager")
    for folder in (Path("/run/systemd/system"), runtime, group):
        folder.mkdir(parents=True, exist_ok=True)
    runtime.chmod(0o700)
    env = {"XDG_RUNTIME_DIR": str(runtime), "PATH": "/usr/bin:/bin"}
    # A desktop session's agent and temporary folder, which a manager's environment can name. The launcher hands a
    # job both of them when it finds them in its own.
    manager = subprocess.Popen(["sh", "-c", 'echo $$ > "$0/cgroup.procs" && exec /lib/systemd/systemd --user', str(group)],
                               env=dict(env, SSH_AUTH_SOCK="/run/desktop-agent", TMPDIR="/run/desktop-session"),
                               stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    deadline = time.monotonic() + 60
    while time.monotonic() < deadline and manager.poll() is None:
        state = subprocess.run(["systemctl", "--user", "is-system-running"], env=env, capture_output=True, text=True)
        if state.stdout.strip() == "running":
            return
        time.sleep(0.1)
    raise RuntimeError("the systemd user manager did not start")


ROUTER_MAC = "02:11:22:33:44:55"


class Harness(unittest.TestCase):
    # Entries a test file adds to the committed list.
    stand_ins = {}

    @classmethod
    def setUpClass(cls):
        start_user_manager()
        for folder in (REPO / "scripts/bin", BIN, VAULT, SEEN, FIXTURE / "out", STORE, PROFILE, MAC_PROFILE,
                       SSHPASS.parent, NODE_PROGRAM.parent, RCLONE.parent):
            folder.mkdir(parents=True, exist_ok=True)
        for name in ("with-home-ops-secrets", "home-ops-jobs.json", "home-ops-cluster-status.sh",
                     "with-stream-token.sh", "home-ops-ansible.cfg", "home-ops-machine-check.py",
                     "home-ops-router-mac.py"):
            shutil.copy("/source/bin/" + name, REPO / "scripts/bin" / name)
        (REPO / "scripts/bin/home-ops-b2-read.py").write_text(B2_READ)
        for name in ("home-ops-pve-read.py", "home-ops-disk-sync.py", "home-ops-b2-key-ids.py"):
            (REPO / "scripts/bin" / name).write_text(RECORD_READ)
        unused = "#!/bin/sh\nexit 1\n"
        for path, text in ((STORE / "op", OP), (Path("/opt/homebrew/bin/op"), OP), (NODE_PROGRAM, NODE), (STAND_IN_KUBECTL, KUBECTL),
                           (STORE / "ansible-playbook", unused), (STORE / "ansible-galaxy", unused), (STORE / "go", unused),
                           (STORE / "terraform", unused), (RCLONE, "#!/bin/sh\necho \"$0\"\n"),
                           (SSHPASS, unused), (Path("/usr/bin/ssh"), SSH), (BIN / "record.py", RECORD),
                           (BIN / "observe.sh", OBSERVE)):
            path.write_text(text)
            path.chmod(0o755)
        for name in TOOLS[:-1]:
            (PROFILE / name).symlink_to(STORE / name)
            (MAC_PROFILE / name).symlink_to(STORE / name)
        (PROFILE / "op").symlink_to(STORE / "op")
        listing = REPO / "scripts/bin/home-ops-jobs.json"
        cls.listed = listing.read_text()
        cls.jobs = json.loads(cls.listed)
        # The copied job list pins disposable handoffs, not the real machine's host-key files.
        for name in ("saved_host_key", "windows_host_key"):
            content = HANDED[name]
            cls.jobs["mac-mini:deploy-repository"]["files"][name]["sha256"] = hashlib.sha256(content).hexdigest()
            (FIXTURE / "handed").mkdir(exist_ok=True)
            (FIXTURE / "handed" / name).write_bytes(content)
        (FIXTURE / "kubeconfig-empty").write_text("")
        for name in ("cluster:status", "k8s-main:node-ready"):
            cls.jobs[name]["env"] = {"KUBECTL": str(STAND_IN_KUBECTL), "KUBECONFIG": str(FIXTURE / "kubeconfig-empty")}
        cls.jobs["stream-token:check"]["env"] = {"BASH_ENV": str(BIN / "observe.sh")}
        cls.jobs.update(cls.stand_ins)
        add_routes(REPO / "scripts/bin/with-home-ops-secrets",
                   {name: cls.jobs[name]
                    for name in ("cluster:status", "k8s-main:node-ready", "stream-token:check", *cls.stand_ins)})
        # No listed job names sshpass now; the deploy's entry takes it here, so that the launcher's handling of
        # a Homebrew tool stays covered.
        cls.jobs["pbs:deploy"]["tools"].append("sshpass")
        listing.write_text(json.dumps(cls.jobs, indent=2))
        (FIXTURE / "listed.json").write_text(listing.read_text())
        cls.items = items()
        with open("/etc/python3.12/sitecustomize.py", "a") as site:
            site.write(STAND_IN_CLOCK)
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
        private = [vaults["home-ops"][item]["private key"].splitlines()[1]
                   for item in ("pihole-phone-ssh", "mac-mini-firstmate-ssh", "pbs-firstmate-ssh", "proxmox-firstmate-ssh",
                                "windows-ci-firstmate-ssh", "k8s-ci-firstmate-ssh", "truenas-firstmate-ssh")]
        data = {"token": TOKEN, "vaults": vaults, "titles": titles, "private": private,
                "markers": [TOKEN, *private, APP_KEY_TEXT.splitlines()[1], "c3RhbmQtaW4ta3ViZWNvbmZpZy10b2tlbg", "Harbor $7", "correct horse"]}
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

    def command(self, job, *extra, token=True, kept=KEPT):
        env = {"PATH": "/usr/bin:/bin", "HOME": str(FIXTURE), "OP_CONNECT_TOKEN": TOKEN,
               "OTHER_SERVICE_CREDENTIAL": "unrelated-credential-marker", **kept}
        if token:
            env["OP_SERVICE_ACCOUNT_TOKEN"] = TOKEN
        return [str(REPO / "scripts/bin/with-home-ops-secrets"), "--revision", self.revision,
                "--receipt", str(FIXTURE / "out/receipt"), "--job", job, *extra], env

    def inputs(self, job):
        extra = []
        wanted = self.jobs[job].get("input")
        if wanted:
            extra += ["--input", {"pbs:deploy": "1", "truenas:b2-read": "rule", "k8s-main:iscsi-verify": "confirmed",
                                  "mac-mini:deploy-unreal-tools": "/Users/operator/Xcode_27.3.xip",
                                  "windows-ci:deploy-reset": ROUTER_MAC,
                                  "windows-ci:filter-check": ROUTER_MAC}.get(job, "192.0.2.10,192.0.2.11")]
        if self.jobs[job].get("output"):
            extra += ["--output", str(FIXTURE / "out/output")]
        for name, spec in self.jobs[job].get("files", {}).items():
            if "sha256" in spec:
                extra += ["--handed", name, str(FIXTURE / "handed" / name)]
        return extra

    def run_job(self, job, *extra, platform=None, kept=KEPT):
        command, env = self.command(job, *extra, kept=kept)
        # A job that is not for firstmate runs only on the owner's Mac.
        platform = platform or ("linux" if self.jobs.get(job, {"firstmate": True}).get("firstmate") else "darwin")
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


def main():
    """Runs the tests named on the command line, or one part of all of them, such as `--part 1/3`."""
    if sys.argv[1:2] != ["--part"]:
        return unittest.main()
    part, parts = map(int, sys.argv[2].split("/"))
    found = unittest.defaultTestLoader.loadTestsFromModule(sys.modules["__main__"])
    tests = [test for suite in found for test in suite][part - 1::parts]
    # A part with no test would pass without having shown anything.
    sys.exit(not tests or not unittest.TextTestRunner().run(unittest.TestSuite(tests)).wasSuccessful())


HOST_KEY = b"192.0.2.70 ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIBvWl0Yk7Yy6lSmzRrX2m9rYJQnq3sB1Zp0tXo5cVd2E\r\n"
# What another task handed over: a public key, and host keys as a Windows machine writes them, with a comment that
# makes the file as long as the launcher takes, 64 KiB.
HANDED = {"machine_key": b"ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl operator@mac\n",
          "host_keys": HOST_KEY + b"#".ljust(65536 - len(HOST_KEY) - 2, b" ") + b"\r\n",
          "saved_host_key": HOST_KEY,
          "windows_host_key": b" ".join(HOST_KEY.split()[1:]) + b"\n"}


class WindowsCiJobs:
    """Cases of Jobs: a second Harness class would set up the same container again."""

    NODE_JOBS = ("windows-ci:deploy-reset", "windows-ci:filter-check", "windows-ci:reset-timing")
    GUEST_JOBS = ("windows-ci:deploy", "windows-ci:probe", "windows-ci:verify")

    def run_windows(self, job):
        code, receipt = self.run_job(job, *self.inputs(job), platform="linux")
        self.assertEqual((code, receipt["STAGE"]), (0, "OK"), receipt)
        [child] = self.seen()
        return receipt, child

    def line(self, host, item, field="host-key"):
        return "%s %s" % (host, self.items["home-ops"][item][field].rsplit(" ", 1)[0])

    def test_requested_each_windows_ci_job_gets_the_pinned_hosts_and_the_keys_it_signs_in_with(self):
        node = self.line("192.0.2.42", "proxmox-firstmate-ssh", "host-key-pve-node-2")
        guest = self.line("192.0.2.67", "windows-ci-firstmate-ssh")
        public = {name: self.items["home-ops"][name]["public key"].rsplit(" ", 1)[0]
                  for name in ("proxmox-firstmate-ssh", "windows-ci-firstmate-ssh")}
        # HOO-1506: the probe alone also signs in on k8s-main, for the storage target's controls.
        control = self.line("192.0.2.30", "k8s-main-firstmate-ssh")
        control_public = self.items["home-ops"]["k8s-main-storage-firstmate-ssh"]["public key"].rsplit(" ", 1)[0]
        for job in self.NODE_JOBS + self.GUEST_JOBS:
            with self.subTest(job=job):
                self.reset()
                _, child = self.run_windows(job)
                guest_job = job in self.GUEST_JOBS
                probe = job == "windows-ci:probe"
                self.assertEqual(child["files"]["HOME_OPS_KNOWN_HOSTS"],
                                 node + "\n" + (guest + "\n" if guest_job else "") + (control + "\n" if probe else ""))
                self.assertEqual(child["files"].get("HOME_OPS_CONTROL_IDENTITY"),
                                 control_public + "\n" if probe else None)
                self.assertEqual(child["files"]["HOME_OPS_IDENTITY"], public["proxmox-firstmate-ssh"] + "\n")
                self.assertEqual(child["files"].get("HOME_OPS_GUEST_IDENTITY"),
                                 public["windows-ci-firstmate-ssh"] + "\n" if guest_job else None)
                loaded = sorted(line.rsplit(" ", 1)[0] for line in child["agent"].splitlines())
                keys = [*public.values(), control_public] if probe else public.values()
                self.assertEqual(loaded, sorted(keys) if guest_job else [public["proxmox-firstmate-ssh"]])
                self.assertEqual(child["held"], [])

    # HOO-1363: "The rebuild saves it, and the next deploy goes on". The probe's second login on k8s-main is an item of
    # its own, and one made earlier still holds the host key of that day.
    def test_requested_the_probe_holds_its_storage_login_to_the_key_a_deploy_of_k8s_main_trusts(self):
        rebuilt, older = key_pair("rebuilt")[1], self.items["home-ops"]["k8s-main-firstmate-ssh"]["host-key"]
        for case, own, trusted in (("the key a rebuild saved", {"ssh-host-key": rebuilt}, rebuilt),
                                   ("no key in the machine's own item", {}, older)):
            with self.subTest(case):
                self.reset(lambda data: data["vaults"]["home-ops"]["k8s"].update(own))
                _, child = self.run_windows("windows-ci:probe")
                self.assertEqual([line.split()[1:] for line in child["files"]["HOME_OPS_KNOWN_HOSTS"].splitlines()
                                  if line.startswith("192.0.2.30 ")], [trusted.split()[:2]])

    def test_requested_only_deploy_reset_is_handed_the_app_key(self):
        reference = "op://home-ops/arc-github-app/github_app_private_key"
        for job in self.NODE_JOBS + self.GUEST_JOBS:
            with self.subTest(job=job):
                # The job asks for the key whether or not its entry names it.
                self.reset(also_read=[reference])
                _, child = self.run_windows(job)
                self.assertEqual(child["reads"][reference],
                                 APP_KEY_TEXT if job == "windows-ci:deploy-reset" else None)
                fetched = any(words[0] == "read" and "github_app_private_key" in words[-1] for words in self.calls())
                self.assertEqual(fetched, job == "windows-ci:deploy-reset")

    def test_requested_the_probe_gets_the_inventory_as_a_private_file_and_leaves_no_copy(self):
        receipt, child = self.run_windows("windows-ci:probe")
        [argument] = [word for word in child["argv"] if word.startswith("--inventory=")]
        path = argument.split("=", 1)[1]
        self.assertEqual(child["handed"]["--inventory"], INVENTORY + "\n")
        self.assertFalse(os.path.exists(path))
        self.assertNotIn("192.0.2.77", json.dumps(receipt) + json.dumps(child["argv"]) + json.dumps(child["env"]))

    def test_requested_the_guest_connection_count_outlasts_the_run(self):
        paths = []
        for job in ("windows-ci:deploy", "windows-ci:probe"):
            self.reset()
            _, child = self.run_windows(job)
            paths.append(child["env"]["HOME_OPS_CONNECTION_LOG"])
        home = pwd.getpwuid(os.getuid()).pw_dir
        self.assertEqual(paths, [home + "/.local/state/home-ops/windows-ci-connections"] * 2)
        self.assertTrue(Path(paths[0]).parent.is_dir())

    # "A job that changes something returns only its receipt", so what HOO-795 has to know goes there.
    def test_requested_a_changing_job_reports_its_notes_without_values_or_addresses(self):
        kept = ["The VM is started", "Target 2 - refused"]
        written = [kept[0], "The node is 192.0.2.42", "The router is " + ROUTER_MAC, "Hello node-two", kept[1]]
        for exit_code, expected in ((0, (0, "OK")), (1, (1, "JOB"))):
            with self.subTest(exit=exit_code):
                self.reset(notes=written, exit=exit_code)
                code, receipt = self.run_job("windows-ci:probe", platform="linux")
                self.assertEqual((code, receipt["STAGE"]), expected, receipt)
                text = (FIXTURE / "out/receipt").read_text()
                self.assertEqual([line for line in text.splitlines() if line.startswith("NOTE=")],
                                 ["NOTE=" + line for line in kept])

    def test_requested_the_router_mac_job_prints_the_address_and_no_other(self):
        code, receipt = self.run_job("windows-ci:router-mac", "--output", str(FIXTURE / "out/output"),
                                     platform="linux")
        self.assertEqual((code, receipt["STAGE"]), (0, "OK"), receipt)
        self.assertEqual((FIXTURE / "out/output").read_text(), "ROUTER_MAC=%s\n" % ROUTER_MAC)
        [child] = self.seen()
        self.assertEqual(child["argv"][-4:-1], ["-l", "root", "192.0.2.66"])

    def test_requested_a_router_mac_that_is_not_one_address_stops_before_the_vault(self):
        for given in ("ff:ff:ff:ff:ff:ff", "01:11:22:33:44:55", "02:11:22:33:44:55 x", "02-11-22-33-44-55"):
            with self.subTest(given=given):
                self.reset()
                code, receipt = self.run_job("windows-ci:deploy-reset", "--input", given, platform="linux")
                self.assertEqual((code, receipt["STAGE"]), (1, "INPUT"), receipt)
                self.assertEqual(self.calls(), [])


class Jobs(WindowsCiJobs, Harness):
    stand_ins = {"stand-in:handed": {
        "changes": False, "firstmate": True, "timeoutSeconds": 60, "target": "stand-in:handed", "tools": ["go"],
        "reads": ["op://home-ops/mac-mini/ip"], "args": ["--key={file:machine_key}", "--host-keys={file:host_keys}"],
        "files": {name: {"sha256": hashlib.sha256(content).hexdigest()} for name, content in HANDED.items()}}}

    def reset(self, change=None, **behaviour):
        for name, content in HANDED.items():
            (FIXTURE / "handed").mkdir(exist_ok=True)
            (FIXTURE / "handed" / name).write_bytes(content)
        return super().reset(change, **behaviour)

    # HOO-1056: "token removed from child environments, no secret in arguments, output or files".
    # Rule, checked on every job of the list: nothing a job starts is handed the service token or a private key
    # that was loaded into its agent.
    def test_requested_no_job_is_handed_the_token_or_a_loaded_key(self):
        for job, entry in self.jobs.items():
            with self.subTest(job=job):
                data = self.reset()
                code, receipt = self.run_job(job, *self.inputs(job))
                self.assertEqual((code, receipt["STAGE"]), (0, "OK"), receipt)
                private = data["private"]
                # A job that records no child would pass every check below.
                self.assertTrue(self.seen())
                for child in self.seen():
                    handed = json.dumps([child["argv"], child["env"]])
                    self.assertNotIn(TOKEN, handed)
                    self.assertEqual([key for key in private if key in handed], [])
                    self.assertEqual([hit for hit in child["held"] if hit[1] in (TOKEN, *private)], [])
                    if job.endswith(":ssh-check"):
                        # The check asks its machine for its name over one sign-in, and nothing else.
                        self.assertEqual([child["argv"][-1] for child in self.seen()], ["hostname"])
                    if entry.get("sshKeys"):
                        items = [reference.split("/")[3] for reference in entry["sshKeys"]]
                        keys = [data["vaults"]["home-ops"][item]["public key"].split()[1] for item in items]
                        # ssh-agent holds a key once, however many of the items share it.
                        self.assertEqual(sorted(line.split()[1] for line in child["agent"].splitlines()), sorted(set(keys)))
                    else:
                        self.assertIsNone(child["agent"])
                self.assertNoAgent()

    # HOO-1328: the NAS's key is found by comparing key IDs only, those 1Password holds included.
    def test_requested_the_key_id_job_gets_each_saved_key_id_in_its_own_variable(self):
        data = self.reset()
        code, receipt = self.run_job("truenas:b2-key-ids", *self.inputs("truenas:b2-key-ids"))
        self.assertEqual((code, receipt["STAGE"], receipt["CHANGES"]), (0, "OK", "no"), receipt)
        [child] = self.seen()
        home = data["vaults"]["home-ops"]
        for name, item, field in (("HOME_OPS_B2_TRUENAS_KEY_ID", "truenas", "b2-key-id"),
                                  ("HOME_OPS_B2_VELERO_KEY_ID", "velero", "key-id"),
                                  ("HOME_OPS_B2_TERRAFORM_KEY_ID", "terraform-state", "key-id")):
            self.assertEqual(child["env"][name], home[item][field])

    # HOO-1363: "The rebuild saves it, and the next deploy goes on". The key-ID job reads the NAS and the backup server,
    # whose older host key copies nothing can edit.
    def test_requested_the_key_id_job_pins_each_machine_to_the_key_a_rebuild_saved(self):
        rebuilt = {machine: key_pair(machine + "-rebuilt")[1] for machine in ("truenas", "pbs")}
        for case, own in (("the keys a rebuild saved", rebuilt), ("no key in either machine's own item", {})):
            with self.subTest(case):
                def change(data):
                    for machine in ("truenas", "pbs"):
                        data["vaults"]["home-ops"][machine].pop("ssh-host-key", None)
                        if machine in own:
                            data["vaults"]["home-ops"][machine]["ssh-host-key"] = own[machine]

                home = self.reset(change)["vaults"]["home-ops"]
                code, receipt = self.run_job("truenas:b2-key-ids", *self.inputs("truenas:b2-key-ids"))
                self.assertEqual((code, receipt["STAGE"]), (0, "OK"), receipt)
                [child] = self.seen()
                for machine, name in (("truenas", "HOME_OPS_CHECK_KNOWN_HOSTS"), ("pbs", "HOME_OPS_PBS_KNOWN_HOSTS")):
                    trusted = own.get(machine, home[machine + "-firstmate-ssh"]["host-key"])
                    self.assertEqual(child["files"][name].split(),
                                     [home[machine]["ip"], *trusted.split()[:2]])

    # HOO-1145: the move's reads on the Proxmox nodes sign in with firstmate's key, each node only to its saved host
    # key.
    def test_requested_a_node_read_job_gets_each_nodes_address_and_host_key(self):
        data = self.reset()
        code, receipt = self.run_job("k8s-main:move-plan", *self.inputs("k8s-main:move-plan"))
        self.assertEqual((code, receipt["STAGE"], receipt["CHANGES"]), (0, "OK", "no"), receipt)
        [child] = self.seen()
        home = data["vaults"]["home-ops"]
        key = home["proxmox-firstmate-ssh"]
        for node, prefix in (("pve-next", "HOME_OPS_PVE_NEXT"), ("pve-node-2", "HOME_OPS_PVE_NODE_2")):
            self.assertEqual(child["env"][prefix + "_HOST"], home[node]["host"])
            self.assertEqual(child["files"][prefix + "_KNOWN_HOSTS"].split()[:3],
                             [home[node]["host"], *key["host-key-" + node].split()[:2]])
        self.assertEqual(child["files"]["HOME_OPS_IDENTITY"].split(), key["public key"].split()[:2])

    # HOO-1363: "The rebuild saves it, and the next deploy goes on". The rebuild saves the new key in the machine's own
    # item, and the older copy beside firstmate's login key, which nothing can edit, still holds the old one.
    def test_requested_a_job_signs_in_only_to_the_key_a_rebuild_saved(self):
        new = key_pair("rebuilt")[1]
        data = self.reset(lambda data: data["vaults"]["home-ops"]["pve-next"].update({"ssh-host-key": new}))
        code, receipt = self.run_job("k8s-main:move-plan", *self.inputs("k8s-main:move-plan"))
        self.assertEqual((code, receipt["STAGE"]), (0, "OK"), receipt)
        [child] = self.seen()
        older = data["vaults"]["home-ops"]["proxmox-firstmate-ssh"]
        for prefix, key in (("HOME_OPS_PVE_NEXT", new), ("HOME_OPS_PVE_NODE_2", older["host-key-pve-node-2"])):
            self.assertEqual(child["files"][prefix + "_KNOWN_HOSTS"].split()[1:3], key.split()[:2])

    # The same words: a deploy refuses a saved field that is not one whole key, so a job may not take the key it starts
    # with, nor fall back to the older copy.
    def test_requested_a_job_does_not_start_on_a_field_that_is_not_one_key(self):
        saved, other = key_pair("saved")[1], key_pair("other")[1]
        for title, field, text in (("pve-next", "ssh-host-key", saved + "\n" + other),
                                   ("pve-next", "ssh-host-key", saved[:40]),
                                   ("proxmox-firstmate-ssh", "host-key-pve-node-2", saved + "\n" + other),
                                   ("proxmox-firstmate-ssh", "public key", saved + "\n" + other)):
            with self.subTest(field=field, text=text):
                self.reset(lambda data: data["vaults"]["home-ops"][title].update({field: text}))
                code, receipt = self.run_job("k8s-main:move-plan", *self.inputs("k8s-main:move-plan"))
                self.assertEqual((code, receipt["STAGE"], receipt.get("FIELD")),
                                 (1, "FIELD_FORMAT", title + "/" + field), receipt)
                self.assertEqual(self.seen(), [])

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
        self.assertEqual(child["reads"]["op://home-ops/pbs/backup-password"], home["pbs"]["backup-password"])
        # It signs in with a key, so the server's password is not handed over.
        self.assertIsNone(child["reads"].get("op://home-ops/pbs/password"))
        self.assertEqual(child["reads"]["op://home-ops/andrew-mbp/public-key"], home["andrew-mbp"]["public-key"])
        self.assertEqual(child["reads"]["op://home-ops/nut/monitor-password"], home["nut"]["monitor-password"])
        self.assertIsNone(child["reads"]["op://home-ops/unifi/password"])
        self.assertIsNone(child["reads"]["op://Private/andrew-mbp/public key"])
        self.assertNotEqual(child["listed"], 0)
        # "Read by vault and item ID": one request each, none by name, none twice.
        reads = [call[-1] for call in self.calls() if call[0] == "read"]
        self.assertEqual(len(reads), len(set(reads)))
        self.assertEqual(len(reads), 12)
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
        self.assertRegex(child["env"]["HOME"], r"^/tmp/hop-\w+/job-\w+/home$")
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
        self.assertEqual(len([call for call in self.calls() if call[0] == "read"]), 9)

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
            # Four values, and the machine's own host key field, which is absent here.
            self.assertEqual(len([call for call in self.calls() if call[0] == "read"]), 5)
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

    # HOO-1197: "the launcher writes a pinned known_hosts", and the Mac mini's targets have to accept that file.
    def test_requested_a_mac_mini_job_gets_that_machines_host_key_and_identity(self):
        parts = {"mac-mini:deploy-crew-tools": "--part=crew-tools",
                 "mac-mini:deploy-crew-signing": "--part=crew-signing",
                 "mac-mini:deploy-unreal-tools": "--part=unreal-tools", "mac-mini:deploy-repository": "--part=repository",
                 "mac-mini:verify-repository": "--part=verify-repository", "mac-mini:verify": None}
        crew = "op://home-ops/mac-mini-crew-signing/"
        windows = ["op://home-ops/windows-dev/ip", "op://home-ops/windows-dev/repository-path"]
        unlisted = "op://home-ops/unifi/password"
        for job, part in parts.items():
            with self.subTest(job=job):
                # Each job asks for both halves of the signer, the repository's Windows fields and a field of another
                # system, whatever it lists.
                data = self.reset(also_read=[crew + "private-key", crew + "public-key", *windows, unlisted])
                code, receipt = self.run_job(job, *self.inputs(job))
                self.assertEqual(code, 0, receipt)
                [child] = self.seen()
                public = self.items["home-ops"]["mac-mini-firstmate-ssh"]["public key"].rsplit(" ", 1)[0]
                self.assertEqual(child["files"], {"HOME_OPS_KNOWN_HOSTS": "192.0.2.60 %s\n" % public,
                                                  "HOME_OPS_IDENTITY": public + "\n"})
                self.assertEqual([word for word in child["argv"] if word.startswith("--part=")],
                                 [part] if part else [])
                # The crew's signing key goes to the signing job alone.
                for field in ("private-key", "public-key"):
                    held = data["vaults"]["home-ops"]["mac-mini-crew-signing"][field]
                    self.assertTrue(child["reads"][crew + field] ==
                                    (held if job == "mac-mini:deploy-crew-signing" else None), field)
                # The private repository's address and path go to the two repository jobs alone.
                for reference in windows:
                    held = data["vaults"]["home-ops"]["windows-dev"][reference.rsplit("/", 1)[1]]
                    self.assertEqual(child["reads"][reference], held if part and part.endswith("repository") else None,
                                     reference)
                self.assertIsNone(child["reads"][unlisted])
                # HOO-1600: "take the .xip path as an input".
                self.assertEqual([word for word in child["argv"] if word.startswith("--xcodeXip=")],
                                 ["--xcodeXip=/Users/operator/Xcode_27.3.xip"] if job == "mac-mini:deploy-unreal-tools"
                                 else [])

    # HOO-1197: "A job cannot use files another crew task handed over ... Pin each to a reviewed checksum and refuse
    # the job when one is absent or differs."
    def test_requested_a_handed_file_reaches_the_job_as_reviewed(self):
        for what, change in (("as handed", None), ("replaced after its check", lambda data: data.update(swap=True))):
            with self.subTest(what):
                self.reset(change)
                code, receipt = self.run_job("stand-in:handed", *self.inputs("stand-in:handed"))
                self.assertEqual((code, receipt["STAGE"]), (0, "OK"), receipt)
                [child] = self.seen()
                self.assertEqual(child["handed"], {"--key": HANDED["machine_key"].decode(),
                                                   "--host-keys": HANDED["host_keys"].decode()})
                self.assertEqual((FIXTURE / "handed/machine_key").read_bytes() == HANDED["machine_key"], change is None)

    def test_requested_a_handed_file_that_is_absent_or_differs_stops_before_any_vault_request(self):
        path = FIXTURE / "handed/machine_key"
        key, both = ["--handed", "machine_key", str(path)], self.inputs("stand-in:handed")
        content = HANDED["machine_key"]

        def replaced(make):
            path.unlink()
            make()

        cases = [
            ("not handed", lambda: None, both[3:], "machine_key"),
            ("no file there", path.unlink, both, "machine_key"),
            ("one byte changed", lambda: path.write_bytes(content.replace(b"OMqq", b"OMqr")), both, "machine_key"),
            ("a line added", lambda: path.write_bytes(content * 2), both, "machine_key"),
            ("the last line break gone", lambda: path.write_bytes(content.rstrip()), both, "machine_key"),
            ("empty", lambda: path.write_bytes(b""), both, "machine_key"),
            ("a host key added past the 64 KiB", lambda: path.with_name("host_keys").write_bytes(
                HANDED["host_keys"] + HOST_KEY.replace(b".70", b".71")), both, "host_keys"),
            ("a folder", lambda: replaced(path.mkdir), both, "machine_key"),
            ("a pipe nobody writes to", lambda: replaced(lambda: os.mkfifo(path)), both, "machine_key"),
            ("a file the entry does not name", lambda: None, both + ["--handed", "other", str(path)], None),
            ("one name twice", lambda: None, both + key, None),
        ]
        for what, arrange, extra, name in cases:
            with self.subTest(what):
                self.reset()
                arrange()
                code, receipt = self.run_job("stand-in:handed", *extra)
                self.assertEqual((code, receipt["STAGE"], receipt.get("FILE")), (1, "HANDED_FILE", name), receipt)
                self.assertEqual((self.calls(), self.seen()), ([], []))
                if path.is_dir():
                    path.rmdir()
                path.unlink(missing_ok=True)
        with self.subTest("a job that expects none"):
            self.reset()
            code, receipt = self.run_job("mac-mini:deploy-crew-tools", *key)
            self.assertEqual((code, receipt["STAGE"]), (1, "HANDED_FILE"), receipt)
            self.assertEqual((self.calls(), self.seen()), ([], []))

    # HOO-1105: the kubeconfig is "kept inside --kubeconfig <(op read ...) and never saved or shown".
    # HOO-1145: the job list's "node readiness" check fails unless k8s-main is Ready.
    def test_requested_node_ready_fails_unless_the_node_is_ready(self):
        for not_ready, expected in ((False, (0, "OK")), (True, (1, "JOB"))):
            with self.subTest(not_ready=not_ready):
                self.reset(not_ready=not_ready)
                code, receipt = self.run_job("k8s-main:node-ready", "--output", str(FIXTURE / "out/output"))
                self.assertEqual((code, receipt["STAGE"]), expected, receipt)
                waited = [child["argv"] for child in self.seen() if "wait" in child["argv"]]
                self.assertEqual([argv[argv.index("wait"):] for argv in waited],
                                 [["wait", "--for=condition=Ready", "node/k8s-main", "--timeout=60s"]])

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

    # HOO-1313: the read job takes its key from Infinitary Secrets, and no key is printed.
    # Rule, checked on every job of the list with both values handed to the run: only a job whose entry names a kept
    # value gets it, and its saved output holds none.
    def test_requested_a_kept_value_reaches_only_the_job_that_names_it_and_no_output(self):
        for job, entry in self.jobs.items():
            with self.subTest(job=job):
                self.reset()
                code, receipt = self.run_job(job, *self.inputs(job))
                self.assertEqual((code, receipt["STAGE"]), (0, "OK"), receipt)
                named = {name: KEPT[name] for name in entry.get("kept", [])}
                [*children] = self.seen()
                # Each variable where the entry names it, and no kept value in an argument or another variable.
                self.assertEqual([{name: child["env"][name] for name in KEPT if name in child["env"]}
                                  for child in children], [named for _ in children])
                for child in children:
                    rest = json.dumps([child["argv"], {k: v for k, v in child["env"].items() if k not in named}])
                    self.assertEqual([value for value in KEPT.values() if value in rest], [])
                    # The job's `op` answers only for vault fields.
                    self.assertEqual([value for value in child.get("op_reads", []) if value], [])
                if self.jobs[job].get("output"):
                    output = (FIXTURE / "out/output").read_text()
                    self.assertEqual([value for value in KEPT.values() if value in output], [])
        with self.subTest("a job that was not handed one"):
            self.reset()
            code, receipt = self.run_job("truenas:b2-read", *self.inputs("truenas:b2-read"),
                                         kept={"HOME_OPS_KEPT_B2_KEY_ID": "0000standinkeyid000000012"})
            self.assertEqual((code, receipt["STAGE"], receipt["FIELD"]), (1, "KEPT", "HOME_OPS_KEPT_B2_KEY"))
            self.assertEqual((self.calls(), self.seen()), ([], []))

    # HOO-1105: "Give a rate limit its own code; never retry in a loop."
    # Rule, checked at every 1Password request of every job: a rate limit ends the run with exit 75 and STAGE
    # RATE_LIMIT, no further request follows, and the job never starts.
    def test_requested_a_rate_limit_at_any_request_stops_the_run_without_a_retry(self):
        for job in self.jobs:
            self.reset()
            self.assertEqual(self.run_job(job, *self.inputs(job))[0], 0)
            total = len(self.calls())
            # A job with no vault field asks 1Password only for the vaults the token reads.
            self.assertGreaterEqual(total, 1 if self.jobs[job].get("kept") else 3)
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
            # HOO-1145: only Andrew's word that the storage cables are in starts the check that needs them.
            ("k8s-main:iscsi-verify", [], None, "INPUT"),
            ("k8s-main:iscsi-verify", ["--input", "yes"], None, "INPUT"),
            ("pbs:deploy", ["--input", "0", "--output", output], None, "INPUT"),
            ("pbs:deploy", ["--input", "0"], duplicate, "ITEM_LOOKUP"),
            ("pbs:deploy", ["--input", "0"], without("andrew-mbp"), "ITEM_LOOKUP"),
            ("pbs:deploy", ["--input", "0"], lambda data: data["vaults"]["home-ops"]["pbs"].pop("backup-password"),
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
                # JOB_LIST and INPUT stop before the launcher's first vault call, so op must not have run.
                if stage in ("JOB_LIST", "INPUT"):
                    self.assertEqual(self.calls(), [])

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
            ("0", field("pbs", "backup-password", "abc"), "FIELD_FORMAT", "pbs/backup-password"),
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
        for job, named in (("pbs:deploy", {"ansible-galaxy", "ansible-playbook", "sshpass"}), ("unifi:probe", set()),
                           ("mac-mini:deploy-crew-tools", {"ansible-playbook"}), ("stand-in:handed", {"go"}),
                           ("k8s-main:vm-no-change", {"terraform"}), ("truenas:b2-read", set()),
                           ("truenas:b2-restore", {"rclone"})):
            with self.subTest(job=job):
                self.reset()
                code, receipt = self.run_job(job, *self.inputs(job))
                self.assertEqual(code, 0, receipt)
                [found] = [child["found"] for child in self.seen()]
                self.assertEqual({name for name, path in found.items() if path}, named)
                for name in named:
                    self.assertRegex(found[name], r"^/tmp/hop-\w+/job-\w+/bin/%s$" % name)

    # The ask: "rclone at one pinned version", and a job that "restores one small older version". Another rclone is in
    # each place the launcher takes a program from.
    def test_requested_the_restore_job_restores_with_the_pinned_rclone_or_stops(self):
        other = STORE / "rclone"
        links = [folder / "rclone" for folder in (PROFILE, MAC_PROFILE, SSHPASS.parent, Path("/usr/bin"))]
        away = RCLONE.with_name("rclone.away")
        try:
            shutil.copy(RCLONE, other)
            for link in links:
                link.symlink_to(other)
            code, receipt = self.run_job("truenas:b2-restore", *self.inputs("truenas:b2-restore"))
            self.assertEqual((code, receipt["STAGE"]), (0, "OK"), receipt)
            [child] = self.seen()
            self.assertEqual(child["env"]["HOME_OPS_B2_REQUEST"], "restore")
            self.assertEqual(child["rclone"], "%s\n" % RCLONE)
            RCLONE.rename(away)
            for case in ("missing", "a link to another rclone in the Nix store"):
                with self.subTest(case):
                    self.reset()
                    if case != "missing":
                        RCLONE.symlink_to(other)
                    code, receipt = self.run_job("truenas:b2-restore", *self.inputs("truenas:b2-restore"))
                    self.assertEqual((code, receipt["STAGE"], receipt.get("TOOL")), (1, "TOOL", "rclone"), receipt)
                    self.assertEqual((self.calls(), self.seen()), ([], []))
        finally:
            for link in (*links, other):
                link.unlink(missing_ok=True)
            if away.exists():
                away.replace(RCLONE)

    def test_requested_a_missing_or_loosely_held_tool_stops_before_any_vault_request(self):
        # Only the Mac runs the deploy, so firstmate's tool checks are those of the read that names a tool.
        jobs = {"linux": "cluster:status", "darwin": "pbs:deploy"}

        def run_tool_job(platform, name=None):
            self.reset()
            # HOO-1197: "The Windows build calls go ... add it with the same ownership checks".
            job = {"go": "stand-in:handed", "rclone": "truenas:b2-restore"}.get(name, jobs[platform])
            return self.run_job(job, *self.inputs(job), platform=platform)

        def refused(name, platform):
            code, receipt = run_tool_job(platform, name)
            self.assertEqual((code, receipt["STAGE"], receipt.get("TOOL")), (1, "TOOL", name), receipt)
            self.assertEqual((self.calls(), self.seen()), ([], []))

        for path, name, platform in ((STAND_IN_KUBECTL, "kubectl", "linux"), (SSHPASS, "sshpass", "darwin"),
                                     (STORE / "go", "go", "linux"), (RCLONE, "rclone", "linux"),
                                     (STORE / "ansible-playbook", "ansible-playbook", "darwin")):
            with self.subTest(tool=name):
                path.chmod(0o775)
                try:
                    refused(name, platform)
                finally:
                    path.chmod(0o755)
                path.rename(path.with_name(name + ".away"))
                try:
                    refused(name, platform)
                finally:
                    path.with_name(name + ".away").rename(path)
        for profile, name, platform in ((PROFILE, "kubectl", "linux"), (PROFILE, "go", "linux"),
                                        (MAC_PROFILE, "ansible-galaxy", "darwin")):
            link = profile / name
            link.unlink()
            link.symlink_to(SSHPASS)
            try:
                with self.subTest("a profile program leading out of the Nix store", platform=platform):
                    refused(name, platform)
            finally:
                link.unlink()
                link.symlink_to(STORE / name)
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
                        code, receipt = run_tool_job(platform)
                        self.assertEqual((code, receipt["STAGE"]), (0, "OK"), receipt)
                    elif platform == "darwin":
                        refused("ansible-galaxy", platform)
                    else:
                        # op is in the store too, so a Linux run stops before it reads the job list.
                        code, receipt = run_tool_job(platform)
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

    # HOO-1147: "Mark each list entry that may run on firstmate", which is only one whose route was read. Checked on
    # every entry of the committed list.
    def test_requested_each_job_marked_for_firstmate_runs_the_route_that_was_reviewed(self):
        marked = {name: job for name, job in json.loads(self.listed).items() if job.get("firstmate")}
        self.assertEqual([name for name, job in marked.items() if not LAUNCHER.runs_on_firstmate(name, job)], [])

    # HOO-1147: "refuses the classes that never run there: pve-next and settings both Proxmox nodes share, firstmate's
    # own machine, router and switch changes, TrueNAS deploys and upgrades, deleting or restoring backups", also a job
    # that says of itself that it only reads.
    def test_requested_a_marked_job_of_a_class_that_never_runs_on_firstmate_stops_before_its_tools_and_the_vault(self):
        reads = {"changes": False, "firstmate": True, "timeoutSeconds": 60}
        probe, status, crew = (self.jobs[name] for name in ("unifi:probe", "cluster:status", "mac-mini:deploy-crew-tools"))
        disguised = {
            "a command that deploys, listed as a read": ("pve:status", dict(reads, command=["bash", "deploy.sh"])),
            "a change under a read's target name": ("pbs:deploy-probe", dict(reads, target="pbs:deploy-probe")),
            "a router change under a reviewed name": ("unifi:probe", dict(probe, target="unifi:storage-apply")),
            "a restore under a reviewed name": ("cluster:status", dict(status, command=["bash", "restore.sh"])),
            "an argument added to a reviewed command": ("cluster:status", dict(status, args=["--apply"])),
            "a reviewed route that now says it changes": ("unifi:probe", {**probe, "changes": True, "output": False}),
            "a variable that changes what a reviewed command runs":
                ("cluster:status", dict(status, env=dict(status["env"], BASH_ENV="scripts/bin/restore.sh"))),
            "another part of the Mac mini's deploy under a reviewed name":
                ("mac-mini:deploy-crew-tools", dict(crew, args=["--part=op"])),
            "the backup server's deploy": ("pbs:deploy", dict(self.jobs["pbs:deploy"], firstmate=True)),
        }
        # No job finds its tools, so a stop at this stage comes before they are looked for.
        PROFILE.rename(PROFILE.with_name("away"))
        PROFILE.mkdir()
        (PROFILE / "op").symlink_to(STORE / "op")
        try:
            for what, (name, job) in disguised.items():
                with self.subTest(what):
                    self.reset()
                    self.commit(json.dumps(dict(self.jobs, **{name: job})))
                    code, receipt = self.run_job(name, platform="linux")
                    self.assertEqual((code, receipt["STAGE"]), (1, "NOT_ON_FIRSTMATE"), receipt)
                    self.assertEqual((self.calls(), self.seen()), ([], []))
        finally:
            shutil.rmtree(PROFILE)
            PROFILE.with_name("away").rename(PROFILE)

    # HOO-1147: "Keep pbs:deploy off on firstmate", and no unmarked entry runs there. Checked on every entry of the
    # committed list, with and without its mark.
    def test_requested_only_a_marked_job_runs_on_firstmate(self):
        listed = json.loads(self.listed)
        self.assertNotIn("firstmate", listed["pbs:deploy"])
        for job in listed.values():
            job.pop("firstmate", None)
        # HOO-1197: a changing job that is marked runs there, inside the one unit that keeps both safety rules.
        with self.subTest("a changing job that is marked"):
            self.reset()
            code, receipt = self.run_job("mac-mini:deploy-crew-tools", platform="linux")
            self.assertEqual((code, receipt["STAGE"], receipt["CHANGES"]), (0, "OK", "yes"), receipt)
            [child] = self.seen()
            self.assertRegex(child["cgroup"], r"/home-ops-changing-job\.service$")
        for text in (self.listed, json.dumps(listed)):
            self.commit(text)
            for name, job in json.loads(text).items():
                if job.get("firstmate"):
                    continue
                with self.subTest(job=name):
                    self.reset()
                    code, receipt = self.run_job(name, *self.inputs(name), platform="linux")
                    self.assertEqual((code, receipt["STAGE"]), (1, "NOT_ON_FIRSTMATE"), receipt)
                    self.assertEqual((self.calls(), self.seen()), ([], []))
        with self.subTest("the owner's Mac still runs it"):
            self.reset()
            code, receipt = self.run_job("pbs:deploy", "--input", "0", platform="darwin")
            self.assertEqual((code, receipt["STAGE"]), (0, "OK"), receipt)


# HOO-1144: the seven Windows CI jobs of HOO-795, "approved from the phone", with "both the node and guest keys"
# loaded "safely, both host keys pinned, the App key given only to deploy-reset, the probe inventory's source and
# private handoff". Each runs by the committed entry on firstmate's platform.


if __name__ == "__main__":
    main()
