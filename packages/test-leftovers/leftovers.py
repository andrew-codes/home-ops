"""Removes what a killed test run left behind, and nothing of a run still in progress.

A run that is killed never reaches its own cleanup: its containers and servers keep running, and its images, networks,
volumes and temporary folders stay. So a run that begins gets an owner, the process it runs in, and
everything it makes carries that owner:

- TMPDIR is a folder of the run's own, which holds what tempfile and os.tmpdir() make.
  A shell test passes mktemp a template under "$TMPDIR", because macOS mktemp -d ignores TMPDIR.
- On POSIX, a process belongs to the run when its command line names a path in that folder, such as a server's
  config file or an agent's socket. That holds for any process of the same user, so a `tail` of a log in the folder
  is stopped with the run too, but never a process that a run still going was started from. A server that names no
  such path is not found: give it one.
- On native Windows, the run and the children it starts belong to a Windows job object. A path in another
  process's command line does not make that process a member.
- On POSIX, the first `docker` on PATH labels each container, network and volume it makes and each image it builds. It also
  removes a container's anonymous volumes with the container, since nothing links those to the run afterwards. A
  volume that `docker run --volume name:/path` makes has a name but no label, so nothing removes it: leave the name
  out, or make the volume with `docker volume create` first. An image that is pulled or loaded has no label and stays.
- An image that later runs use again is built with `--label home-ops.test-run=kept`, KEPT below, and stays. Without it
  the image goes when the run ends, also from under another run that uses the same name.

A beginning run first removes whatever belongs to a process that has ended. A run that ends removes
its own. A read-only Docker server architecture check can run first. Otherwise, begin a run before
anything makes a temporary folder or looks docker up:

    import leftovers                                a Python test module, beside a link or import bridge to this file
    leftovers.begin()
    . packages/test-leftovers/leftovers.sh          a shell test
    @ha/configure-jest                              does it for every jest project

A run that begins inside another one, such as a script a test starts, belongs to the outer one.
"""

import atexit
import functools
import hashlib
import os
import pathlib
import re
import shlex
import shutil
import signal
import stat
import subprocess
import sys
import tempfile
import time

if os.name == "nt":
    import windows_processes
else:
    windows_processes = None

LABEL = "home-ops.test-run"
# Docker takes the last of two labels with one name, so this one wins over the run's own.
KEPT = f"{LABEL}=kept"
# The run's owner and its folder, for the processes the run starts.
OWNER, FOLDER = "HOME_OPS_TEST_RUN", "HOME_OPS_TEST_FOLDER"
# Short, because some tests bind a unix socket in their temporary folder: macOS allows a socket path 104
# characters, and its TMPDIR alone takes 49.
PREFIX = "ho-test-"
DAY = 24 * 60 * 60
DOCKER_SECONDS = 60
# Containers first: Docker refuses to remove an image, network or volume that a container still uses. An image is
# forced, because Docker otherwise refuses to remove one with two names by its id.
KINDS = {"container": (["--all"], ["--force", "--volumes"]), "image": (["--all"], ["--force"]), "network": ([], []),
         "volume": ([], [])}
SHIM = """#!/bin/sh
case "$1 $2" in
"container run" | "container create" | "network create" | "volume create" | "image build" | "buildx build" | "builder build")
  group=$1 verb=$2
  shift 2
  exec {docker} "$group" "$verb" --label {label} "$@"
  ;;
"run "* | "create "* | "build "*)
  verb=$1
  shift
  exec {docker} "$verb" --label {label} "$@"
  ;;
"container rm")
  shift 2
  exec {docker} container rm --volumes "$@"
  ;;
"rm "*)
  shift
  exec {docker} rm --volumes "$@"
  ;;
esac
exec {docker} "$@"
"""


def output(*command, **options):
    return subprocess.run(command, capture_output=True, text=True, stdin=subprocess.DEVNULL, **options)


