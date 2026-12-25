"""Runs inside the Ubuntu 24.04 test container (tests/test_gcx.py) as root.

Sets up the account `tester` as the guest has it after a boot: a Login keyring nobody opens, a
Default keyring with a password of its own, and a display nobody looks at. Then it runs deploy's
tasks/gcx.yml and starts `gcx` by name, against two stand-in Grafana servers that write down every
credential they receive. Prints one JSON object. Every token and password is invented here.
"""
import base64
import http.server
import itertools
import json
import os
import pathlib
import pwd
import subprocess
import threading
import time

LOGIN_PASSWORD, DEFAULT_PASSWORD = b"made-up account pw", b"made-up keyring pw"
TOKEN, NEW_TOKEN = "glsa_madeUpStoredToken_00000001", "glsa_madeUpStoredToken_00000002"
GCX_OWN, OTHER_OWN, CALLERS = "glsa_madeUpLoginToken_0001", "glsa_madeUpOtherToken_0001", "glsa_madeUpCallersToken_01"
HOME_URL, OTHER_URL = "http://127.0.0.1:3000", "http://127.0.0.1:3001"
HOME = pathlib.Path("/home/tester")
GCX = HOME / "go/bin/gcx"
ATTRIBUTES = ["service", "grafana", "cluster", "home-ops", "user", "firstmate"]

# What Grafana 13.3.1 answers a Viewer token at /api/org, anybody at /api/health and a wrong token.
ORG = (b'{"id":1,"name":"Main Org.","address":{"address1":"","address2":"","city":"","zipCode":"","state":"",'
       b'"country":""}}')
HEALTH = b'{"database":"ok","version":"13.3.1","commit":"da3aa3ff574e7dbbf808c66b6daa744defed0441"}'
WRONG = b'{"extra":null,"message":"Invalid API key","messageId":"api-key.invalid","statusCode":401,"traceID":""}'
received = []


class Grafana(http.server.BaseHTTPRequestHandler):
    def answer(self):
        self.rfile.read(int(self.headers.get("Content-Length") or 0))
        sent = self.headers.get("Authorization", "")
        kind, _, value = sent.partition(" ")
        if kind == "Basic":
            value = base64.b64decode(value).decode()
        received.append((self.server.server_port, self.path, value, dict(self.headers)))
        known = {3000: (TOKEN, NEW_TOKEN, GCX_OWN), 3001: (OTHER_OWN, CALLERS)}[self.server.server_port]
        status, body = 404, b'{"message":"Not found"}'
        if self.path == "/api/health":
            status, body = 200, HEALTH
        elif value not in known:
            status, body = 401, WRONG
        elif self.path.split("?")[0] == "/api/org":
            status, body = 200, ORG
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    do_GET = do_POST = do_PUT = do_HEAD = answer

    def log_message(self, *_):
        pass


for port in (3000, 3001):
    threading.Thread(target=http.server.ThreadingHTTPServer(("127.0.0.1", port), Grafana).serve_forever, daemon=True).start()

subprocess.run(["useradd", "--create-home", "--shell", "/bin/bash", "tester"], check=True)
UID = pwd.getpwnam("tester").pw_uid
RUNTIME = f"/run/user/{UID}"
os.makedirs(RUNTIME)
os.chown(RUNTIME, UID, UID)
BUS = f"unix:path={RUNTIME}/bus"
# The bus starts the keyring daemon and its prompter, so a prompt can only appear with the display here.
ENV = {"HOME": str(HOME), "USER": "tester", "PATH": f"{HOME}/.local/bin:{HOME}/go/bin:/usr/local/bin:/usr/bin:/bin",
       "XDG_RUNTIME_DIR": RUNTIME, "DBUS_SESSION_BUS_ADDRESS": BUS, "DISPLAY": ":99",
       "DO_NOT_TRACK": "1", "GCX_NO_UPDATE_NOTIFIER": "1", "ANSIBLE_NOCOLOR": "1",
       "ANSIBLE_LOCALHOST_WARNING": "False", "ANSIBLE_INVENTORY_UNPARSED_WARNING": "False"}


def as_tester(command, data=b"", env=ENV, timeout=60, cwd=HOME):
    """Status, output and seconds. A program that outlives the timeout has the status `timeout`."""
    start = time.monotonic()
    process = subprocess.Popen(
        ["setpriv", "--reuid=tester", "--regid=tester", "--init-groups", *map(str, command)],
        stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, env=env, cwd=cwd)
    try:
        stdout, stderr = process.communicate(data, timeout=timeout)
        status = process.returncode
    except subprocess.TimeoutExpired:
        process.kill()
        stdout, stderr = process.communicate()
        status = "timeout"
    return {"status": status, "stdout": stdout.decode(errors="replace"), "stderr": stderr.decode(errors="replace"),
            "seconds": time.monotonic() - start}


