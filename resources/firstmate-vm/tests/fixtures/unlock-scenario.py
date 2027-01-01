"""Runs inside the Ubuntu 24.04 test container (tests/test_unlock_keyring.py) as root.

Sets up the account `tester` with a real Secret Service on its own bus and a stock sshd that
authorizes one key with the options in argv[1], then records what unlock-keyring, the boot
service's command and that key do. Prints one JSON object. Passwords are invented here.
"""
import configparser
import json
import os
import pathlib
import pwd
import random
import socket
import subprocess
import sys
import time

OPTIONS = sys.argv[1]
SEED = 20261216
PASSWORD = "made-up keyring pw"
PROGRAM = "/usr/local/bin/unlock-keyring"
CREDENTIAL = pathlib.Path("/run/credentials/@system/firstmate.keyring")

subprocess.run(["useradd", "--create-home", "--shell", "/bin/bash", "tester"], check=True)
UID = pwd.getpwnam("tester").pw_uid
RUNTIME = f"/run/user/{UID}"
os.makedirs(RUNTIME)
os.chown(RUNTIME, UID, UID)
ENV = {"HOME": "/home/tester", "PATH": "/usr/local/bin:/usr/bin:/bin", "XDG_RUNTIME_DIR": RUNTIME,
       "DBUS_SESSION_BUS_ADDRESS": f"unix:path={RUNTIME}/bus"}


def as_tester(command, data=b"", env=ENV, timeout=60):
    return subprocess.run(["setpriv", "--reuid=tester", "--regid=tester", "--init-groups", *command],
                          input=data, env=env, capture_output=True, timeout=timeout)


def result(done, start=None):
    answer = {"status": done.returncode, "stdout": done.stdout.decode(errors="replace"),
              "stderr": done.stderr.decode(errors="replace")}
    if start is not None:
        answer["seconds"] = time.monotonic() - start
    return answer


# gnome-keyring can serve a connection's first call before it has recorded the caller
# (https://gitlab.gnome.org/GNOME/gnome-keyring/-/issues/206). It then answers ReadAlias wrongly, and
# reading Locked ends the daemon. So both reads share one connection, whose first answer is not used.
READ_LOCKED = """
from gi.repository import Gio, GLib
bus = Gio.bus_get_sync(Gio.BusType.SESSION)
def call(path, interface, method, *words):
    return bus.call_sync("org.freedesktop.secrets", path, interface, method,
                         GLib.Variant("(" + "s" * len(words) + ")", words), None, 0, 20000, None).unpack()[0]
for _ in range(2):
    ring = call("/org/freedesktop/secrets", "org.freedesktop.Secret.Service", "ReadAlias", "default")
print(call(ring, "org.freedesktop.DBus.Properties", "Get", "org.freedesktop.Secret.Collection", "Locked"))
"""


def locked():
    done = as_tester(["/usr/bin/python3", "-c", READ_LOCKED])
    assert done.returncode == 0, done.stderr
    return {b"True\n": True, b"False\n": False}[done.stdout]


def lock_state():
    """The keyring's state for a wrong answer, whose cause can also keep the state from being read."""
    try:
        return "locked" if locked() else "open"
    except AssertionError as error:
        return f"not read: {error}"


def make_keyring(label, password):
    done = as_tester(["/usr/bin/python3", "/make-keyring.py", label], password)
    assert done.returncode == 0, done.stderr.decode()


def lock_by_restarting():
    """As after a restart of the machine: a new daemon over the stored keyring holds no password."""
    subprocess.run(["pkill", "-x", "gnome-keyring-d"], check=False)
    while subprocess.run(["pgrep", "-x", "gnome-keyring-d"], capture_output=True).returncode == 0:
        time.sleep(0.05)


assert as_tester(["dbus-daemon", "--session", f"--address={ENV['DBUS_SESSION_BUS_ADDRESS']}", "--fork"]).returncode == 0
report = {}

# --- an account that has no keyring at all
report["no_keyring"] = result(as_tester([PROGRAM]))

