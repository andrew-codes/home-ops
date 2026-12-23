#!/usr/bin/env python3
"""Fails when a cacheable test target reads a tracked file that its Nx inputs do not declare.

    scripts/bin/check-test-inputs.py                      check every cacheable test target
    scripts/bin/check-test-inputs.py pihole:test          check these targets (project:target[:configuration])
    scripts/bin/check-test-inputs.py --changed BASE       only targets with an input changed since BASE
    scripts/bin/check-test-inputs.py --shard 2/4          the second of four equal shares of the targets

Nx Cloud replays a test's earlier pass when the hash of its inputs matches. A file the test reads
but the inputs leave out can change without the hash changing, so a stale pass would replay. This
runs each target's commands under strace and reports two kinds of gap:

  file  a git-tracked file the commands opened or looked up, outside the target's resolved inputs.
        Files the run creates, files git ignores and node_modules are left out: the first two are
        produced by a dependency task or by the test itself, and yarn.lock stands for the third.
  tool  a program the commands started that neither the testTools named input in nx.json
        (a runtime input per tool, so its version is part of the hash) nor ALLOWED_TOOLS covers.

A test that starts reading a new file got that way through an edit to a file its inputs already
declare, so its hash changes and it runs. --changed picks out those targets, which is all CI needs
to trace: a target that replays from the cache read nothing new.

Run it from anywhere in the repository; it needs strace, git and the tools the tests use. Set
TRACE_LOG_DIR to keep the raw traces off a small /tmp.
"""

import json
import os
import pathlib
import re
import shlex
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
    for index, (pid, name, args, result) in enumerate(calls):
        if name in ("clone", "clone3", "fork", "vfork") and int(result) > 0:
            parent[result] = (pid, index)
        elif name in ("execve", "execveat"):
            m = re.search(r'\["(?:[^"\\]|\\.)*", "-c", "((?:[^"\\]|\\.)*)"\]', args)
            if m and unescape(m.group(1)) in commands:
                started.setdefault(pid, index)

    def inside(pid, index):
        seen = set()
        while pid is not None and pid not in seen:
            if pid in started and index >= started[pid]:
                return True
            seen.add(pid)
            pid, index = parent.get(pid, (None, None))
        return False

    return inside


def missing_commands(lines, commands):
    """The configured commands whose `sh -c` never started in the trace."""
    seen = set()
    for pid, name, args, result in parse_calls(lines):
        if name in ("execve", "execveat"):
            m = re.search(r'\["(?:[^"\\]|\\.)*", "-c", "((?:[^"\\]|\\.)*)"\]', args)
            if m:
                seen.add(unescape(m.group(1)))
    return [c for c in commands if c not in seen]


def read_accesses(lines, start_dir, commands):
    """Paths the target's commands read, as (path, kind) with kind 'read', 'exec', 'link' or 'stat'.

    A 'write' marks a file the test created, which is not an input: a program the test writes and
    starts is its own stub, not a tool.

    A 'link' is a look at a symbolic link itself, and a 'stat' is a look at a file's existence or size;
    neither reads the content of what a link points to.

    A path opened for writing is the test's own output, so it does not count."""
    calls = list(parse_calls(lines))
    inside = task_pids(calls, commands)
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
    return reads


def tracked_files():
    out = sh(["git", "ls-files", "-z"]).stdout
    return {f for f in out.split("\0") if f}


def resolve(target):
    """The target's project, name, configuration, commands, cwd and declared input files."""
    project, name, *config = target.split(":")
    cfg = config[0] if config else None
    base = ["yarn", "nx", "show", "target"]
    flags = ["-c", cfg] if cfg else []
    env = {**os.environ, "NX_DAEMON": "false", "NX_NO_CLOUD": "true"}
    spec = json.loads(sh(base + [f"{project}:{name}"] + flags + ["--json"], env=env).stdout)
    inputs = json.loads(sh(base + ["inputs", f"{project}:{name}"] + flags + ["--json"], env=env).stdout)
    options = spec["options"]
    commands = options.get("commands") or [options["command"]]
    commands = [c if isinstance(c, str) else c["command"] for c in commands]
    root = json.loads(sh(["yarn", "nx", "show", "project", project, "--json"], env=env).stdout)["root"]
    cwd = options.get("cwd", ".").replace("{projectRoot}", root).replace("{workspaceRoot}", str(ROOT))
    return {
        "commands": [c.replace("{projectRoot}", root).replace("{workspaceRoot}", str(ROOT)) for c in commands],
        "cwd": ROOT / cwd,
        "inputs": set(inputs["files"]),
        "root": root,
    }