def done(command, data=b"", **options):
    answer = as_tester(command, data, **options)
    assert answer["status"] == 0, (command, answer)
    return answer["stdout"]


# gnome-keyring can serve a connection's first call before it has recorded the caller
# (https://gitlab.gnome.org/GNOME/gnome-keyring/-/issues/206). It then answers SearchItems with an
# error, and reading Locked ends the daemon. So a reader asks everything over one connection, whose
# first answer is not used. A Secret Service session, too, ends with the connection that opened it.
READER = r"""
import json, sys
from gi.repository import Gio, GLib
ROOT, SERVICE = "/org/freedesktop/secrets", "org.freedesktop.Secret.Service"
bus = Gio.bus_get_sync(Gio.BusType.SESSION)
def call(path, interface, method, arguments):
    return bus.call_sync("org.freedesktop.secrets", path, interface, method, arguments, None,
                         Gio.DBusCallFlags.NONE, 10000, None).unpack()
def read(path, interface, name):
    return call(path, "org.freedesktop.DBus.Properties", "Get", GLib.Variant("(ss)", (interface, name)))[0]
call(ROOT, SERVICE, "ReadAlias", GLib.Variant("(s)", ("default",)))
"""
READ_KEYRINGS = READER + r"""
print(json.dumps({path.rsplit("/", 1)[1]: read(path, "org.freedesktop.Secret.Collection", "Locked")
                  for path in read(ROOT, SERVICE, "Collections") if not path.endswith("/session")}))
"""
# secret-tool names an item without its keyring, so this asks for the items and their secrets itself.
READ_ITEMS = READER + r"""
unlocked, locked = call(ROOT, SERVICE, "SearchItems", GLib.Variant("(a{ss})", (dict(zip(sys.argv[1::2], sys.argv[2::2])),)))
session = call(ROOT, SERVICE, "OpenSession", GLib.Variant("(sv)", ("plain", GLib.Variant("s", ""))))[1]
secrets = call(ROOT, SERVICE, "GetSecrets", GLib.Variant("(aoo)", (unlocked, session)))[0]
print(json.dumps(sorted([[path.split("/")[-2], bytes(secrets[path][2]).decode()] for path in unlocked]
                        + [[path.split("/")[-2], None] for path in locked])))
"""


def keyrings():
    """Each keyring by the end of its path, and whether it is locked."""
    return json.loads(done(["/usr/bin/python3", "-c", READ_KEYRINGS]))


def stored():
    """Every item with the token's attributes, as [keyring, secret], the secret None in a locked keyring."""
    return json.loads(done(["/usr/bin/python3", "-c", READ_ITEMS, *ATTRIBUTES]))


def stop_keyring():
    """As a restart of the machine: the next daemon has the stored keyrings and no password."""
    subprocess.run(["pkill", "-f", "gcr-prompter"], check=False)
    subprocess.run(["pkill", "-x", "gnome-keyring-d"], check=False)
    while subprocess.run(["pgrep", "-x", "gnome-keyring-d"], capture_output=True).returncode == 0:
        time.sleep(0.05)


def open_login_keyring():
    done(["gnome-keyring-daemon", "--unlock", "--components=secrets"], LOGIN_PASSWORD)
    deadline = time.monotonic() + 10
    while "true" not in done(["gdbus", "call", "--session", "--dest", "org.freedesktop.DBus", "--object-path",
                              "/org/freedesktop/DBus", "--method", "org.freedesktop.DBus.NameHasOwner",
                              "org.freedesktop.secrets"]):
        assert time.monotonic() < deadline, "the Secret Service never appeared on the bus"
        time.sleep(0.05)


def open_default_keyring():
    done(["unlock-keyring"], DEFAULT_PASSWORD)


def prompts():
    return subprocess.run(["pgrep", "-fc", "gcr-prompter"], capture_output=True, text=True).stdout.strip() != "0"


def gcx(*arguments, env=None, timeout=20, cwd=HOME, program="gcx"):
    """Starts gcx by name, as a shell does, and adds what the two servers received from it."""
    received.clear()
    answer = as_tester(["env", program, *arguments], env={**ENV, **(env or {})}, timeout=timeout, cwd=cwd)
    for name, port in (("home", 3000), ("other", 3001)):
        answer[name] = sorted({value for to, _, value, _ in received if to == port and value})
    # A token in any other header or in an address would miss the set above.
    answer["stored_at_other"] = any(
        token in path + json.dumps(headers) for to, path, _, headers in received if to == 3001
        for token in (TOKEN, NEW_TOKEN))
    return answer


