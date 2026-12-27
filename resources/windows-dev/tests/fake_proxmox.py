"""Stands in for Proxmox's `qm` and `pvesh` and the guest behind them.

`install` puts both commands in a directory for PATH and returns the host's Python. Every VM
id has a folder of its own under STUB_ROOT: `calls.jsonl` records each call, `temp` is the
guest's C:\\Windows\\Temp, and `plan.json` says what goes wrong. What the agent is asked to run
runs for real in PowerShell; only the payload of enable-ssh.ps1 is replaced, by the plan's
`script`, the clock the wrapper reads stands still, and two network commands are functions,
because the real ones need Windows.

plan.json:
  ping_rc  exit code of `qm guest cmd <id> ping`
  start    what happens to each start, in order: "lost" starts it and loses the answer,
           "refused" does not start it; later starts work
  read     how many reads of the result the agent leaves unanswered
  script   PowerShell that stands in for enable-ssh.ps1
  diagnosis  how many times the answer to the firewall question is lost
"""

import base64
import json
import os
import pathlib
import re
import shutil
import subprocess
import sys
import time

GUEST_TEMP = "C:\\Windows\\Temp\\"
PAYLOAD = re.compile(r"(WriteAllBytes\(\$scriptPath, \[System\.Convert\]::FromBase64String\(')([A-Za-z0-9+/=]*)('\)\))")

# The firewall of a fresh Windows 11 guest: the capability's rule covers Private only, and the
# network is Public.
GUEST_FIREWALL = """
function Get-NetFirewallRule { [CmdletBinding()] param($Name)
  if ($Name -eq 'OpenSSH-Server-In-TCP') { [pscustomobject]@{ Enabled = 'True'; Profile = 'Private' } } }
function Get-NetConnectionProfile { [pscustomobject]@{ InterfaceAlias = 'Ethernet'; NetworkCategory = 'Public' } }
"""

# A copy that waits for the lock gives up at a deadline. How long another copy holds the lock depends
# on how fast this computer runs PowerShell, so on a running clock a slow computer decides the result.
GUEST_CLOCK = "$now = Get-Date; function Get-Date { $now }\n"

# Seconds until a copy that does not end is stopped. While the guest's clock stands still, a copy waits
# forever for a lock it can never open. It is long, because a copy that is only slow must not reach it.
GUEST_LIMIT = 300


def install(bin_dir):
    for command in ("qm", "pvesh"):
        stub = bin_dir / command
        stub.write_text(f'#!/bin/sh\nexec "{sys.executable}" "{pathlib.Path(__file__).resolve()}" {command} "$@"\n')
        stub.chmod(0o755)
    # The tests run the play without sudo, so the `_` that bash exports can reach a module. Whether it
    # does depends on how Ansible was installed, so it is always set here.
    python = bin_dir / "host-python"
    python.write_text(f'#!/bin/sh\nexec env _=/bin/sh "{sys.executable}" "$@"\n')
    python.chmod(0o755)
    return python


def payload_of(wrapper):
    """The text of enable-ssh.ps1 inside the wrapper the play sent."""
    return base64.b64decode(PAYLOAD.search(wrapper).group(2)).decode()


def in_guest_temp(text, temp, script):
    """The wrapper as the stand-in guest runs it: its own temp folder and its own script."""
    text, count = PAYLOAD.subn(lambda m: m[1] + base64.b64encode(script.encode()).decode() + m[3], text)
    assert count == 1, "the wrapper carries enable-ssh.ps1 once"
    return text.replace(GUEST_TEMP, f"{temp}/")


def run_in_guest(done, *command):
    """Runs one start to its end and marks it done, because the reads wait for that mark."""
    try:
        subprocess.run(command, timeout=GUEST_LIMIT)
    except subprocess.TimeoutExpired:
        pathlib.Path(done).with_suffix(".stopped").touch()
    finally:
        pathlib.Path(done).touch()


def no_answer(command):
    # The words of the run that failed on the real host.
    sys.exit(f"VM {command[0]} qga command '{command[1]}' failed - got timeout")


def main(name, argv):
    vm_id = re.search(r"/qemu/([^/]+)/", argv[1]).group(1) if name == "pvesh" else argv[2]
    vm = pathlib.Path(os.environ["STUB_ROOT"]) / vm_id
    temp = vm / "temp"
    temp.mkdir(parents=True, exist_ok=True)
    plan = json.loads((vm / "plan.json").read_text()) if (vm / "plan.json").exists() else {}
    calls = vm / "calls.jsonl"
    before = [json.loads(line) for line in calls.read_text().splitlines()] if calls.exists() else []
    starts = name == "qm" and "--pass-stdin" in argv
    stdin = sys.stdin.read() if starts else ""
    with calls.open("a") as log:
        log.write(json.dumps({"call": [name, *argv], "stdin": stdin}) + "\n")

    if name == "qm" and argv[1] == "cmd":
        if plan.get("ping_rc"):
            sys.stderr.write("QEMU guest agent is not running")
        sys.exit(plan.get("ping_rc", 0))

    if starts:
        number = len([c for c in before if c["stdin"]])
        faults = plan.get("start", [])
        fault = faults[number] if number < len(faults) else None
        if fault != "refused":
            wrapper = vm / f"start-{number}.ps1"
            wrapper.write_text(GUEST_CLOCK + in_guest_temp(stdin, temp, plan.get("script", "exit 0")))
            done = vm / f"start-{number}.done"
            (vm / f"start-{number}.running").touch()
            subprocess.Popen(
                [sys.executable, __file__, "guest", str(done), shutil.which("pwsh"), "-NoProfile", "-Command", argv[-1]],
                stdin=wrapper.open(),
                stdout=subprocess.DEVNULL,
                stderr=(vm / f"start-{number}.err").open("w"),
                start_new_session=True,
            )
        if fault:
            no_answer((vm_id, "guest-exec"))
        print(json.dumps({"pid": 4242 + number}))
        return

    if name == "qm":
        if len([c for c in before if "Get-NetFirewallRule" in c["call"][-1]]) < plan.get("diagnosis", 0):
            no_answer((vm_id, "guest-exec-status"))
        asked = subprocess.run(
            [shutil.which("pwsh"), "-NoProfile", "-Command", GUEST_FIREWALL + argv[-1]], capture_output=True, text=True
        )
        print(json.dumps({"exited": 1, "exitcode": asked.returncode, "out-data": asked.stdout}))
        return

    reads = len([c for c in before if c["call"][0] == "pvesh"])
    if reads < plan.get("read", 0):
        no_answer((vm_id, "guest-file-open"))
    # Answers once everything started in the guest has ended, so no test depends on how fast
    # PowerShell starts.
    while any(not mark.with_suffix(".done").exists() for mark in vm.glob("start-*.running")):
        time.sleep(0.05)
    stopped = sorted(mark.stem for mark in vm.glob("start-*.stopped"))
    if stopped:
        sys.exit(f"The stand-in guest stopped {', '.join(stopped)}, still running after {GUEST_LIMIT} seconds.")
    result = pathlib.Path(argv[argv.index("--file") + 1].replace(GUEST_TEMP, f"{temp}/"))
    if not result.exists():
        sys.exit("Agent error: failed to open file: The system cannot find the file specified.")
    content = result.read_text()
    print(json.dumps({"bytes-read": len(content), "content": content}))


if __name__ == "__main__":
    run_in_guest(*sys.argv[2:]) if sys.argv[1] == "guest" else main(sys.argv[1], sys.argv[2:])