def started(pid):
    """When the process started, in a form that differs for every later process with its id, or None once it has ended."""
    if windows_processes:
        return windows_processes.started(pid)
    if sys.platform == "linux":
        try:
            status = pathlib.Path(f"/proc/{pid}/stat").read_text()
        except (FileNotFoundError, ProcessLookupError):
            return None
        # The name, in parentheses, can hold spaces and parentheses itself.
        state, *fields = status.rpartition(")")[2].split()
        start = fields[18]
    else:
        # ps prints the start in the caller's language and time zone.
        listed = output("ps", "-o", "state=,lstart=", "-p", str(pid), env={**os.environ, "LC_ALL": "C", "TZ": "UTC"})
        if listed.returncode != 0:
            return None
        state, *fields = listed.stdout.split()
        start = re.sub(r"\W", "", "".join(fields))
    # A zombie has ended; only its parent has not noticed yet.
    return None if state[0] in "ZX" else start


@functools.lru_cache(maxsize=None)
def here():
    """What a process id is unique in: this boot, and on Linux this process namespace too."""
    if windows_processes:
        place = windows_processes.boot_id()
    elif sys.platform == "linux":
        place = pathlib.Path("/proc/sys/kernel/random/boot_id").read_text() + os.readlink("/proc/self/ns/pid")
    else:
        place = output("sysctl", "-n", "kern.bootsessionuuid", check=True).stdout
    return hashlib.sha256(place.encode()).hexdigest()[:8]


def owner_of(pid):
    start = started(pid)
    if windows_processes and (start is None or start is windows_processes.UNKNOWN):
        raise RuntimeError(f"leftovers: could not identify the Windows test owner {pid}")
    return f"{here()}.{pid}.{start}.{int(time.time())}"


def ended(owner):
    """Whether the run is certainly over. One whose process cannot be looked up from here is, after a day."""
    parts = re.fullmatch(r"(\w+)\.(\d+)\.(\w+)\.(\d+)", owner)
    if not parts:
        return False
    place, pid, start, began = parts.groups()
    if place == here():
        current = started(int(pid))
        if windows_processes and current is windows_processes.UNKNOWN:
            return False
        return current != start
    return time.time() - int(began) > DAY


def real_docker():
    """The docker that PATH has apart from a run's own."""
    folders = os.environ.get("PATH", os.defpath).split(os.pathsep)
    return shutil.which("docker", path=os.pathsep.join(f for f in folders if not pathlib.Path(f).parent.name.startswith(PREFIX)))


def labelled(docker, kind, listing):
    """The id and owner of each container, image, network or volume that carries the label."""
    ls = [docker, kind, "ls", *listing, "--filter", f"label={LABEL}"]
    if kind == "image":
        # `docker image ls` can filter by a label but not print it.
        images = set(output(*ls, "--no-trunc", "--quiet", timeout=DOCKER_SECONDS).stdout.split())
        if not images:
            return []
        listed = output(docker, "image", "inspect", "--format", f'{{{{.Id}}}} {{{{index .Config.Labels "{LABEL}"}}}}', *images,
                        timeout=DOCKER_SECONDS)
    else:
        name = ".Name" if kind == "volume" else ".ID"
        listed = output(*ls, "--format", f'{{{{{name}}}}} {{{{.Label "{LABEL}"}}}}', timeout=DOCKER_SECONDS)
    # `docker image inspect` prints an empty line when another run has removed every one of the images since.
    return [line.split(" ", 1) for line in listed.stdout.splitlines() if line]


def remove_from_docker(chosen):
    docker = real_docker()
    if not docker:
        return
    try:
        for kind, (listing, removing) in KINDS.items():
            # Again, because removing a container started with --rm can return while Docker still removes it.
            for attempt in range(10):
                found = [item for item, owner in labelled(docker, kind, listing) if chosen(owner)]
                if not found:
                    break
                time.sleep(0.5 if attempt else 0)
                removed = output(docker, kind, "rm", *removing, *found, timeout=DOCKER_SECONDS)
            else:
                print(f"leftovers: one {kind} is still there: {removed.stderr.strip()}", file=sys.stderr)
    except subprocess.TimeoutExpired as error:
        print(f"leftovers: docker did not answer, so its leftovers stay: {error}", file=sys.stderr)


