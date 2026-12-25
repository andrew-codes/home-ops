#!/usr/bin/env python3
"""Runs a cached test's command under strace and fails when it reads an undeclared file.

Every cacheable test target's commands are `check-test-inputs.py --exec '<command>'`. Nx runs that
as the task, so a result is stored only when the task succeeded, and the task succeeds only when
the audit passed: a rejected audit is a failed task, which Nx never stores or replays. A cache hit
runs no command and needs no audit, because the pass it replays was audited when it was written.

  file  a git-tracked file the command opened or looked up, outside the target's resolved inputs.
        Files the run creates, files git ignores and node_modules are left out: the first two are
        produced by a dependency task or by the test itself, and yarn.lock stands for the third.
  tool  a program the command started that the target's resolved runtime inputs (one runtime input
        per tool, in nx.json's testTools or in the target's own inputs, so its version is part of the
        hash) and ALLOWED_TOOLS do not cover.
  mount a git-tracked file under a folder or file the command bind-mounts into a container
        (docker run or create, -v, --volume or --mount), outside the target's resolved inputs. The
        container's processes belong to the Docker daemon, not to the traced command, so what they
        read never reaches the trace: every tracked file under a mounted path counts as read, except
        a tracked link, whose text the link key holds; the files of each mount are judged on their
        own. A
        container start fails when the audit cannot know every host folder it binds: an option the
        audit does not know or arguments the trace cut short, past which its mounts cannot be told
        apart from its image and command; a mount whose host folder it cannot tell; mounts taken
        from another container (--volumes-from) or from a volume driver; and docker volume create
        with driver options, docker compose, stack and service, which can bind host folders the
        trace never shows. The compose plugin started only to give the Docker CLI its metadata, as
        docker info does, starts nothing.
  links the target's resolved inputs must hold the link key, LINK_KEY: a runtime input that prints
        each tracked link and the text it holds now. Nx's file list leaves out a link to a folder,
        so without the key a test that reads through a link, looks at one or mounts one into a
        container would replay a pass stored before the link was pointed at other files.
  trace the command must start in the trace, or there is nothing to judge.

A file reached through a linked folder counts as the file it reaches, in or out of the
repository. An open, for reading or writing, is judged by the path strace reports for the
descriptor it returned, which holds even when the test has removed the link since. Any other look,
such as a stat or an exec, is judged by the real path of its folder once the run has ended, so a
look through a link the test removed before then is outside what the audit sees.

The command never gets the Nx Cloud token: only Nx reads and writes the cache, and the output of
a test is what the cache stores.

The command's stdin is /dev/null, audited or not. Nx hands every task in a run one stdin pipe, a
Node process marks a pipe it is given non-blocking while it runs, and ansible-playbook exits at
once when its stdin is non-blocking, so a test beside a Node start in another task failed. Node
leaves /dev/null blocking.

The task knows its target from the NX_TASK_TARGET_* variables Nx sets. The audit runs when
AUDIT_TEST_INPUTS=1, which CI sets on every step that may use the cache. The variable and this
file are Nx inputs of every cacheable test (testShared in nx.json), so a result an audited run
stores is keyed apart from an ordinary local result, and a change to this file misses every old
pass. It needs strace; when the audit is asked for and strace is missing the task fails instead of
running unaudited. Without the variable the command runs as it is. Arguments after the command are
appended to it, as Nx forwards them to a test command. Set TRACE_LOG_DIR to keep the raw traces off
a small /tmp.
"""