# --- the program over every kind of password a field can hold, one line each
random.seed(SEED)
ALPHABET = ["a", "Z", "7", " ", "\t", "\"", "'", "\\", "$", "{", "}", "%", "#", ";", "&", "|", "-", "=",
            "é", "ü", "中", "\U0001f600"]
passwords = [" leading and trailing ", "{{ 7 * 7 }}", "-n", "$(id)", "x" * 200]
passwords += ["".join(random.choice(ALPHABET) for _ in range(random.randint(1, 40))) for _ in range(35)]
failures = []
for number, password in enumerate(passwords):
    make_keyring(f"Made up {number}", password.encode())
    before = locked()
    done = as_tester([PROGRAM], password.encode() + (b"\n" if number % 2 else b""))
    if not before or done.returncode != 0 or locked():
        failures.append({"password": password, **result(done)})
report["passwords"] = {"cases": len(passwords), "failures": failures}

make_keyring("Default Keyring", PASSWORD.encode())

# --- sshd as Ubuntu ships it, with the phone's key restricted by the options under test
subprocess.run(["ssh-keygen", "-q", "-t", "ed25519", "-N", "", "-f", "/root/phone"], check=True)
ssh_dir = pathlib.Path("/home/tester/.ssh")
ssh_dir.mkdir(mode=0o700)
(ssh_dir / "authorized_keys").write_text(f"{OPTIONS} {pathlib.Path('/root/phone.pub').read_text().strip()}\n")
os.chown(ssh_dir, UID, UID)
os.chown(ssh_dir / "authorized_keys", UID, UID)
(ssh_dir / "authorized_keys").chmod(0o600)
subprocess.run(["passwd", "--delete", "tester"], check=True, capture_output=True)
os.makedirs("/run/sshd", exist_ok=True)
subprocess.run(["ssh-keygen", "-A"], check=True, capture_output=True)
subprocess.run(["/usr/sbin/sshd", "-E", "/var/log/sshd.log"], check=True)
# sshd returns before it listens.
for _ in range(300):
    try:
        with socket.create_connection(("127.0.0.1", 22), timeout=5) as server:
            if server.recv(4) == b"SSH-":
                break
    except OSError:
        pass
    time.sleep(0.1)
else:
    sys.exit("sshd does not answer")

COMMON = ["-i", "/root/phone", "-o", "IdentitiesOnly=yes", "-o", "BatchMode=yes",
          "-o", "StrictHostKeyChecking=no", "-o", "UserKnownHostsFile=/dev/null", "-o", "LogLevel=ERROR"]
TARGET = "tester@127.0.0.1"


def ssh(extra=(), command=(), data=b""):
    start = time.monotonic()
    # After "--" the client sends a command that starts with "-" instead of reading it as its own option.
    done = subprocess.run(["ssh", *COMMON, *extra, TARGET, "--", *command], input=data, capture_output=True, timeout=60)
    return result(done, start)


# --- the phone, as a Shortcut uses it
lock_by_restarting()
report["phone_locked_before"] = locked()
report["phone_wrong"] = ssh(command=["unlock-keyring"], data=b"not the password")
report["phone_nothing"] = ssh(command=["unlock-keyring"])
report["phone_still_locked"] = locked()
report["phone_right"] = ssh(command=["unlock-keyring"], data=PASSWORD.encode())
report["phone_open_after"] = not locked()
report["phone_again"] = ssh(command=["unlock-keyring"], data=PASSWORD.encode())