PLAY = pathlib.Path("/play")
PLAY.mkdir()
for folder in ("files", "templates"):
    (PLAY / folder).symlink_to(f"/deployment/{folder}")
# The local connection, keeping a copy of every file Ansible puts on the target. Without pipelining,
# Ansible writes a task's module and arguments to a temporary file on the computer that runs the
# deploy and puts it there; over SSH a killed deploy leaves that file behind.
STAGED = pathlib.Path("/staged")
STAGED.mkdir()
os.chown(STAGED, UID, UID)
(PLAY / "connection_plugins").mkdir()
(PLAY / "connection_plugins" / "staging.py").write_text(f"""
DOCUMENTATION = \"\"\"
name: staging
short_description: local, keeping a copy of every file put on the target
extends_documentation_fragment: [connection_pipelining]
\"\"\"
import os, shutil
from ansible.plugins.connection.local import Connection as Local


class Connection(Local):
    def put_file(self, in_path, out_path):
        copy = os.path.join("{STAGED}", f"{{len(os.listdir('{STAGED}')):03d}}-{{os.path.basename(out_path)}}")
        shutil.copyfile(in_path, copy)
        super().put_file(in_path, out_path)
""")
(PLAY / "play.yml").write_text(
    "- hosts: localhost\n  connection: staging\n  gather_facts: false\n  vars_files: [/deployment/vars/main.yml]\n"
    "  tasks:\n    - ansible.builtin.import_tasks: /deployment/tasks/gcx.yml\n")
outputs = []


def deploy(token=None):
    """tasks/gcx.yml as deploy runs it: over SSH there is no bus address and no display."""
    variables = PLAY / "vars.json"
    variables.write_text(json.dumps({
        "ansible_python_interpreter": "/usr/bin/python3", "admin_username": "tester", "grafana_url": HOME_URL,
        **({"grafana_token": token} if token else {})}))
    environment = {key: value for key, value in ENV.items() if key not in ("DBUS_SESSION_BUS_ADDRESS", "DISPLAY")}
    answer = as_tester(["ansible-playbook", "-vvv", "--inventory", "localhost,", "--extra-vars", f"@{variables}",
                        PLAY / "play.yml"], env=environment, timeout=120)
    variables.unlink()
    text = answer.pop("stdout") + answer.pop("stderr")
    outputs.append(text)
    recap = text.rsplit("PLAY RECAP", 1)[-1]
    answer["changed"] = int(recap.split("changed=")[1].split()[0]) if "changed=" in recap else text[-2000:]
    answer["said_not_stored"] = "token was NOT stored" in text
    return answer