import functools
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
# Everything else a test starts needs a runtime input in testTools or in the target's own inputs.
ALLOWED_TOOLS = {
    "sh", "dash", "env", "cat", "dd", "ls", "mkdir", "rm", "rmdir", "cp", "mv", "ln", "chmod", "touch", "mktemp", "dirname",
    "basename", "readlink", "realpath", "pwd", "true", "false", "test", "[", "echo", "printf", "sleep", "head", "tail",
    "sort", "uniq", "wc", "tr", "cut", "tee", "sed", "grep", "egrep", "awk", "find", "xargs", "diff", "cmp", "date",
    "uname", "id", "whoami", "hostname", "stat", "tar", "gzip", "gunzip", "which", "yarn", "corepack", "npx", "nx",
    "kill", "timeout", "nohup", "seq", "sha256sum", "md5sum", "base64", "install", "ps", "pgrep", "getent", "locale",
    # The runner image's own system tools and C toolchain; ImageVersion in testTools stands for them.
    "df", "file", "findmnt", "ip", "ss", "nproc", "lsattr", "passwd", "run-parts", "dpkg", "dpkg-query", "loginctl",
    "systemctl", "systemd-escape", "sudo", "visudo", "gcc", "ld", "collect2", "objdump", "dbus-launch", "dbus-send",
    "unzip", "sftp", "scp", "capsh", "dmidecode", "ethtool", "getopt", "lsb_release", "lsblk", "lspci", "sg_inq", "udevadm",
    "ping", "sysctl", "apt-get", "mount", "umount", "chroot", "cksum", "shasum", "systemd-analyze", "locale-check",
    "ldconfig", "rpm", "ifconfig",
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
# strace -y follows a returned descriptor with the path it refers to, such as = 3</repo/a.txt>.
RESULT = re.compile(r"^(\w+)\((.*)\)\s+=\s+(-?\d+|\?)(?:<(.*)>)?(?:\s.*)?$")
FIRST_ARG = re.compile(r'^(?:AT_FDCWD|\d+)<([^>]*)>, "((?:[^"\\]|\\.)*)"')
PLAIN_ARG = re.compile(r'^"((?:[^"\\]|\\.)*)"')
ARGV = re.compile(r'^, \[((?:"(?:[^"\\]|\\.)*"(?:, )?)*)\]')
STRING = re.compile(r'"((?:[^"\\]|\\.)*)"')
# The only argument the Docker CLI passes a plugin when it asks for the plugin's metadata.
PLUGIN_METADATA = "docker-cli-plugin-metadata"

# The options of docker run and docker create that take a value, so the image, and the
# container's own command after it, can be told apart from the options.
CONTAINER_VALUE_OPTIONS = {
    "--add-host", "--annotation", "--attach", "--blkio-weight", "--blkio-weight-device", "--cap-add", "--cap-drop",
    "--cgroup-parent", "--cgroupns", "--cidfile", "--cpu-count", "--cpu-percent", "--cpu-period", "--cpu-quota",
    "--cpu-rt-period", "--cpu-rt-runtime", "--cpu-shares", "--cpus", "--cpuset-cpus", "--cpuset-mems",
    "--detach-keys", "--device", "--device-cgroup-rule", "--device-read-bps", "--device-read-iops",
    "--device-write-bps", "--device-write-iops", "--dns", "--dns-option", "--dns-search", "--domainname",
    "--entrypoint", "--env", "--env-file", "--expose", "--gpus", "--group-add", "--health-cmd",
    "--health-interval", "--health-retries", "--health-start-interval", "--health-start-period",
    "--health-timeout", "--hostname", "--ip", "--ip6", "--ipc", "--isolation", "--kernel-memory", "--label",
    "--label-file", "--link", "--link-local-ip", "--log-driver", "--log-opt", "--mac-address", "--memory",
    "--memory-reservation", "--memory-swap", "--memory-swappiness", "--mount", "--name", "--net", "--net-alias",
    "--network", "--network-alias", "--oom-score-adj", "--pid", "--pids-limit", "--platform", "--publish",
    "--pull", "--restart", "--runtime", "--security-opt", "--shm-size", "--stop-signal", "--stop-timeout",
    "--storage-opt", "--sysctl", "--tmpfs", "--ulimit", "--user", "--userns", "--uts", "--volume",
    "--volume-driver", "--volumes-from", "--workdir",
}
CONTAINER_FLAG_OPTIONS = {
    "--detach", "--init", "--interactive", "--no-healthcheck", "--oom-kill-disable", "--privileged",
    "--publish-all", "--quiet", "--read-only", "--rm", "--sig-proxy", "--tty", "--use-api-socket",
}
SHORT_VALUE_OPTIONS = set("acehlmpuvw")
SHORT_FLAG_OPTIONS = set("diPqt")
# Docker's rule for the name of a volume; a -v source that is neither a path nor a name is an error.
VOLUME_NAME = re.compile(r"^[a-zA-Z0-9][a-zA-Z0-9_.-]+$")
CLOUD_PREFIX = "NX_CLOUD_"
# The runtime input in testShared that keys every tracked link's text; Nx runs it from the
# repository's top folder.
LINK_KEY = "python3 scripts/bin/check-test-inputs.py --links"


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
    """Every call that succeeded, as (pid, name, args, result, path of the returned descriptor or None)."""
    for pid, call in join_split_lines(lines):
        m = RESULT.match(call)
        if m and m.group(3) != "?" and int(m.group(3)) >= 0:
            yield pid, m.group(1), m.group(2), m.group(3), m.group(4)


def bind_source(kind, value):
    """What a -v/--volume or --mount value binds, as (host path or None, None), or (None, why) when
    the audit cannot tell which host folder it binds. A named or anonymous volume and a tmpfs bind
    no host folder."""
    unknown = (None, f"{kind} {value}, whose host folder the audit cannot tell")
    if kind == "--mount":
        # Docker reads the value as CSV; a quoted field may hold a comma, so it is not split here.
        if '"' in value:
            return unknown
        fields = {}
        source = ""
        for field in value.split(","):
            key, _, val = field.partition("=")
            # Docker reads a key and the type in any case, and the last source or src given wins.
            key = key.lower()
            fields[key] = val
            if key in ("source", "src"):
                source = val
        mount_type = fields.get("type", "volume").lower()
        if mount_type == "bind":
            return (source, None) if source else unknown
        if mount_type == "tmpfs":
            return None, None
        # A volume's options or driver can make it a bind of a host folder.
        if mount_type == "volume" and not any(k.startswith("volume-") for k in fields):
            return (None, None) if not source or VOLUME_NAME.match(source) else unknown
        return unknown
    source, colon, _ = value.partition(":")
    if not colon:
        return None, None
    if source.startswith(("/", ".")):
        return source, None
    return (None, None) if VOLUME_NAME.match(source) else unknown


def container_mounts(argv, cwd):
    """The host paths a docker command binds into a container.

    Returns (paths, why); why says what keeps the audit from knowing every host folder the command
    binds, such as an option it does not know, past which the image, after which the container's
    own command and its options start, cannot be found."""
    args = argv[1:]
    while args and args[0].startswith("-"):
        # Of docker's global options, these take their value as the next argument.
        takes_value = ("--config", "--context", "-c", "--host", "-H", "--log-level", "-l", "--tlscacert", "--tlscert", "--tlskey")
        args = args[2:] if args[0] in takes_value else args[1:]
    if args[:1] in (["compose"], ["stack"], ["service"]):
        return [], f"docker {args[0]}, which starts containers from a definition the audit does not read"
    if args[:2] == ["volume", "create"]:
        for arg in args[2:]:
            option = arg.partition("=")[0] if arg.startswith("--") else arg[:2]
            if option in ("--opt", "--driver", "-o", "-d"):
                return [], f"docker volume create with {option}, which can bind a host folder"
        return [], None
    if args[:1] == ["container"]:
        args = args[1:]
    if args[:1] not in (["run"], ["create"]):
        return [], None
    paths = []
    rest = iter(args[1:])
    for arg in rest:
        if not arg.startswith("-") or arg == "-":
            break
        if arg.startswith("--"):
            name, has_value, value = arg.partition("=")
            if name not in CONTAINER_VALUE_OPTIONS | CONTAINER_FLAG_OPTIONS:
                return [], f"a docker container with {name}, an option the audit does not know"
            if name in ("--volumes-from", "--volume-driver"):
                return [], f"a docker container with {name}, which can bind host folders the audit does not see"
            if name in CONTAINER_VALUE_OPTIONS and not has_value:
                value = next(rest, "")
            if name in ("--volume", "--mount"):
                path, why = bind_source(name, value)
                if why:
                    return [], f"a docker container with {why}"
                paths.append(path)
            continue
        letters = arg[1:]
        for i, letter in enumerate(letters):
            if letter in SHORT_VALUE_OPTIONS:
                value = letters[i + 1:] or next(rest, "")
                if letter == "v":
                    path, why = bind_source("--volume", value)
                    if why:
                        return [], f"a docker container with {why}"
                    paths.append(path)
                break
            if letter not in SHORT_FLAG_OPTIONS:
                return [], f"a docker container with -{letter}, an option the audit does not know"
    return [os.path.normpath(os.path.join(cwd, p)) for p in paths if p], None


def task_pids(calls, commands):
    """Returns inside(pid, index), whether that call belongs to the target's own commands, the
    commands that started, each child's (parent pid, index of the call that started it), the
    children started sharing their parent's folder, and the ids the trace gives more than one
    process.

    Nx runs each command as `sh -c <command>`; the rest of the log is Nx and Yarn reading the
    workspace, which is not what the test depends on. A shell may exec its last command in place,
    so a process counts only from the exec of its command on, and a child only when it was started
    after that exec."""
    parent = {}
    shares_folder = set()
    reused = set()
    started = {}
    seen = set()
    root = None
    for index, (pid, name, args, result, _) in enumerate(calls):
        root = root or pid
        if name in ("clone", "clone3", "fork", "vfork") and int(result) > 0:
            # Every process but the first is started by a call traced here, so an id that two
            # calls return, or that the first process has, names more than one process.
            if result in parent or result == root:
                reused.add(result)
            parent[result] = (pid, index)
            if re.search(r"\bCLONE_FS\b", args):
                shares_folder.add(result)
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

    return inside, seen, parent, shares_folder, reused


def read_accesses(log, start_dir, commands):
    """Paths the target's commands read, and the commands that started, from the trace file at log.

    A trace runs to gigabytes, so it is read twice and never held: the first pass finds the
    target's processes, the second keeps each distinct read once.

    The paths are (path, kind) with kind 'read', 'write', 'exec', 'link', 'stat', 'mount', 'opaque'
    or 'unknown'. A 'mount' is a host path a container started by docker binds; an 'opaque' describes
    a docker command whose host binds the audit cannot know; an 'unknown' says why the audit cannot
    tell which process made a call or which folder a path in it is resolved against.

    A 'write' is an open that may change the file, whether or not it also reads it. It names what
    the test wrote, so a program the test writes and starts counts as its own stub, not a tool. A
    tracked file opened that way is still judged as an input, like a read: an open for reading and
    writing depends on what the file holds.

    A 'link' is a look at a symbolic link itself, and a 'stat' is a look at a file's existence or size;
    neither reads the content of what a link points to."""
    with open(log) as lines:
        inside, started, parents, shares_folder, reused = task_pids(parse_calls(lines), commands)
    with open(log) as lines:
        reads = dict.fromkeys(accesses(parse_calls(lines), start_dir, inside, parents, shares_folder))
    for pid in sorted(reused, key=int):
        reads[(f"the trace gives process id {pid} to more than one process", "unknown")] = None
    return list(reads), started


def accesses(calls, start_dir, inside, parents, shares_folder):
    """Each (path, kind) the target's processes looked at, in trace order.

    parents maps a child to (parent pid, index of the call that started it), and shares_folder holds
    the children started with CLONE_FS, both from the whole trace. Each process's folder is kept on
    its own, or None where the audit cannot tell it, with lost[pid] saying why."""
    cwds = {}
    lost = {}
    # The processes seen so far that share one folder, under the first of them.
    sharing = {}

    def group(pid):
        seen = set()
        while pid in shares_folder and pid not in seen:
            seen.add(pid)
            pid = parents[pid][0]
        return pid

    def cwd_of(pid):
        # strace may print a child's calls, such as a vfork child's exec, before its parent's clone
        # returns the child's pid. Until that return the parent is inside the clone, past every
        # chdir it made before, so a child first seen takes the parent's folder now, and the
        # return later leaves alone a folder the child has since changed.
        chain = []
        while pid not in cwds and pid in parents and pid not in chain:
            chain.append(pid)
            pid = parents[pid][0]
        if pid not in cwds:
            cwds[pid], lost[pid] = str(start_dir), None
            sharing.setdefault(group(pid), set()).add(pid)
        for child in chain:
            cwds[child], lost[child] = cwds[pid], lost[pid]
            sharing.setdefault(group(child), set()).add(child)
        return cwds[chain[0] if chain else pid]

    def set_folder(pid, folder, cause=None):
        cwds[pid], lost[pid] = folder, cause
        # A change by one process of a folder it shares leaves the others' folder unknown, not
        # stale: the audit does not follow which threads still share it.
        for other in sharing.get(group(pid), set()) - {pid}:
            cwds[other], lost[other] = None, f"process {pid} changed the folder it shares with it"

    for index, (pid, name, args, result, opened) in enumerate(calls):
        cwd = cwd_of(pid)
        if name in ("clone", "clone3", "fork", "vfork"):
            cwd_of(result)
        elif name == "chdir":
            arg = PLAIN_ARG.match(args)
            path = unescape(arg.group(1)) if arg else None
            if path is not None and (cwd is not None or path.startswith("/")):
                set_folder(pid, os.path.normpath(os.path.join(cwd or "/", path)))
            else:
                set_folder(pid, None, lost[pid] if arg else "a chdir to a folder the trace does not hold")
        elif name == "fchdir":
            fd = re.match(r"^\d+<([^>]*)>", args)
            set_folder(pid, fd.group(1) if fd else None, None if fd else "an fchdir to a folder strace did not name")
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
                base, path = cwd or "/", unescape(arg.group(1))
                if cwd is None and not path.startswith("/"):
                    yield f"process {pid} calls {name} on {path} in a folder the audit cannot tell, after {lost[pid]}", "unknown"
                    continue
            if name in ("openat", "open"):
                kind = "write" if any(f in args for f in WRITE_FLAGS) else "read"
                given = os.path.normpath(os.path.join(base, path))
                # The kernel's own path for what was opened, every link on the way followed, even
                # one in a folder the test has removed since. A program the test writes is started
                # by the path it wrote, so a write keeps that path as well.
                if opened:
                    yield opened, kind
                if kind == "write" or not opened:
                    yield given, kind
                continue
            if name.startswith("exec"):
                kind = "exec"
                if os.path.basename(path) == "docker-compose":
                    # docker info, which tests run to see whether a daemon answers, asks each Docker
                    # CLI plugin it finds for its metadata; that query starts no container.
                    argv = ARGV.match(args[arg.end():])
                    argv = [unescape(a) for a in STRING.findall(argv.group(1))] if argv else []
                    if argv[1:] != [PLUGIN_METADATA]:
                        yield "docker-compose, which starts containers from a definition the audit does not read", "opaque"
                elif os.path.basename(path) == "docker":
                    argv = ARGV.match(args[arg.end():])
                    if cwd is None:
                        yield f"process {pid} starts docker in a folder the audit cannot tell, after {lost[pid]}", "unknown"
                    elif argv:
                        argv = [unescape(a) for a in STRING.findall(argv.group(1))]
                        mounted, why = container_mounts(argv, cwd)
                        yield from ((p, "mount") for p in mounted)
                        if why:
                            yield why, "opaque"
                    else:
                        yield "docker with arguments the trace does not hold whole", "opaque"
            elif name in ("lstat", "readlink", "readlinkat") or "AT_SYMLINK_NOFOLLOW" in args:
                kind = "link"
            else:
                kind = "stat"
            yield os.path.normpath(os.path.join(base, path)), kind


def tracked_files():
    done = sh(["git", "ls-files", "-z"])
    if done.returncode != 0:
        raise SystemExit(f"cannot list the tracked files, so the reads cannot be judged: {done.stderr}")
    out = done.stdout
    return {f for f in out.split("\0") if f}


def tracked_links():
    """What LINK_KEY prints: each tracked path that is a link now, with the text it holds.

    A path or a link's text may hold any character but NUL, newlines and quotes included, so the
    sorted pairs are printed as JSON, whose strings escape them; joined text could print two
    different sets of links alike."""
    return json.dumps([[f, os.readlink(ROOT / f)] for f in sorted(tracked_files()) if (ROOT / f).is_symlink()])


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
            stdin=subprocess.DEVNULL,
            **({"stdout": subprocess.PIPE, "stderr": subprocess.STDOUT} if capture else {}),
        )
        reads, started = read_accesses(log.name, cwd or ROOT, set(spec["commands"]))
    return proc, reads, started


