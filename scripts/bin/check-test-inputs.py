#!/usr/bin/env python3
"""Runs a cached test's command under strace and fails when it reads an undeclared file.

Every cacheable test target's commands are `check-test-inputs.py --exec '<command>'`. Nx runs that
as the task, so a result is stored only when the task succeeded, and the task succeeds only when
the audit passed: a rejected audit is a failed task, which Nx never stores or replays. A cache hit
runs no command and needs no audit, because the pass it replays was audited when it was written.

  file  a git-tracked file the command opened or looked up, outside the target's resolved inputs.
        Files the run creates, files git ignores and node_modules are left out: the first two are
        produced by a dependency task or by the test itself, and yarn.lock stands for the third.
  tool  a program the command started that the target's resolved runtime inputs (the testTools in
        nx.json, one runtime input per tool so its version is part of the hash) and ALLOWED_TOOLS
        do not cover.
  trace the command must start in the trace, or there is nothing to judge.

The task knows its target from the NX_TASK_TARGET_* variables Nx sets. The audit runs when
AUDIT_TEST_INPUTS=1, which CI sets on every step that may use the cache. The variable and this
file are Nx inputs of every cacheable test (testShared in nx.json), so a result an audited run
stores is keyed apart from an ordinary local result, and a change to this file misses every old
pass. It needs strace; when the audit is asked for and strace is missing the task fails instead of
running unaudited. Without the variable the command runs as it is. Arguments after the command are
appended to it, as Nx forwards them to a test command. Set TRACE_LOG_DIR to keep the raw traces off
a small /tmp.
"""

import json
import os
import pathlib
import re
import shlex
import shutil
import subprocess
import sys
import tempfile

ROOT = pathlib.Path(subprocess.check_output(["git", "rev-parse", "--show-toplevel"], text=True).strip())

# Programs whose version cannot change what a test proves: the shell's own helpers and file tools.
# Everything else a test starts needs a runtime input in testTools.
ALLOWED_TOOLS = {
    "sh", "dash", "env", "cat", "ls", "mkdir", "rm", "rmdir", "cp", "mv", "ln", "chmod", "touch", "mktemp", "dirname",
    "basename", "readlink", "realpath", "pwd", "true", "false", "test", "[", "echo", "printf", "sleep", "head", "tail",
    "sort", "uniq", "wc", "tr", "cut", "tee", "sed", "grep", "egrep", "awk", "find", "xargs", "diff", "cmp", "date",
    "uname", "id", "whoami", "hostname", "stat", "tar", "gzip", "gunzip", "which", "yarn", "corepack", "npx", "nx",
    "kill", "timeout", "nohup", "seq", "sha256sum", "md5sum", "base64", "install", "ps", "getent", "locale",
    # The runner image's own system tools and C toolchain; ImageVersion in testTools stands for them.
    "df", "file", "findmnt", "ip", "ss", "nproc", "lsattr", "passwd", "run-parts", "dpkg-query", "loginctl",
    "systemctl", "systemd-escape", "sudo", "visudo", "gcc", "ld", "collect2", "objdump", "dbus-launch", "dbus-send",
    "unzip", "sftp", "capsh", "dmidecode", "ethtool", "getopt", "lsb_release", "lsblk", "lspci", "sg_inq", "udevadm",
    "ping", "sysctl", "apt-get", "mount", "umount", "chroot", "cksum", "shasum", "systemd-analyze", "locale-check",
}

# Where installed packages live; yarn.lock and the tool versions stand for them.
DEPENDENCY_STORES = (".yarn/", ".pnp.cjs", ".pnp.loader.mjs", ".git/", "node_modules/")
TRACED = (
    "openat,open,execve,execveat,stat,lstat,newfstatat,statx,access,faccessat,faccessat2,readlink,readlinkat,"
    "chdir,fchdir,clone,clone3,fork,vfork"
)
WRITE_FLAGS = ("O_WRONLY", "O_RDWR", "O_CREAT", "O_TRUNC", "O_APPEND")
AT_PATH_CALLS = {"openat", "newfstatat", "statx", "faccessat", "faccessat2", "readlinkat", "execveat"}
PLAIN_PATH_CALLS = {"open", "stat", "lstat", "access", "readlink", "execve"}
LINE = re.compile(r"^(\d+)\s+(.*)$")
RESULT = re.compile(r"^(\w+)\((.*)\)\s+=\s+(-?\d+|\?)(?:[\s<].*)?$")
FIRST_ARG = re.compile(r'^(?:AT_FDCWD|\d+)<([^>]*)>, "((?:[^"\\]|\\.)*)"')
PLAIN_ARG = re.compile(r'^"((?:[^"\\]|\\.)*)"')


def sh(args, **kwargs):
    return subprocess.run(args, text=True, capture_output=True, cwd=ROOT, **kwargs)