# --- everything else the key is asked for
lock_by_restarting()
MARK = pathlib.Path("/tmp/marks")
MARK.mkdir()
MARK.chmod(0o777)
requests = {}
requests["command"] = ssh(command=["touch /tmp/marks/command"])
requests["shell"] = ssh(data=b"touch /tmp/marks/shell\n")
requests["pty"] = ssh(extra=["-tt"], command=["touch /tmp/marks/pty"])
pathlib.Path("/root/batch").write_text("get /etc/hostname /tmp/marks/sftp\n")
for name, command in {
    "sftp": ["sftp", *COMMON, "-b", "/root/batch", TARGET],
    "scp": ["scp", *COMMON, f"{TARGET}:/etc/hostname", "/tmp/marks/scp"],
    "scp_legacy": ["scp", "-O", *COMMON, f"{TARGET}:/etc/hostname", "/tmp/marks/scp_legacy"],
    "scp_upload": ["scp", "-O", *COMMON, "/etc/hostname", f"{TARGET}:/tmp/marks/scp_upload"],
}.items():
    try:
        # These clients get the unlock program instead of a file server, which waits for a line
        # they never send, so each is given up on after a few seconds.
        requests[name] = result(subprocess.run(command, stdin=subprocess.DEVNULL, capture_output=True, timeout=8))
    except subprocess.TimeoutExpired:
        requests[name] = {"status": "timeout", "stdout": "", "stderr": ""}
report["requests"] = requests


def forwarded(key, extra, probe):
    """Opens a forwarding connection with the key and tries to use it. Returns what the probe saw."""
    client = subprocess.Popen(["ssh", *key, "-N", *extra, TARGET], stdin=subprocess.DEVNULL,
                              stdout=subprocess.DEVNULL, stderr=subprocess.PIPE)
    try:
        time.sleep(1.5)
        return probe(client)
    finally:
        client.kill()
        client.wait()


def listening(port):
    return bool(answers(port, b"x")) or subprocess.run(
        ["bash", "-c", f"exec 3<>/dev/tcp/127.0.0.1/{port}"], capture_output=True).returncode == 0


def answers(port, greeting=b""):
    try:
        with socket.create_connection(("127.0.0.1", port), timeout=5) as connection:
            if greeting:
                connection.sendall(greeting)
            connection.settimeout(5)
            return connection.recv(64).decode(errors="replace")
    except OSError:
        return ""