@functools.cache
def real_folder(folder):
    return os.path.realpath(folder)


def undeclared_files(reads, inputs, tracked):
    root = str(ROOT) + os.sep
    gaps = set()
    for path, kind in reads:
        if kind in ("mount", "opaque", "unknown"):
            continue
        # A folder on the way may be a link, into the repository or out of it, resolved as it stands
        # now that the run has ended; the last part of the path is judged below, because a look at
        # a link itself does not read what it points to, and its text is in the link key.
        path = os.path.join(real_folder(os.path.dirname(path)), os.path.basename(path))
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


def undeclared_mounts(reads, inputs, tracked):
    """Each mounted path inside the repository, with the tracked files under it its inputs do not declare."""
    gaps = {}
    for path, kind in reads:
        if kind != "mount":
            continue
        real = os.path.realpath(path)
        if real != str(ROOT) and not real.startswith(str(ROOT) + os.sep):
            continue
        rel = os.path.relpath(real, ROOT)
        under = (lambda f: True) if rel == "." else (lambda f: f == rel or f.startswith(rel + "/"))
        # A link's text is in the link key, which the target must hold, and the files under each
        # mount are judged here on their own.
        missing = sorted(
            f for f in tracked
            if under(f) and f not in inputs and not f.startswith(DEPENDENCY_STORES) and not (ROOT / f).is_symlink()
        )
        if missing:
            gaps[rel] = missing
    return sorted(gaps.items())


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