def stop_processes(folders, spared):
    """Stops POSIX processes whose command lines name a run path, except the spared and what started them."""
    # By name, because a path can reach the folder through a link: on macOS /tmp is one.
    names = {folder.name for folder in folders}
    # Again, because a process can start another one before it is stopped.
    for attempt in range(10):
        # A server can hide or overwrite its environment, so its command line is what tells its run.
        listed = output("ps", "-A", "-ww", "-o", "pid=,ppid=,ruid=,args=", errors="replace")
        rows = re.findall(r"^ *(\d+) +(\d+) +(\d+)(.*)$", listed.stdout, re.MULTILINE)
        parents = {int(pid): int(parent) for pid, parent, _, _ in rows}
        kept = set()
        for pid in spared:
            while pid in parents and pid not in kept:
                kept.add(pid)
                pid = parents[pid]
        found = [int(pid) for pid, _, user, arguments in rows if int(user) == os.getuid() and int(pid) not in kept
                 and names.intersection(re.findall(rf"/({PREFIX}\w+)", arguments))]
        if not found:
            return
        for pid in found:
            try:
                os.kill(pid, signal.SIGKILL)
            except (ProcessLookupError, PermissionError):
                pass
        time.sleep(0.05)
    print(f"leftovers: still running: {found}", file=sys.stderr)


def owner_of_folder(folder):
    """The folder's owner, or None when its run was killed before it wrote one."""
    try:
        return (folder / "owner").read_text()
    except FileNotFoundError:
        return None


def remove_folder(folder):
    if windows_processes:
        # rmtree skips junction targets; an os.walk permission pass can enter them.
        shutil.rmtree(folder, onerror=retry_readonly)
    else:
        # A test may take a folder's write permission away, which stops its files from being removed.
        for parent, folders, _ in os.walk(folder):
            for name in folders:
                path = os.path.join(parent, name)
                if not os.path.islink(path):
                    try:
                        os.chmod(path, 0o700)
                    except OSError:
                        pass
        shutil.rmtree(folder, ignore_errors=True)
    if folder.exists():
        print(f"leftovers: {folder} could not be removed whole", file=sys.stderr)


def retry_readonly(remove_entry, path, exc):
    if not isinstance(exc[1], PermissionError) or remove_entry not in (os.rmdir, os.unlink):
        return
    try:
        info = os.lstat(path)
        if (info.st_file_attributes & stat.FILE_ATTRIBUTE_REPARSE_POINT
                or stat.S_ISREG(info.st_mode) and info.st_nlink != 1):
            return
        os.chmod(path, stat.S_IWRITE)
        remove_entry(path)
    except OSError:
        pass


def remove(chosen, temporary, *, finishing=False):
    """Removes what belongs to each owner that `chosen` accepts."""
    if windows_processes:
        remove_windows(chosen, temporary, finishing)
        return
    folders = []
    # A shell can name an ended run's folder and then start a run: stopping it would stop that run's work.
    going = [os.getpid()]
    for folder in pathlib.Path(temporary).glob(f"{PREFIX}*"):
        try:
            about = folder.stat()
            if about.st_uid != os.getuid():
                continue
            owner = owner_of_folder(folder)
        except FileNotFoundError:
            continue  # Another run removed it first.
        if chosen(owner) if owner else time.time() - about.st_mtime > DAY:
            folders.append(folder)
        elif owner and not ended(owner):
            going += map(int, re.findall(rf"^{here()}\.(\d+)\.", owner))
    # First, because a script the run left can still make containers and files. The folders go last: they are what
    # the next run finds the processes by, should this one be killed on the way.
    if folders:
        stop_processes(folders, going)
    remove_from_docker(chosen)
    for folder in folders:
        remove_folder(folder)