subprocess.Popen(["Xvfb", ":99"], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
while not os.path.exists("/tmp/.X11-unix/X99"):
    time.sleep(0.05)
done(["dbus-daemon", "--session", f"--address={BUS}", "--fork"])
# Every command line secret-tool is started with, to look for the token in.
real = pathlib.Path("/usr/bin/secret-tool")
real.rename("/usr/bin/secret-tool.real")
real.write_text('#!/bin/sh\necho "$0 $*" >>/tmp/secret-tool.calls\nexec /usr/bin/secret-tool.real "$@"\n')
real.chmod(0o755)
pathlib.Path("/tmp/secret-tool.calls").touch(mode=0o666)
os.chmod("/tmp/secret-tool.calls", 0o666)
done(["mkdir", "-p", GCX.parent, HOME / ".config/gcx", HOME / "folder"])
done(["cp", "/opt/gcx", GCX])
CONFIG = HOME / ".config/gcx/config.yaml"


def config(current):
    return f"""version: 1
stacks:
  home-ops: {{grafana: {{server: {HOME_URL}, auth-method: token, org-id: 1}}}}
  other: {{grafana: {{server: {OTHER_URL}, auth-method: token, org-id: 1}}}}
contexts:
  home-ops: {{stack: home-ops}}
  other: {{stack: other}}
current-context: {current}
"""


report = {}

# --- deploy while there is no keyring, and while the Default keyring is locked
report["deploy_without_keyring"] = deploy(TOKEN)
stop_keyring()
open_login_keyring()
done(["tee", CONFIG], config("home-ops").encode())
for stack, token in (("home-ops", GCX_OWN), ("other", OTHER_OWN)):
    done([GCX, "config", "set", f"stacks.{stack}.grafana.token", token])
report["gcx_before"] = gcx("api", "/api/org", program=GCX)
done(["python3", "/make-keyring.py", "Default Keyring"], DEFAULT_PASSWORD)
report["deploy_locked"] = deploy(TOKEN)
report["stored_locked"] = stored()

# --- deploy with the keyring open: first, again, with a new token and with the field empty
open_default_keyring()
report["deploy_first"] = deploy(TOKEN)
report["stored_first"] = stored()
report["deploy_again"] = deploy(TOKEN)
report["deploy_new"] = deploy(NEW_TOKEN)
report["stored_new"] = stored()
report["deploy_empty"] = deploy()
report["stored_empty"] = stored()
deploy(TOKEN)

# --- after a restart: first nothing is open, then only the Default keyring
stop_keyring()
report["keyrings_locked"] = keyrings()
report["gcx_locked"] = gcx("api", "/api/org")
report["prompt_locked"] = prompts()
open_default_keyring()
report["keyrings_after_restart"] = keyrings()
report["gcx_after_restart"] = gcx("api", "/api/org")
no_bus = {"DBUS_SESSION_BUS_ADDRESS": ""}
report["gcx_over_ssh"] = gcx("api", "/api/org", env=no_bus)
CONFIG.rename(CONFIG.with_suffix(".away"))
report["gcx_without_config"] = gcx("api", "/api/org")
CONFIG.with_suffix(".away").rename(CONFIG)
report["prompt_after_restart"] = prompts()
# The control: what the same command does when the launcher is not there.
report["bare_gcx_after_restart"] = gcx("api", "/api/org", program=GCX, timeout=8)
report["bare_gcx_without_display"] = gcx("api", "/api/org", program=GCX, env={"DISPLAY": ""}, timeout=8)
report["keyrings_at_the_end"] = keyrings()

# --- who receives which token, for everything a caller can bring. Both keyrings are open here, so
# nothing that holds a token is out of gcx's reach.
stop_keyring()
open_login_keyring()
open_default_keyring()
report["keyrings_all_open"] = keyrings()
(HOME / "other.yaml").write_text(config("other"))
(HOME / "folder/.gcx.yaml").write_text(config("other"))
login_config = CONFIG.read_text()
CONTEXTS = {
    "own": {},
    "--context other": {"flags": ["--context", "other"]},
    "--context=other": {"flags": ["--context=other"]},
    "GCX_CONTEXT": {"env": {"GCX_CONTEXT": "other"}},
    "--config": {"flags": ["--config", str(HOME / "other.yaml")]},
    "GCX_CONFIG": {"env": {"GCX_CONFIG": str(HOME / "other.yaml")}},
    "a .gcx.yaml in the folder": {"cwd": HOME / "folder"},
    "current-context other": {"config": login_config.replace("current-context: home-ops", "current-context: other")},
}
COMMANDS = {"read": ["api", "/api/org"], "login": ["login", "new", "--server", OTHER_URL, "--yes"]}
cases = []
for token, server, context, command, display in itertools.product(
        (None, "", CALLERS), (None, "", OTHER_URL), CONTEXTS, COMMANDS, (True, False)):
    brings = CONTEXTS[context]
    CONFIG.write_text(brings.get("config", login_config))
    environment = {**brings.get("env", {}), **({} if display else {"DISPLAY": ""}),
                   **({} if token is None else {"GRAFANA_TOKEN": token}),
                   **({} if server is None else {"GRAFANA_SERVER": server})}
    answer = gcx(*brings.get("flags", []), *COMMANDS[command], env=environment, cwd=brings.get("cwd", HOME))
    cases.append({"token": token, "server": server, "context": context, "command": command, "display": display,
                  **{key: answer[key] for key in ("status", "home", "other", "stored_at_other")},
                  "said": answer["stderr"][-300:]})
report["cases"] = cases

# --- where the token can be read afterwards
report["in_deploy_output"] = [number for number, text in enumerate(outputs) if TOKEN in text or NEW_TOKEN in text]
report["deploys"] = len(outputs)
report["in_secret_tool_calls"] = TOKEN in pathlib.Path("/tmp/secret-tool.calls").read_text()
report["staged"] = len(list(STAGED.iterdir()))
report["staged_with_token"] = [
    path.name for path in sorted(STAGED.iterdir())
    if any(token.encode() in path.read_bytes() for token in (TOKEN, NEW_TOKEN))]
report["files_with_token"] = subprocess.run(
    ["grep", "-rlaE", f"{TOKEN}|{NEW_TOKEN}", str(HOME), "/tmp", "/var", "/play", "/etc", RUNTIME],
    capture_output=True, text=True).stdout.split()
print(json.dumps(report))