def unescape(raw):
    return bytes(raw, "utf8").decode("unicode_escape")


def join_split_lines(lines):
    """strace -f prints a call that another process interrupted in two lines; join them."""
    pending = {}
    for line in lines:
        m = LINE.match(line.rstrip("\n"))
        if not m:
            continue
        pid, rest = m.groups()
        if rest.endswith("<unfinished ...>"):
            pending[pid] = rest[: -len("<unfinished ...>")].rstrip()
            continue
        resumed = re.match(r"^<\.\.\. \w+ resumed>\s?(.*)$", rest)
        if resumed and pid in pending:
            yield pid, pending.pop(pid) + resumed.group(1)
        elif not resumed:
            yield pid, rest


def parse_calls(lines):
    """Every call that succeeded, as (pid, name, args, result)."""
    for pid, call in join_split_lines(lines):
        m = RESULT.match(call)
        if m and m.group(3) not in ("?",) and int(m.group(3)) >= 0:
            yield pid, m.group(1), m.group(2), m.group(3)


def task_pids(calls, commands):
    """Returns inside(pid, index): whether that call belongs to the target's own commands.

    Nx runs each command as `sh -c <command>`; the rest of the log is Nx and Yarn reading the
    workspace, which is not what the test depends on. A shell may exec its last command in place,
    so a process counts only from the exec of its command on, and a child only when it was started
    after that exec."""
    parent = {}
    started = {}
    seen = set()
    for index, (pid, name, args, result) in enumerate(calls):
        if name in ("clone", "clone3", "fork", "vfork") and int(result) > 0:
            parent[result] = (pid, index)
        elif name in ("execve", "execveat"):
            m = re.search(r'\["(?:[^"\\]|\\.)*", "-c", "((?:[^"\\]|\\.)*)"\]', args)
            if m and unescape(m.group(1)) in commands:
                started.setdefault(pid, index)
                seen.add(unescape(m.group(1)))

    def inside(pid, index):
        seen = set()
        while pid is not None and pid not in seen:
            if pid in started and index >= started[pid]:
                return True
            seen.add(pid)
            pid, index = parent.get(pid, (None, None))
        return False

    return inside, seen


def read_accesses(lines, start_dir, commands):
    """Paths the target's commands read, and the commands that started, from one pass over the trace.

    The paths are (path, kind) with kind 'read', 'exec', 'link' or 'stat'.

    A 'write' marks a file the test created, which is not an input: a program the test writes and
    starts is its own stub, not a tool.

    A 'link' is a look at a symbolic link itself, and a 'stat' is a look at a file's existence or size;
    neither reads the content of what a link points to.

    A path opened for writing is the test's own output, so it does not count."""
    calls = list(parse_calls(lines))
    inside, started = task_pids(calls, commands)
    cwds = {}
    reads = []
    for index, (pid, name, args, result) in enumerate(calls):
        cwd = cwds.setdefault(pid, str(start_dir))
        if name in ("clone", "clone3", "fork", "vfork"):
            cwds[result] = cwd
        elif name == "chdir":
            arg = PLAIN_ARG.match(args)
            if arg:
                cwds[pid] = os.path.normpath(os.path.join(cwd, unescape(arg.group(1))))
        elif name == "fchdir":
            fd = re.match(r"^\d+<([^>]*)>", args)
            if fd:
                cwds[pid] = fd.group(1)
        elif name in AT_PATH_CALLS | PLAIN_PATH_CALLS and inside(pid, index):
            if name in AT_PATH_CALLS:
                arg = FIRST_ARG.match(args)
                if not arg:
                    continue
                base, path = arg.group(1), unescape(arg.group(2))
            else:
                arg = PLAIN_ARG.match(args)
                if not arg:
                    continue
                base, path = cwd, unescape(arg.group(1))
            if name in ("openat", "open") and any(f in args for f in WRITE_FLAGS):
                reads.append((os.path.normpath(os.path.join(base, path)), "write"))
                continue
            if name.startswith("exec"):
                kind = "exec"
            elif name in ("lstat", "readlink", "readlinkat") or "AT_SYMLINK_NOFOLLOW" in args:
                kind = "link"
            elif name not in ("open", "openat"):
                kind = "stat"
            else:
                kind = "read"
            reads.append((os.path.normpath(os.path.join(base, path)), kind))
    return reads, started


def tracked_files():
    done = sh(["git", "ls-files", "-z"])
    if done.returncode != 0:
        raise SystemExit(f"cannot list the tracked files, so the reads cannot be judged: {done.stderr}")
    out = done.stdout
    return {f for f in out.split("\0") if f}