def target_inputs(target):
    """What Nx resolved as the target's inputs, as nx show target inputs --json reports them."""
    env = {**os.environ, "NX_DAEMON": "false", "NX_NO_CLOUD": "true"}
    project, name, *config = target.split(":")
    # Nx can exit before a pipe has taken all it wrote, which cuts the JSON at 8 KiB on Linux; a
    # file takes all of it. Its stdin is /dev/null: Nx hands every task one shared stdin, Node marks
    # a pipe it is given non-blocking while it runs, and ansible-playbook in a task beside this one
    # exits at once when its stdin is non-blocking.
    with tempfile.TemporaryFile("w+") as out:
        done = subprocess.run(
            ["yarn", "nx", "show", "target", "inputs", f"{project}:{name}", *(["-c", config[0]] if config else []), "--json"],
            text=True, stdin=subprocess.DEVNULL, stdout=out, stderr=subprocess.PIPE, cwd=ROOT, env=env,
        )
        out.seek(0)
        text = out.read()
    if done.returncode != 0:
        raise SystemExit(f"cannot resolve the inputs of {target}: {done.stderr}")
    return json.loads(text)


def resolved_inputs(target):
    """The files and runtime tool inputs Nx resolved for the target, and whether it holds the link key."""
    found = target_inputs(target)
    runtime = found.get("runtime", [])
    return set(found["files"]), {shlex.split(r)[0] for r in runtime if r != LINK_KEY}, LINK_KEY in runtime