def forwards(key, base, remote_socket):
    """What one key can forward: per kind, what came back through it."""
    seen = {}
    port = [str(base + number) for number in range(4)]
    # A port on the guest (the RDP listener is one), the user's D-Bus socket, which holds the
    # whole keyring, and the guest listening for connections back.
    seen["local_port"] = forwarded(key, ["-L", f"{port[0]}:127.0.0.1:22"], lambda _: answers(base))
    seen["local_bus_socket"] = forwarded(
        key, ["-L", f"{port[1]}:{RUNTIME}/bus"], lambda _: answers(base + 1, b"\0AUTH EXTERNAL\r\n"))
    # SOCKS4 CONNECT to 127.0.0.1:22.
    seen["dynamic"] = forwarded(
        key, ["-D", port[2]], lambda _: answers(base + 2, b"\x04\x01\x00\x16\x7f\x00\x00\x01\x00")[1:2])
    seen["remote_port"] = forwarded(key, ["-R", f"{port[3]}:127.0.0.1:22"], lambda _: answers(base + 3))
    seen["remote_socket"] = forwarded(
        key, ["-R", f"{remote_socket}:127.0.0.1:22"], lambda _: os.path.exists(remote_socket))

    # Agent and X11 forwarding belong to a session, so hold one open: the phone's key at the
    # password prompt, any other at a shell.
    held = subprocess.Popen(["ssh", *key, "-A", "-Y", "-o", "XAuthLocation=/root/xauth", TARGET], env=agent_env,
                            stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    time.sleep(2)
    seen["agent"] = subprocess.run(
        ["find", "/tmp", "/home/tester/.ssh", "-user", "tester", "-type", "s", "-name", "*agent*"],
        capture_output=True, text=True).stdout
    seen["x11"] = listening(6010)
    seen["held_output"] = held.communicate(b"", timeout=30)[0].decode()
    return seen


agent = subprocess.run(["ssh-agent", "-s"], capture_output=True, text=True, check=True).stdout
agent_env = dict(os.environ, **dict(part.split("=", 1) for part in agent.replace("\n", "").split(";") if "=" in part),
                 DISPLAY=":0")
pathlib.Path("/root/xauth").write_text("#!/bin/sh\necho 'u:0  MIT-MAGIC-COOKIE-1  00112233445566778899aabbccddeeff'\n")
os.chmod("/root/xauth", 0o755)
report["forwarding"] = forwards(COMMON, 7000, "/tmp/marks/remote.sock")
# The control: a second key with no restriction shows that each probe can succeed at all.
subprocess.run(["ssh-keygen", "-q", "-t", "ed25519", "-N", "", "-f", "/root/control"], check=True)
with (ssh_dir / "authorized_keys").open("a") as keys:
    keys.write(pathlib.Path("/root/control.pub").read_text())
report["control_forwarding"] = forwards(["-i", "/root/control", *COMMON[2:]], 7100, "/tmp/control.sock")

# --- arbitrary command lines
FRAGMENTS = ["touch", "/tmp/marks/fuzz", ";", "&&", "||", "|", "$(", ")", "`", ">", "<", "\n", " ", "'", "\"",
             "\\", "unlock-keyring", "/bin/sh", "-c", "--", "$IFS", "${PATH}", "*", "id", "cat /etc/shadow", "="]
wrong = []
CASES = 150
for number in range(CASES):
    command = "".join(random.choice(FRAGMENTS) for _ in range(random.randint(1, 12)))
    if number % 3 == 0:
        command = f"{command}; touch /tmp/marks/fuzz"
    answer = ssh(command=[command])
    if answer["status"] != 1 or answer["stdout"] != "Still locked: no password arrived.\n":
        wrong.append({"command": command, **answer, "keyring": lock_state()})
report["commands"] = {"cases": CASES, "wrong": wrong}
report["marks"] = sorted(path.name for path in MARK.iterdir())
report["locked_after_requests"] = locked()

# --- the boot service's own command line, with and without a password from the host
unit = configparser.ConfigParser(interpolation=None)
unit.read("/unit/firstmate-keyring.service")
command = unit["Service"]["ExecStart"]
assert command.startswith("/bin/sh -c '") and command.endswith("'"), command
script = command[len("/bin/sh -c '"):-1]
pathlib.Path("/etc/sudoers.d/tester").write_text("tester ALL=(ALL) NOPASSWD:ALL\n")
report["boot_without"] = result(as_tester(["/bin/sh", "-c", script]))
report["boot_without_locked"] = locked()
CREDENTIAL.parent.mkdir(parents=True)
CREDENTIAL.write_text(PASSWORD)
CREDENTIAL.chmod(0o400)
report["boot_with"] = result(as_tester(["/bin/sh", "-c", script]))
report["boot_with_locked"] = locked()

# --- the order systemd itself gives the two services at start
units = pathlib.Path("/home/tester/.config/systemd/user")
(units / "default.target.wants").mkdir(parents=True)
(units / "firstmate-keyring.service").write_text(pathlib.Path("/unit/firstmate-keyring.service").read_text())
(units / "com.getinfinitary.infinitary.run.service").write_text(
    "[Service]\nExecStart=/bin/true\n[Install]\nWantedBy=default.target\n")
for name in ("firstmate-keyring.service", "com.getinfinitary.infinitary.run.service"):
    (units / "default.target.wants" / name).symlink_to(units / name)
subprocess.run(["chown", "-R", "tester:tester", "/home/tester/.config"], check=True)
plan = as_tester(["/usr/lib/systemd/systemd", "--user", "--test", "--unit=default.target"])
report["systemd"] = result(plan)

# --- a keyring service whose first answer to every connection misses the default keyring
lock_by_restarting()
stand_in = subprocess.Popen(["setpriv", "--reuid=tester", "--regid=tester", "--init-groups",
                             "/usr/bin/python3", "/late-keyring.py"], env=ENV, stdout=subprocess.PIPE)
assert stand_in.stdout.readline() == b"ready\n"
report["late_service"] = result(as_tester([PROGRAM]))
stand_in.kill()
print(json.dumps(report))