def traced(command, spec, env, cwd=None, capture=False):
    """Runs command under strace; returns the process, the target's reads and the commands that started."""
    # TRACE_LOG_DIR holds the raw traces, which run to gigabytes. It is not TMPDIR: the tests make
    # their own temp folders there, and a long path breaks the Unix sockets Ansible opens in them.
    with tempfile.NamedTemporaryFile("r", suffix=".strace", dir=os.environ.get("TRACE_LOG_DIR")) as log:
        proc = subprocess.run(
            ["strace", "-f", "--seccomp-bpf", "-y", "-s", "4096", "-qq", "-e", f"trace={TRACED}", "-o", log.name, *command],
            cwd=cwd or ROOT,
            env=env,
            text=True,
            **({"stdout": subprocess.PIPE, "stderr": subprocess.STDOUT} if capture else {}),
        )
        reads, started = read_accesses(log, cwd or ROOT, set(spec["commands"]))
    return proc, reads, started


def undeclared_files(reads, inputs, tracked):
    root = str(ROOT) + os.sep
    gaps = set()
    for path, kind in reads:
        if not path.startswith(root):
            continue
        rel = path[len(root):]
        if os.path.islink(path):
            if kind in ("link", "stat"):
                continue
            real = os.path.realpath(path)
            if not real.startswith(root) or os.path.isdir(real):
                continue
            rel = real[len(root):]
        if rel in tracked and rel not in inputs and not rel.startswith(DEPENDENCY_STORES):
            gaps.add(rel)
    return sorted(gaps)

def normalize_tool(name):
    """Nix wraps a program as .name-wrapped; the tool is name."""
    return name.lstrip(".").removesuffix("-wrapped")


def undeclared_tools(reads, declared):
    root = str(ROOT) + os.sep
    # Yarn starts the workspace's own binaries, such as jest, through shims in its temp folder.
    written = {p for p, kind in reads if kind == "write"}
    own = (root, "/tmp/", "/var/tmp/", tempfile.gettempdir() + "/")
    names = {
        normalize_tool(os.path.basename(p))
        for p, kind in reads
        if kind == "exec" and p not in written and not p.startswith(own)
    }
    # A declared tool covers its family: ssh covers ssh-keygen and sshd, python3 covers python3.13.
    return sorted(n for n in names if n not in ALLOWED_TOOLS and not n.startswith(tuple(declared)))

def audit_target():
    """The Nx target this task runs, as project:target[:configuration]."""
    parts = [os.environ.get("NX_TASK_TARGET_PROJECT"), os.environ.get("NX_TASK_TARGET_TARGET")]
    if not all(parts):
        raise SystemExit("check-test-inputs.py --exec runs inside an Nx task: NX_TASK_TARGET_PROJECT and NX_TASK_TARGET_TARGET are not set")
    if os.environ.get("NX_TASK_TARGET_CONFIGURATION"):
        parts.append(os.environ["NX_TASK_TARGET_CONFIGURATION"])
    return ":".join(parts)


def resolved_inputs(target):
    """The files and runtime tool inputs Nx resolved for the target."""
    env = {**os.environ, "NX_DAEMON": "false", "NX_NO_CLOUD": "true"}
    project, name, *config = target.split(":")
    out = sh(["yarn", "nx", "show", "target", "inputs", f"{project}:{name}", *(["-c", config[0]] if config else []), "--json"], env=env)
    if out.returncode != 0:
        raise SystemExit(f"cannot resolve the inputs of {target}: {out.stderr}")
    found = json.loads(out.stdout)
    return set(found["files"]), {shlex.split(r)[0] for r in found.get("runtime", [])}


def audit_wanted():
    return os.environ.get("AUDIT_TEST_INPUTS") == "1"


def exec_command(command, args=()):
    """Runs the task's command; with the audit on, fails unless every read was declared."""
    command = " ".join([command, *(shlex.quote(a) for a in args)])
    plain = ["sh", "-c", command]
    if not audit_wanted():
        return subprocess.run(plain).returncode
    if shutil.which("strace") is None:
        print("FAIL  strace is not installed, and a run that may be cached must be audited", file=sys.stderr)
        return 1
    target = audit_target()
    inputs, tools = resolved_inputs(target)
    env = {**os.environ}
    proc, reads, started = traced(plain, {"commands": [command]}, env, cwd=os.getcwd())
    if proc.returncode != 0:
        return proc.returncode
    problems = []
    if command not in started or not reads:
        problems.append(f"FAIL  {target}: the command left no trace, so its reads are not known")
    problems += [f"FAIL  {target}: reads {f}, which its inputs do not declare" for f in undeclared_files(reads, inputs, tracked_files())]
    problems += [f"FAIL  {target}: starts {t}, which its resolved inputs give no version" for t in undeclared_tools(reads, tools)]
    print("\n".join(problems), file=sys.stderr)
    return 1 if problems else 0


def main(argv):
    if len(argv) < 2 or argv[0] != "--exec":
        raise SystemExit("usage: check-test-inputs.py --exec '<command>' [arguments...]")
    return exec_command(argv[1], argv[2:])


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