def cacheable_test_targets():
    env = {**os.environ, "NX_DAEMON": "false", "NX_NO_CLOUD": "true"}
    found = []
    for project in json.loads(sh(["yarn", "nx", "show", "projects", "--json"], env=env).stdout):
        config = json.loads(sh(["yarn", "nx", "show", "project", project, "--json"], env=env).stdout)
        for name, target in config["targets"].items():
            if name == "test" or name.startswith("test/"):
                if target.get("cache"):
                    configs = [c for c in target.get("configurations", {})]
                    found += [f"{project}:{name}:{c}" for c in configs] if configs else [f"{project}:{name}"]
    return found


def declared_tools():
    named = json.loads((ROOT / "nx.json").read_text())["namedInputs"]["testTools"]
    return {shlex.split(i["runtime"])[0] for i in named if isinstance(i, dict) and "runtime" in i}

def trace_target(target, spec, command=None):
    """Runs the target through Nx, uncached, under strace; returns its reads and whether it passed.

    It passes only when the run exited 0 and every configured command started in the trace: a
    command with no trace has no reads, and its files would look declared."""
    env = {**os.environ, "NX_DAEMON": "false", "NX_NO_CLOUD": "true"}
    project, name, *config = target.split(":")
    command = command or ["yarn", "nx", "run", f"{project}:{name}" + (f":{config[0]}" if config else ""), "--skip-nx-cache", "--excludeTaskDependencies"]
    # TRACE_LOG_DIR holds the raw traces, which run to gigabytes. It is not TMPDIR: the tests make
    # their own temp folders there, and a long path breaks the Unix sockets Ansible opens in them.
    with tempfile.NamedTemporaryFile("r", suffix=".strace", dir=os.environ.get("TRACE_LOG_DIR")) as log:
        proc = subprocess.run(
            ["strace", "-f", "--seccomp-bpf", "-y", "-s", "4096", "-qq", "-e", f"trace={TRACED}", "-o", log.name, *command],
            cwd=ROOT,
            env=env,
        )
        reads = read_accesses(log, ROOT, set(spec["commands"]))
        log.seek(0)
        missing = missing_commands(log, spec["commands"])
    for c in missing:
        print(f"      no trace of the command: {c}")
    return reads, proc.returncode == 0 and bool(reads) and not missing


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

def changed_since(base):
    """Files changed since base, or None when base is not a commit here: then every target counts."""
    if sh(["git", "rev-parse", "--verify", "--quiet", f"{base}^{{commit}}"]).returncode != 0:
        return None
    out = sh(["git", "diff", "--name-only", f"{base}...HEAD"])
    if out.returncode != 0:
        raise SystemExit(f"cannot diff against {base}: {out.stderr}")
    return set(out.stdout.split("\n")) - {""}


def main(argv):
    args = list(argv)
    base = shard = None
    if "--changed" in args:
        i = args.index("--changed")
        base = args[i + 1]
        del args[i : i + 2]
    if "--shard" in args:
        i = args.index("--shard")
        shard = tuple(int(n) for n in args[i + 1].split("/"))
        del args[i : i + 2]
    targets = args or cacheable_test_targets()
    specs = {t: resolve(t) for t in targets}
    if base:
        changed = changed_since(base)
        if changed is not None:
            specs = {t: spec for t, spec in specs.items() if spec["inputs"] & changed}
        print(f"{len(specs)} of {len(targets)} targets have an input changed since {base}")
    if shard:
        index, of = shard
        specs = {t: spec for n, (t, spec) in enumerate(sorted(specs.items())) if n % of == index - 1}
    if not specs:
        return 0
    subprocess.run(["yarn", "nx", "run-many", "--target=prepare", "--all"], cwd=ROOT, check=True,
                   env={**os.environ, "NX_DAEMON": "false", "NX_NO_CLOUD": "true"})
    tracked = tracked_files()
    declared = declared_tools()
    problems = 0
    for target, spec in specs.items():
        reads, passed = trace_target(target, spec)
        files = undeclared_files(reads, spec["inputs"], tracked)
        tools = undeclared_tools(reads, declared)
        if not passed:
            print(f"FAIL  {target}: the tests failed or left no trace, so their reads are incomplete")
            problems += 1
        for f in files:
            print(f"FAIL  {target}: reads {f}, which its inputs do not declare")
            problems += 1
        for t in tools:
            print(f"FAIL  {target}: starts {t}, which testTools in nx.json does not give a version input")
            problems += 1
        if passed and not (files or tools):
            print(f"ok    {target}")
    return 1 if problems else 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