def audit_wanted():
    return os.environ.get("AUDIT_TEST_INPUTS") == "1"


def exec_command(command, args=()):
    """Runs the task's command; with the audit on, fails unless every read was declared."""
    command = " ".join([command, *(shlex.quote(a) for a in args)])
    plain = ["sh", "-c", command]
    env = {k: v for k, v in os.environ.items() if not k.startswith(CLOUD_PREFIX)}
    if not audit_wanted():
        return subprocess.run(plain, env=env, stdin=subprocess.DEVNULL).returncode
    if shutil.which("strace") is None:
        print("FAIL  strace is not installed, and a run that may be cached must be audited", file=sys.stderr)
        return 1
    target = audit_target()
    inputs, tools, links_keyed = resolved_inputs(target)
    proc, reads, started = traced(plain, {"commands": [command]}, env, cwd=os.getcwd())
    if proc.returncode != 0:
        return proc.returncode
    problems = []
    if command not in started or not reads:
        problems.append(f"FAIL  {target}: the command left no trace, so its reads are not known")
    if not links_keyed:
        problems.append(f"FAIL  {target}: its inputs do not hold the link key ({LINK_KEY}), so a link pointed at other files would replay its pass")
    tracked = tracked_files()
    problems += [f"FAIL  {target}: reads {f}, which its inputs do not declare" for f in undeclared_files(reads, inputs, tracked)]
    problems += [
        f"FAIL  {target}: mounts {rel} into a container, where the trace cannot see what it reads, and its inputs "
        f"do not declare {len(files)} tracked files under it, such as {', '.join(files[:3])}"
        for rel, files in undeclared_mounts(reads, inputs, tracked)
    ]
    problems += [f"FAIL  {target}: starts {c}, so the mounts of its container are not known"
                 for c, kind in reads if kind == "opaque"]
    problems += [f"FAIL  {target}: {c}, so the audit cannot tell what it reads" for c, kind in reads if kind == "unknown"]
    problems += [f"FAIL  {target}: starts {t}, which its resolved inputs give no version" for t in undeclared_tools(reads, tools)]
    print("\n".join(problems), file=sys.stderr)
    return 1 if problems else 0


def main(argv):
    if argv == ["--links"]:
        print(tracked_links())
        return 0
    if len(argv) < 2 or argv[0] != "--exec":
        raise SystemExit("usage: check-test-inputs.py --exec '<command>' [arguments...] | --links")
    return exec_command(argv[1], argv[2:])


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