def remove_windows(chosen, temporary, finishing):
    for folder in pathlib.Path(temporary).glob(f"{PREFIX}*"):
        try:
            about = folder.lstat()
            if (not stat.S_ISDIR(about.st_mode) or about.st_file_attributes & stat.FILE_ATTRIBUTE_REPARSE_POINT
                    or not windows_processes.owns_folder(folder)):
                continue
            owner = owner_of_folder(folder)
            if owner:
                if not chosen(owner):
                    continue
                if not windows_processes.stop_run(folder, owner, finishing):
                    print(f"leftovers: {folder} still has unconfirmed job members", file=sys.stderr)
                    continue
            elif time.time() - about.st_mtime <= DAY:
                continue
            remove_folder(folder)
        except FileNotFoundError:
            continue  # Another run removed it first.
        except OSError as error:
            print(f"leftovers: keeping {folder}: {error}", file=sys.stderr)


def new_run(pid):
    """Removes what ended runs left and returns the environment of a new run owned by the process, or an empty one inside a run."""
    outer, folder = os.environ.get(OWNER), os.environ.get(FOLDER)
    if outer and folder and os.path.isdir(folder):
        if windows_processes and windows_processes.inherited_run(pathlib.Path(folder), outer):
            return {}
        # Jest's watch mode ends a run and begins the next in one process: the folder tells the two apart.
        if not windows_processes and not ended(outer):
            return {}
    if windows_processes and pid != os.getpid():
        raise ValueError("leftovers: a Windows test process must register its own job")
    temporary = os.path.dirname(folder) if folder else tempfile.gettempdir()
    remove(ended, temporary)
    owner = owner_of(pid)
    folder = pathlib.Path(tempfile.mkdtemp(prefix=PREFIX, dir=temporary))
    (folder / "owner").write_text(owner)
    environment = {OWNER: owner, FOLDER: str(folder), "TMPDIR": str(folder)}
    if windows_processes:
        # A missing owner file must mean that the run never got far enough to register processes.
        windows_processes.record_run(folder, owner)
        return {**environment, "TEMP": str(folder), "TMP": str(folder)}
    docker = real_docker()
    if docker:
        shim = folder / "bin" / "docker"
        shim.parent.mkdir()
        shim.write_text(SHIM.format(docker=shlex.quote(docker), label=shlex.quote(f"{LABEL}={owner}")))
        shim.chmod(0o755)
        environment["PATH"] = f"{shim.parent}{os.pathsep}{os.environ.get('PATH', os.defpath)}"
    return environment


def begin():
    """Begins a run owned by this process, unless it is inside one, and ends it when the process exits."""
    environment = new_run(os.getpid())
    if environment:
        os.environ.update(environment)
        # tempfile keeps the folder it found first.
        tempfile.tempdir = None
        atexit.register(end, environment[OWNER], environment[FOLDER], os.getpid())


def shared_folder():
    """The temporary folder outside the run's own, for a download that later runs use again."""
    return os.path.dirname(os.environ[FOLDER])


def end(owner, folder, pid=None):
    """Removes what the owner's run made."""
    # A child that a test forks inherits begin's atexit handler, and its parent's run goes on.
    if pid in (None, os.getpid()):
        remove(lambda other: other == owner, pathlib.Path(folder).parent, finishing=True)


def main(action, pid):
    """begin <pid> prints the new run's environment as NAME=value lines; end <pid> ends the run that process owns."""
    if action == "begin":
        for name, value in new_run(int(pid)).items():
            print(f"{name}={value}")
    elif action == "end":
        owner = os.environ.get(OWNER, "")
        if owner.split(".")[1:2] == [pid]:
            end(owner, os.environ[FOLDER])


if __name__ == "__main__":
    main(*sys.argv[1:])
